/**
 * 功能：备份结果与告警邮件发送模块
 * 说明：复用项目现有 SMTP 环境变量命名（SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/SMTP_FROM）
 */
'use strict';

const nodemailer = require('nodemailer');
const { BACKUP_STATUS, BACKUP_STATUS_LABEL } = require('./config');

/**
 * 功能：HTML 特殊字符转义，避免日志内容破坏邮件排版
 * @param {*} value 原始文本
 * @returns {string} 转义后的安全字符串
 */
function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 功能：格式化字节大小为可读字符串
 * @param {number} bytes 字节数
 * @returns {string} 可读大小（如 12.34 MB）
 */
function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = num;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(unitIndex === 0 ? 0 : 2)} ${units[unitIndex]}`;
}

/**
 * 功能：校验邮件配置是否完整可用
 * @param {Object} mailConfig 邮件配置对象
 * @returns {boolean} 是否具备发信能力
 */
function isMailConfigured(mailConfig) {
  return Boolean(
    mailConfig &&
    mailConfig.host &&
    mailConfig.port &&
    mailConfig.user &&
    mailConfig.pass &&
    Array.isArray(mailConfig.alertTo) &&
    mailConfig.alertTo.length > 0
  );
}

/**
 * 功能：创建 SMTP 传输客户端
 * @param {Object} mailConfig 邮件配置对象
 * @returns {Object} nodemailer transporter 实例
 */
function createTransporter(mailConfig) {
  return nodemailer.createTransport({
    host: mailConfig.host,
    port: mailConfig.port,
    secure: Number(mailConfig.port) === 465,
    connectionTimeout: mailConfig.timeoutMs,
    greetingTimeout: mailConfig.timeoutMs,
    socketTimeout: mailConfig.timeoutMs,
    auth: {
      user: mailConfig.user,
      pass: mailConfig.pass
    }
  });
}

/**
 * 功能：获取状态对应的展示色值
 * @param {string} status 备份状态枚举
 * @returns {{bg: string, color: string}} 样式配色
 */
function getStatusStyle(status) {
  if (status === BACKUP_STATUS.SUCCESS) {
    return { bg: '#ecfdf5', color: '#047857' };
  }
  if (status === BACKUP_STATUS.WARNING) {
    return { bg: '#fffbeb', color: '#b45309' };
  }
  return { bg: '#fef2f2', color: '#b91c1c' };
}

/**
 * 功能：构造备份结果 HTML 邮件正文
 * @param {Object} report 备份报告对象
 * @returns {string} HTML 字符串
 */
function buildReportHtml(report) {
  const statusLabel = BACKUP_STATUS_LABEL[report.status] || report.status;
  const style = getStatusStyle(report.status);
  const collectionRows = (report.collections || []).map((item) => `
    <tr>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(item.name)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:right;">${escapeHtml(item.recordCount)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:right;">${escapeHtml(formatBytes(item.fileSize))}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;color:${item.ok ? '#047857' : '#b91c1c'};">${item.ok ? '成功' : escapeHtml(item.error || '失败')}</td>
    </tr>
  `).join('');

  const warningListHtml = (report.warnings || []).length > 0
    ? `
      <div style="margin-top:18px;padding:12px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;">
        <div style="font-weight:700;color:#92400e;margin-bottom:6px;">告警明细（${report.warnings.length} 条）</div>
        <ul style="margin:0;padding-left:18px;color:#78350f;font-size:13px;line-height:1.6;">
          ${report.warnings.slice(0, 30).map((item) => `<li>${escapeHtml(item)}</li>`).join('')}
        </ul>
      </div>
    `
    : '';

  const errorListHtml = (report.errors || []).length > 0
    ? `
      <div style="margin-top:18px;padding:12px 14px;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;">
        <div style="font-weight:700;color:#991b1b;margin-bottom:6px;">错误明细（${report.errors.length} 条）</div>
        <ul style="margin:0;padding-left:18px;color:#7f1d1d;font-size:13px;line-height:1.6;">
          ${report.errors.slice(0, 30).map((item) => `<li>${escapeHtml(item)}</li>`).join('')}
        </ul>
      </div>
    `
    : '';

  const storage = report.storage || {};
  const disk = report.disk || {};

  return `
    <div style="margin:0;padding:24px;background:#f3f4f6;font-family:Arial,'Microsoft YaHei',sans-serif;color:#1f2937;">
      <div style="max-width:680px;margin:0 auto;background:#ffffff;border-radius:10px;padding:24px;border:1px solid #e5e7eb;">
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #e5e7eb;padding-bottom:14px;">
          <div>
            <h2 style="margin:0;font-size:20px;color:#111827;">亿辉小程序生产数据备份报告</h2>
            <div style="margin-top:4px;font-size:13px;color:#6b7280;">云环境：${escapeHtml(report.cloudEnv || '-')} ｜ 日期：${escapeHtml(report.dateStr || '-')}</div>
          </div>
          <span style="display:inline-block;padding:6px 12px;border-radius:999px;font-size:13px;font-weight:700;background:${style.bg};color:${style.color};">
            ${escapeHtml(statusLabel)}
          </span>
        </div>

        <table style="width:100%;border-collapse:collapse;margin-top:16px;font-size:14px;">
          <tr>
            <td style="padding:6px 0;color:#6b7280;width:140px;">开始时间</td>
            <td style="padding:6px 0;">${escapeHtml(report.startedAt || '-')}</td>
          </tr>
          <tr>
            <td style="padding:6px 0;color:#6b7280;">总耗时</td>
            <td style="padding:6px 0;">${escapeHtml(report.durationSec || 0)} 秒</td>
          </tr>
          <tr>
            <td style="padding:6px 0;color:#6b7280;">数据库归档文件</td>
            <td style="padding:6px 0;word-break:break-all;">${escapeHtml(report.archivePath || '-')}（${escapeHtml(formatBytes(report.archiveSize || 0))}）</td>
          </tr>
          <tr>
            <td style="padding:6px 0;color:#6b7280;">数据库集合汇总</td>
            <td style="padding:6px 0;">成功 ${escapeHtml(report.successCollectionCount || 0)} / 共 ${escapeHtml(report.totalCollectionCount || 0)} 个集合，总记录 ${escapeHtml(report.totalRecordCount || 0)} 条</td>
          </tr>
          <tr>
            <td style="padding:6px 0;color:#6b7280;">图片/附件增量同步</td>
            <td style="padding:6px 0;">${
              storage.skippedByDisk
                ? '已跳过（服务器剩余空间不足，请及时清理磁盘）'
                : storage.enabled
                  ? `共发现 ${escapeHtml(storage.totalFound || 0)} 个，新增下载 ${escapeHtml(storage.downloaded || 0)} 个（${escapeHtml(formatBytes(storage.downloadedBytes || 0))}），跳过已存在 ${escapeHtml(storage.skipped || 0)} 个，失败 ${escapeHtml(storage.failed || 0)} 个`
                  : '未开启'
            }</td>
          </tr>
          <tr>
            <td style="padding:6px 0;color:#6b7280;">服务器磁盘状态</td>
            <td style="padding:6px 0;">可用 ${escapeHtml(disk.freeGb !== undefined ? `${disk.freeGb} GB` : '未知')} / 总计 ${escapeHtml(disk.totalGb !== undefined ? `${disk.totalGb} GB` : '未知')}</td>
          </tr>
        </table>

        ${warningListHtml}
        ${errorListHtml}

        ${collectionRows ? `
          <h3 style="margin:20px 0 8px;font-size:15px;color:#111827;">集合明细</h3>
          <table style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #e5e7eb;">
            <thead>
              <tr style="background:#f9fafb;color:#4b5563;">
                <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #e5e7eb;">集合名</th>
                <th style="padding:8px 10px;text-align:right;border-bottom:1px solid #e5e7eb;">记录数</th>
                <th style="padding:8px 10px;text-align:right;border-bottom:1px solid #e5e7eb;">文件大小</th>
                <th style="padding:8px 10px;text-align:left;border-bottom:1px solid #e5e7eb;">状态</th>
              </tr>
            </thead>
            <tbody>${collectionRows}</tbody>
          </table>
        ` : ''}

        <p style="margin:18px 0 0;font-size:12px;color:#9ca3af;">本邮件由腾讯云轻量服务器自动备份任务发出，请妥善保管备份文件，勿公开共享敏感业务数据。</p>
      </div>
    </div>
  `;
}

/**
 * 功能：发送备份报告/告警邮件
 * @param {Object} mailConfig 邮件配置对象
 * @param {Object} report 备份报告对象
 * @returns {Promise<boolean>} 是否已触发发送
 * @throws {Error} SMTP 发送异常时抛出
 */
async function sendBackupReport(mailConfig, report) {
  if (!isMailConfigured(mailConfig)) {
    console.warn('[mailer] 未配置完整 SMTP 或 ALERT_EMAIL_TO，已跳过邮件通知');
    return false;
  }

  if (report.status === BACKUP_STATUS.SUCCESS && !mailConfig.notifyOnSuccess) {
    console.log('[mailer] 备份成功且 NOTIFY_ON_SUCCESS=false，无需发送邮件');
    return false;
  }

  const statusLabel = BACKUP_STATUS_LABEL[report.status] || report.status;
  const subject = `[${statusLabel}] 亿辉小程序生产数据备份 - ${report.dateStr}`;
  const transporter = createTransporter(mailConfig);

  await transporter.sendMail({
    from: mailConfig.from,
    to: mailConfig.alertTo.join(', '),
    subject,
    html: buildReportHtml(report)
  });

  console.log(`[mailer] 邮件通知已发送至: ${mailConfig.alertTo.join(', ')}`);
  return true;
}

/**
 * 功能：发送 SMTP 连通性测试邮件
 * @param {Object} mailConfig 邮件配置对象
 * @returns {Promise<void>}
 * @throws {Error} SMTP 发送异常时抛出
 */
async function sendTestMail(mailConfig) {
  const transporter = createTransporter(mailConfig);
  const nowStr = new Date().toLocaleString('zh-CN', { hour12: false });

  await transporter.sendMail({
    from: mailConfig.from,
    to: mailConfig.alertTo.join(', '),
    subject: '[测试邮件] 亿辉小程序自动备份邮件通知测试',
    html: `
      <div style="padding:20px;font-family:Arial,'Microsoft YaHei',sans-serif;color:#1f2937;">
        <h3 style="margin:0 0 12px;color:#047857;">邮箱告警通道测试成功</h3>
        <p style="margin:0 0 8px;">你的腾讯云轻量服务器已成功连通 SMTP 邮件服务，后续小程序每日自动备份的结果与告警将发送到当前邮箱。</p>
        <p style="margin:0;color:#6b7280;font-size:13px;">发送时间：${escapeHtml(nowStr)}</p>
      </div>
    `
  });

  console.log(`[mailer] 测试邮件已成功发送至: ${mailConfig.alertTo.join(', ')}`);
}

module.exports = {
  formatBytes,
  isMailConfigured,
  sendBackupReport,
  sendTestMail
};
