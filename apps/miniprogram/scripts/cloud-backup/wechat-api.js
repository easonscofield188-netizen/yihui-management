/**
 * 功能：微信云开发服务端 HTTP API 封装模块
 * 说明：使用微信官方 stable_token 与 TCB 服务端接口，不依赖第三方 SDK，不顶掉线上已有 token
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { MIGRATE_JOB_STATUS, WECHAT_API_CONSTANTS } = require('./config');

/**
 * 功能：延时等待
 * @param {number} ms 毫秒数
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 功能：带超时的 JSON POST 请求
 * @param {string} url 请求地址
 * @param {Object} payload 请求体
 * @param {number} timeoutMs 超时毫秒数
 * @returns {Promise<Object>} 解析后的 JSON 响应
 * @throws {Error} 网络异常或非 JSON 响应时抛出
 */
async function postJson(url, payload, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload || {}),
      signal: controller.signal
    });

    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (parseError) {
      throw new Error(`微信接口返回非 JSON 内容 (HTTP ${response.status}): ${text.slice(0, 200)}`);
    }

    if (!response.ok) {
      throw new Error(`微信接口请求失败 (HTTP ${response.status}): ${JSON.stringify(data)}`);
    }

    return data;
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new Error(`微信接口请求超时 (${timeoutMs}ms): ${url.split('?')[0]}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 功能：校验微信接口返回的 errcode
 * @param {Object} data 微信接口响应体
 * @param {string} apiName 接口名称
 * @returns {Object} 原始响应体
 * @throws {Error} errcode 非 0 时抛出含友好提示的异常
 */
function assertWechatSuccess(data, apiName) {
  if (!data || (data.errcode !== undefined && Number(data.errcode) !== 0)) {
    const code = data ? data.errcode : 'UNKNOWN';
    const msg = data ? data.errmsg : '无响应内容';
    let extraTip = '';
    if (Number(code) === 40164) {
      extraTip = '（请确认已将本轻量服务器公网 IP 加入微信小程序后台的「IP 白名单」）';
    } else if (Number(code) === 40001 || Number(code) === 40125) {
      extraTip = '（请检查 .env 中的 WX_APPID 和 WX_APPSECRET 是否正确）';
    }
    throw new Error(`微信接口 ${apiName} 调用失败 [${code}]: ${msg}${extraTip}`);
  }
  return data;
}

/**
 * 功能：微信云开发服务端 API 客户端
 */
class WechatCloudClient {
  /**
   * @param {Object} wechatConfig 微信配置 { appId, appSecret, cloudEnv }
   */
  constructor(wechatConfig) {
    this.appId = wechatConfig.appId;
    this.appSecret = wechatConfig.appSecret;
    this.cloudEnv = wechatConfig.cloudEnv;
    this.cachedToken = '';
    this.tokenExpireAt = 0;
  }

  /**
   * 功能：获取微信稳定版 access_token（force_refresh=false，避免顶掉线上其他服务的 token）
   * @returns {Promise<string>} 有效的 access_token
   * @throws {Error} 获取失败时抛出异常
   */
  async getAccessToken() {
    const now = Date.now();
    if (this.cachedToken && now < this.tokenExpireAt) {
      return this.cachedToken;
    }

    const url = `${WECHAT_API_CONSTANTS.BASE_URL}/cgi-bin/stable_token`;
    const data = await postJson(url, {
      grant_type: 'client_credential',
      appid: this.appId,
      secret: this.appSecret,
      force_refresh: false
    });

    assertWechatSuccess(data, 'cgi-bin/stable_token');

    if (!data.access_token) {
      throw new Error('微信接口 cgi-bin/stable_token 未返回 access_token');
    }

    const expiresInSec = Number(data.expires_in || 7200);
    this.cachedToken = data.access_token;
    // 提前 5 分钟过期刷新，留足缓冲时间
    this.tokenExpireAt = now + Math.max(60, expiresInSec - 300) * 1000;
    return this.cachedToken;
  }

  /**
   * 功能：调用微信 TCB 服务端接口
   * @param {string} apiPath 接口路径（例如 tcb/databasecollectionget）
   * @param {Object} payload 请求体
   * @returns {Promise<Object>} 响应结果
   * @throws {Error} 调用失败时抛出异常
   */
  async callTcbApi(apiPath, payload) {
    const token = await this.getAccessToken();
    const url = `${WECHAT_API_CONSTANTS.BASE_URL}/${apiPath}?access_token=${encodeURIComponent(token)}`;
    const data = await postJson(url, payload);
    return assertWechatSuccess(data, apiPath);
  }

  /**
   * 功能：分页获取当前云开发环境下的所有数据库集合信息
   * @returns {Promise<Array<{name: string, count: number, size: number}>>} 集合列表
   * @throws {Error} 接口异常时抛出
   */
  async listAllCollections() {
    const collections = [];
    const limit = WECHAT_API_CONSTANTS.COLLECTION_PAGE_LIMIT;
    let offset = 0;
    let total = Infinity;

    while (offset < total) {
      const res = await this.callTcbApi('tcb/databasecollectionget', {
        env: this.cloudEnv,
        limit,
        offset
      });

      const batch = Array.isArray(res.collections) ? res.collections : [];
      for (const item of batch) {
        if (item && item.name) {
          collections.push({
            name: String(item.name),
            count: Number(item.count || 0),
            size: Number(item.size || 0)
          });
        }
      }

      const pagerTotal = res.pager && Number.isFinite(Number(res.pager.Total))
        ? Number(res.pager.Total)
        : null;
      if (pagerTotal !== null) {
        total = pagerTotal;
      }

      if (batch.length < limit) {
        break;
      }
      offset += batch.length;
    }

    return collections;
  }

  /**
   * 功能：发起单个集合的官方 JSON 导出任务并轮询等待完成
   * @param {string} collectionName 集合名称
   * @param {string} cloudFilePath 导出到云存储的临时相对路径
   * @returns {Promise<{jobId: number, recordSuccess: number, recordFail: number, fileUrl: string}>} 导出任务结果
   * @throws {Error} 导出失败或超时时抛出
   */
  async exportCollection(collectionName, cloudFilePath) {
    const safeName = collectionName.replace(/["\\]/g, '');
    const startRes = await this.callTcbApi('tcb/databasemigrateexport', {
      env: this.cloudEnv,
      file_path: cloudFilePath,
      file_type: WECHAT_API_CONSTANTS.EXPORT_FILE_TYPE_JSON,
      query: `db.collection("${safeName}").get()`
    });

    const jobId = Number(startRes.job_id);
    if (!Number.isFinite(jobId) || jobId <= 0) {
      throw new Error(`集合 ${collectionName} 未返回有效 job_id: ${JSON.stringify(startRes)}`);
    }

    for (let attempt = 1; attempt <= WECHAT_API_CONSTANTS.POLL_MAX_ATTEMPTS; attempt += 1) {
      const infoRes = await this.callTcbApi('tcb/databasemigratequeryinfo', {
        env: this.cloudEnv,
        job_id: jobId
      });

      const status = String(infoRes.status || '').toLowerCase();
      if (status === MIGRATE_JOB_STATUS.SUCCESS) {
        return {
          jobId,
          recordSuccess: Number(infoRes.record_success || 0),
          recordFail: Number(infoRes.record_fail || 0),
          fileUrl: String(infoRes.file_url || '')
        };
      }

      if (status === MIGRATE_JOB_STATUS.FAIL) {
        throw new Error(
          `集合 ${collectionName} 导出任务失败 (job_id=${jobId}): ${infoRes.err_msg || '未知错误'}`
        );
      }

      await sleep(WECHAT_API_CONSTANTS.POLL_INTERVAL_MS);
    }

    throw new Error(`集合 ${collectionName} 导出任务轮询超时 (job_id=${jobId})`);
  }

  /**
   * 功能：批量换取云存储 fileID 的临时下载链接
   * @param {string[]} fileIds cloud:// 文件 ID 列表
   * @param {number} maxAgeSec 下载链接有效期（秒）
   * @returns {Promise<Array<{fileid: string, download_url: string, status: number, errmsg: string}>>} 下载链接结果
   * @throws {Error} 接口调用异常时抛出
   */
  async batchGetDownloadUrls(fileIds, maxAgeSec = 7200) {
    const results = [];
    const batchSize = WECHAT_API_CONSTANTS.BATCH_DOWNLOAD_LIMIT;

    for (let index = 0; index < fileIds.length; index += batchSize) {
      const slice = fileIds.slice(index, index + batchSize);
      const res = await this.callTcbApi('tcb/batchdownloadfile', {
        env: this.cloudEnv,
        file_list: slice.map((fileid) => ({
          fileid,
          max_age: maxAgeSec
        }))
      });

      if (Array.isArray(res.file_list)) {
        results.push(...res.file_list);
      }
    }

    return results;
  }

  /**
   * 功能：批量删除云存储文件（用于清理临时导出文件）
   * @param {string[]} fileIds cloud:// 文件 ID 列表
   * @returns {Promise<void>}
   */
  async batchDeleteFiles(fileIds) {
    if (!Array.isArray(fileIds) || fileIds.length === 0) {
      return;
    }

    const batchSize = WECHAT_API_CONSTANTS.BATCH_DELETE_LIMIT;
    for (let index = 0; index < fileIds.length; index += batchSize) {
      const slice = fileIds.slice(index, index + batchSize);
      await this.callTcbApi('tcb/batchdeletefile', {
        env: this.cloudEnv,
        fileid_list: slice
      });
    }
  }
}

/**
 * 功能：流式下载远端文件到本地（先写 .part 临时文件再原子重命名，防止断网产生残缺文件）
 * @param {string} url 下载地址
 * @param {string} targetPath 本地保存完整路径
 * @param {number} timeoutMs 超时毫秒数
 * @returns {Promise<number>} 实际写入字节数
 * @throws {Error} 下载或落盘失败时抛出
 */
async function downloadFileToPath(url, targetPath, timeoutMs = 60000) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.part`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    if (!response.body) {
      fs.writeFileSync(tempPath, Buffer.alloc(0));
    } else {
      const nodeStream = Readable.fromWeb(response.body);
      const writeStream = fs.createWriteStream(tempPath);
      await pipeline(nodeStream, writeStream);
    }

    fs.renameSync(tempPath, targetPath);
    const stats = fs.statSync(targetPath);
    return stats.size;
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch (_) {
      // 忽略清理临时文件错误
    }

    if (error.name === 'AbortError') {
      throw new Error(`下载超时 (${timeoutMs}ms)`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  WechatCloudClient,
  downloadFileToPath
};
