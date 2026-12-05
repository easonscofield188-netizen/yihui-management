/**
 * 功能：杭州亿辉微信小程序生产数据自动定时备份主入口
 * 能力：
 *   1. 自动扫描并导出微信云开发生产环境全部数据库集合（官方 JSON Lines 格式，支持控制台一键回导）
 *   2. 自动从导出数据中提取全部 cloud:// 图片、合同、凭证等文件 ID，增量同步到轻量服务器本地
 *   3. 自动打包压缩、保留 30 天每日备份 + 月度归档、磁盘剩余空间保护防爆盘
 *   4. 自动发送 HTML 邮件报告与异常告警（支持 --test-mail 一键测试邮箱配置）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execFileSync } = require('child_process');
const {
  BACKUP_STATUS,
  BACKUP_STATUS_LABEL,
  RECORD_CLEANUP_CONSTANTS,
  WECHAT_API_CONSTANTS,
  loadConfig
} = require('./config');
const { WechatCloudClient, downloadFileToPath } = require('./wechat-api');
const { formatBytes, sendBackupReport, sendTestMail } = require('./mailer');

/** 锁文件超时时间（6 小时，超过视为上次异常退出残留的死锁） */
const LOCK_STALE_MS = 6 * 60 * 60 * 1000;

/** 匹配 JSON 文本中 cloud:// 文件 ID 的正则（兼容含中文和空格的合同/图片文件名） */
const CLOUD_FILE_ID_REGEX = /cloud:\/\/[^"\\\r\n<>]+/g;

/**
 * 功能：获取北京时间（UTC+8）格式化日期与时间信息
 * @param {Date} date 日期对象
 * @returns {{dateStr: string, monthStr: string, dayOfMonth: number, dateTimeStr: string}} 格式化结果
 */
function getBeijingTimeInfo(date = new Date()) {
  const beijingDate = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const year = beijingDate.getUTCFullYear();
  const month = String(beijingDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(beijingDate.getUTCDate()).padStart(2, '0');
  const hours = String(beijingDate.getUTCHours()).padStart(2, '0');
  const minutes = String(beijingDate.getUTCMinutes()).padStart(2, '0');
  const seconds = String(beijingDate.getUTCSeconds()).padStart(2, '0');

  return {
    dateStr: `${year}-${month}-${day}`,
    monthStr: `${year}-${month}`,
    dayOfMonth: beijingDate.getUTCDate(),
    dateTimeStr: `${year}-${month}-${day} ${hours}:${minutes}:${seconds} (UTC+8)`
  };
}

/**
 * 功能：读取目标目录所在磁盘的剩余空间与总空间（GB）
 * @param {string} targetDir 目标目录
 * @returns {{freeGb?: number, totalGb?: number}} 磁盘信息
 */
function getDiskSpaceInfo(targetDir) {
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    if (typeof fs.statfsSync !== 'function') {
      return {};
    }
    const stat = fs.statfsSync(targetDir);
    const blockSize = Number(stat.bsize || 0);
    const freeBytes = Number(stat.bavail || 0) * blockSize;
    const totalBytes = Number(stat.blocks || 0) * blockSize;
    return {
      freeGb: Number((freeBytes / (1024 ** 3)).toFixed(2)),
      totalGb: Number((totalBytes / (1024 ** 3)).toFixed(2))
    };
  } catch (error) {
    console.warn(`[backup] 获取磁盘剩余空间失败: ${error.message}`);
    return {};
  }
}

/**
 * 功能：获取并发锁，防止同一时间运行多个备份进程
 * @param {string} rootDir 备份根目录
 * @returns {string} 锁文件路径
 * @throws {Error} 已有正在运行的备份任务时抛出
 */
function acquireLock(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true });
  const lockPath = path.join(rootDir, '.backup.lock');

  if (fs.existsSync(lockPath)) {
    try {
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs < LOCK_STALE_MS) {
        const lockContent = fs.readFileSync(lockPath, 'utf8').trim();
        throw new Error(`检测到已有备份任务正在运行 (${lockContent})，本次执行已跳过`);
      }
      console.warn('[backup] 检测到过期锁文件，已自动清理并继续执行');
    } catch (error) {
      if (error.message.includes('检测到已有备份任务')) {
        throw error;
      }
    }
  }

  fs.writeFileSync(lockPath, `pid=${process.pid}, startedAt=${new Date().toISOString()}\n`, 'utf8');
  return lockPath;
}

/**
 * 功能：释放并发锁
 * @param {string} lockPath 锁文件路径
 * @returns {void}
 */
function releaseLock(lockPath) {
  if (!lockPath) return;
  try {
    if (fs.existsSync(lockPath)) {
      fs.unlinkSync(lockPath);
    }
  } catch (error) {
    console.warn(`[backup] 清理锁文件失败: ${error.message}`);
  }
}

/**
 * 功能：解析 cloud:// 文件 ID，拆分为前缀和安全的本地相对路径
 * @param {string} fileId 云存储文件 ID（例如 cloud://env.bucket/dir/a.png）
 * @returns {{prefix: string, relativePath: string}|null} 解析结果，不合法时返回 null
 */
function parseCloudFileId(fileId) {
  const value = String(fileId || '').trim();
  if (!value.startsWith('cloud://')) {
    return null;
  }

  const slashIndex = value.indexOf('/', 8);
  if (slashIndex <= 8 || slashIndex >= value.length - 1) {
    return null;
  }

  const prefix = value.slice(0, slashIndex);
  const rawRelativePath = value.slice(slashIndex + 1);
  if (rawRelativePath.startsWith(`${WECHAT_API_CONSTANTS.TEMP_CLOUD_DIR}/`)) {
    return null;
  }

  const safeSegments = rawRelativePath
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[<>:"|?*\x00-\x1f]/g, '_'));

  if (safeSegments.length === 0) {
    return null;
  }

  return {
    prefix,
    relativePath: safeSegments.join('/')
  };
}

/**
 * 功能：判断文档是否属于已软删除或已清理云存储文件的历史记录
 * @param {Object|null} doc 解析后的单条 JSON 文档
 * @returns {boolean} 是否应跳过其云存储文件下载
 */
function isSoftDeletedOrCleanedRecord(doc) {
  if (!doc || typeof doc !== 'object') {
    return false;
  }
  const status = String(doc.status || '').toLowerCase();
  const cleanupStatus = String(doc.storageCleanupStatus || '').toLowerCase();
  return (
    status === RECORD_CLEANUP_CONSTANTS.SOFT_DELETED_STATUS ||
    doc.isDeleted === true ||
    doc.is_deleted === true ||
    cleanupStatus === RECORD_CLEANUP_CONSTANTS.STORAGE_CLEANED_STATUS
  );
}

/**
 * 功能：逐行流式扫描 JSONL 导出文件，提取全部有效业务记录中的 cloud:// 文件 ID
 * 说明：自动跳过已软删除记录及操作日志集合中的历史快照图片，避免对已清理文件产生无效告警
 * @param {string[]} jsonlFilePaths JSONL 文件绝对路径列表
 * @returns {Promise<{fileIds: string[], bucketPrefix: string, skippedSoftDeletedCount: number}>} 文件 ID 列表及识别到的云存储前缀
 */
async function extractCloudFileIds(jsonlFilePaths) {
  const fileIdSet = new Set();
  const skipCollections = new Set(RECORD_CLEANUP_CONSTANTS.SKIP_STORAGE_SCAN_COLLECTIONS);
  let bucketPrefix = '';
  let skippedSoftDeletedCount = 0;

  for (const filePath of jsonlFilePaths) {
    if (!fs.existsSync(filePath)) {
      continue;
    }

    const collectionName = path.basename(filePath, '.json');
    const isHistoryLogCollection = skipCollections.has(collectionName);
    const input = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input, crlfDelay: Infinity });

    for await (const line of rl) {
      if (!line || !line.includes('cloud://')) {
        continue;
      }

      let shouldSkipDownload = isHistoryLogCollection;
      if (!shouldSkipDownload) {
        try {
          const doc = JSON.parse(line);
          if (isSoftDeletedOrCleanedRecord(doc)) {
            shouldSkipDownload = true;
            skippedSoftDeletedCount += 1;
          }
        } catch (_) {
          // 非标准单行 JSON 时保守保留扫描
        }
      }

      const matches = line.match(CLOUD_FILE_ID_REGEX);
      if (!matches) {
        continue;
      }

      for (const rawId of matches) {
        // 清理可能粘连在末尾的 JSON 标点符号
        const cleanedId = rawId.replace(/[,;)\]}]+$/, '');
        const parsed = parseCloudFileId(cleanedId);
        if (!parsed) {
          continue;
        }
        if (!bucketPrefix) {
          bucketPrefix = parsed.prefix;
        }
        if (!shouldSkipDownload) {
          fileIdSet.add(cleanedId);
        }
      }
    }
  }

  if (skippedSoftDeletedCount > 0) {
    console.log(
      `[backup] 扫描云存储引用时已自动跳过 ${skippedSoftDeletedCount} 条软删除/已清理记录中的旧文件引用`
    );
  }

  return {
    fileIds: Array.from(fileIdSet),
    bucketPrefix,
    skippedSoftDeletedCount
  };
}

/**
 * 功能：使用固定并发上限执行异步任务列表
 * @param {Array} items 任务项数组
 * @param {number} concurrency 最大并发数
 * @param {Function} worker 异步处理函数
 * @returns {Promise<void>}
 */
async function runWithConcurrency(items, concurrency, worker) {
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const runners = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const currentIndex = cursor;
      cursor += 1;
      await worker(items[currentIndex], currentIndex);
    }
  });

  await Promise.all(runners);
}

/**
 * 功能：判断文件名是否为本工具生成的数据库归档压缩包
 * @param {string} fileName 文件名
 * @returns {boolean} 是否为归档压缩包
 */
function isBackupArchiveFile(fileName) {
  return fileName.endsWith('.zip') || fileName.endsWith('.tar.gz');
}

/**
 * 功能：将导出的数据库工作目录打包为压缩包（优先输出 Windows 一次解压的 .zip，缺失工具时自动降级 .tar.gz）
 * @param {string} sourceDir 源目录
 * @param {string} basePathWithoutExt 不含扩展名的目标归档路径
 * @returns {{archivePath: string, archiveSize: number, extension: string}} 归档文件信息
 * @throws {Error} 所有打包方式均失败时抛出
 */
function createBackupArchive(sourceDir, basePathWithoutExt) {
  fs.mkdirSync(path.dirname(basePathWithoutExt), { recursive: true });
  const zipPath = `${basePathWithoutExt}.zip`;

  // 若当天重复执行，先移除旧 zip 避免 zip 命令追加合并旧文件
  if (fs.existsSync(zipPath)) {
    fs.unlinkSync(zipPath);
  }

  // 方式 1：优先使用系统 zip 命令
  try {
    execFileSync('zip', ['-rq', zipPath, '.'], {
      cwd: sourceDir,
      stdio: 'pipe'
    });
    return {
      archivePath: zipPath,
      archiveSize: fs.statSync(zipPath).size,
      extension: '.zip'
    };
  } catch (_) {
    // 系统未安装 zip 时继续尝试 python3 内置 zipfile
  }

  // 方式 2：使用 Linux/宝塔自带 python3 内置 zipfile 模块打包 .zip
  try {
    const pyScript = [
      'import os, sys, zipfile',
      'src, dst = sys.argv[1], sys.argv[2]',
      'with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zf:',
      '    for root, _, files in os.walk(src):',
      '        for name in sorted(files):',
      '            full = os.path.join(root, name)',
      '            zf.write(full, os.path.relpath(full, src))'
    ].join('\n');
    execFileSync('python3', ['-c', pyScript, sourceDir, zipPath], {
      stdio: 'pipe'
    });
    return {
      archivePath: zipPath,
      archiveSize: fs.statSync(zipPath).size,
      extension: '.zip'
    };
  } catch (_) {
    // 清理可能残留的空文件后降级使用 tar.gz
    try {
      if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    } catch (__) {}
  }

  // 方式 3：兜底使用 tar.gz
  const tarGzPath = `${basePathWithoutExt}.tar.gz`;
  execFileSync('tar', ['-czf', tarGzPath, '-C', sourceDir, '.'], {
    stdio: 'pipe'
  });
  return {
    archivePath: tarGzPath,
    archiveSize: fs.statSync(tarGzPath).size,
    extension: '.tar.gz'
  };
}

/**
 * 功能：按保留天数清理旧的每日数据库备份压缩包
 * @param {string} dbDir 每日备份目录
 * @param {number} retentionDays 保留天数
 * @returns {number} 已删除旧文件数量
 */
function pruneDailyArchives(dbDir, retentionDays) {
  if (!fs.existsSync(dbDir)) {
    return 0;
  }

  const cutoffTime = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const files = fs.readdirSync(dbDir).filter(isBackupArchiveFile);
  let deleted = 0;

  for (const name of files) {
    const fullPath = path.join(dbDir, name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs < cutoffTime) {
        fs.unlinkSync(fullPath);
        deleted += 1;
      }
    } catch (error) {
      console.warn(`[backup] 清理过期每日备份失败 (${name}): ${error.message}`);
    }
  }

  return deleted;
}

/**
 * 功能：按最大份数清理旧的月度数据库归档
 * @param {string} monthlyDir 月度归档目录
 * @param {number} maxCount 最多保留份数
 * @returns {number} 已删除旧文件数量
 */
function pruneMonthlyArchives(monthlyDir, maxCount) {
  if (!fs.existsSync(monthlyDir)) {
    return 0;
  }

  const files = fs.readdirSync(monthlyDir)
    .filter(isBackupArchiveFile)
    .sort()
    .reverse();

  let deleted = 0;
  for (const name of files.slice(maxCount)) {
    try {
      fs.unlinkSync(path.join(monthlyDir, name));
      deleted += 1;
    } catch (error) {
      console.warn(`[backup] 清理过期月度备份失败 (${name}): ${error.message}`);
    }
  }

  return deleted;
}

/**
 * 功能：同步云存储图片/合同/附件文件到本地目录（增量下载）
 * @param {WechatCloudClient} client 微信云开发客户端
 * @param {string[]} fileIds 提取到的 cloud:// 文件 ID 列表
 * @param {string} storageDir 本地云存储镜像目录
 * @param {Object} storageConfig 存储同步配置
 * @returns {Promise<{totalFound: number, downloaded: number, downloadedBytes: number, skipped: number, failed: number, warnings: string[]}>}
 */
async function syncStorageFiles(client, fileIds, storageDir, storageConfig) {
  fs.mkdirSync(storageDir, { recursive: true });

  const summary = {
    enabled: true,
    skippedByDisk: false,
    totalFound: fileIds.length,
    downloaded: 0,
    downloadedBytes: 0,
    skipped: 0,
    failed: 0,
    warnings: []
  };

  const indexMap = {};
  const missingItems = [];

  for (const fileId of fileIds) {
    const parsed = parseCloudFileId(fileId);
    if (!parsed) {
      continue;
    }

    const localPath = path.join(storageDir, ...parsed.relativePath.split('/'));
    indexMap[fileId] = parsed.relativePath;

    if (fs.existsSync(localPath)) {
      try {
        const stat = fs.statSync(localPath);
        if (stat.isFile() && stat.size > 0) {
          summary.skipped += 1;
          continue;
        }
      } catch (_) {
        // 无法读取 stat 时重新下载
      }
    }

    missingItems.push({
      fileId,
      relativePath: parsed.relativePath,
      localPath
    });
  }

  if (missingItems.length > 0) {
    console.log(
      `[backup] 云存储文件扫描完成：共 ${fileIds.length} 个，已存在 ${summary.skipped} 个，需新增下载 ${missingItems.length} 个`
    );

    const downloadInfos = await client.batchGetDownloadUrls(
      missingItems.map((item) => item.fileId)
    );
    const infoMap = new Map(downloadInfos.map((item) => [item.fileid, item]));

    await runWithConcurrency(missingItems, storageConfig.concurrency, async (item) => {
      const info = infoMap.get(item.fileId);
      if (!info || Number(info.status) !== 0 || !info.download_url) {
        summary.failed += 1;
        const reason = info ? (info.errmsg || `status=${info.status}`) : '未返回下载链接';
        summary.warnings.push(`云存储文件获取链接失败: ${item.relativePath} (${reason})`);
        return;
      }

      try {
        const bytes = await downloadFileToPath(
          info.download_url,
          item.localPath,
          storageConfig.downloadTimeoutMs
        );
        summary.downloaded += 1;
        summary.downloadedBytes += bytes;
      } catch (error) {
        summary.failed += 1;
        summary.warnings.push(`云存储文件下载失败: ${item.relativePath} (${error.message})`);
      }
    });
  } else {
    console.log(`[backup] 云存储文件扫描完成：共 ${fileIds.length} 个，全部已在本地，无需新增下载`);
  }

  // 写入索引映射表，便于核对与灾备恢复
  const indexPath = path.join(storageDir, '_storage_index.json');
  fs.writeFileSync(
    indexPath,
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        totalFiles: Object.keys(indexMap).length,
        files: indexMap
      },
      null,
      2
    ),
    'utf8'
  );

  return summary;
}

/**
 * 功能：执行完整备份主流程
 * @returns {Promise<void>}
 */
async function runBackup() {
  const startTimeMs = Date.now();
  const timeInfo = getBeijingTimeInfo();
  const isTestMailMode = process.argv.includes('--test-mail');

  if (isTestMailMode) {
    const mailOnlyConfig = loadConfig({ requireWechat: false, requireMail: true });
    await sendTestMail(mailOnlyConfig.mail);
    return;
  }

  const config = loadConfig({ requireWechat: true, requireMail: false });
  const rootDir = config.backup.rootDir;
  const dbDir = path.join(rootDir, 'db');
  const monthlyDir = path.join(rootDir, 'db-monthly');
  const storageDir = path.join(rootDir, 'storage');
  const tmpWorkDir = path.join(rootDir, '.tmp', `${timeInfo.dateStr}_${process.pid}`);

  const report = {
    status: BACKUP_STATUS.SUCCESS,
    cloudEnv: config.wechat.cloudEnv,
    dateStr: timeInfo.dateStr,
    startedAt: timeInfo.dateTimeStr,
    durationSec: 0,
    archivePath: '',
    archiveSize: 0,
    totalCollectionCount: 0,
    successCollectionCount: 0,
    totalRecordCount: 0,
    collections: [],
    storage: {
      enabled: config.storage.enabled,
      skippedByDisk: false,
      totalFound: 0,
      downloaded: 0,
      downloadedBytes: 0,
      skipped: 0,
      failed: 0
    },
    disk: {},
    warnings: [],
    errors: []
  };

  let lockPath = '';

  try {
    console.log(`[backup] ====== 开始执行小程序生产数据备份 (${timeInfo.dateTimeStr}) ======`);
    lockPath = acquireLock(rootDir);
    fs.mkdirSync(tmpWorkDir, { recursive: true });
    fs.mkdirSync(dbDir, { recursive: true });

    report.disk = getDiskSpaceInfo(rootDir);
    if (
      report.disk.freeGb !== undefined &&
      report.disk.freeGb < config.backup.minFreeDiskGb
    ) {
      report.warnings.push(
        `服务器可用磁盘仅剩 ${report.disk.freeGb} GB（低于阈值 ${config.backup.minFreeDiskGb} GB），本次将跳过图片同步，请尽快清理空间！`
      );
      report.storage.skippedByDisk = true;
    }

    const client = new WechatCloudClient(config.wechat);

    // 1. 确定要备份的集合列表
    let targetCollections = [];
    if (config.backup.includeCollections.length > 0) {
      targetCollections = config.backup.includeCollections.map((name) => ({
        name,
        count: null
      }));
    } else {
      const allCollections = await client.listAllCollections();
      const excludeSet = new Set(config.backup.excludeCollections);
      targetCollections = allCollections.filter((item) => !excludeSet.has(item.name));
    }

    report.totalCollectionCount = targetCollections.length;
    console.log(
      `[backup] 共待备份 ${targetCollections.length} 个集合: ${targetCollections.map((c) => c.name).join(', ')}`
    );

    if (targetCollections.length === 0) {
      throw new Error('未找到任何待备份的数据库集合，请检查云环境 ID 或集合过滤配置');
    }

    // 2. 逐个导出数据库集合并下载到本地临时目录
    const exportedJsonlFiles = [];
    const exportedCloudTempPaths = [];

    for (const col of targetCollections) {
      const localJsonlPath = path.join(tmpWorkDir, `${col.name}.json`);
      const cloudTempPath = `${WECHAT_API_CONSTANTS.TEMP_CLOUD_DIR}/${col.name}.json`;

      try {
        if (col.count === 0) {
          fs.writeFileSync(localJsonlPath, '', 'utf8');
          report.successCollectionCount += 1;
          report.collections.push({
            name: col.name,
            recordCount: 0,
            fileSize: 0,
            ok: true
          });
          console.log(`[backup] [空集合跳过导出] ${col.name} (0 条)`);
          continue;
        }

        console.log(`[backup] 正在导出集合: ${col.name} ...`);
        const exportRes = await client.exportCollection(col.name, cloudTempPath);
        exportedCloudTempPaths.push(cloudTempPath);

        let fileSize = 0;
        if (exportRes.fileUrl) {
          fileSize = await downloadFileToPath(
            exportRes.fileUrl,
            localJsonlPath,
            config.storage.downloadTimeoutMs
          );
        } else {
          fs.writeFileSync(localJsonlPath, '', 'utf8');
        }

        exportedJsonlFiles.push(localJsonlPath);
        report.successCollectionCount += 1;
        report.totalRecordCount += exportRes.recordSuccess;
        report.collections.push({
          name: col.name,
          recordCount: exportRes.recordSuccess,
          fileSize,
          ok: true
        });
        console.log(
          `[backup] 集合导出完成: ${col.name}（${exportRes.recordSuccess} 条，${formatBytes(fileSize)}）`
        );
      } catch (error) {
        report.errors.push(`集合 ${col.name} 备份失败: ${error.message}`);
        report.collections.push({
          name: col.name,
          recordCount: 0,
          fileSize: 0,
          ok: false,
          error: error.message
        });
        console.error(`[backup] 集合 ${col.name} 备份失败:`, error.message);
      }
    }

    // 3. 写入备份清单并打包压缩每日归档
    const manifestPath = path.join(tmpWorkDir, 'manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          cloudEnv: config.wechat.cloudEnv,
          date: timeInfo.dateStr,
          createdAt: timeInfo.dateTimeStr,
          totalCollections: report.totalCollectionCount,
          successCollections: report.successCollectionCount,
          totalRecords: report.totalRecordCount,
          collections: report.collections
        },
        null,
        2
      ),
      'utf8'
    );

    const archiveResult = createBackupArchive(tmpWorkDir, path.join(dbDir, `db_${timeInfo.dateStr}`));
    report.archivePath = archiveResult.archivePath;
    report.archiveSize = archiveResult.archiveSize;
    console.log(
      `[backup] 数据库压缩归档完成: ${archiveResult.archivePath} (${formatBytes(archiveResult.archiveSize)})`
    );

    // 每月 1 号额外保存一份月度归档
    if (config.backup.keepMonthlySnapshots && timeInfo.dayOfMonth === 1) {
      fs.mkdirSync(monthlyDir, { recursive: true });
      const monthlyArchivePath = path.join(
        monthlyDir,
        `db_${timeInfo.monthStr}${archiveResult.extension}`
      );
      fs.copyFileSync(archiveResult.archivePath, monthlyArchivePath);
      console.log(`[backup] 已留存月度归档: ${monthlyArchivePath}`);
    }

    // 4. 扫描全部导出数据提取图片/合同/凭证 fileID 并增量同步到本地
    const { fileIds, bucketPrefix } = await extractCloudFileIds(exportedJsonlFiles);

    if (config.storage.enabled && !report.storage.skippedByDisk) {
      const storageResult = await syncStorageFiles(client, fileIds, storageDir, config.storage);
      report.storage = {
        enabled: true,
        skippedByDisk: false,
        totalFound: storageResult.totalFound,
        downloaded: storageResult.downloaded,
        downloadedBytes: storageResult.downloadedBytes,
        skipped: storageResult.skipped,
        failed: storageResult.failed
      };
      if (storageResult.warnings.length > 0) {
        report.warnings.push(...storageResult.warnings);
      }
    } else {
      report.storage.totalFound = fileIds.length;
    }

    // 5. 尝试清理云端临时导出文件（释放云开发存储空间，失败不影响备份结果）
    if (config.backup.cleanupCloudTempFiles && bucketPrefix && exportedCloudTempPaths.length > 0) {
      try {
        const tempFileIds = exportedCloudTempPaths.map((rel) => `${bucketPrefix}/${rel}`);
        await client.batchDeleteFiles(tempFileIds);
        console.log(`[backup] 已清理云端临时导出文件 ${tempFileIds.length} 个`);
      } catch (cleanupError) {
        console.warn(`[backup] 清理云端临时文件失败（可忽略，下次将覆盖写入）: ${cleanupError.message}`);
      }
    }

    // 6. 按保留策略清理过期历史备份
    const prunedDaily = pruneDailyArchives(dbDir, config.backup.retentionDays);
    const prunedMonthly = config.backup.keepMonthlySnapshots
      ? pruneMonthlyArchives(monthlyDir, config.backup.monthlyRetentionCount)
      : 0;
    if (prunedDaily > 0 || prunedMonthly > 0) {
      console.log(`[backup] 已清理过期备份: 每日 ${prunedDaily} 份，月度 ${prunedMonthly} 份`);
    }

    // 刷新最终磁盘剩余空间
    report.disk = getDiskSpaceInfo(rootDir);

    // 汇总最终状态（使用英文枚举判断）
    if (report.errors.length > 0 && report.successCollectionCount === 0) {
      report.status = BACKUP_STATUS.FAILED;
    } else if (report.errors.length > 0 || report.warnings.length > 0) {
      report.status = BACKUP_STATUS.WARNING;
    } else {
      report.status = BACKUP_STATUS.SUCCESS;
    }
  } catch (fatalError) {
    report.status = BACKUP_STATUS.FAILED;
    report.errors.push(fatalError.message || String(fatalError));
    console.error('[backup] 备份任务发生致命错误:', fatalError);
  } finally {
    report.durationSec = Number(((Date.now() - startTimeMs) / 1000).toFixed(1));

    // 清理临时目录与锁文件
    try {
      if (fs.existsSync(tmpWorkDir)) {
        fs.rmSync(tmpWorkDir, { recursive: true, force: true });
      }
    } catch (rmError) {
      console.warn(`[backup] 清理临时目录失败: ${rmError.message}`);
    }
    releaseLock(lockPath);

    // 发送邮件报告或告警
    try {
      await sendBackupReport(config.mail, report);
    } catch (mailError) {
      console.error(`[backup] 发送备份报告邮件失败: ${mailError.message}`);
      report.status = BACKUP_STATUS.FAILED;
    }

    const finalLabel = BACKUP_STATUS_LABEL[report.status] || report.status;
    console.log(
      `[backup] ====== 备份流程结束：${finalLabel}，总耗时 ${report.durationSec} 秒 ======`
    );

    if (report.status === BACKUP_STATUS.FAILED) {
      process.exitCode = 1;
    }
  }
}

runBackup().catch((error) => {
  console.error('[backup] 未捕获异常:', error);
  process.exitCode = 1;
});
