/**
 * 功能：备份脚本配置加载与常量定义模块
 * 说明：统一从 .env 文件及环境变量读取配置，禁止硬编码密钥与环境 ID
 */
'use strict';

const fs = require('fs');
const path = require('path');

/** 备份执行状态枚举（严禁使用中文作为判断条件） */
const BACKUP_STATUS = Object.freeze({
  SUCCESS: 'success',
  WARNING: 'warning',
  FAILED: 'failed'
});

/** 备份状态中文展示标签映射 */
const BACKUP_STATUS_LABEL = Object.freeze({
  [BACKUP_STATUS.SUCCESS]: '备份成功',
  [BACKUP_STATUS.WARNING]: '备份完成（含告警）',
  [BACKUP_STATUS.FAILED]: '备份失败'
});

/** 微信云开发数据库导出任务状态枚举 */
const MIGRATE_JOB_STATUS = Object.freeze({
  SUCCESS: 'success',
  FAIL: 'fail',
  PROCESSING: 'processing',
  WAITING: 'waiting'
});

/** 业务记录软删除与云存储已清理状态枚举 */
const RECORD_CLEANUP_CONSTANTS = Object.freeze({
  SOFT_DELETED_STATUS: 'deleted',
  STORAGE_CLEANED_STATUS: 'completed',
  SKIP_STORAGE_SCAN_COLLECTIONS: Object.freeze(['operation_logs'])
});

/** 微信云开发接口常量 */
const WECHAT_API_CONSTANTS = Object.freeze({
  BASE_URL: 'https://api.weixin.qq.com',
  EXPORT_FILE_TYPE_JSON: 1,
  BATCH_DOWNLOAD_LIMIT: 50,
  BATCH_DELETE_LIMIT: 50,
  COLLECTION_PAGE_LIMIT: 100,
  POLL_INTERVAL_MS: 2000,
  POLL_MAX_ATTEMPTS: 150,
  TEMP_CLOUD_DIR: 'backups_tmp/latest'
});

/**
 * 功能：解析 .env 文件并合并到 process.env（不覆盖已存在的系统环境变量）
 * @param {string} envFilePath .env 文件路径
 * @returns {void}
 */
function loadDotEnv(envFilePath) {
  if (!fs.existsSync(envFilePath)) {
    return;
  }

  const content = fs.readFileSync(envFilePath, 'utf8');
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/**
 * 功能：解析布尔型环境变量
 * @param {string|undefined} value 环境变量值
 * @param {boolean} defaultValue 默认值
 * @returns {boolean} 解析结果
 */
function parseBoolean(value, defaultValue) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

/**
 * 功能：解析正整数环境变量
 * @param {string|undefined} value 环境变量值
 * @param {number} defaultValue 默认值
 * @returns {number} 解析结果
 */
function parsePositiveInt(value, defaultValue) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : defaultValue;
}

/**
 * 功能：解析逗号分隔的字符串列表
 * @param {string|undefined} value 环境变量值
 * @returns {string[]} 去空后的字符串数组
 */
function parseList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 功能：加载并校验完整运行配置
 * @param {Object} options 加载选项
 * @param {boolean} options.requireWechat 是否强制要求微信小程序配置
 * @param {boolean} options.requireMail 是否强制要求邮件配置
 * @returns {Object} 结构化配置对象
 * @throws {Error} 必填配置缺失时抛出异常
 */
function loadConfig(options = {}) {
  const { requireWechat = true, requireMail = false } = options;
  const envPath = process.env.BACKUP_ENV_FILE || path.join(__dirname, '.env');
  loadDotEnv(envPath);

  const config = {
    envPath,
    wechat: {
      appId: String(process.env.WX_APPID || '').trim(),
      appSecret: String(process.env.WX_APPSECRET || '').trim(),
      cloudEnv: String(process.env.WX_CLOUD_ENV || '').trim()
    },
    backup: {
      rootDir: path.resolve(process.env.BACKUP_ROOT_DIR || '/www/backup/yihui-cloud'),
      retentionDays: parsePositiveInt(process.env.BACKUP_RETENTION_DAYS, 30),
      keepMonthlySnapshots: parseBoolean(process.env.KEEP_MONTHLY_SNAPSHOTS, true),
      monthlyRetentionCount: parsePositiveInt(process.env.MONTHLY_RETENTION_COUNT, 12),
      minFreeDiskGb: Number(process.env.MIN_FREE_DISK_GB || 5),
      includeCollections: parseList(process.env.INCLUDE_COLLECTIONS),
      excludeCollections: parseList(
        process.env.EXCLUDE_COLLECTIONS !== undefined
          ? process.env.EXCLUDE_COLLECTIONS
          : 'auth_sessions,password_reset_codes'
      ),
      cleanupCloudTempFiles: parseBoolean(process.env.CLEANUP_CLOUD_TEMP_FILES, true)
    },
    storage: {
      enabled: parseBoolean(process.env.SYNC_STORAGE_FILES, true),
      concurrency: parsePositiveInt(process.env.STORAGE_DOWNLOAD_CONCURRENCY, 4),
      downloadTimeoutMs: parsePositiveInt(process.env.DOWNLOAD_TIMEOUT_MS, 60000)
    },
    mail: {
      host: String(process.env.SMTP_HOST || '').trim(),
      port: parsePositiveInt(process.env.SMTP_PORT, 465),
      user: String(process.env.SMTP_USER || '').trim(),
      pass: String(process.env.SMTP_PASS || '').trim(),
      from: String(process.env.SMTP_FROM || process.env.SMTP_USER || '').trim(),
      timeoutMs: parsePositiveInt(process.env.SMTP_TIMEOUT_MS, 15000),
      alertTo: parseList(process.env.ALERT_EMAIL_TO),
      notifyOnSuccess: parseBoolean(process.env.NOTIFY_ON_SUCCESS, true)
    }
  };

  if (requireWechat) {
    const missing = [];
    if (!config.wechat.appId) missing.push('WX_APPID');
    if (!config.wechat.appSecret) missing.push('WX_APPSECRET');
    if (!config.wechat.cloudEnv) missing.push('WX_CLOUD_ENV');
    if (missing.length > 0) {
      throw new Error(`微信云开发配置缺失，请在 .env 中填写: ${missing.join(', ')}`);
    }
  }

  if (requireMail) {
    const missing = [];
    if (!config.mail.host) missing.push('SMTP_HOST');
    if (!config.mail.user) missing.push('SMTP_USER');
    if (!config.mail.pass) missing.push('SMTP_PASS');
    if (config.mail.alertTo.length === 0) missing.push('ALERT_EMAIL_TO');
    if (missing.length > 0) {
      throw new Error(`SMTP 邮箱配置缺失，请在 .env 中填写: ${missing.join(', ')}`);
    }
  }

  return config;
}

module.exports = {
  BACKUP_STATUS,
  BACKUP_STATUS_LABEL,
  MIGRATE_JOB_STATUS,
  RECORD_CLEANUP_CONSTANTS,
  WECHAT_API_CONSTANTS,
  loadConfig
};
