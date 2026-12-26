/**
 * 腾讯云函数: projectService
 * 功能：项目管理（创建、查询等）
 */
'use strict';

const cloud = require("wx-server-sdk");
const nodemailer = require("nodemailer");
const crypto = require('crypto');

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV,
});

const db = cloud.database();
const ADMIN_SUPER_ROLE = 'ADMIN_SUPER';
const ADMIN_COM_ROLE = 'ADMIN_COM';
const ROLE = Object.freeze({ ADMIN_REVIEW: 'ADMIN_REVIEW', VISITOR: 'VISITOR' });
const DATA_SCOPE = Object.freeze({ REAL: 'REAL', DEMO: 'DEMO' });
const SESSION_COLLECTION = 'auth_sessions';
const PROJECT_CHANGE_EVENT_COLLECTION = 'project_change_events';
const NOTIFICATION_COLLECTION = 'notifications';
const SERVICE_RECORDS_COLLECTION = 'project_service_records';
const ORDER_LOCK_COLLECTION = 'order_write_locks';
const ORDER_LOCK_TTL_MS = 120000;
const MINI_PROGRAM_STATES = new Set(['developer', 'trial', 'formal']);
async function getWechatSubscribeTemplateId() {
  try {
    const res = await db.collection('system_configs').where({ key: 'wechat_subscribe_template_id', isActive: true }).limit(1).get();
    if (res.data && res.data[0] && res.data[0].value) {
      return String(res.data[0].value).trim();
    }
  } catch (err) {
    console.error('获取订阅模板配置失败:', err);
  }
  return process.env.WECHAT_SUBSCRIBE_TEMPLATE_ID || 'AzJTLvxbpAoCM3IoQYfp5DsSKM4IjqCAwmsD1F_oXqA';
}
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const READ_ROLES = new Set(['ADMIN_SUPER', 'ADMIN_COM', 'ADMIN', 'PROJECT_MANAGER', 'FINANCE_MANAGER', 'VISITOR', 'ADMIN_REVIEW', 'user']);
const WRITE_ROLES = new Set(['ADMIN_SUPER', 'ADMIN_COM', 'ADMIN', 'PROJECT_MANAGER', 'FINANCE_MANAGER']);
const ADMIN_ROLES = new Set(['ADMIN_SUPER', 'ADMIN_COM', 'ADMIN']);
const REVIEW_FORBIDDEN_ACTIONS = new Set([
  'create', 'createProject', 'update', 'quickRecord', 'addServiceRecord',
  'updateServiceRecord', 'deleteServiceRecord', 'delete', 'deleteBatch',
  'syncFinancials', 'syncHistoryFinancials',
  'previewMergeNormalToLongTerm', 'mergeNormalToLongTerm'
]);

function buildAccessContext(user) {
  const isReview = user && user.role === ROLE.ADMIN_REVIEW;
  const isDemoUser = user && [ROLE.ADMIN_REVIEW, ROLE.VISITOR].includes(user.role);
  if (isReview && user.reviewEnabled === false) {
    return { error: { code: 403, message: '当前账号无权访问该内容' } };
  }
  return {
    userId: user && (user.id || user._id),
    role: user && user.role,
    isReview,
    isDemoUser,
    dataScope: isDemoUser ? DATA_SCOPE.DEMO : DATA_SCOPE.REAL,
    permissions: { view: true, create: !isDemoUser, update: !isDemoUser, delete: !isDemoUser, export: !isDemoUser, downloadSensitiveFile: !isDemoUser }
  };
}
const PROJECT_STATUS = Object.freeze({
  COMPLETED: 'completed',
  CLOSED: 'closed',
  ARCHIVED: 'archived'
});
const PROJECT_STATUS_LABELS = Object.freeze({
  [PROJECT_STATUS.COMPLETED]: '已交付',
  [PROJECT_STATUS.CLOSED]: '已结清',
  [PROJECT_STATUS.ARCHIVED]: '已归档'
});
const YES_NO = Object.freeze({ YES: 'yes', NO: 'no' });
const YES_NO_DICTIONARY = Object.freeze({
  [YES_NO.YES]: { value: YES_NO.YES, label: '是' },
  [YES_NO.NO]: { value: YES_NO.NO, label: '否' }
});
const CREATION_CHANNEL = Object.freeze({
  MINIPROGRAM: 'mini_program',
  ADMIN_WEB: 'admin_web'
});
const CREATION_CHANNEL_DICTIONARY = Object.freeze({
  [CREATION_CHANNEL.MINIPROGRAM]: { value: CREATION_CHANNEL.MINIPROGRAM, label: '微信小程序' },
  [CREATION_CHANNEL.ADMIN_WEB]: { value: CREATION_CHANNEL.ADMIN_WEB, label: '后台管理系统' }
});
const COST_SETTLEMENT_DICTIONARY = Object.freeze({
  true: { value: true, label: '已支付' },
  false: { value: false, label: '待支付' }
});

function getBeijingToday(timestamp = Date.now()) {
  return new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * 分页汇总符合条件的公司运营支出金额（按分累加避免浮点误差）
 * @param {Object} query company_expenses 查询条件
 * @returns {Promise<number>} 汇总金额（元）
 */
async function sumOperatingExpenses(query) {
  const pageSize = 100;
  let skip = 0;
  let totalCents = 0;
  while (true) {
    const result = await db.collection('company_expenses')
      .where(query)
      .orderBy('_id', 'asc')
      .skip(skip)
      .limit(pageSize)
      .get();
    const list = result.data || [];
    totalCents += list.reduce((sum, item) => sum + moneyToCents(item.amount), 0);
    if (list.length < pageSize) break;
    skip += pageSize;
  }
  return centsToMoney(totalCents);
}
const COST_CATEGORY_DICTIONARY = Object.freeze({
  real_plant: { value: 'real_plant', label: '真植物' },
  fake_plant: { value: 'fake_plant', label: '仿真植物' },
  labor: { value: 'labor', label: '人工费' },
  food: { value: 'food', label: '伙食费' },
  meal: { value: 'meal', label: '餐食' },
  logistics: { value: 'logistics', label: '物流运输' },
  material: { value: 'material', label: '材料费' },
  stone: { value: 'stone', label: '石材' },
  paving: { value: 'paving', label: '铺装' },
  other: { value: 'other', label: '其他' }
});
const COST_CATEGORY_VALUE_ALIASES = Object.freeze({
  '真植物': 'real_plant',
  '仿真植物': 'fake_plant',
  '人工': 'labor',
  '人工费': 'labor',
  '伙食': 'food',
  '伙食费': 'food',
  '餐食': 'meal',
  '物流': 'logistics',
  '物流运输': 'logistics',
  '材料': 'material',
  '材料费': 'material',
  '石材': 'stone',
  '铺装': 'paving',
  '其他': 'other',
  '其他成本': 'other'
});
const PROJECT_EVENT_TYPE = Object.freeze({
  CREATED: 'project_created',
  UPDATED: 'project_updated'
});
const PROJECT_EVENT_TYPE_DICTIONARY = Object.freeze({
  [PROJECT_EVENT_TYPE.CREATED]: { value: PROJECT_EVENT_TYPE.CREATED, label: '新建项目' },
  [PROJECT_EVENT_TYPE.UPDATED]: { value: PROJECT_EVENT_TYPE.UPDATED, label: '项目重要信息变更' }
});
const NOTIFICATION_READ_STATUS = Object.freeze({
  UNREAD: 'unread',
  READ: 'read'
});
const NOTIFICATION_DELIVERY_STATUS = Object.freeze({
  PENDING: 'pending',
  SENT: 'sent',
  FAILED: 'failed',
  SKIPPED: 'skipped'
});
const NOTIFICATION_DELIVERY_STATUS_DICTIONARY = Object.freeze({
  [NOTIFICATION_DELIVERY_STATUS.PENDING]: { value: NOTIFICATION_DELIVERY_STATUS.PENDING, label: '待发送' },
  [NOTIFICATION_DELIVERY_STATUS.SENT]: { value: NOTIFICATION_DELIVERY_STATUS.SENT, label: '发送成功' },
  [NOTIFICATION_DELIVERY_STATUS.FAILED]: { value: NOTIFICATION_DELIVERY_STATUS.FAILED, label: '发送失败' },
  [NOTIFICATION_DELIVERY_STATUS.SKIPPED]: { value: NOTIFICATION_DELIVERY_STATUS.SKIPPED, label: '未发送' }
});
const PROJECT_CHANGE_FIELD_DICTIONARY = Object.freeze({
  name: { label: '项目名称', valueType: 'text' },
  client: { label: '客户名称', valueType: 'text' },
  amount: { label: '订单金额', valueType: 'money' },
  receivedAmount: { label: '已收金额', valueType: 'money' },
  startDate: { label: '交付日期', valueType: 'date' },
  staffCount: { label: '人员数量', valueType: 'number' },
  status: { label: '项目状态', valueType: 'project_status' },
  desc: { label: '项目描述', valueType: 'text' }
});

function getProjectEventTypeLabel(value) {
  return PROJECT_EVENT_TYPE_DICTIONARY[value]?.label || value;
}

function auditValuesEqual(left, right, valueType) {
  if (valueType === 'money' || valueType === 'number') {
    return Number(left || 0) === Number(right || 0);
  }
  return String(left ?? '') === String(right ?? '');
}

function normalizeAuditValue(value, valueType) {
  if (valueType === 'money' || valueType === 'number') return Number(value || 0);
  return value == null ? '' : String(value);
}

function getProjectStatusAuditLabel(value) {
  const labels = {
    negotiating: '洽谈中',
    constructing: '施工中',
    completed: '已交付',
    settling: '结算中',
    closed: '已结清',
    archived: '已归档',
    in_cooperation: '合作中',
    terminated: '已终止'
  };
  return labels[value] || value || '未设置';
}

function buildSimpleProjectChanges(beforeProject, afterProject, isCreated = false) {
  return Object.entries(PROJECT_CHANGE_FIELD_DICTIONARY).reduce((changes, [field, meta]) => {
    const oldValue = isCreated ? null : beforeProject?.[field];
    const newValue = afterProject?.[field];
    if (!isCreated && auditValuesEqual(oldValue, newValue, meta.valueType)) return changes;
    if (isCreated && (newValue === undefined || newValue === null || newValue === '')) return changes;
    const normalizedOldValue = normalizeAuditValue(oldValue, meta.valueType);
    const normalizedNewValue = normalizeAuditValue(newValue, meta.valueType);
    changes.push({
      field,
      fieldLabel: meta.label,
      valueType: meta.valueType,
      changeType: isCreated ? 'created' : 'updated',
      oldValue: isCreated ? null : normalizedOldValue,
      newValue: normalizedNewValue,
      oldDisplayValue: meta.valueType === 'project_status'
        ? getProjectStatusAuditLabel(oldValue)
        : normalizedOldValue,
      newDisplayValue: meta.valueType === 'project_status'
        ? getProjectStatusAuditLabel(newValue)
        : normalizedNewValue
    });
    return changes;
  }, []);
}

function flattenProjectCosts(project) {
  const result = [];
  const appendCosts = (costs, scope, scopeLabel) => {
    (Array.isArray(costs) ? costs : []).forEach((cost, index) => {
      const key = String(cost.id || `${scope}-${index}`);
      const category = normalizeCostCategoryCode(cost);
      const supplier = normalizeSupplier(cost.supplier);
      result.push({
        key,
        scope,
        scopeLabel,
        category,
        categoryLabel: getCostCategoryLabel(cost, category),
        supplier,
        amount: Number(cost.amount || 0),
        isSettled: normalizeCostSettled(cost.isSettled)
      });
    });
  };
  appendCosts(project?.costs, 'project', '主项目');
  (Array.isArray(project?.subProjects) ? project.subProjects : []).forEach((subProject, index) => {
    const subProjectId = String(subProject.id || `sub-${index}`);
    appendCosts(subProject.costs, `sub_project:${subProjectId}`, subProject.content || `子项目${index + 1}`);
  });
  return result;
}

function normalizeCostCategoryCode(cost = {}) {
  const rawValue = String(cost.categoryCode || cost.category || 'other').trim();
  return COST_CATEGORY_VALUE_ALIASES[rawValue] || rawValue || 'other';
}

function getCostCategoryLabel(cost = {}, categoryCode = normalizeCostCategoryCode(cost)) {
  const explicitLabel = String(cost.categoryLabel || '').trim();
  if (explicitLabel) {
    const explicitCode = COST_CATEGORY_VALUE_ALIASES[explicitLabel] || explicitLabel;
    return COST_CATEGORY_DICTIONARY[explicitCode]?.label || explicitLabel;
  }
  const dictionaryItem = COST_CATEGORY_DICTIONARY[categoryCode];
  if (dictionaryItem) return dictionaryItem.label;
  const rawCategory = String(cost.category || '').trim();
  return COST_CATEGORY_VALUE_ALIASES[rawCategory] ? rawCategory : (rawCategory || categoryCode);
}

function normalizeCostCategory(cost = {}) {
  const categoryCode = normalizeCostCategoryCode(cost);
  const categoryLabel = getCostCategoryLabel(cost, categoryCode);
  return { categoryCode, categoryLabel };
}

function getCostAuditName(cost) {
  return `${cost.scopeLabel}-${cost.categoryLabel}-${cost.supplier}`;
}

function buildCostProjectChanges(beforeProject, afterProject, isCreated = false) {
  const beforeMap = new Map(flattenProjectCosts(beforeProject).map(item => [item.key, item]));
  const afterMap = new Map(flattenProjectCosts(afterProject).map(item => [item.key, item]));
  const keys = new Set([...beforeMap.keys(), ...afterMap.keys()]);
  const changes = [];

  keys.forEach((key) => {
    const before = beforeMap.get(key);
    const after = afterMap.get(key);
    if (!before && after) {
      changes.push({
        field: `costs.${key}`,
        fieldLabel: `新增成本：${getCostAuditName(after)}`,
        valueType: 'cost_item',
        changeType: 'added',
        oldValue: null,
        newValue: after,
        oldDisplayValue: '无',
        newDisplayValue: `¥${after.amount.toFixed(2)} / ${after.isSettled ? '已支付' : '待支付'}`
      });
      return;
    }
    if (before && !after) {
      changes.push({
        field: `costs.${key}`,
        fieldLabel: `删除成本：${getCostAuditName(before)}`,
        valueType: 'cost_item',
        changeType: 'removed',
        oldValue: before,
        newValue: null,
        oldDisplayValue: `¥${before.amount.toFixed(2)} / ${before.isSettled ? '已支付' : '待支付'}`,
        newDisplayValue: '无'
      });
      return;
    }
    if (!before || !after) return;
    if (before.amount !== after.amount) {
      changes.push({
        field: `costs.${key}.amount`,
        fieldLabel: `${getCostAuditName(after)}金额`,
        valueType: 'money',
        changeType: 'updated',
        oldValue: before.amount,
        newValue: after.amount,
        oldDisplayValue: before.amount,
        newDisplayValue: after.amount
      });
    }
    if (before.isSettled !== after.isSettled) {
      changes.push({
        field: `costs.${key}.isSettled`,
        fieldLabel: `${getCostAuditName(after)}支付状态`,
        valueType: 'cost_settlement',
        changeType: 'updated',
        oldValue: before.isSettled,
        newValue: after.isSettled,
        oldDisplayValue: before.isSettled ? '已支付' : '待支付',
        newDisplayValue: after.isSettled ? '已支付' : '待支付'
      });
    }
    if (before.category !== after.category || before.supplier !== after.supplier) {
      changes.push({
        field: `costs.${key}.identity`,
        fieldLabel: '成本信息',
        valueType: 'text',
        changeType: 'updated',
        oldValue: getCostAuditName(before),
        newValue: getCostAuditName(after),
        oldDisplayValue: getCostAuditName(before),
        newDisplayValue: getCostAuditName(after)
      });
    }
  });

  if (isCreated && !changes.length && afterMap.size) {
    return buildCostProjectChanges({}, afterProject, false);
  }
  return changes;
}

function buildProjectChanges(beforeProject, afterProject, isCreated = false) {
  return [
    ...buildSimpleProjectChanges(beforeProject, afterProject, isCreated),
    ...buildCostProjectChanges(beforeProject, afterProject, isCreated)
  ];
}

function buildProjectEventSummary(eventType, projectName, changes) {
  if (eventType === PROJECT_EVENT_TYPE.CREATED) return `新建项目“${projectName || '未命名项目'}”`;
  const labels = Array.from(new Set(changes.map(item => item.fieldLabel))).slice(0, 3);
  const suffix = changes.length > labels.length ? `等${changes.length}项` : labels.join('、');
  return `修改项目“${projectName || '未命名项目'}”：${suffix || '项目信息'}`;
}

async function getActiveSuperAdmins() {
  const result = await db.collection('users').where({ role: ADMIN_SUPER_ROLE }).get();
  return (result.data || []).filter(user => !user.status || user.status === 'active');
}

function truncateSubscribeValue(value, maxLength = 20) {
  return Array.from(String(value || '').trim()).slice(0, maxLength).join('') || '未填写';
}

function formatSubscribeTime(timestamp) {
  const chinaTime = new Date(Number(timestamp || Date.now()) + 8 * 60 * 60 * 1000);
  return chinaTime.toISOString().slice(0, 16).replace('T', ' ');
}

function buildSubscribeChangeStatus(eventType, changes) {
  if (eventType === PROJECT_EVENT_TYPE.CREATED) return '项目已新建';
  const labels = Array.from(new Set((changes || []).map(item => item.fieldLabel).filter(Boolean)));
  if (!labels.length) return '项目信息已变更';
  const suffix = labels.length > 2 ? `等${labels.length}项` : labels.slice(0, 2).join('、');
  return truncateSubscribeValue(`${suffix}变更`);
}

async function updateNotificationDelivery(notificationId, status, extraData = {}) {
  await db.collection(NOTIFICATION_COLLECTION).doc(notificationId).update({
    data: {
      deliveryStatus: status,
      deliveryStatusLabel: NOTIFICATION_DELIVERY_STATUS_DICTIONARY[status].label,
      deliveryUpdatedTimestamp: Date.now(),
      deliveryUpdatedAt: db.serverDate(),
      ...extraData
    }
  });
}

function normalizeMiniProgramState(value) {
  const state = String(value || '').trim().toLowerCase();
  return MINI_PROGRAM_STATES.has(state) ? state : 'formal';
}

async function deliverWechatSubscription({ recipient, notificationId, eventData, changes, now, miniProgramState }) {
  const availableCount = Math.max(0, Number(recipient.wechatSubscriptionAvailableCount) || 0);
  if (!recipient.wechatOpenId || availableCount < 1) {
    await updateNotificationDelivery(notificationId, NOTIFICATION_DELIVERY_STATUS.SKIPPED, {
      deliveryReason: recipient.wechatOpenId ? 'no_available_subscription' : 'wechat_not_bound',
      deliveryReasonLabel: recipient.wechatOpenId ? '没有可用订阅次数' : '未绑定微信账号'
    });
    return;
  }

  const wechatTemplateId = await getWechatSubscribeTemplateId();
  try {
    const sendResult = await cloud.openapi.subscribeMessage.send({
      touser: recipient.wechatOpenId,
      templateId: wechatTemplateId,
      page: `pages/notification-detail/index?id=${notificationId}&source=wechat_subscribe`,
      miniprogramState: normalizeMiniProgramState(miniProgramState),
      lang: 'zh_CN',
      data: {
        thing1: { value: truncateSubscribeValue(eventData.projectName) },
        thing2: { value: buildSubscribeChangeStatus(eventData.eventType, changes) },
        time3: { value: formatSubscribeTime(now) },
        thing4: { value: truncateSubscribeValue(`${eventData.actorName}操作，请查看详情`) }
      }
    });
    await Promise.all([
      updateNotificationDelivery(notificationId, NOTIFICATION_DELIVERY_STATUS.SENT, {
        deliveryReason: '',
        deliveryReasonLabel: '',
        wechatTemplateId,
        wechatMessageResult: sendResult || {},
        deliveredTimestamp: Date.now(),
        deliveredAt: db.serverDate()
      }),
      db.collection('users').doc(recipient._id).update({
        data: {
          wechatSubscriptionAvailableCount: db.command.inc(-1),
          wechatSubscriptionLastSentTimestamp: Date.now(),
          wechatSubscriptionLastSentAt: db.serverDate(),
          updateTime: db.serverDate()
        }
      })
    ]);
  } catch (error) {
    const errorCode = Number(error.errCode || error.errcode || 0);
    const errorMessage = String(error.errMsg || error.message || 'unknown').slice(0, 240);
    const subscriptionExpired = errorCode === 43101 || /43101|user\s+refuse|未订阅|拒绝接收/i.test(errorMessage);
    await Promise.all([
      updateNotificationDelivery(notificationId, NOTIFICATION_DELIVERY_STATUS.FAILED, {
        deliveryReason: subscriptionExpired ? 'subscription_expired' : 'wechat_send_failed',
        deliveryReasonLabel: subscriptionExpired ? '微信订阅次数已失效，系统已自动清零' : '微信订阅消息发送失败',
        wechatTemplateId,
        deliveryErrorCode: errorCode,
        deliveryErrorMessage: errorMessage
      }),
      subscriptionExpired
        ? db.collection('users').doc(recipient._id).update({
          data: {
            wechatSubscriptionAvailableCount: 0,
            wechatSubscriptionInvalidTimestamp: Date.now(),
            updateTime: db.serverDate()
          }
        })
        : Promise.resolve()
    ]);
    console.error('微信订阅消息发送失败:', { notificationId, errorCode, message: error.message || error.errMsg });
  }
}

async function recordProjectChangeEvent({ eventType, projectId, beforeProject, afterProject, actor, source, miniProgramState }) {
  try {
    const isCreated = eventType === PROJECT_EVENT_TYPE.CREATED;
    const changes = buildProjectChanges(beforeProject, afterProject, isCreated);
    if (!isCreated && !changes.length) return null;
    const now = Date.now();
    const projectName = afterProject?.name || beforeProject?.name || '';
    const eventTypeLabel = getProjectEventTypeLabel(eventType);
    const summary = buildProjectEventSummary(eventType, projectName, changes);
    const eventData = {
      eventType,
      eventTypeLabel,
      projectId,
      projectName,
      actorUserId: actor?.id || actor?._id || '',
      actorName: actor?.nickname || actor?.username || '未知用户',
      actorUsername: actor?.username || '',
      actorRole: actor?.role || 'user',
      actorRoleLabel: actor?.roleName || actor?.role || '普通用户',
      source,
      sourceLabel: getCreationChannelLabel(source),
      summary,
      changes,
      changeCount: changes.length,
      createdTimestamp: now,
      createdAt: db.serverDate()
    };
    const eventResult = await db.collection(PROJECT_CHANGE_EVENT_COLLECTION).add({ data: eventData });

    if (actor?.role !== ADMIN_SUPER_ROLE) {
      const recipients = await getActiveSuperAdmins();
      const targetMiniProgramState = normalizeMiniProgramState(miniProgramState);
      await Promise.all(recipients.map(async (recipient) => {
        const notificationResult = await db.collection(NOTIFICATION_COLLECTION).add({
          data: {
          recipientUserId: recipient._id,
          eventId: eventResult._id,
          category: 'project_change',
          categoryLabel: '项目变更',
          eventType,
          eventTypeLabel,
          projectId,
          projectName,
          actorUserId: eventData.actorUserId,
          actorName: eventData.actorName,
          actorRole: eventData.actorRole,
          actorRoleLabel: eventData.actorRoleLabel,
          summary,
          readStatus: NOTIFICATION_READ_STATUS.UNREAD,
          readStatusLabel: '未读',
          deliveryStatus: NOTIFICATION_DELIVERY_STATUS.PENDING,
          deliveryStatusLabel: NOTIFICATION_DELIVERY_STATUS_DICTIONARY[NOTIFICATION_DELIVERY_STATUS.PENDING].label,
          targetMiniProgramState,
          createdTimestamp: now,
          createdAt: db.serverDate()
          }
        });
        await deliverWechatSubscription({
          recipient,
          notificationId: notificationResult._id,
          eventData,
          changes,
          now,
          miniProgramState: targetMiniProgramState
        });
      }));
    }
    return eventResult._id;
  } catch (error) {
    // 审计记录异常暂不阻断项目主流程；错误会保留在云函数日志中供排查。
    console.error('记录项目变更事件失败:', error);
    return null;
  }
}

function getDictionaryValue(value, dictionary, defaultValue) {
  if (Object.prototype.hasOwnProperty.call(dictionary, value)) return value;
  return defaultValue;
}

function normalizeYesNo(value, defaultValue = YES_NO.NO) {
  return getDictionaryValue(value, YES_NO_DICTIONARY, defaultValue);
}

function getYesNoLabel(value) {
  return YES_NO_DICTIONARY[normalizeYesNo(value)].label;
}

function normalizeCreationChannel(value) {
  return getDictionaryValue(value, CREATION_CHANNEL_DICTIONARY, CREATION_CHANNEL.ADMIN_WEB);
}

function getCreationChannelLabel(value) {
  return CREATION_CHANNEL_DICTIONARY[normalizeCreationChannel(value)].label;
}

function normalizeCostSettled(value, defaultValue = true) {
  return typeof value === 'boolean' ? value : defaultValue;
}

function getCostSettledLabel(value, defaultValue = true) {
  return COST_SETTLEMENT_DICTIONARY[String(normalizeCostSettled(value, defaultValue))].label;
}

function getServerDateOnly() {
  return getBeijingToday();
}


async function recalculateLongTermProjectFinancials(projectId) {
  const projectDoc = (await db.collection('projects').doc(projectId).get()).data;
  if (!projectDoc) return null;
  
  const recordScope = projectDoc.dataScope || DATA_SCOPE.REAL;
  const records = await fetchAllRecords({ projectId, dataScope: recordScope });
  
  let totalRecordsCostCents = 0;
  let totalRecordsPaidCostCents = 0;
  let totalRecordsReceivableCents = 0;
  let totalRecordsReceivedCents = 0;
  
  records.forEach(r => {
    const recordCostCents = moneyToCents(r.costAmount || 0);
    const costs = Array.isArray(r.costs) ? r.costs : [];
    // 按每笔成本的 settled 汇总已付成本，保证未付成本在合并与统计中不丢失
    const recordPaidCostCents = costs.length
      ? costs.reduce((sum, c) => (normalizeCostSettled(c.settled, true) ? sum + moneyToCents(c.amount || 0) : sum), 0)
      : recordCostCents;
    totalRecordsCostCents += recordCostCents;
    totalRecordsPaidCostCents += recordPaidCostCents;
    totalRecordsReceivableCents += moneyToCents(r.receivableAmount || 0);
    totalRecordsReceivedCents += moneyToCents(r.receivedAmount || 0);
  });
  
  const initialAmountCents = moneyToCents(projectDoc.initialContractAmount || projectDoc.contractTotalAmount || 0);
  const totalAmountCents = Math.max(initialAmountCents, initialAmountCents + totalRecordsReceivableCents);
  const receivedAmountCents = totalRecordsReceivedCents;
  const unreceivedAmountCents = Math.max(0, totalAmountCents - receivedAmountCents);
  const costAmountCents = totalRecordsCostCents;
  const profitAmountCents = totalAmountCents - costAmountCents;
  const profitRate = totalAmountCents > 0
    ? Number(((profitAmountCents / totalAmountCents) * 100).toFixed(2))
    : 0;
  
  const updateData = {
    amount: centsToMoney(totalAmountCents),
    receivedAmount: centsToMoney(receivedAmountCents),
    unreceivedAmount: centsToMoney(unreceivedAmountCents),
    payableAmount: centsToMoney(costAmountCents),
    paidAmount: centsToMoney(totalRecordsPaidCostCents),
    costAmount: centsToMoney(costAmountCents),
    profitAmount: centsToMoney(profitAmountCents),
    profitRate,
    serviceRecordsCount: records.length,
    updateTime: db.serverDate()
  };
  
  await db.collection('projects').doc(projectId).update({ data: updateData });
  return { ...projectDoc, ...updateData };
}

async function fetchAllRecords(where, fields, collectionName = SERVICE_RECORDS_COLLECTION) {
  const result = [];
  let skip = 0;
  const pageSize = 100;
  while (true) {
    const collection = db.collection(collectionName).where(where);
    const query = fields ? collection.field(fields).orderBy('_id', 'asc') : collection;
    const page = await query.skip(skip).limit(pageSize).get();
    const list = page.data || [];
    result.push(...list);
    if (list.length < pageSize) return result;
    skip += pageSize;
  }
}

// 按服务日期汇总当前页长期合作项目及鲜花绿植账本的日期范围。
async function addServiceRecordDates(projects, dataScope) {
  const datesByProject = new Map(projects
    .filter(isRecurringOverviewProject)
    .map(project => [project._id, { earliestDate: '', latestDate: '' }]));
  if (!datesByProject.size) return projects;

  const records = await fetchAllRecords({
    projectId: db.command.in([...datesByProject.keys()]),
    dataScope
  }, { projectId: true, serviceDate: true });
  for (const record of records) {
    const dates = datesByProject.get(record.projectId);
    const serviceDate = String(record.serviceDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) continue;
    if (!dates.earliestDate || serviceDate < dates.earliestDate) {
      dates.earliestDate = serviceDate;
    }
    if (serviceDate > dates.latestDate) {
      dates.latestDate = serviceDate;
    }
  }

  return projects.map(project => {
    const dates = datesByProject.get(project._id);
    if (!dates) return project;
    return {
      ...project,
      earliestServiceRecordDate: dates.earliestDate,
      latestServiceRecordDate: dates.latestDate
    };
  });
}

async function getScopedProject(projectId, access) {
  const result = await db.collection('projects')
    .where({ _id: projectId, dataScope: access.dataScope })
    .limit(1)
    .get();
  return (result.data || [])[0] || null;
}

async function resolveRecordClient(params, project, access) {
  if (project.type !== 'flower_plant') return {
    clientId: String(params.clientId || '').trim(),
    clientName: String(params.clientName || '').trim(),
    clientPhone: String(params.clientPhone || '').trim(),
    clientCompany: String(params.clientCompany || '').trim()
  };
  const clientId = String(params.clientId || '').trim();
  if (!clientId) throw new Error('鲜花绿植流水必须选择服务客户');
  const result = await db.collection('clients')
    .where({ _id: clientId, dataScope: access.dataScope, status: 'active' })
    .limit(1)
    .get();
  const client = (result.data || [])[0];
  if (!client) throw new Error('服务客户不存在、已停用或无权访问');
  return {
    clientId: client._id,
    clientName: String(client.name || '').trim(),
    clientPhone: String(client.phone || '').trim(),
    clientCompany: String(client.companyName || client.company || '').trim()
  };
}

function validateRecordAmounts(receivableAmount, receivedAmount, isSettled) {
  const receivableCents = moneyToCents(receivableAmount);
  const receivedCents = isSettled ? receivableCents : moneyToCents(receivedAmount);
  if (receivableCents < 0 || receivedCents < 0 || receivedCents > receivableCents) {
    throw new Error('本次已收金额必须介于 0 和订单金额之间');
  }
  return { receivableCents, receivedCents, unreceivedCents: receivableCents - receivedCents };
}

// 服务流水只保存有效自然日，缺失或异常时拒绝写入，避免覆盖原日期。
function getServiceDateError(value) {
  if (!value) return '请选择服务日期';
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return '服务日期格式不正确';
  if (!toOverviewDate(value)) return '服务日期无效';
  return value > getBeijingToday() ? '服务日期不能晚于今天' : '';
}

// 常规项目和服务流水共用查重规则。只读取同一天的候选项，兼容历史交付日期和分项成本。
async function findDuplicateOrder({ date, amountCents, costCents, dataScope, excludeProjectId, excludeRecordId }) {
  const _ = db.command;
  const start = new Date(date + 'T00:00:00+08:00');
  const end = new Date(start.getTime() + 86400000);
  // 北京时间凌晨的旧 ISO 时间戳可能以 UTC 前一天开头，最终按北京时间复核。
  const utcDay = start.toISOString().slice(0, 10);
  const day = db.RegExp({ regexp: `^(${date}($|T| )|${utcDay}T)` });
  const dateRange = _.gte(start).and(_.lt(end));
  const projectWhere = _.and([
    { dataScope },
    _.or([{ startDate: day }, { startDate: dateRange }, { completionTime: day }, { completionTime: dateRange }])
  ]);
  const [projects, records] = await Promise.all([
    fetchAllRecords(projectWhere, {
      name: true, type: true, isHistorical: true, startDate: true, completionTime: true,
      amount: true, totalAmount: true, payableAmount: true, costAmount: true, costs: true, subProjects: true
    }, 'projects'),
    fetchAllRecords({ dataScope, serviceDate: date }, {
      projectId: true, receivableAmount: true, costAmount: true, costs: true
    })
  ]);
  const project = projects.find(item => item._id !== excludeProjectId && !isRecurringOverviewProject(item)
    && getOverviewProjectDate(item)?.toISOString().slice(0, 10) === date
    && moneyToCents(getOverviewProjectAmount(item)) === amountCents
    && moneyToCents(item.payableAmount ?? item.costAmount ?? getOverviewProjectCost(item)) === costCents);
  if (project) return { projectId: project._id, name: project.name };

  for (const record of records) {
    if (!record.projectId || record._id === excludeRecordId || moneyToCents(record.receivableAmount) !== amountCents) continue;
    const total = record.costAmount == null
      ? (record.costs || []).reduce((sum, cost) => sum + moneyToCents(cost.amount), 0)
      : moneyToCents(record.costAmount);
    if (total !== costCents) continue;
    const parent = await getScopedProject(record.projectId, { dataScope });
    if (isRecurringOverviewProject(parent)) {
      return { projectId: parent._id, recordId: record._id, name: parent.name };
    }
  }
  return null;
}

// 利用文档 ID 的唯一性串行处理相同三要素的并发提交。超时中断的锁可由下次提交回收。
async function saveUniqueOrder(order, write) {
  const { dataScope, date, amountCents, costCents } = order;
  const key = [dataScope, date, amountCents, costCents].join('|');
  const _id = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
  const owner = crypto.randomBytes(16).toString('hex');
  const locks = db.collection(ORDER_LOCK_COLLECTION);
  const lock = { _id, owner, expiresAt: Date.now() + ORDER_LOCK_TTL_MS };
  let acquired = false;
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await locks.add({ data: lock });
        acquired = true;
        break;
      } catch (error) {
        const message = String(error.errMsg || error.message || '');
        if (!attempt && (error.errCode === -502005 || /-502005|collection.*not exist|集合不存在/i.test(message))) {
          try {
            await db.createCollection(ORDER_LOCK_COLLECTION);
          } catch (createError) {
            if (!/exist|已存在/i.test(createError.message)) throw createError;
          }
          continue;
        }
        if (!/E11000|duplicate key/i.test(message)) throw error;
        await locks.where({ _id, expiresAt: db.command.lte(Date.now()) }).remove();
        await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
      }
    }
    const duplicate = await findDuplicateOrder(order);
    if (duplicate) {
      return {
        code: 409, message: '已创建过交付日期、订单金额和成本支出相同的单子',
        duplicateOrder: { ...duplicate, date, amount: centsToMoney(amountCents), cost: centsToMoney(costCents) }
      };
    }
    if (!acquired) return { code: 409, message: '相同单据正在保存，请稍后再试' };
    return await write();
  } finally {
    if (acquired) {
      try {
        await locks.where({ _id, owner }).remove();
      } catch (error) {
        console.error('释放单据写入锁失败', error);
      }
    }
  }
}

async function addServiceRecord(params, currentUser, access) {
  const { projectId, serviceDate, content, costs = [], receivableAmount = 0, receivedAmount = 0, isSettled = false } = params || {};
  const dateError = getServiceDateError(serviceDate);
  if (dateError) return { code: 400, message: dateError };
  if (!projectId || !content) return { code: 400, message: '请填写项目与服务内容' };
  const project = await getScopedProject(projectId, access);
  if (!project) return { code: 404, message: '项目不存在或无权访问' };
  if (!['long_term', 'flower_plant'].includes(project.type)) return { code: 400, message: '当前项目不支持服务流水' };
  if (project.type === 'flower_plant' && !['flower_supply', 'plant_supply'].includes(String(params.scene || ''))) {
    return { code: 400, message: '鲜花绿植账本仅支持鲜花供应或绿植供应' };
  }
  let clientSnapshot;
  try { clientSnapshot = await resolveRecordClient(params, project, access); } catch (error) { return { code: 400, message: error.message }; }
  
  const normalizedCosts = Array.isArray(costs) ? costs.map((c, i) => {
    const cat = normalizeCostCategory(c);
    return {
      id: c.id || `cost-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
      category: cat.categoryLabel,
      categoryCode: cat.categoryCode,
      categoryLabel: cat.categoryLabel,
      amount: Number(c.amount) || 0,
      remark: String(c.remark || '').trim(),
      voucherFileIds: Array.isArray(c.voucherFileIds) ? c.voucherFileIds : [],
      settled: c.settled !== undefined ? Boolean(c.settled) : true
    };
  }) : [];
  
  const recordCostCents = normalizedCosts.reduce((sum, item) => sum + moneyToCents(item.amount), 0);
  let amounts;
  try { amounts = validateRecordAmounts(receivableAmount, receivedAmount, isSettled); } catch (error) { return { code: 400, message: error.message }; }
  
  const unifiedVoucherFileIds = Array.isArray(params.voucherFileIds) && params.voucherFileIds.length
    ? params.voucherFileIds
    : (Array.isArray(params.vouchers) ? params.vouchers : []);

  const recordDoc = {
    projectId,
    dataScope: DATA_SCOPE.REAL,
    serviceDate,
    scene: params.scene || '',
    content: String(content).trim(),
    ...clientSnapshot,
    costs: normalizedCosts,
    costAmount: centsToMoney(recordCostCents),
    voucherFileIds: unifiedVoucherFileIds,
    receivableAmount: centsToMoney(amounts.receivableCents),
    receivedAmount: centsToMoney(amounts.receivedCents),
    unreceivedAmount: centsToMoney(amounts.unreceivedCents),
    isSettled: amounts.unreceivedCents === 0,
    createdAt: db.serverDate(),
    createdTimestamp: Date.now(),
    createdBy: currentUser.id || currentUser.userId || '',
    createdByName: currentUser.nickname || currentUser.username || '管理员'
  };
  
  const addRes = await saveUniqueOrder({
    dataScope: recordDoc.dataScope, date: serviceDate,
    amountCents: amounts.receivableCents, costCents: recordCostCents
  }, () => db.collection(SERVICE_RECORDS_COLLECTION).add({ data: recordDoc }));
  if (addRes.code === 409) return addRes;
  const updatedProject = await recalculateLongTermProjectFinancials(projectId);
  
  return {
    code: 0,
    message: '服务记录添加成功',
    data: {
      id: addRes._id,
      ...recordDoc,
      project: updatedProject
    }
  };
}

// 服务日期以 YYYY-MM-DD 保存，流水和对账单共用同一范围条件。
function getServiceDateCondition(startDate, endDate) {
  if (!startDate && !endDate) return undefined;
  if (
    typeof startDate !== 'string' || typeof endDate !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)
    || !toOverviewDate(startDate) || !toOverviewDate(endDate) || startDate > endDate
  ) return null;
  return db.command.gte(startDate).and(db.command.lte(endDate));
}

const SERVICE_SCENE_LABELS = {
  routine_maintenance: '日常维护',
  daily_maintenance: '日常维护',
  company_scenery: '公司布景',
  store_landscaping: '门店造景',
  government_unit: '机关单位',
  private_residence: '私人住宅',
  commercial_space: '商业空间',
  flower_supply: '鲜花供应',
  plant_supply: '绿植供应'
};

// 首页和详情共用服务内容，兼容仅保存场景编码的旧流水。
function getServiceContent(record) {
  const content = String(record.content || '').trim();
  return SERVICE_SCENE_LABELS[content] || content || SERVICE_SCENE_LABELS[record.scene] || '服务记录';
}

async function listServiceRecords(params, access) {
  const { projectId, page = 1, pageSize = 20, startDate = '', endDate = '', includePeriodMetrics = false } = params || {};
  if (!projectId) return { code: 400, message: '缺少项目 ID' };
  const serviceDate = getServiceDateCondition(startDate, endDate);
  if (serviceDate === null) return { code: 400, message: '服务日期范围无效' };
  
  const currentPage = Math.max(1, Number(page) || 1);
  const currentPageSize = Math.min(50, Math.max(1, Number(pageSize) || 20));
  const skip = (currentPage - 1) * currentPageSize;
  
  const scopedProject = await db.collection('projects').where({ _id: projectId, dataScope: access.dataScope }).limit(1).get();
  const project = scopedProject.data?.[0];
  if (!project) return { code: 404, message: '项目不存在或无权访问' };

  const recordWhere = { projectId, dataScope: access.dataScope };
  const recordId = String(params.recordId || '').trim();
  if (recordId) recordWhere._id = recordId;
  if (serviceDate) recordWhere.serviceDate = serviceDate;
  let countRes = await db.collection(SERVICE_RECORDS_COLLECTION).where(recordWhere).count();
  let total = countRes.total || 0;

  // 自动自愈补齐：若长期合作项目的履约记录为空，自动根据项目首次创建数据生成首笔服务履约记录
  if (total === 0 && !recordId && !serviceDate && includePeriodMetrics !== true && !access.isReview) {
    try {
      const proj = project;
      const initialDate = String(proj.startDate || proj.completedTime || '').slice(0, 10);
      if (proj.type === 'long_term' && !getServiceDateError(initialDate)) {
        const numReceivable = Number(proj.amount) || 0;
        const numReceived = Number(proj.receivedAmount) || 0;
        const costsData = Array.isArray(proj.costs) ? proj.costs : [];
        const recordCostAmount = Number(proj.payableAmount) || costsData.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
        const projScene = proj.scene || 'daily_maintenance';
        const sceneLabel = proj.sceneLabel || SERVICE_SCENE_LABELS[projScene] || '日常维护';
        const firstRecord = {
          projectId,
          dataScope: access.dataScope,
          serviceDate: initialDate,
          scene: projScene,
          content: sceneLabel,
          costs: costsData,
          costAmount: recordCostAmount,
          receivableAmount: numReceivable,
          receivedAmount: numReceived,
          unreceivedAmount: Math.max(0, numReceivable - numReceived),
          isSettled: numReceivable > 0 && numReceived >= numReceivable,
          createdAt: db.serverDate(),
          createdTimestamp: Date.now(),
          createdBy: proj.creatorId || '',
          createdByName: proj.creatorName || '系统'
        };
        await db.collection(SERVICE_RECORDS_COLLECTION).add({ data: firstRecord });
        await recalculateLongTermProjectFinancials(projectId);
        countRes = await db.collection(SERVICE_RECORDS_COLLECTION).where(recordWhere).count();
        total = countRes.total || 1;
      }
    } catch (err) {
      console.warn('自动补齐长期项目初始记录失败', err);
    }
  }
  
  const listRes = await db.collection(SERVICE_RECORDS_COLLECTION)
    .where(recordWhere)
    .orderBy('serviceDate', 'desc')
    .orderBy('_id', 'asc') // 同一天的记录用 ID 保持跨页顺序稳定。
    .skip(skip)
    .limit(currentPageSize)
    .get();

  const rawList = listRes.data || [];
  const normalizedList = rawList.map((item) => {
    const cleanContent = getServiceContent(item);
    let cleanScene = item.scene;
    if (!cleanScene) {
      cleanScene = Object.keys(SERVICE_SCENE_LABELS).find(k => SERVICE_SCENE_LABELS[k] === cleanContent) || 'daily_maintenance';
    }
    const unifiedVouchers = Array.isArray(item.voucherFileIds) ? [...item.voucherFileIds] : (Array.isArray(item.vouchers) ? [...item.vouchers] : []);
    (item.costs || []).forEach(c => {
      (c.voucherFileIds || []).forEach(f => {
        if (f && !unifiedVouchers.includes(f)) unifiedVouchers.push(f);
      });
    });
    const receivableCents = moneyToCents(item.receivableAmount);
    const costCents = moneyToCents(item.costAmount);
    const recordProfitRate = receivableCents > 0
      ? Number((((receivableCents - costCents) / receivableCents) * 100).toFixed(2))
      : 0;
    return {
      ...item,
      scene: cleanScene,
      content: cleanContent,
      voucherFileIds: unifiedVouchers,
      completionImageFileIds: Array.isArray(item.completionImageFileIds)
        ? item.completionImageFileIds.filter(Boolean)
        : [],
      profitRate: recordProfitRate
    };
  });

  // 首次加载时按完整区间汇总，后续分页只返回流水。
  let periodMetrics;
  if (includePeriodMetrics === true && currentPage === 1 && isRecurringOverviewProject(project)) {
    const records = total <= currentPageSize ? rawList : await fetchAllRecords(recordWhere, {
      projectId: true, serviceDate: true, receivableAmount: true, receivedAmount: true, costAmount: true, costs: true
    });
    periodMetrics = buildOverviewMetrics(buildOverviewEntries([project], records));
  }

  return {
    code: 0,
    message: '查询成功',
    data: {
      list: normalizedList,
      total,
      page: currentPage,
      pageSize: currentPageSize,
      hasMore: skip + normalizedList.length < total,
      ...(periodMetrics && { periodMetrics })
    }
  };
}

async function deleteServiceRecord(params, access) {
  const { recordId, projectId } = params || {};
  if (!recordId || !projectId) return { code: 400, message: '参数不完整' };
  const recordResult = await db.collection(SERVICE_RECORDS_COLLECTION)
    .where({ _id: recordId, projectId, dataScope: access.dataScope }).limit(1).get();
  if (!(recordResult.data || []).length) return { code: 404, message: '服务记录不存在或无权访问' };
  await db.collection(SERVICE_RECORDS_COLLECTION).doc(recordId).remove();
  const updatedProject = await recalculateLongTermProjectFinancials(projectId);
  
  return { code: 0, message: '服务记录删除成功', data: { project: updatedProject } };
}

async function updateServiceRecord(params, access) {
  const { recordId, projectId, serviceDate, content, scene, costs = [], receivableAmount = 0, receivedAmount = 0, isSettled = false, voucherFileIds = [], vouchers = [] } = params || {};
  if (!recordId || !projectId) return { code: 400, message: '参数不完整' };
  const dateError = getServiceDateError(serviceDate);
  if (dateError) return { code: 400, message: dateError };
  const project = await getScopedProject(projectId, access);
  if (!project || !['long_term', 'flower_plant'].includes(project.type)) return { code: 404, message: '项目不存在或无权访问' };
  const recordResult = await db.collection(SERVICE_RECORDS_COLLECTION)
    .where({ _id: recordId, projectId, dataScope: access.dataScope }).limit(1).get();
  if (!(recordResult.data || []).length) return { code: 404, message: '服务记录不存在或无权访问' };
  if (project.type === 'flower_plant' && !['flower_supply', 'plant_supply'].includes(String(scene || ''))) {
    return { code: 400, message: '鲜花绿植账本仅支持鲜花供应或绿植供应' };
  }
  let clientSnapshot;
  try { clientSnapshot = await resolveRecordClient(params, project, access); } catch (error) { return { code: 400, message: error.message }; }
  
  const normalizedCosts = Array.isArray(costs) ? costs.map((c, i) => {
    const cat = normalizeCostCategory(c);
    return {
      id: c.id || `cost-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
      category: cat.categoryLabel,
      categoryCode: cat.categoryCode,
      categoryLabel: cat.categoryLabel,
      amount: Number(c.amount) || 0,
      remark: String(c.remark || '').trim(),
      voucherFileIds: Array.isArray(c.voucherFileIds) ? c.voucherFileIds : [],
      settled: c.settled !== undefined ? Boolean(c.settled) : true
    };
  }) : [];
  
  const unifiedVoucherFileIds = Array.isArray(voucherFileIds) && voucherFileIds.length
    ? voucherFileIds
    : (Array.isArray(vouchers) ? vouchers : []);

  const recordCostCents = normalizedCosts.reduce((sum, item) => sum + moneyToCents(item.amount), 0);
  let amounts;
  try { amounts = validateRecordAmounts(receivableAmount, receivedAmount, isSettled); } catch (error) { return { code: 400, message: error.message }; }
  
  const saved = await saveUniqueOrder({
    dataScope: access.dataScope, date: serviceDate, excludeRecordId: recordId,
    amountCents: amounts.receivableCents, costCents: recordCostCents
  }, () => db.collection(SERVICE_RECORDS_COLLECTION).doc(recordId).update({
    data: {
      serviceDate,
      content: String(content).trim(),
      scene: scene || '',
      ...clientSnapshot,
      costs: normalizedCosts,
      costAmount: centsToMoney(recordCostCents),
      voucherFileIds: unifiedVoucherFileIds,
      receivableAmount: centsToMoney(amounts.receivableCents),
      receivedAmount: centsToMoney(amounts.receivedCents),
      unreceivedAmount: centsToMoney(amounts.unreceivedCents),
      isSettled: amounts.unreceivedCents === 0,
      updatedAt: db.serverDate()
    }
  }));
  if (saved.code === 409) return saved;
  
  const updatedProject = await recalculateLongTermProjectFinancials(projectId);
  return { code: 0, message: '服务记录更新成功', data: { project: updatedProject } };
}

async function getClientStatement(params, access) {
  const { projectId, clientId, startDate, endDate } = params || {};
  if (!projectId || !clientId) return { code: 400, message: '缺少必需的项目 ID 或客户 ID' };
  const serviceDate = getServiceDateCondition(startDate, endDate);
  if (serviceDate === null) return { code: 400, message: '服务日期范围无效' };

  const scopedProject = await db.collection('projects').where({ _id: projectId, dataScope: access.dataScope }).limit(1).get();
  if (!scopedProject.data || !scopedProject.data.length) return { code: 404, message: '项目不存在或无权访问' };
  if (scopedProject.data[0].type !== 'flower_plant') return { code: 400, message: '仅鲜花绿植账本支持客户对账单' };

  const recordWhere = { projectId, clientId, dataScope: access.dataScope };
  if (serviceDate) recordWhere.serviceDate = serviceDate;
  const records = (await fetchAllRecords(recordWhere))
    .sort((left, right) => String(right.serviceDate || '').localeCompare(String(left.serviceDate || '')));
  let totalReceivableCents = 0;
  let totalReceivedCents = 0;
  let totalCostCents = 0;
  let clientName = '';
  let clientPhone = '';
  let clientCompany = '';

  records.forEach(r => {
    totalReceivableCents += moneyToCents(r.receivableAmount || 0);
    totalReceivedCents += moneyToCents(r.receivedAmount || 0);
    totalCostCents += moneyToCents(r.costAmount || 0);
    if (!clientName && r.clientName) clientName = r.clientName;
    if (!clientPhone && r.clientPhone) clientPhone = r.clientPhone;
    if (!clientCompany && r.clientCompany) clientCompany = r.clientCompany;
  });

  const totalUnreceivedCents = Math.max(0, totalReceivableCents - totalReceivedCents);

  return {
    code: 0,
    message: '查询成功',
    data: {
      clientName: clientName || '客户',
      clientPhone: clientPhone || '',
      clientCompany: clientCompany || '',
      totalCount: records.length,
      totalReceivable: centsToMoney(totalReceivableCents),
      totalReceived: centsToMoney(totalReceivedCents),
      totalUnreceived: centsToMoney(totalUnreceivedCents),
      totalCost: centsToMoney(totalCostCents),
      records: records.map(r => ({
        id: r._id,
        serviceDate: r.serviceDate,
        content: r.content,
        receivableAmount: Number(r.receivableAmount) || 0,
        receivedAmount: Number(r.receivedAmount) || 0,
        unreceivedAmount: Number(r.unreceivedAmount) || 0,
        isSettled: Boolean(r.isSettled)
      }))
    }
  };
}

exports.main = async (event, context) => {
  let action, data;
  
  if (event.action) {
    action = event.action;
    data = event.data || {};
  } else if (event.body) {
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    action = body.action;
    data = body.data || {};
  }

  try {
    const auth = await authenticate(event, data || {});
    if (auth.error) return auth.error;
    if (!READ_ROLES.has(auth.user.role || 'user')) {
      return { code: 403, message: '当前账号无项目访问权限' };
    }
    const access = buildAccessContext(auth.user);
    if (access.error) return access.error;
    if (access.isReview && REVIEW_FORBIDDEN_ACTIONS.has(action)) return forbidden();
    switch (action) {
      case 'getServerDate':
        return { code: 0, message: '查询成功', data: { date: getServerDateOnly() } };
      case 'create':
      case 'createProject':
        if (!ADMIN_ROLES.has(auth.user.role)) return forbidden();
        return await createProject({
          ...data,
          currentUser: auth.user,
          requestSource: event.body ? CREATION_CHANNEL.ADMIN_WEB : CREATION_CHANNEL.MINIPROGRAM
        });
      case 'list':
        return await listProjects(data, access);
      case 'listIds':
        if (auth.user.role !== ADMIN_SUPER_ROLE) return forbidden();
        return await listProjectIds(data, access);
      case 'financialList':
        return await listFinancialProjects(data, access);
      case 'overview':
      case 'getOverview':
        return await getOverview(data, access);
      case 'get':
        return await getProject(data, access);
      case 'update':
        if (!WRITE_ROLES.has(auth.user.role)) return forbidden();
        return await updateProject({
          ...data,
          currentUser: auth.user,
          requestSource: event.body ? CREATION_CHANNEL.ADMIN_WEB : CREATION_CHANNEL.MINIPROGRAM
        });
      case 'quickRecord':
        if (!WRITE_ROLES.has(auth.user.role)) return forbidden();
        return await quickRecord(data, auth.user);
      case 'listServiceRecords':
        return await listServiceRecords(data, access);
      case 'getClientStatement':
        return await getClientStatement(data, access);
      case 'addServiceRecord':
        if (!WRITE_ROLES.has(auth.user.role)) return forbidden();
        return await addServiceRecord(data, auth.user, access);
      case 'updateServiceRecord':
        if (!WRITE_ROLES.has(auth.user.role)) return forbidden();
        return await updateServiceRecord(data, access);
      case 'deleteServiceRecord':
        if (!WRITE_ROLES.has(auth.user.role)) return forbidden();
        return await deleteServiceRecord(data, access);
      case 'delete':
      case 'deleteBatch':
        if (auth.user.role !== ADMIN_SUPER_ROLE) return forbidden();
        return await deleteProjects(data, auth.user);
      case 'previewMergeNormalToLongTerm':
        if (auth.user.role !== ADMIN_SUPER_ROLE) return forbidden();
        return await previewMergeNormalToLongTerm(data, access);
      case 'mergeNormalToLongTerm':
        if (auth.user.role !== ADMIN_SUPER_ROLE) return forbidden();
        return await mergeNormalToLongTerm(data, auth.user, access);
      case 'syncFinancials':
        if (!WRITE_ROLES.has(auth.user.role)) return forbidden();
        return await syncFinancials(data);
      case 'syncHistoryFinancials':
        if (!ADMIN_ROLES.has(auth.user.role)) return forbidden();
        return await syncHistoryFinancials(data);
      default:
        return { code: 400, message: '未知操作' };
    }
  } catch (error) {
    console.error('项目管理操作失败', error);
    return { code: 500, message: '操作失败', error: error.message };
  }
};

function forbidden() {
  return { code: 403, message: '当前账号无此操作权限' };
}

function getAuthToken(event, data) {
  const headers = event.headers || {};
  const authorization = headers.authorization || headers.Authorization || '';
  return String(data.authToken || event.authToken || authorization.replace(/^Bearer\s+/i, '') || '').trim();
}

async function authenticate(event, data) {
  const token = getAuthToken(event, data);
  if (!token) return { error: { code: 401, message: '请先登录' } };
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const sessionResult = await db.collection(SESSION_COLLECTION).where({ tokenHash }).limit(1).get();
  const session = (sessionResult.data || [])[0];
  if (!session || Number(session.expiresAt || 0) <= Date.now()) {
    if (session && session._id) {
      db.collection(SESSION_COLLECTION).doc(session._id).remove().catch(() => {});
    }
    return { error: { code: 401, message: '登录状态已失效，请重新登录' } };
  }
  const now = Date.now();
  const lastActiveAt = Number(session.lastActiveAt || 0);
  if (!lastActiveAt || now - lastActiveAt >= SESSION_TOUCH_INTERVAL_MS) {
    db.collection(SESSION_COLLECTION).doc(session._id).update({
      data: {
        lastActiveAt: now,
        expiresAt: now + SESSION_TTL_MS,
        updateTime: db.serverDate()
      }
    }).catch(() => {});
  }
  const userResult = await db.collection('users').doc(session.userId).get();
  if (!userResult.data) return { error: { code: 401, message: '用户不存在或已停用' } };
  if (userResult.data.status && userResult.data.status !== 'active') {
    return { error: { code: 403, message: '账号已停用' } };
  }
  return { user: { ...userResult.data, id: session.userId } };
}

// 金额转分（整数），避免 JS 浮点误差
function moneyToCents(value) {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) return 0;
  return Math.round(numberValue * 100);
}

function centsToMoney(cents) {
  return Math.round(Number(cents) || 0) / 100;
}

// 计算资金相关字段（统一在后端用分位整数计算）
function calculateFinancials(amount, receivedAmount, costs, subProjects) {
  const totalCents = moneyToCents(amount);
  const receivedCents = moneyToCents(receivedAmount);
  const unreceivedCents = Math.max(0, totalCents - receivedCents);

  let payableCents = 0;
  let paidCents = 0;

  // 主项目成本
  if (costs && Array.isArray(costs)) {
    costs.forEach((cost) => {
      const costCents = moneyToCents(cost.amount);
      payableCents += costCents;
      if (normalizeCostSettled(cost.isSettled)) {
        paidCents += costCents;
      }
    });
  }

  // 子项目成本
  if (subProjects && Array.isArray(subProjects)) {
    subProjects.forEach((sp) => {
      if (sp.costs && Array.isArray(sp.costs)) {
        sp.costs.forEach((cost) => {
          const costCents = moneyToCents(cost.amount);
          payableCents += costCents;
          if (normalizeCostSettled(cost.isSettled)) {
            paidCents += costCents;
          }
        });
      }
    });
  }

  const profitCents = totalCents - payableCents;
  const profitRate = totalCents > 0
    ? Number(((profitCents / totalCents) * 100).toFixed(2))
    : 0;

  return {
    unreceivedAmount: centsToMoney(unreceivedCents),
    payableAmount: centsToMoney(payableCents),
    paidAmount: centsToMoney(paidCents),
    profitAmount: centsToMoney(profitCents),
    profitRate,
  };
}

function enrichProjectFinancials(project) {
  if (!project) return project;
  // 长期合作和鲜花绿植账本的金额由服务流水聚合，不能再用项目初始化成本覆盖。
  if (['long_term', 'flower_plant'].includes(project.type)) {
    const amountCents = moneyToCents(project.amount);
    const costCents = moneyToCents(project.payableAmount ?? project.costAmount);
    const profitCents = amountCents - costCents;
    return {
      ...project,
      profitAmount: centsToMoney(profitCents),
      profitRate: amountCents > 0 ? Number(((profitCents / amountCents) * 100).toFixed(2)) : 0
    };
  }
  const financials = calculateFinancials(
    project.amount,
    project.receivedAmount,
    project.costs,
    project.subProjects
  );
  return {
    ...project,
    ...financials,
  };
}

function isFutureDateValue(dateValue) {
  if (!dateValue) return false;
  const raw = String(dateValue.$date || dateValue).trim();
  const matched = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!matched) return true;
  const normalized = `${matched[1]}-${matched[2]}-${matched[3]}`;
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) return true;
  return normalized > getServerDateOnly();
}

function getAllowedStatusesByType(type, isHistorical) {
  if (type === 'long_term' || type === 'flower_plant') {
    return ['in_cooperation', 'terminated'];
  }
  if (type === 'historical' || isHistorical) {
    return ['closed'];
  }
  return ['negotiating', 'constructing', 'completed', 'settling', 'closed', 'archived'];
}

function areAllCostsSettled(costs, subProjects) {
  const projectCosts = Array.isArray(costs) ? costs : [];
  const childCosts = (Array.isArray(subProjects) ? subProjects : [])
    .flatMap(item => Array.isArray(item.costs) ? item.costs : []);
  return [...projectCosts, ...childCosts].every(cost => normalizeCostSettled(cost.isSettled));
}

function deriveNormalProjectStatus(amount, receivedAmount, costs, subProjects) {
  const amountCents = moneyToCents(amount);
  const receivedCents = moneyToCents(receivedAmount);
  if (amountCents <= 0 || receivedCents < amountCents) return PROJECT_STATUS.COMPLETED;
  return areAllCostsSettled(costs, subProjects) ? PROJECT_STATUS.ARCHIVED : PROJECT_STATUS.CLOSED;
}

function buildNormalProjectLifecycle(project, now = new Date().toISOString()) {
  const status = deriveNormalProjectStatus(
    project.amount,
    project.receivedAmount,
    project.costs,
    project.subProjects
  );
  const isFullyReceived = status !== PROJECT_STATUS.COMPLETED;
  const isArchived = status === PROJECT_STATUS.ARCHIVED;
  return {
    status,
    statusLabel: PROJECT_STATUS_LABELS[status],
    settledTime: isFullyReceived ? (project.settledTime || now) : null,
    archivedTime: isArchived ? (project.archivedTime || now) : null
  };
}

// 资金计算同步接口
async function syncFinancials(params) {
  const { projectId } = params;
  if (!projectId) return { code: 400, message: '缺少项目 ID' };

  try {
    const projectDoc = await db.collection('projects').doc(projectId).get();
    if (!projectDoc.data) return { code: 404, message: '项目不存在' };
    
    const project = projectDoc.data;
    const financials = calculateFinancials(project.amount, project.receivedAmount, project.costs, project.subProjects);
    const lifecycle = project.type === 'normal' && !project.isHistorical
      ? buildNormalProjectLifecycle(project)
      : {};
    
    await db.collection('projects').doc(projectId).update({
      data: {
        ...financials,
        ...lifecycle,
        updateTime: db.serverDate()
      }
    });
    
    return { code: 0, message: '同步成功', data: { ...financials, ...lifecycle } };
  } catch (err) {
    console.error('同步资金失败:', err);
    return { code: 500, message: '同步失败', error: err.message };
  }
}

// 历史数据同步接口
async function syncHistoryFinancials(params) {
  const { projectId } = params;
  try {
    let query = db.collection('projects');
    if (projectId) {
      query = query.doc(projectId);
    }
    
    const res = await query.get();
    const projects = Array.isArray(res.data) ? res.data : [res.data];
    
    let successCount = 0;
    let failCount = 0;
    const failures = [];

    for (const project of projects) {
      try {
        const amount = project.amount || 0;
        const receivedAmount = project.receivedAmount !== undefined ? project.receivedAmount : 0;
        
        // 历史成本项默认设为已结清
        const updatedCosts = (project.costs || []).map(cost => ({
          ...cost,
          isSettled: cost.isSettled !== undefined ? cost.isSettled : true
        }));
        const subProjects = project.subProjects || [];

        const financials = calculateFinancials(amount, receivedAmount, updatedCosts, subProjects);
        
        await db.collection('projects').doc(project._id).update({
          data: {
            receivedAmount,
            costs: updatedCosts,
            ...financials,
            updateTime: db.serverDate()
          }
        });
        successCount++;
      } catch (err) {
        failCount++;
        failures.push({ id: project._id, reason: err.message });
      }
    }
    
    return { 
      code: 0, 
      message: '同步完成', 
      data: { successCount, failCount, failures } 
    };
  } catch (err) {
    console.error('历史数据同步失败:', err);
    return { code: 500, message: '同步失败', error: err.message };
  }
}

// 安全校验：拦截特殊字符
const isSafeInput = (str) => {
  if (!str) return true;
  const unsafePattern = /[<>{}[\]\\^%`|]/;
  return !unsafePattern.test(str);
};

function normalizeSupplier(value) {
  const supplier = String(value ?? '').trim();
  const emptyValues = new Set(['', 'none', 'null', 'undefined', 'n/a', '无']);
  return emptyValues.has(supplier.toLowerCase()) ? '无' : supplier;
}

function normalizeProjectDeleteIds(params = {}) {
  const values = Array.isArray(params.ids) ? params.ids : [params.id];
  return Array.from(new Set(values
    .map(value => String(value || '').trim().slice(0, 80))
    .filter(Boolean)));
}

function collectCloudFileIds(value, target = new Set(), visited = new Set()) {
  if (typeof value === 'string') {
    if (value.startsWith('cloud://')) target.add(value);
    return target;
  }
  if (!value || typeof value !== 'object' || visited.has(value)) return target;
  visited.add(value);
  if (Array.isArray(value)) {
    value.forEach(item => collectCloudFileIds(item, target, visited));
    return target;
  }
  Object.keys(value).forEach(key => collectCloudFileIds(value[key], target, visited));
  return target;
}

function isMissingProjectFileError(item) {
  const message = String(item && (item.errMsg || item.message) || '');
  return /not\s*(exist|found)|不存在/i.test(message);
}

async function deleteProjectCloudFiles(fileIds) {
  const uniqueIds = Array.from(new Set(fileIds || []));
  const batchSize = 50;
  for (let index = 0; index < uniqueIds.length; index += batchSize) {
    const batch = uniqueIds.slice(index, index + batchSize);
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const result = await cloud.deleteFile({ fileList: batch });
        const failed = (result.fileList || [])
          .filter(item => Number(item.status) !== 0 && !isMissingProjectFileError(item));
        if (failed.length) throw new Error(`有 ${failed.length} 个项目文件清理失败`);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) throw lastError;
  }
  return uniqueIds.length;
}

async function getRecordsByValues(collectionName, field, values) {
  const records = [];
  const batchSize = 20;
  const pageSize = 1000;
  const _ = db.command;
  for (let index = 0; index < values.length; index += batchSize) {
    const batch = values.slice(index, index + batchSize);
    let offset = 0;
    while (true) {
      const result = await db.collection(collectionName)
        .where({ [field]: _.in(batch) })
        .skip(offset)
        .limit(pageSize)
        .get();
      const page = result.data || [];
      records.push(...page);
      if (page.length < pageSize) break;
      offset += pageSize;
    }
  }
  return records;
}

async function removeRecords(collectionName, records) {
  const ids = Array.from(new Set((records || []).map(item => item && item._id).filter(Boolean)));
  const batchSize = 20;
  for (let index = 0; index < ids.length; index += batchSize) {
    const batch = ids.slice(index, index + batchSize);
    await Promise.all(batch.map(id => db.collection(collectionName).doc(id).remove()));
  }
  return ids.length;
}

async function deleteProjects(params, currentUser) {
  const ids = normalizeProjectDeleteIds(params);
  if (!ids.length) return { code: 400, message: '请选择要删除的项目' };
  if (ids.length > 1000) return { code: 400, message: '单次最多删除 1000 个项目' };

  try {
    const projects = await getRecordsByValues('projects', '_id', ids);
    if (!projects.length) return { code: 404, message: '所选项目不存在或已删除' };
    const projectIds = projects.map(item => item._id);
    const relatedCollectionNames = [
      'project_vouchers',
      'project_contracts',
      'project_previews',
      'project_cases',
      'project_quotations',
      SERVICE_RECORDS_COLLECTION,
      PROJECT_CHANGE_EVENT_COLLECTION,
      NOTIFICATION_COLLECTION
    ];
    const relatedEntries = await Promise.all(relatedCollectionNames.map(async collectionName => ({
      collectionName,
      records: await getRecordsByValues(collectionName, 'projectId', projectIds)
    })));

    const fileIds = new Set();
    projects.forEach(project => collectCloudFileIds(project, fileIds));
    relatedEntries.forEach(entry => entry.records.forEach(record => collectCloudFileIds(record, fileIds)));

    // 云文件先清理；如失败则保留数据库记录，管理员可直接重试删除。
    const deletedFiles = await deleteProjectCloudFiles(Array.from(fileIds));
    const deletedRelated = {};
    for (const entry of relatedEntries) {
      deletedRelated[entry.collectionName] = await removeRecords(entry.collectionName, entry.records);
    }
    const deletedProjects = await removeRecords('projects', projects);

    console.log('超级管理员批量删除项目完成', {
      operatorId: currentUser.id,
      projectIds,
      deletedProjects,
      deletedFiles,
      deletedRelated
    });
    return {
      code: 0,
      message: '项目删除成功',
      data: { deletedProjects, deletedFiles, deletedRelated }
    };
  } catch (err) {
    console.error('批量删除项目失败:', err);
    return { code: 500, message: `删除失败：${err.message || '未知错误'}`, error: err.message };
  }
}

const MERGE_MODE = Object.freeze({
  CREATE_NEW: 'create_new',
  MERGE_INTO_EXISTING: 'merge_into_existing'
});
const MERGE_REBIND_COLLECTIONS = [
  'project_contracts',
  'project_previews',
  'project_cases',
  'project_quotations',
  PROJECT_CHANGE_EVENT_COLLECTION,
  NOTIFICATION_COLLECTION
];

/**
 * 校验并整理待合并的常规项目：确保均为同一客户、同数据域的常规项目，并汇总每单成本与日期
 * @param {Array<string>} rawIds 前端传入的项目 ID 列表
 * @param {Object} access 当前用户数据域上下文
 * @returns {Promise<Object>} 校验结果（含 sourceClient、projects、existingLongTermProjects 或 error）
 */
async function validateMergeSourceProjects(rawIds, access) {
  const projectIds = Array.from(new Set(
    (Array.isArray(rawIds) ? rawIds : [])
      .map(id => String(id || '').trim().slice(0, 80))
      .filter(Boolean)
  ));
  if (!projectIds.length) {
    return { error: { code: 400, message: '请选择需要合并的常规项目' } };
  }
  if (projectIds.length > 100) {
    return { error: { code: 400, message: '单次最多合并 100 个常规项目' } };
  }

  const fetchedProjects = await getRecordsByValues('projects', '_id', projectIds);
  const scopedProjects = fetchedProjects.filter(p => (p.dataScope || DATA_SCOPE.REAL) === access.dataScope);
  if (scopedProjects.length !== projectIds.length) {
    return { error: { code: 404, message: '部分所选项目不存在、已删除或无权访问，请刷新列表后重试' } };
  }

  const invalidType = scopedProjects.find(p => isRecurringOverviewProject(p) || p.type === 'historical');
  if (invalidType) {
    return { error: { code: 400, message: `项目“${invalidType.name || invalidType._id}”不是常规项目，仅支持合并常规项目` } };
  }

  // 同客户强校验：优先校验 clientId 一致，其次校验客户名称一致
  const clientIds = new Set(scopedProjects.map(p => String(p.clientId || '').trim()).filter(Boolean));
  const clientNames = new Set(scopedProjects.map(p => String(p.client || '').trim()).filter(Boolean));
  if (clientIds.size > 1 || clientNames.size > 1) {
    return { error: { code: 400, message: '仅支持合并同一客户的常规项目，请检查所选项目的客户名称' } };
  }
  const sourceClientId = Array.from(clientIds)[0] || '';
  const sourceClientName = Array.from(clientNames)[0] || '';
  if (!sourceClientName) {
    return { error: { code: 400, message: '所选项目缺少客户名称，请先补全客户信息后再合并' } };
  }

  // 查询该客户名下已有的活跃长期项目（支持直接并入）
  const allLongTerm = await fetchAllRecords({ dataScope: access.dataScope, type: 'long_term' }, null, 'projects');
  const existingLongTermProjects = allLongTerm
    .filter(p => p.status !== 'terminated')
    .filter(p => {
      const pClientId = String(p.clientId || '').trim();
      const pClientName = String(p.client || '').trim();
      if (sourceClientId && pClientId) return pClientId === sourceClientId;
      return pClientName === sourceClientName;
    })
    .map(p => {
      const enriched = enrichProjectFinancials(p);
      const costCents = moneyToCents(enriched.payableAmount || enriched.costAmount || 0);
      const paidCents = moneyToCents(enriched.paidAmount !== undefined ? enriched.paidAmount : costCents);
      return {
        id: enriched._id,
        name: enriched.name || enriched.client || sourceClientName,
        client: enriched.client || sourceClientName,
        clientId: enriched.clientId || '',
        status: enriched.status || 'in_cooperation',
        serviceRecordsCount: Number(enriched.serviceRecordsCount) || 0,
        amount: Number(enriched.amount) || 0,
        receivedAmount: Number(enriched.receivedAmount) || 0,
        unreceivedAmount: Number(enriched.unreceivedAmount) || 0,
        costAmount: centsToMoney(costCents),
        paidAmount: centsToMoney(paidCents),
        unpaidCostAmount: centsToMoney(Math.max(0, costCents - paidCents)),
        profitAmount: Number(enriched.profitAmount) || 0,
        profitRate: Number(enriched.profitRate) || 0
      };
    });

  const sampleProject = scopedProjects.find(p => p.clientId) || scopedProjects[0];
  return {
    projectIds,
    projects: scopedProjects,
    existingLongTermProjects,
    sourceClient: {
      clientId: sourceClientId,
      name: sourceClientName,
      role: String(sampleProject.role || sampleProject.clientRole || '').trim(),
      source: String(sampleProject.source || sampleProject.clientSource || '').trim()
    }
  };
}

/**
 * 将单个常规项目转换为待写入的服务记录数据结构（含成本字段映射、凭证与完工图分离保留）
 * @param {Object} project 常规项目文档
 * @param {Array<string>} voucherFileIds 从 project_vouchers 提取的凭证 fileId 列表
 * @returns {Object} 转换后的财务与服务记录明细
 */
function buildConvertedServiceRecord(project, voucherFileIds) {
  const rawCosts = [];
  if (Array.isArray(project.costs)) rawCosts.push(...project.costs);
  if (Array.isArray(project.subProjects)) {
    project.subProjects.forEach((sp) => {
      if (Array.isArray(sp.costs)) rawCosts.push(...sp.costs);
    });
  }
  const normalizedCosts = rawCosts.map((c, idx) => {
    const cat = normalizeCostCategory(c);
    const supplierText = normalizeSupplier(c.supplier);
    const remark = String(c.remark || (supplierText !== '无' ? supplierText : '') || '').trim();
    return {
      id: c.id || `cost-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      category: cat.categoryLabel,
      categoryCode: cat.categoryCode,
      categoryLabel: cat.categoryLabel,
      amount: Number(c.amount) || 0,
      remark,
      voucherFileIds: Array.isArray(c.voucherFileIds) ? c.voucherFileIds.filter(Boolean) : [],
      settled: normalizeCostSettled(c.isSettled !== undefined ? c.isSettled : c.settled, true)
    };
  });

  const financials = calculateFinancials(
    project.amount,
    project.receivedAmount,
    project.costs,
    project.subProjects
  );
  const receivableCents = moneyToCents(project.amount || 0);
  const receivedCents = moneyToCents(project.receivedAmount || 0);
  const unreceivedCents = Math.max(0, receivableCents - receivedCents);
  const costCents = moneyToCents(financials.payableAmount || 0);
  const paidCostCents = moneyToCents(financials.paidAmount || 0);
  const unpaidCostCents = Math.max(0, costCents - paidCostCents);
  const profitCents = receivableCents - costCents;
  const profitRate = receivableCents > 0
    ? Number(((profitCents / receivableCents) * 100).toFixed(2))
    : 0;

  // 提取常规项目交付日期（YYYY-MM-DD）
  const rawDate = project.latestServiceDate || project.startDate || project.completionTime || (project.period && project.period[1]);
  let serviceDate = '';
  if (rawDate) {
    const raw = rawDate.$date || rawDate;
    const matched = String(raw).match(/^\d{4}-\d{2}-\d{2}/);
    if (matched) serviceDate = matched[0];
    else {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) serviceDate = getBeijingToday(parsed.getTime());
    }
  }
  if (!serviceDate) serviceDate = getServerDateOnly();

  const mergedVoucherIds = Array.from(new Set([
    ...(Array.isArray(voucherFileIds) ? voucherFileIds : []),
    ...(Array.isArray(project.vouchers) ? project.vouchers : [])
  ].filter(Boolean)));
  const completionImageFileIds = Array.isArray(project.completionImageFileIds)
    ? Array.from(new Set(project.completionImageFileIds.filter(Boolean)))
    : [];

  return {
    serviceDate,
    scene: project.scene || 'daily_maintenance',
    content: String(project.name || '').trim() || SERVICE_SCENE_LABELS[project.scene] || '日常维护',
    costs: normalizedCosts,
    voucherFileIds: mergedVoucherIds,
    completionImageFileIds,
    receivableCents,
    receivedCents,
    unreceivedCents,
    costCents,
    paidCostCents,
    unpaidCostCents,
    profitCents,
    profitRate,
    isSettled: unreceivedCents === 0
  };
}

/**
 * 合并前数据预览接口：返回汇总指标、逐条待合并明细、附件统计及同客户已有长期项目
 * @param {Object} params { projectIds }
 * @param {Object} access 当前用户数据域上下文
 */
async function previewMergeNormalToLongTerm(params, access) {
  try {
    const validated = await validateMergeSourceProjects(params && params.projectIds, access);
    if (validated.error) return validated.error;
    const { projectIds, projects, existingLongTermProjects, sourceClient } = validated;

    if (projects.length < 2 && !existingLongTermProjects.length) {
      return { code: 400, message: '新建长期项目至少需要选择 2 个同一客户的常规项目' };
    }

    const [vouchers, contracts, previews, cases, quotations] = await Promise.all([
      getRecordsByValues('project_vouchers', 'projectId', projectIds),
      getRecordsByValues('project_contracts', 'projectId', projectIds),
      getRecordsByValues('project_previews', 'projectId', projectIds),
      getRecordsByValues('project_cases', 'projectId', projectIds),
      getRecordsByValues('project_quotations', 'projectId', projectIds)
    ]);

    const vouchersByProject = new Map();
    vouchers.forEach((v) => {
      const pid = String(v.projectId || '');
      if (!vouchersByProject.has(pid)) vouchersByProject.set(pid, []);
      if (v.fileId) vouchersByProject.get(pid).push(v.fileId);
    });
    const countByProject = (list) => {
      const map = new Map();
      list.forEach((item) => {
        const pid = String(item.projectId || '');
        map.set(pid, (map.get(pid) || 0) + 1);
      });
      return map;
    };
    const contractCountMap = countByProject(contracts);
    const previewCountMap = countByProject(previews);
    const caseCountMap = countByProject(cases);
    const quotationCountMap = countByProject(quotations);

    let totalAmountCents = 0;
    let totalReceivedCents = 0;
    let totalUnreceivedCents = 0;
    let totalCostCents = 0;
    let totalPaidCostCents = 0;
    let totalUnpaidCostCents = 0;
    let totalVouchers = 0;
    let totalCompletionImages = 0;

    const items = projects.map((project) => {
      const converted = buildConvertedServiceRecord(project, vouchersByProject.get(project._id) || []);
      totalAmountCents += converted.receivableCents;
      totalReceivedCents += converted.receivedCents;
      totalUnreceivedCents += converted.unreceivedCents;
      totalCostCents += converted.costCents;
      totalPaidCostCents += converted.paidCostCents;
      totalUnpaidCostCents += converted.unpaidCostCents;
      totalVouchers += converted.voucherFileIds.length;
      totalCompletionImages += converted.completionImageFileIds.length;

      return {
        id: project._id,
        name: project.name || converted.content,
        serviceDate: converted.serviceDate,
        scene: converted.scene,
        sceneLabel: SERVICE_SCENE_LABELS[converted.scene] || converted.scene,
        content: converted.content,
        status: project.status || 'completed',
        statusLabel: PROJECT_STATUS_LABELS[project.status] || project.statusLabel || '已交付',
        amount: centsToMoney(converted.receivableCents),
        receivedAmount: centsToMoney(converted.receivedCents),
        unreceivedAmount: centsToMoney(converted.unreceivedCents),
        costAmount: centsToMoney(converted.costCents),
        paidCostAmount: centsToMoney(converted.paidCostCents),
        unpaidCostAmount: centsToMoney(converted.unpaidCostCents),
        profitAmount: centsToMoney(converted.profitCents),
        profitRate: converted.profitRate,
        costsCount: converted.costs.length,
        voucherCount: converted.voucherFileIds.length,
        completionImageCount: converted.completionImageFileIds.length,
        contractCount: contractCountMap.get(project._id) || 0,
        previewCount: previewCountMap.get(project._id) || 0,
        caseCount: caseCountMap.get(project._id) || 0,
        quotationCount: quotationCountMap.get(project._id) || 0
      };
    }).sort((a, b) => b.serviceDate.localeCompare(a.serviceDate) || String(b.id).localeCompare(String(a.id)));

    const totalProfitCents = totalAmountCents - totalCostCents;
    const profitRate = totalAmountCents > 0
      ? Number(((totalProfitCents / totalAmountCents) * 100).toFixed(2))
      : 0;
    const canCreateNew = projects.length >= 2;
    const defaultMode = existingLongTermProjects.length > 0
      ? MERGE_MODE.MERGE_INTO_EXISTING
      : MERGE_MODE.CREATE_NEW;

    return {
      code: 0,
      message: '预览查询成功',
      data: {
        sourceClient,
        items,
        existingLongTermProjects,
        canCreateNew,
        defaultMode,
        defaultTargetProjectId: existingLongTermProjects[0] ? existingLongTermProjects[0].id : '',
        selectedSummary: {
          count: items.length,
          totalAmount: centsToMoney(totalAmountCents),
          receivedAmount: centsToMoney(totalReceivedCents),
          unreceivedAmount: centsToMoney(totalUnreceivedCents),
          totalCost: centsToMoney(totalCostCents),
          paidCost: centsToMoney(totalPaidCostCents),
          unpaidCost: centsToMoney(totalUnpaidCostCents),
          profitAmount: centsToMoney(totalProfitCents),
          profitRate,
          totalVouchers,
          totalCompletionImages,
          totalContracts: contracts.length,
          totalPreviews: previews.length,
          totalCases: cases.length,
          totalQuotations: quotations.length
        }
      }
    };
  } catch (error) {
    console.error('预览合并常规项目失败:', error);
    return { code: 500, message: `预览失败：${error.message || '请稍后重试'}`, error: error.message };
  }
}

/**
 * 执行多个常规项目合并为一个长期项目（支持新建或并入已有长期项目，支持客户重命名并写入客户表，带完整失败回滚）
 * @param {Object} params { projectIds, mode, targetProjectId, targetName, confirmClientRename }
 * @param {Object} currentUser 当前超级管理员用户
 * @param {Object} access 当前用户数据域上下文
 */
async function mergeNormalToLongTerm(params, currentUser, access) {
  const validated = await validateMergeSourceProjects(params && params.projectIds, access);
  if (validated.error) return validated.error;
  const { projectIds, projects, existingLongTermProjects, sourceClient } = validated;

  const mode = params && params.mode === MERGE_MODE.MERGE_INTO_EXISTING
    ? MERGE_MODE.MERGE_INTO_EXISTING
    : MERGE_MODE.CREATE_NEW;
  const targetProjectId = String((params && params.targetProjectId) || '').trim();
  const targetName = String((params && params.targetName) || sourceClient.name).trim().slice(0, 80);
  const confirmClientRename = Boolean(params && params.confirmClientRename);

  if (!targetName || !isSafeInput(targetName)) {
    return { code: 400, message: '请输入有效的长期项目名称（不含非法字符）' };
  }
  if (mode === MERGE_MODE.CREATE_NEW && projects.length < 2) {
    return { code: 400, message: '新建长期项目至少需要选择 2 个同一客户的常规项目' };
  }

  let existingTargetDoc = null;
  if (mode === MERGE_MODE.MERGE_INTO_EXISTING) {
    if (!targetProjectId) return { code: 400, message: '请选择要并入的目标长期项目' };
    const allowedTarget = existingLongTermProjects.find(item => item.id === targetProjectId);
    if (!allowedTarget) {
      return { code: 404, message: '目标长期项目不存在或不属于同一客户' };
    }
    const targetRes = await db.collection('projects')
      .where({ _id: targetProjectId, dataScope: access.dataScope, type: 'long_term' })
      .limit(1)
      .get();
    existingTargetDoc = (targetRes.data || [])[0] || null;
    if (!existingTargetDoc) return { code: 404, message: '目标长期项目不存在或已删除' };
  }

  const isRenamed = targetName !== sourceClient.name;
  if (isRenamed && !confirmClientRename) {
    return { code: 400, message: '您修改了客户名称，请先确认是否同步修改并写入新客户名称' };
  }

  // 解析/创建目标客户快照：若名称修改且客户库中无该活跃客户，则自动新增一条客户记录
  let createdClientId = '';
  let finalClient = {
    clientId: sourceClient.clientId,
    client: sourceClient.name,
    role: sourceClient.role || 'customer',
    source: sourceClient.source || 'old_client',
    clientSnapshotVersion: 1
  };
  let sourceClientDoc = null;
  if (sourceClient.clientId) {
    const snap = await applyCanonicalClientSnapshot({ clientId: sourceClient.clientId });
    if (!snap.error && snap.client) {
      sourceClientDoc = snap.client;
      finalClient = {
        clientId: snap.params.clientId,
        client: snap.params.client,
        role: snap.params.role || finalClient.role,
        source: snap.params.source || finalClient.source,
        clientSnapshotVersion: snap.params.clientSnapshotVersion || 1
      };
    }
  }

  if (isRenamed) {
    const _ = db.command;
    const normalizedTarget = targetName.trim().toLowerCase();
    const clientScopeWhere = access.dataScope === DATA_SCOPE.REAL
      ? _.or([
        { dataScope: DATA_SCOPE.REAL },
        { dataScope: _.exists(false) },
        { dataScope: '' },
        { dataScope: null }
      ])
      : { dataScope: access.dataScope };
    const allClients = await fetchAllRecords(clientScopeWhere, null, 'clients');
    const matchedClient = allClients.find(c => (
      c.status !== 'deleted'
      && c.status !== 'deleting'
      && (String(c.normalizedName || '').trim().toLowerCase() === normalizedTarget
        || String(c.name || '').trim().toLowerCase() === normalizedTarget)
    ));
    if (matchedClient) {
      finalClient = {
        clientId: matchedClient._id,
        client: String(matchedClient.name || targetName).trim(),
        role: String(matchedClient.roleCode || matchedClient.role || finalClient.role || 'customer').trim(),
        source: String(matchedClient.source || finalClient.source || 'old_client').trim(),
        clientSnapshotVersion: Math.max(1, Number(matchedClient.version) || 1)
      };
    } else {
      const inheritedRole = finalClient.role || 'customer';
      const inheritedSource = finalClient.source || 'old_client';
      const newClientRes = await db.collection('clients').add({
        data: {
          name: targetName,
          normalizedName: normalizedTarget,
          phone: String((sourceClientDoc && sourceClientDoc.phone) || '').trim(),
          companyName: String((sourceClientDoc && sourceClientDoc.companyName) || '').trim(),
          role: inheritedRole,
          roleCode: inheritedRole,
          source: inheritedSource,
          paymentCycle: String((sourceClientDoc && sourceClientDoc.paymentCycle) || '').trim(),
          description: `合并长期项目时新增（原客户：${sourceClient.name}）`,
          status: 'active',
          dataScope: access.dataScope,
          version: 1,
          createdBy: currentUser.id || currentUser._id || '',
          createdByName: currentUser.nickname || currentUser.username || '管理员',
          createdAt: db.serverDate(),
          updateTime: db.serverDate()
        }
      });
      createdClientId = newClientRes._id;
      finalClient = {
        clientId: createdClientId,
        client: targetName,
        role: inheritedRole,
        source: inheritedSource,
        clientSnapshotVersion: 1
      };
    }
  }

  // 读取待迁移的发票凭证与关联表记录
  const vouchers = await getRecordsByValues('project_vouchers', 'projectId', projectIds);
  const vouchersByProject = new Map();
  vouchers.forEach((v) => {
    const pid = String(v.projectId || '');
    if (!vouchersByProject.has(pid)) vouchersByProject.set(pid, []);
    if (v.fileId) vouchersByProject.get(pid).push(v.fileId);
  });

  const relatedByCollection = await Promise.all(MERGE_REBIND_COLLECTIONS.map(async (collectionName) => ({
    collectionName,
    records: await getRecordsByValues(collectionName, 'projectId', projectIds)
  })));

  const convertedEntries = projects.map((project) => ({
    sourceProject: project,
    converted: buildConvertedServiceRecord(project, vouchersByProject.get(project._id) || [])
  }));
  const sortedDates = convertedEntries.map(e => e.converted.serviceDate).filter(Boolean).sort();
  const earliestDate = sortedDates[0] || getServerDateOnly();
  const latestDate = sortedDates[sortedDates.length - 1] || earliestDate;

  // 记录变更轨迹用于异常回滚
  let createdProjectId = '';
  let finalProjectId = mode === MERGE_MODE.MERGE_INTO_EXISTING ? existingTargetDoc._id : '';
  const createdRecordIds = [];
  const reboundDocs = [];
  let updatedExistingTarget = false;
  let updatedExistingRecordClientDocs = [];
  const baseRecordsBeforeMerge = mode === MERGE_MODE.MERGE_INTO_EXISTING
    ? await fetchAllRecords({ projectId: existingTargetDoc._id, dataScope: access.dataScope })
    : [];

  try {
    const nowIso = new Date().toISOString();
    // 1. 创建新长期项目或更新已有长期项目归属信息
    if (mode === MERGE_MODE.CREATE_NEW) {
      const sample = projects[0];
      const newProjectData = {
        name: targetName,
        type: 'long_term',
        typeLabel: '长期',
        status: 'in_cooperation',
        statusLabel: '合作中',
        dataScope: access.dataScope,
        clientId: finalClient.clientId,
        client: finalClient.client,
        role: finalClient.role,
        clientRole: finalClient.role,
        source: finalClient.source,
        clientSource: finalClient.source,
        clientSnapshotVersion: finalClient.clientSnapshotVersion,
        scene: sample.scene || 'daily_maintenance',
        startDate: earliestDate,
        completedTime: latestDate,
        latestServiceDate: latestDate,
        period: [earliestDate, latestDate],
        staffCount: Number(sample.staffCount) || 1,
        desc: `由 ${projects.length} 个常规项目合并生成`,
        costs: [],
        subProjects: [],
        amount: 0,
        receivedAmount: 0,
        unreceivedAmount: 0,
        payableAmount: 0,
        paidAmount: 0,
        costAmount: 0,
        profitAmount: 0,
        profitRate: 0,
        serviceRecordsCount: 0,
        amountEditCount: 0,
        mergedFromProjectIds: projectIds,
        creationChannel: CREATION_CHANNEL.MINIPROGRAM,
        creationChannelLabel: getCreationChannelLabel(CREATION_CHANNEL.MINIPROGRAM),
        creatorId: currentUser.id || currentUser._id || '',
        creatorName: currentUser.nickname || currentUser.username || '管理员',
        createdAt: nowIso,
        createTime: db.serverDate(),
        updateTime: db.serverDate()
      };
      const addProjRes = await db.collection('projects').add({ data: newProjectData });
      createdProjectId = addProjRes._id;
      finalProjectId = createdProjectId;
    } else {
      const mergedIds = Array.from(new Set([
        ...(Array.isArray(existingTargetDoc.mergedFromProjectIds) ? existingTargetDoc.mergedFromProjectIds : []),
        ...projectIds
      ]));
      const targetPatch = {
        mergedFromProjectIds: mergedIds,
        updateTime: db.serverDate()
      };
      const existingStart = String(existingTargetDoc.startDate || '').slice(0, 10);
      const existingLatest = String(existingTargetDoc.latestServiceDate || '').slice(0, 10);
      if (!existingStart || earliestDate < existingStart) targetPatch.startDate = earliestDate;
      if (!existingLatest || latestDate > existingLatest) targetPatch.latestServiceDate = latestDate;
      if (isRenamed) {
        targetPatch.name = targetName;
        targetPatch.client = finalClient.client;
        targetPatch.clientId = finalClient.clientId;
        targetPatch.role = finalClient.role;
        targetPatch.clientRole = finalClient.role;
        targetPatch.source = finalClient.source;
        targetPatch.clientSource = finalClient.source;
        targetPatch.clientSnapshotVersion = finalClient.clientSnapshotVersion;
      }
      await db.collection('projects').doc(finalProjectId).update({ data: targetPatch });
      updatedExistingTarget = true;

      // 若并入已有长期项目且修改了客户名，同步更新该项目既有服务记录上的客户名称
      if (isRenamed && baseRecordsBeforeMerge.length) {
        updatedExistingRecordClientDocs = baseRecordsBeforeMerge.map(r => ({
          id: r._id,
          clientId: r.clientId || '',
          clientName: r.clientName || ''
        }));
        for (const r of baseRecordsBeforeMerge) {
          await db.collection(SERVICE_RECORDS_COLLECTION).doc(r._id).update({
            data: {
              clientId: finalClient.clientId,
              clientName: finalClient.client,
              updatedAt: db.serverDate()
            }
          });
        }
      }
    }

    // 2. 逐条写入服务记录（包含独立的 completionImageFileIds 完工图字段）
    for (const entry of convertedEntries) {
      const { sourceProject, converted } = entry;
      const recordDoc = {
        projectId: finalProjectId,
        sourceProjectId: sourceProject._id,
        dataScope: access.dataScope,
        serviceDate: converted.serviceDate,
        scene: converted.scene,
        content: converted.content,
        clientId: finalClient.clientId,
        clientName: finalClient.client,
        clientPhone: '',
        clientCompany: '',
        costs: converted.costs,
        costAmount: centsToMoney(converted.costCents),
        voucherFileIds: converted.voucherFileIds,
        completionImageFileIds: converted.completionImageFileIds,
        receivableAmount: centsToMoney(converted.receivableCents),
        receivedAmount: centsToMoney(converted.receivedCents),
        unreceivedAmount: centsToMoney(converted.unreceivedCents),
        isSettled: converted.isSettled,
        createdAt: sourceProject.createTime || db.serverDate(),
        createdTimestamp: sourceProject.createdAt ? (new Date(sourceProject.createdAt).getTime() || Date.now()) : Date.now(),
        createdBy: currentUser.id || currentUser._id || '',
        createdByName: currentUser.nickname || currentUser.username || '管理员'
      };
      const addRecRes = await db.collection(SERVICE_RECORDS_COLLECTION).add({ data: recordDoc });
      createdRecordIds.push(addRecRes._id);
    }

    // 3. 改绑合同、预览图、案例、报价、变更记录与通知的 projectId
    for (const group of relatedByCollection) {
      for (const doc of group.records) {
        await db.collection(group.collectionName).doc(doc._id).update({
          data: {
            projectId: finalProjectId,
            updateTime: db.serverDate()
          }
        });
        reboundDocs.push({ collectionName: group.collectionName, id: doc._id, oldProjectId: doc.projectId });
      }
    }

    // 4. 重算目标长期项目财务数据，并做合并前后金额守恒校验
    const updatedProject = await recalculateLongTermProjectFinancials(finalProjectId);
    const expectedAddedAmountCents = convertedEntries.reduce((s, e) => s + e.converted.receivableCents, 0);
    const expectedAddedCostCents = convertedEntries.reduce((s, e) => s + e.converted.costCents, 0);
    const baseAmountCents = baseRecordsBeforeMerge.reduce((s, r) => s + moneyToCents(r.receivableAmount || 0), 0);
    const baseCostCents = baseRecordsBeforeMerge.reduce((s, r) => s + moneyToCents(r.costAmount || 0), 0);
    const initialContractCents = existingTargetDoc
      ? moneyToCents(existingTargetDoc.initialContractAmount || existingTargetDoc.contractTotalAmount || 0)
      : 0;
    const expectedFinalAmountCents = Math.max(initialContractCents, initialContractCents + baseAmountCents + expectedAddedAmountCents);
    const expectedFinalCostCents = baseCostCents + expectedAddedCostCents;
    if (
      !updatedProject
      || moneyToCents(updatedProject.amount) !== expectedFinalAmountCents
      || moneyToCents(updatedProject.costAmount) !== expectedFinalCostCents
    ) {
      throw new Error('合并后金额守恒校验未通过，已自动取消本次合并');
    }

    // 5. 全部核对无误后，再清理原常规项目文档及已迁入服务记录的 project_vouchers 文档（不删云文件）
    await removeRecords('project_vouchers', vouchers);
    await removeRecords('projects', projects);

    // 记录操作审计日志（失败不影响主流程）
    try {
      await db.collection('operation_logs').add({
        data: {
          user_id: currentUser.id || currentUser._id || '',
          username: currentUser.username || '',
          nickname: currentUser.nickname || '',
          action: 'merge_normal_to_long_term',
          module: 'project',
          target_id: finalProjectId,
          detail: {
            mode,
            sourceProjectIds: projectIds,
            sourceClientName: sourceClient.name,
            targetName,
            clientRenamed: isRenamed,
            createdClientId
          },
          dataScope: access.dataScope,
          create_timestamp: Date.now(),
          create_time: db.serverDate()
        }
      });
    } catch (logErr) {
      console.warn('记录合并审计日志失败:', logErr);
    }

    return {
      code: 0,
      message: mode === MERGE_MODE.MERGE_INTO_EXISTING ? '已成功并入长期项目' : '已成功合并为长期项目',
      data: {
        projectId: finalProjectId,
        mode,
        mergedCount: projects.length,
        clientRenamed: isRenamed,
        createdNewClient: Boolean(createdClientId),
        project: updatedProject
      }
    };
  } catch (err) {
    console.error('合并常规项目失败，开始回滚:', err);
    // 按逆序回滚本次新建与改绑的数据，防止出现重复统计
    for (const item of reboundDocs.reverse()) {
      await db.collection(item.collectionName).doc(item.id).update({
        data: { projectId: item.oldProjectId }
      }).catch(() => {});
    }
    for (const recId of createdRecordIds) {
      await db.collection(SERVICE_RECORDS_COLLECTION).doc(recId).remove().catch(() => {});
    }
    if (createdProjectId) {
      await db.collection('projects').doc(createdProjectId).remove().catch(() => {});
    } else if (updatedExistingTarget && existingTargetDoc) {
      await db.collection('projects').doc(existingTargetDoc._id).update({
        data: {
          name: existingTargetDoc.name,
          client: existingTargetDoc.client,
          clientId: existingTargetDoc.clientId || '',
          role: existingTargetDoc.role || '',
          clientRole: existingTargetDoc.clientRole || existingTargetDoc.role || '',
          source: existingTargetDoc.source || '',
          clientSource: existingTargetDoc.clientSource || existingTargetDoc.source || '',
          clientSnapshotVersion: existingTargetDoc.clientSnapshotVersion || 1,
          mergedFromProjectIds: existingTargetDoc.mergedFromProjectIds || []
        }
      }).catch(() => {});
      for (const oldRec of updatedExistingRecordClientDocs) {
        await db.collection(SERVICE_RECORDS_COLLECTION).doc(oldRec.id).update({
          data: { clientId: oldRec.clientId, clientName: oldRec.clientName }
        }).catch(() => {});
      }
      await recalculateLongTermProjectFinancials(existingTargetDoc._id).catch(() => {});
    }
    if (createdClientId) {
      await db.collection('clients').doc(createdClientId).remove().catch(() => {});
    }
    const errMsg = String(err && err.message || '');
    if (/E11000|duplicate key/i.test(errMsg)) {
      return { code: 409, message: '合并失败：数据库存在同日唯一索引冲突，请先将 project_service_records 的 idx_project_date 改为普通索引后重试' };
    }
    return { code: 500, message: `合并失败：${errMsg || '请稍后重试'}`, error: errMsg };
  }
}

async function applyCanonicalClientSnapshot(params = {}) {
  const clientId = String(params.clientId || '').trim().slice(0, 80);
  if (!clientId) return { params };
  try {
    const client = (await db.collection('clients').doc(clientId).get()).data;
    if (!client || client.status === 'deleted' || client.status === 'deleting') {
      return { error: { code: 409, message: '所选客户不存在或已删除，请重新选择客户' } };
    }
    const roleCode = String(client.roleCode || client.role || '').trim();
    const source = String(client.source || '').trim();
    if (!client.name || !roleCode || !source) {
      return { error: { code: 409, message: '所选客户信息不完整，请先在客户管理中完善' } };
    }
    return {
      params: {
        ...params,
        clientId,
        client: String(client.name).trim(),
        role: roleCode,
        clientRole: roleCode,
        clientSource: source,
        source,
        clientSnapshotVersion: Math.max(1, Number(client.version) || 1)
      },
      client
    };
  } catch (error) {
    return { error: { code: 409, message: '所选客户不存在或无法读取，请重新选择客户' } };
  }
}

async function updateProject(params) {
  const canonical = await applyCanonicalClientSnapshot(params);
  if (canonical.error) return canonical.error;
  params = canonical.params;
  const { id, name, type, period, client, clientId, role, scene, staffCount, amount, receivedAmount, desc, costs, status, isHistorical, constructionPeriod, collectionPeriod, completionTime, startDate, negotiatingTime, constructingTime, completedTime, settlingTime, settledTime, isHasContract, isHasPreview, isHasVoucher, hasCompletionImages, completionImageFileIds, clientSource, subProjects } = params;

  if (!id) {
    return { code: 400, message: '缺少项目 ID' };
  }

  // 安全校验
  if (!isSafeInput(name) || !isSafeInput(client) || !isSafeInput(desc) || !isSafeInput(clientSource)) {
    return { code: 400, message: '输入包含非法字符' };
  }

  try {
    const projectDoc = await db.collection('projects').doc(id).get();
    if (!projectDoc.data) {
      return { code: 404, message: '项目不存在' };
    }
    const oldProject = projectDoc.data;

    // 补录单特殊逻辑：项目类型和项目状态不可修改
    if (oldProject.type === 'historical') {
      if (type && type !== oldProject.type) return { code: 403, message: '补录单项目类型不可修改' };
      if (status && status !== oldProject.status) return { code: 403, message: '补录单项目状态不可修改' };
    } else if (oldProject.type === 'long_term') {
      // 长期项目逻辑：项目类型禁止修改，但允许修改 period (因为结束日期会随系统时间自动更新)
      if (type && type !== oldProject.type) return { code: 403, message: '长期项目类型不可修改' };
      if (period && JSON.stringify(period) !== JSON.stringify(oldProject.period)) {
        return { code: 403, message: '长期项目项目周期不可手动修改' };
      }
    } else {
      // 常规项目逻辑：创建成功后，项目类型和三大周期禁止编辑
      const lockedFields = ['type', 'period', 'constructionPeriod', 'collectionPeriod'];
      const incomingFields = Object.keys(params).filter(key => (
        params[key] !== undefined
        && !['id', 'authToken', 'currentUser', 'requestSource', '_miniProgramState'].includes(key)
      ));
      const illegalChanges = incomingFields.filter(field => {
        if (!lockedFields.includes(field)) return false;
        const newValue = params[field];
        const oldValue = oldProject[field];
        if (Array.isArray(newValue) || (newValue && typeof newValue === 'object')) {
          return JSON.stringify(newValue) !== JSON.stringify(oldValue);
        }
        return newValue != oldValue;
      });

      if (illegalChanges.length > 0) {
        return { 
          code: 403, 
          message: '常规项目创建成功后，项目类型及三大周期禁止编辑',
          details: `非法修改了字段: ${illegalChanges.join(', ')}`
        };
      }
    }

    // 已结清状态权限控制
    const nextType = type || oldProject.type;
    const nextIsHistorical = isHistorical !== undefined ? !!isHistorical : !!oldProject.isHistorical;
    const shouldAutoStatus = nextType === 'normal' && !nextIsHistorical;
    if (status) {
      const allowedStatuses = getAllowedStatusesByType(nextType, nextIsHistorical);
      if (!allowedStatuses.includes(status)) {
        return { code: 400, message: '当前项目类型不支持该项目状态' };
      }
    }

    if (nextType === 'long_term') {
      const nextSubProjects = Array.isArray(subProjects) ? subProjects : (oldProject.subProjects || []);
      const hasFutureSubProjectDate = nextSubProjects.some(item => isFutureDateValue(item.startDate));
      if (hasFutureSubProjectDate) {
        return { code: 400, message: '长期项目子项目开始日期不能晚于当前日期' };
      }
    }

    if ([PROJECT_STATUS.CLOSED, PROJECT_STATUS.ARCHIVED].includes(oldProject.status) && oldProject.type !== 'historical') {
      const allowedFields = [
        'name',
        'desc',
        'costs',
        'vouchers',
        'isHasVoucher',
        'hasCompletionImages',
        'completionImageFileIds',
        'receivedAmount',
        'status',
        'startDate',
        'completionTime',
        'negotiatingTime',
        'constructingTime',
        'completedTime',
        'settlingTime',
        'settledTime',
        'archivedTime'
      ];
      const incomingFields = Object.keys(params).filter(key => (
        params[key] !== undefined
        && !['id', 'authToken', 'currentUser', 'requestSource', '_miniProgramState'].includes(key)
      ));
      
      // 只有当字段在不允许编辑的列表中，且其值与原值不同时，才视为非法操作
      const illegalChanges = incomingFields.filter(field => {
        if (allowedFields.includes(field)) return false;
        
        // 检查值是否真的发生了变化
        const newValue = params[field];
        const oldValue = oldProject[field];
        
        // 处理数组/对象比较
        if (Array.isArray(newValue) || (newValue && typeof newValue === 'object')) {
          return JSON.stringify(newValue) !== JSON.stringify(oldValue);
        }
        
        return newValue != oldValue;
      });

      if (illegalChanges.length > 0) {
        return { 
          code: 403, 
          message: '已结清或已归档项目仅可编辑：项目名称、项目描述、成本支出、凭证与完工图及已收账款',
          details: `非法修改了字段: ${illegalChanges.join(', ')}`
        };
      }
    }

    const updateData = {};
    // 订单金额修改限制逻辑
    if (amount !== undefined && parseFloat(amount) !== parseFloat(oldProject.amount || 0)) {
      const editCount = oldProject.amountEditCount || 0;
      if (editCount >= 1) {
        return { code: 403, message: '订单金额在创建后仅允许修改一次，当前已达到修改上限' };
      }
      updateData.amountEditCount = editCount + 1;
    }

    const updateDataFinal = {
      ...updateData,
      updateTime: db.serverDate()
    };

    if (name) updateDataFinal.name = name;
    if (type) updateDataFinal.type = type;
    if (period) updateDataFinal.period = period;
    if (client) updateDataFinal.client = client;
    if (clientId !== undefined) updateDataFinal.clientId = clientId;
    if (params.clientSnapshotVersion !== undefined) updateDataFinal.clientSnapshotVersion = params.clientSnapshotVersion;
    if (role) updateDataFinal.role = role;
    if (params.clientRole !== undefined) updateDataFinal.clientRole = params.clientRole;
    if (scene !== undefined) updateDataFinal.scene = scene;
    if (staffCount !== undefined) updateDataFinal.staffCount = staffCount;
    if (amount !== undefined) updateDataFinal.amount = amount;
    if (receivedAmount !== undefined) {
      if (receivedAmount > (amount || oldProject.amount)) {
        return { code: 400, message: '已收账款不可超过订单金额' };
      }
      updateDataFinal.receivedAmount = receivedAmount;
    }
    if (desc !== undefined) updateDataFinal.desc = desc;
    if (clientSource !== undefined) {
      updateDataFinal.clientSource = clientSource;
      updateDataFinal.source = clientSource;
    }
    
    if (costs && Array.isArray(costs)) {
      // 清洗成本数据，确保没有 NaN 或 undefined
      updateDataFinal.costs = costs.map((item, index) => {
        const category = normalizeCostCategory(item);
        const oldCost = oldProject.costs?.[index];
        return {
          id: item.id || oldCost?.id || (oldCost ? '' : `cost-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`),
          category: category.categoryLabel,
          categoryCode: category.categoryCode,
          categoryLabel: category.categoryLabel,
          supplier: normalizeSupplier(item.supplier),
          amount: isNaN(parseFloat(item.amount)) ? 0 : parseFloat(item.amount),
          isSettled: normalizeCostSettled(item.isSettled),
          isSettledLabel: getCostSettledLabel(item.isSettled)
        };
      });
    }
    
    if (status && !shouldAutoStatus) updateDataFinal.status = status;
    
    if (subProjects && Array.isArray(subProjects)) {
      updateDataFinal.subProjects = subProjects.map(sp => ({
        id: sp.id || Date.now() + Math.random(),
        content: sp.content || '',
        startDate: sp.startDate || '',
        amount: isNaN(parseFloat(sp.amount)) ? 0 : parseFloat(sp.amount),
        isHasVoucher: normalizeYesNo(sp.isHasVoucher),
        isHasVoucherLabel: getYesNoLabel(sp.isHasVoucher),
        vouchers: sp.vouchers || [],
        costs: (sp.costs || []).map(c => {
          const category = normalizeCostCategory(c);
          return {
            id: c.id || Date.now() + Math.random(),
            category: category.categoryLabel,
            categoryCode: category.categoryCode,
            categoryLabel: category.categoryLabel,
            supplier: normalizeSupplier(c.supplier),
            amount: isNaN(parseFloat(c.amount)) ? 0 : parseFloat(c.amount),
            isSettled: normalizeCostSettled(c.isSettled, false),
            isSettledLabel: getCostSettledLabel(c.isSettled, false)
          };
        })
      }));
    }
    
    // 历史数据相关字段
    if (isHistorical !== undefined) updateDataFinal.isHistorical = isHistorical;
    if (hasCompletionImages !== undefined) updateDataFinal.hasCompletionImages = normalizeYesNo(hasCompletionImages);
    if (completionImageFileIds !== undefined) updateDataFinal.completionImageFileIds = Array.isArray(completionImageFileIds) ? completionImageFileIds.filter(Boolean) : [];
    if (type) updateDataFinal.type = type;
    if (constructionPeriod !== undefined) updateDataFinal.constructionPeriod = constructionPeriod;
    if (collectionPeriod !== undefined) updateDataFinal.collectionPeriod = collectionPeriod;
    if (completionTime !== undefined) updateDataFinal.completionTime = completionTime;

    // 允许编辑交付日期：同步 startDate / completionTime，常规项目同步 period 便于列表年份筛选
    if (startDate !== undefined && startDate !== null && startDate !== '') {
      const normalizedStartDate = String(startDate).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedStartDate)) {
        return { code: 400, message: '交付日期格式不正确' };
      }
      if (isFutureDateValue(normalizedStartDate)) {
        return { code: 400, message: '交付日期不能晚于当前日期' };
      }
      updateDataFinal.startDate = normalizedStartDate;
      updateDataFinal.completionTime = normalizedStartDate;
      if (oldProject.type !== 'long_term') {
        updateDataFinal.period = [normalizedStartDate, normalizedStartDate];
      }
    }

    if (isHasContract !== undefined) {
      updateDataFinal.isHasContract = normalizeYesNo(isHasContract);
      updateDataFinal.isHasContractLabel = getYesNoLabel(isHasContract);
    }
    if (isHasPreview !== undefined) {
      updateDataFinal.isHasPreview = normalizeYesNo(isHasPreview);
      updateDataFinal.isHasPreviewLabel = getYesNoLabel(isHasPreview);
    }
    if (isHasVoucher !== undefined) {
      updateDataFinal.isHasVoucher = normalizeYesNo(isHasVoucher);
      updateDataFinal.isHasVoucherLabel = getYesNoLabel(isHasVoucher);
    }

    // 时间节点显式更新
    if (negotiatingTime) updateDataFinal.negotiatingTime = negotiatingTime;
    if (constructingTime) updateDataFinal.constructingTime = constructingTime;
    if (completedTime) updateDataFinal.completedTime = completedTime;
    if (settlingTime && !shouldAutoStatus) updateDataFinal.settlingTime = settlingTime;
    if (settledTime && !shouldAutoStatus) updateDataFinal.settledTime = settledTime;

    // 长期项目状态切换时，项目周期结束日期立即联动到当天
    if (status && status !== oldProject.status && oldProject.type === 'long_term') {
      const today = new Date().toISOString().split('T')[0];
      const periodStart = (oldProject.period && oldProject.period[0]) || today;
      updateDataFinal.period = [periodStart, today];
    }

    // 状态变更自动记录时间节点及周期联动 (仅针对常规项目)
    if (status && !shouldAutoStatus && status !== oldProject.status && oldProject.type !== 'historical' && oldProject.type !== 'long_term') {
      const now = new Date().toISOString();
      const today = now.split('T')[0];
      
      if (status === 'negotiating' && !oldProject.negotiatingTime) {
        updateDataFinal.negotiatingTime = now;
      }
      if (status === 'constructing') {
        if (!oldProject.constructingTime) {
          updateDataFinal.constructingTime = now;
          updateDataFinal.constructionPeriod = [today, today];
        }
      }
      if (status === 'completed') {
        if (!oldProject.completedTime) {
          updateDataFinal.completedTime = now;
          // 锁定施工周期结束日期
          const conStart = (oldProject.constructionPeriod && oldProject.constructionPeriod[0]) ? oldProject.constructionPeriod[0] : today;
          updateDataFinal.constructionPeriod = [conStart, today];
        }
      }
      if (status === 'settling') {
        if (!oldProject.settlingTime) {
          updateDataFinal.settlingTime = now;
          updateDataFinal.collectionPeriod = [today, today];
        }
      }
      if (status === 'closed') {
        if (!oldProject.settledTime) {
          updateDataFinal.settledTime = now;
          // 锁定项目周期和回款周期结束日期
          const pStart = (oldProject.period && oldProject.period[0]) ? oldProject.period[0] : today;
          updateDataFinal.period = [pStart, today];
          
          const colStart = (oldProject.collectionPeriod && oldProject.collectionPeriod[0]) ? oldProject.collectionPeriod[0] : today;
          updateDataFinal.collectionPeriod = [colStart, today];
        }
      }
    }

    // 重新计算资金
    const finalAmount = (amount !== undefined && !isNaN(parseFloat(amount))) ? parseFloat(amount) : oldProject.amount;
    const finalReceived = (receivedAmount !== undefined && !isNaN(parseFloat(receivedAmount))) ? parseFloat(receivedAmount) : (oldProject.receivedAmount || 0);
    const finalCosts = updateDataFinal.costs || oldProject.costs || [];
    const finalSubProjects = updateDataFinal.subProjects || oldProject.subProjects || [];
    const financials = calculateFinancials(finalAmount, finalReceived, finalCosts, finalSubProjects);
    Object.assign(updateDataFinal, financials);
    if (shouldAutoStatus) {
      Object.assign(updateDataFinal, buildNormalProjectLifecycle({
        ...oldProject,
        ...updateDataFinal,
        amount: finalAmount,
        receivedAmount: finalReceived,
        costs: finalCosts,
        subProjects: finalSubProjects
      }));
    }

    // 移除所有 undefined 的字段，防止数据库更新失败
    Object.keys(updateDataFinal).forEach(key => {
      if (updateDataFinal[key] === undefined) {
        delete updateDataFinal[key];
      }
    });

    const write = () => db.collection('projects').doc(id).update({ data: updateDataFinal });
    const nextProject = { ...oldProject, ...updateDataFinal };
    const date = getOverviewProjectDate(nextProject)?.toISOString().slice(0, 10);
    // 单独更新凭证和完工图不触发查重。查重成功并保存后再清理文件。
    const editsOrder = [startDate, completionTime, amount, costs, subProjects].some(value => value !== undefined);
    if (editsOrder && date && !isRecurringOverviewProject(nextProject)) {
      const saved = await saveUniqueOrder({
        date, dataScope: oldProject.dataScope || DATA_SCOPE.REAL, excludeProjectId: id,
        amountCents: moneyToCents(finalAmount), costCents: moneyToCents(financials.payableAmount)
      }, write);
      if (saved.code === 409) return saved;
    } else {
      await write();
    }

    // 联动删除逻辑：如果从“是”改为“否”，清理云端文件
    if (normalizeYesNo(oldProject.isHasContract) === YES_NO.YES && normalizeYesNo(isHasContract) === YES_NO.NO) {
      console.log(`项目 ${id} 合同状态由 是 改为 否，触发清理逻辑...`);
      try {
        await cloud.callFunction({
          name: 'contractPreviewService',
          data: { action: 'deleteAllByProject', data: { projectId: id, type: 'contract' } }
        });
      } catch (err) {
        console.error('清理合同文件失败:', err);
      }
    }
    if (normalizeYesNo(oldProject.isHasPreview) === YES_NO.YES && normalizeYesNo(isHasPreview) === YES_NO.NO) {
      console.log(`项目 ${id} 预览图状态由 是 改为 否，触发清理逻辑...`);
      try {
        await cloud.callFunction({
          name: 'contractPreviewService',
          data: { action: 'deleteAllByProject', data: { projectId: id, type: 'preview' } }
        });
      } catch (err) {
        console.error('清理预览图失败:', err);
      }
    }

    await recordProjectChangeEvent({
      eventType: PROJECT_EVENT_TYPE.UPDATED,
      projectId: id,
      beforeProject: oldProject,
      afterProject: nextProject,
      actor: params.currentUser,
      source: normalizeCreationChannel(params.requestSource),
      miniProgramState: params._miniProgramState
    });

    return { code: 0, message: '更新成功' };
  } catch (err) {
    console.error('更新项目失败:', err);
    return { code: 500, message: `更新失败: ${err.message || '未知错误'}`, error: err.message };
  }
}

async function createFlowerPlantLedger(params = {}) {
  const existing = await db.collection('projects')
    .where({ type: 'flower_plant', dataScope: DATA_SCOPE.REAL })
    .limit(1)
    .get();
  if ((existing.data || []).length) {
    const project = existing.data[0];
    return { code: 0, message: '鲜花绿植主账本已存在，已为您打开', data: { id: project._id, _id: project._id, existed: true } };
  }
  const currentUser = params.currentUser || {};
  const startDate = String(params.startDate || getServerDateOnly()).slice(0, 10);
  const name = String(params.name || '鲜花绿植供应主账本').trim().slice(0, 80) || '鲜花绿植供应主账本';
  const creationChannel = normalizeCreationChannel(params.creationChannel);
  const data = {
    name,
    type: 'flower_plant',
    typeLabel: '鲜花绿植供应',
    status: 'in_cooperation',
    statusLabel: '合作中',
    dataScope: DATA_SCOPE.REAL,
    isMasterLedger: true,
    clientId: '',
    client: '',
    role: '',
    scene: '',
    startDate,
    period: [startDate, startDate],
    amount: 0,
    receivedAmount: 0,
    unreceivedAmount: 0,
    payableAmount: 0,
    paidAmount: 0,
    costAmount: 0,
    profitAmount: 0,
    profitRate: 0,
    serviceRecordsCount: 0,
    costs: [],
    subProjects: [],
    desc: '鲜花供应与绿植供应客户流水总账本',
    staffCount: 0,
    creationChannel,
    creationChannelLabel: getCreationChannelLabel(creationChannel),
    creatorId: currentUser.id || currentUser.userId || '',
    creatorName: currentUser.nickname || currentUser.username || '',
    createdAt: new Date().toISOString(),
    createTime: db.serverDate(),
    updateTime: db.serverDate()
  };
  const result = await db.collection('projects').add({ data });
  return { code: 0, message: '鲜花绿植主账本创建成功', data: { id: result._id, _id: result._id, existed: false } };
}

async function createProject(params) {
  if (String(params.type || '').trim() === 'flower_plant') {
    return createFlowerPlantLedger(params);
  }
  if (!String(params.clientId || '').trim()) {
    return { code: 400, message: '请选择已有客户，或先新增客户后再创建项目' };
  }
  const canonical = await applyCanonicalClientSnapshot(params);
  if (canonical.error) return canonical.error;
  params = canonical.params;
  const { name, type, startDate, period, client, role, staffCount, amount, receivedAmount, desc, costs, isHistorical, constructionPeriod, collectionPeriod, completionTime, isHasContract, isHasPreview, contractFileIds, previewFileIds, hasCompletionImages, completionImageFileIds, subProjects, currentUser } = params;
  // 创建渠道只在首次创建时写入，避免后续编辑篡改项目来源。
  // 未传该字段的旧管理端调用按“后台管理系统”处理，兼容既有入口。
  const creationChannel = normalizeCreationChannel(params.creationChannel);

  // 1. 基础完整性校验
  if (!name || !client || !role || staffCount === undefined || !amount || !desc || !costs) {
    return { code: 400, message: '缺少必需的项目信息，请确保所有字段均已填写' };
  }

  if (type !== 'normal' && type !== 'long_term') {
    return { code: 400, message: '新建项目仅支持常规类型或长期类型' };
  }

  // 合同/预览图校验
  if (normalizeYesNo(isHasContract) === YES_NO.YES) {
    if (!contractFileIds || !Array.isArray(contractFileIds) || contractFileIds.length === 0) {
      return { code: 400, message: '请上传合同文件后再创建项目' };
    }
  }
  if (normalizeYesNo(isHasPreview) === YES_NO.YES) {
    if (!previewFileIds || !Array.isArray(previewFileIds) || previewFileIds.length === 0) {
      return { code: 400, message: '请上传预览图后再创建项目' };
    }
  }
  if (type === 'normal' && normalizeYesNo(hasCompletionImages) === YES_NO.YES
    && (!Array.isArray(completionImageFileIds) || completionImageFileIds.length === 0)) {
    return { code: 400, message: '请上传项目完工图后再创建项目' };
  }

  // 2. 安全校验
  if (type === 'long_term') {
    // 旧管理端将首次服务日期放在项目周期首日。
    const firstServiceDate = startDate || (Array.isArray(period) && period[0]);
    const dateError = getServiceDateError(firstServiceDate);
    if (dateError) return { code: 400, message: dateError };
    params.startDate = firstServiceDate;
    const hasFutureSubProjectDate = Array.isArray(subProjects) && subProjects.some(item => isFutureDateValue(item.startDate));
    if (hasFutureSubProjectDate) {
      return { code: 400, message: '长期项目子项目开始日期不能晚于当前日期' };
    }
  }

  if (type === 'normal') {
    if (!startDate) {
      return { code: 400, message: '请选择交付日期' };
    }
    if (isFutureDateValue(startDate)) {
      return { code: 400, message: '交付日期不能晚于当前日期' };
    }
  }

  if (Array.isArray(period) && period[0] && isFutureDateValue(period[0])) {
    return { code: 400, message: '项目开始日期不能晚于当前日期' };
  }

  if (!isSafeInput(name) || !isSafeInput(client) || !isSafeInput(desc)) {
    return { code: 400, message: '输入包含非法字符，请检查后重试' };
  }

  // 3. 数据类型校验
  if (isNaN(parseFloat(amount))) {
    return { code: 400, message: '订单金额格式不正确' };
  }

  const received = receivedAmount !== undefined ? parseFloat(receivedAmount) : 0;
  if (received > parseFloat(amount)) {
    return { code: 400, message: '已收账款不可超过订单金额' };
  }

  try {
    const now = new Date().toISOString();
    const costsData = Array.isArray(costs)
      ? costs.map((cost, index) => {
        const category = normalizeCostCategory(cost);
        return {
          ...cost,
          id: cost.id || `cost-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
          category: category.categoryLabel,
          categoryCode: category.categoryCode,
          categoryLabel: category.categoryLabel,
          supplier: normalizeSupplier(cost.supplier),
          isSettled: normalizeCostSettled(cost.isSettled),
          isSettledLabel: getCostSettledLabel(cost.isSettled)
        };
      })
      : [];
    
    const subProjectsData = (subProjects && Array.isArray(subProjects)) ? subProjects.map(sp => ({
      id: sp.id || Date.now() + Math.random(),
      content: sp.content || '',
      startDate: sp.startDate || '',
      amount: isNaN(parseFloat(sp.amount)) ? 0 : parseFloat(sp.amount),
      isHasVoucher: normalizeYesNo(sp.isHasVoucher),
      isHasVoucherLabel: getYesNoLabel(sp.isHasVoucher),
      vouchers: sp.vouchers || [],
      costs: (sp.costs || []).map(c => {
        const category = normalizeCostCategory(c);
        return {
          id: c.id || Date.now() + Math.random(),
          category: category.categoryLabel,
          categoryCode: category.categoryCode,
          categoryLabel: category.categoryLabel,
          supplier: normalizeSupplier(c.supplier),
          amount: isNaN(parseFloat(c.amount)) ? 0 : parseFloat(c.amount),
          isSettled: normalizeCostSettled(c.isSettled, false),
          isSettledLabel: getCostSettledLabel(c.isSettled, false)
        };
      })
    })) : [];

    // 计算资金
    const financials = calculateFinancials(amount, received, costsData, subProjectsData);
    
    const data = {
      ...params,
      dataScope: DATA_SCOPE.REAL,
      creationChannel,
      creationChannelLabel: getCreationChannelLabel(creationChannel),
      isHasContract: normalizeYesNo(isHasContract),
      isHasContractLabel: getYesNoLabel(isHasContract),
      isHasPreview: normalizeYesNo(isHasPreview),
      isHasPreviewLabel: getYesNoLabel(isHasPreview),
      isHasVoucher: normalizeYesNo(params.isHasVoucher),
      isHasVoucherLabel: getYesNoLabel(params.isHasVoucher),
      hasCompletionImages: normalizeYesNo(hasCompletionImages),
      completionImageFileIds: Array.isArray(completionImageFileIds) ? completionImageFileIds.filter(Boolean) : [],
      receivedAmount: received,
      costs: costsData,
      subProjects: subProjectsData,
      amountEditCount: 0, // 初始化修改次数为0
      ...financials,
      createdAt: now,
      createTime: db.serverDate(),
      updateTime: db.serverDate()
    };
    delete data.currentUser;
    delete data.authToken;
    delete data.requestSource;
    delete data._miniProgramState;
    if (type === 'long_term') {
      data.type = 'long_term';
      data.typeLabel = '长期';
      data.status = 'in_cooperation';
      data.statusLabel = '合作中';
      data.latestServiceDate = data.startDate;
      data.serviceRecordsCount = 0;
      data.completedTime = data.startDate;
    } else {
      // 常规项目状态完全由收款和成本结算情况决定；交付时间使用用户填写的交付日期。
      data.completedTime = String(startDate).slice(0, 10);
      Object.assign(data, buildNormalProjectLifecycle({
        ...data,
        settledTime: null,
        archivedTime: null
      }, now));
    }

    const costCents = type === 'long_term'
      ? costsData.reduce((sum, item) => sum + moneyToCents(item.amount), 0)
      : moneyToCents(financials.payableAmount);
    const deliveryDate = getOverviewProjectDate(data);
    if (!deliveryDate) return { code: 400, message: '交付日期无效' };
    const res = await saveUniqueOrder({
      date: deliveryDate.toISOString().slice(0, 10),
      dataScope: DATA_SCOPE.REAL, amountCents: moneyToCents(amount), costCents
    }, async () => {
      const created = await db.collection('projects').add({
        data
      });

      if (type === 'long_term') {
        // 长期合作项目：自动将首次录入的项目单子生成为第 1 条履约服务记录
        const numReceivable = parseFloat(amount) || 0;
        const numReceived = received;
        const recordCostAmount = centsToMoney(costCents);
        const firstRecord = {
          projectId: created._id,
          dataScope: DATA_SCOPE.REAL,
          serviceDate: data.startDate,
          scene: params.scene || 'daily_maintenance',
          content: params.sceneLabel || (params.scene === 'daily_maintenance' ? '日常维护' : params.scene) || '日常维护',
          costs: costsData,
          costAmount: recordCostAmount,
          receivableAmount: numReceivable,
          receivedAmount: numReceived,
          unreceivedAmount: Math.max(0, numReceivable - numReceived),
          isSettled: numReceivable > 0 && numReceived >= numReceivable,
          createdAt: db.serverDate(),
          createdTimestamp: Date.now(),
          createdBy: (currentUser && (currentUser.id || currentUser.userId)) || '',
          createdByName: (currentUser && (currentUser.nickname || currentUser.username)) || '管理员'
        };
        try {
          await db.collection(SERVICE_RECORDS_COLLECTION).add({ data: firstRecord });
        } catch (error) {
          // 写入响应丢失时先核对流水，只回收确认没有首单的本次新建项目。
          const check = await db.collection(SERVICE_RECORDS_COLLECTION).where({ projectId: created._id }).count();
          if (!check.total) await db.collection('projects').doc(created._id).remove();
          throw error;
        }
        await recalculateLongTermProjectFinancials(created._id);
      }

      return created;
    });
    if (res.code === 409) return res;

    if (params.clientId) {
      const latestClient = (await db.collection('clients').doc(params.clientId).get()).data;
      if (!latestClient || latestClient.status === 'deleted' || latestClient.status === 'deleting') {
        await db.collection('projects').doc(res._id).remove();
        return { code: 409, message: '所选客户已被删除，请重新选择客户后再创建项目' };
      }
      const latestRole = String(latestClient.roleCode || latestClient.role || '').trim();
      const latestSource = String(latestClient.source || '').trim();
      const latestVersion = Math.max(1, Number(latestClient.version) || 1);
      if (
        data.client !== latestClient.name
        || data.role !== latestRole
        || data.clientSource !== latestSource
        || Number(data.clientSnapshotVersion || 1) !== latestVersion
      ) {
        Object.assign(data, {
          client: latestClient.name,
          role: latestRole,
          clientRole: latestRole,
          clientSource: latestSource,
          source: latestSource,
          clientSnapshotVersion: latestVersion
        });
        await db.collection('projects').doc(res._id).update({
          data: {
            client: data.client,
            role: data.role,
            clientRole: data.clientRole,
            clientSource: data.clientSource,
            source: data.source,
            clientSnapshotVersion: latestVersion,
            updateTime: db.serverDate()
          }
        });
      }
    }

    await recordProjectChangeEvent({
      eventType: PROJECT_EVENT_TYPE.CREATED,
      projectId: res._id,
      beforeProject: null,
      afterProject: data,
      actor: currentUser,
      source: normalizeCreationChannel(params.requestSource || creationChannel),
      miniProgramState: params._miniProgramState
    });

    // 发送邮件通知超级管理员（仅当创建者是普通管理员时）
    if (currentUser && currentUser.role === ADMIN_COM_ROLE) {
      try {
        const adminEmails = await getSuperAdminEmails();
        if (adminEmails.length > 0) {
          await sendProjectCreatedEmail(adminEmails, data, currentUser);
        }
      } catch (emailError) {
        console.error('发送邮件通知失败:', emailError);
        // 邮件发送失败不影响主流程
      }
    }

    return { code: 0, message: '创建成功', data: { id: res._id } };
  } catch (err) {
    console.error('创建项目失败:', err);
    return { code: 500, message: '创建失败', error: err.message };
  }
}

async function getProject(params, access) {
  const { id } = params || {};
  if (!id) return { code: 400, message: '缺少项目 ID' };
  try {
    const result = await db.collection('projects').where({ _id: id, dataScope: access.dataScope }).limit(1).get();
    const project = (result.data || [])[0];
    if (!project) return { code: 404, message: '项目不存在或无权访问' };
    return { code: 0, message: '查询成功', data: enrichProjectFinancials(project) };
  } catch (err) {
    console.error('查询项目详情失败:', err);
    return { code: 500, message: '查询失败', error: err.message };
  }
}

function toCents(value) {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) return null;
  if (Math.abs(numberValue * 100 - Math.round(numberValue * 100)) > 0.000001) return null;
  return Math.round(numberValue * 100);
}

async function quickRecord(params, currentUser) {
  const { projectId, recordType, amount, category, supplier, isSettled, requestId } = params || {};
  if (!projectId || !requestId || !['receipt', 'cost'].includes(recordType)) {
    return { code: 400, message: '记账参数不完整' };
  }
  const amountCents = toCents(amount);
  if (!amountCents || amountCents <= 0) {
    return { code: 400, message: '金额必须大于 0，且最多保留两位小数' };
  }
  if (recordType === 'cost' && (!category || !isSafeInput(category) || !isSafeInput(supplier))) {
    return { code: 400, message: '请填写有效的成本类别和供应商' };
  }

  try {
    // 快捷新增成本同样会改变订单成本合计，沿用项目编辑的查重规则。
    let order;
    if (recordType === 'cost') {
      const current = await getScopedProject(projectId, buildAccessContext(currentUser));
      if (!current) return { code: 404, message: '项目不存在' };
      const date = getOverviewProjectDate(current)?.toISOString().slice(0, 10);
      if (date && !isRecurringOverviewProject(current) && !current.mobileRequestIds?.includes(requestId)) {
        const financials = calculateFinancials(current.amount, current.receivedAmount, current.costs, current.subProjects);
        order = {
          date, dataScope: current.dataScope, excludeProjectId: projectId,
          amountCents: moneyToCents(current.amount), costCents: moneyToCents(financials.payableAmount) + amountCents
        };
      }
    }
    const write = () => db.runTransaction(async transaction => {
      const projectRef = transaction.collection('projects').doc(projectId);
      const projectResult = await projectRef.get();
      const project = projectResult.data;
      if (!project) throw new Error('PROJECT_NOT_FOUND');

      const requestIds = Array.isArray(project.mobileRequestIds) ? project.mobileRequestIds : [];
      if (requestIds.includes(requestId)) {
        return { duplicated: true, project };
      }

      const updateData = {
        mobileRequestIds: [...requestIds.slice(-99), requestId],
        updateTime: db.serverDate(),
        lastMobileRecord: {
          requestId,
          recordType,
          amount: amountCents / 100,
          operatorId: currentUser.id,
          operatorName: currentUser.nickname || currentUser.username || '',
          createdAt: new Date().toISOString()
        }
      };

      if (recordType === 'receipt') {
        const totalCents = toCents(project.amount || 0) || 0;
        const receivedCents = toCents(project.receivedAmount || 0) || 0;
        const nextReceivedCents = receivedCents + amountCents;
        if (nextReceivedCents > totalCents) throw new Error('RECEIPT_EXCEEDS_AMOUNT');
        updateData.receivedAmount = nextReceivedCents / 100;
        Object.assign(updateData, calculateFinancials(
          project.amount,
          updateData.receivedAmount,
          project.costs,
          project.subProjects
        ));
      } else {
        const costs = Array.isArray(project.costs) ? project.costs : [];
        updateData.costs = [...costs, {
          id: `mobile-${requestId}`,
          category: String(category).trim(),
          supplier: normalizeSupplier(supplier),
          amount: amountCents / 100,
          isSettled: normalizeCostSettled(isSettled),
          isSettledLabel: getCostSettledLabel(isSettled)
        }];
        Object.assign(updateData, calculateFinancials(
          project.amount,
          project.receivedAmount,
          updateData.costs,
          project.subProjects
        ));
      }

      if (project.type === 'normal' && !project.isHistorical) {
        Object.assign(updateData, buildNormalProjectLifecycle({
          ...project,
          ...updateData,
          costs: updateData.costs || project.costs || [],
          subProjects: project.subProjects || []
        }));
      }

      if (order && (order.costCents !== moneyToCents(updateData.payableAmount)
        || order.amountCents !== moneyToCents(project.amount)
        || order.date !== getOverviewProjectDate(project)?.toISOString().slice(0, 10))) {
        return { code: 409, message: '项目金额或日期已变化，请刷新后重试' };
      }
      await projectRef.update({ data: updateData });
      return {
        duplicated: false,
        beforeProject: project,
        afterProject: { ...project, ...updateData }
      };
    });

    const transactionResult = order ? await saveUniqueOrder(order, write) : await write();
    if (transactionResult.code === 409) return transactionResult;
    if (!transactionResult.duplicated) {
      await recordProjectChangeEvent({
        eventType: PROJECT_EVENT_TYPE.UPDATED,
        projectId,
        beforeProject: transactionResult.beforeProject,
        afterProject: transactionResult.afterProject,
        actor: currentUser,
        source: CREATION_CHANNEL.MINIPROGRAM,
        miniProgramState: params._miniProgramState
      });
    }

    return {
      code: 0,
      message: transactionResult.duplicated ? '该笔记录已提交' : '记账成功',
      data: { duplicated: transactionResult.duplicated }
    };
  } catch (err) {
    if (err.message === 'PROJECT_NOT_FOUND') return { code: 404, message: '项目不存在' };
    if (err.message === 'RECEIPT_EXCEEDS_AMOUNT') return { code: 400, message: '本次收款会使累计收款超过订单金额' };
    console.error('移动端快速记账失败:', err);
    return { code: 500, message: '记账失败，请稍后重试', error: err.message };
  }
}

/**
 * 按交付日期对项目列表排序：常规项目取交付日期，长期/鲜花绿植项目取最新一条服务记录日期
 * @param {Array} projects 已补充服务记录日期的项目列表
 * @param {string} sortOrder 排序方向：'asc'（从早到晚）或 'desc'（从晚到早）
 * @returns {Array} 排序后的项目列表
 */
function sortProjectsByDeliveryDate(projects, sortOrder = 'desc') {
  const isAsc = sortOrder === 'asc';
  const items = projects.map((project) => {
    const rawDate = isRecurringOverviewProject(project)
      ? (project.recordId ? project.serviceDate : project.latestServiceRecordDate)
      : (project.latestServiceDate || project.startDate || project.completionTime || (project.period && project.period[1]));
    let sortDate = '';
    if (rawDate) {
      const raw = rawDate.$date || rawDate;
      const matched = String(raw).match(/^\d{4}-\d{2}-\d{2}/);
      if (matched) {
        sortDate = matched[0];
      } else {
        const parsed = new Date(raw);
        if (!Number.isNaN(parsed.getTime())) sortDate = getBeijingToday(parsed.getTime());
      }
    }
    const rawCreate = !project.recordId && project.createTime ? (project.createTime.$date || project.createTime) : 0;
    const createTs = rawCreate ? new Date(rawCreate).getTime() : 0;
    return { project, sortDate, createTs: Number.isFinite(createTs) ? createTs : 0 };
  });

  items.sort((a, b) => {
    // 无交付日期的项目始终排在有日期的项目之后
    if (a.sortDate && !b.sortDate) return -1;
    if (!a.sortDate && b.sortDate) return 1;
    if (a.sortDate !== b.sortDate) {
      return isAsc ? a.sortDate.localeCompare(b.sortDate) : b.sortDate.localeCompare(a.sortDate);
    }
    // 交付日期相同时按创建时间从新到旧排序，再以 _id 保证跨页顺序稳定
    if (a.createTs !== b.createTs) return b.createTs - a.createTs;
    return String(b.project._id || '').localeCompare(String(a.project._id || ''));
  });

  return items.map(item => item.project);
}

// 全部项目按单笔业务筛选、排序和分页，服务记录仅携带卡片所需字段。
async function listProjectCards(access, { page, pageSize, keyword, year, status, sortBy, sortOrder }) {
  const [projects, records] = await Promise.all([
    fetchAllProjectsForOverview(access.dataScope),
    fetchAllRecords({ dataScope: access.dataScope }, {
      projectId: true, serviceDate: true, content: true, scene: true, clientName: true,
      createdAt: true, createdTimestamp: true,
      receivableAmount: true, receivedAmount: true, costAmount: true, costs: true
    })
  ]);
  const search = keyword.toLowerCase();
  const cards = [];
  const projectIds = [];
  for (const entry of buildOverviewEntries(projects, records)) {
    const { sourceProject: project, sourceRecord: record } = entry;
    if (year && entry.date?.getUTCFullYear() !== year) continue;
    if (status && project.status !== status) continue;
    const name = record ? getServiceContent(record) : project.name;
    if (search && ![name, entry.client, project.name, project.client, project.projectCode, project.code, project.projectNo]
      .some(value => String(value || '').toLowerCase().includes(search))) continue;
    if (!record) {
      cards.push(enrichProjectFinancials(project));
      projectIds.push(project._id);
      continue;
    }
    const metrics = buildOverviewMetrics([entry]);
    // 单笔卡片展示该笔流水的创建日，补录时它可能与交付日不同。
    const createdDate = toOverviewDate(record.createdAt) || toOverviewDate(record.createdTimestamp);
    cards.push({
      _id: `service-${entry.id}`,
      recordId: entry.id,
      projectId: entry.projectId,
      projectName: project.name || project.client || entry.projectId,
      type: project.type,
      name,
      client: entry.client,
      createTime: createdDate ? createdDate.toISOString().slice(0, 10) : '',
      serviceDate: record.serviceDate,
      status: metrics.unpaidAmount > 0 ? 'unsettled' : 'closed',
      amount: metrics.totalAmount,
      unreceivedAmount: metrics.unpaidAmount,
      payableAmount: metrics.totalCost,
      profitAmount: metrics.profit,
      profitRate: metrics.profitRate
    });
  }
  const direction = sortOrder === 'asc' ? 1 : -1;
  const sorted = !sortBy || sortBy === 'deliveryDate'
    ? sortProjectsByDeliveryDate(cards, sortOrder)
    : cards.sort((a, b) => direction * (a[sortBy] - b[sortBy]) || a._id.localeCompare(b._id));
  const start = (page - 1) * pageSize;
  return {
    code: 0, message: '查询成功',
    data: {
      list: sorted.slice(start, start + pageSize),
      page, pageSize, total: sorted.length, hasMore: start + pageSize < sorted.length,
      // 批量删除只接受项目 ID，避免将单条服务记录误选为整个长期项目。
      ...(access.role === ADMIN_SUPER_ROLE && page === 1 ? { selectableProjectIds: projectIds } : {})
    }
  };
}

async function listProjects(params, access) {
  const {
    page,
    pageSize,
    keyword = "",
    status = "",
    projectType = "",
    type = "",
    year,
    sortBy = "",
    sortOrder = "",
    includeServiceRecordDates = false
  } = params || {};
  const allowedStatuses = new Set([
    "negotiating",
    "constructing",
    "completed",
    "settling",
    "closed",
    "archived",
    "in_cooperation",
    "terminated"
  ]);
  const normalizedStatus = String(status || "").trim();
  const normalizedKeyword = String(keyword || "").trim().slice(0, 50);
  const normalizedProjectType = String(projectType || type || "").trim();
  const normalizedSortBy = String(sortBy || "").trim();
  const normalizedSortOrder = String(sortOrder || "").trim().toLowerCase();
  const normalizedYear = Number(year);
  const hasYear = Number.isInteger(normalizedYear) && normalizedYear >= 2000 && normalizedYear <= 2100;
  if (normalizedStatus && !allowedStatuses.has(normalizedStatus)) {
    return { code: 400, message: "项目状态筛选值无效" };
  }
  if (normalizedSortBy && !["amount", "profitAmount", "profitRate", "deliveryDate"].includes(normalizedSortBy)) {
    return { code: 400, message: "项目排序字段无效" };
  }
  if (normalizedSortOrder && !["asc", "desc"].includes(normalizedSortOrder)) {
    return { code: 400, message: "项目排序方向无效" };
  }

  const usePagination = page !== undefined || pageSize !== undefined || normalizedKeyword || normalizedStatus || normalizedProjectType || hasYear || normalizedSortBy;
  const currentPage = Math.max(1, Number(page) || 1);
  const currentPageSize = Math.min(50, Math.max(1, Number(pageSize) || 20));
  try {
    if (params?.expandServiceRecords === true && !normalizedProjectType) {
      return await listProjectCards(access, {
        page: currentPage, pageSize: currentPageSize, keyword: normalizedKeyword,
        year: hasYear ? normalizedYear : null, status: normalizedStatus,
        sortBy: normalizedSortBy, sortOrder: normalizedSortOrder
      });
    }
    const _ = db.command;
    // CloudBase 多次链式 where 会覆盖前一次条件，必须合并为一个 AND，
    // 否则切换“常规/长期”标签时会丢失 dataScope 过滤并泄露真实项目。
    const conditions = [{ dataScope: access.dataScope }];

    if (normalizedProjectType === "long_term") {
      // 鲜花绿植供应账本按长期业务归类，在项目列表“长期合作”中展示。
      conditions.push(_.or([
        { type: "long_term" },
        { type: "flower_plant" }
      ]));
    } else if (normalizedProjectType === "flower_plant") {
      conditions.push({ type: "flower_plant" });
    } else if (normalizedProjectType === "normal") {
      conditions.push(_.or([
        { type: "normal" },
        { type: _.exists(false) },
        { type: "" },
        { type: null }
      ]));
    }

    if (normalizedStatus) {
      conditions.push({ status: normalizedStatus });
    }
    if (normalizedKeyword) {
      const escaped = normalizedKeyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regexp = db.RegExp({
        regexp: escaped,
        options: "i"
      });
      conditions.push(_.or([
        { name: regexp },
        { client: regexp },
        { projectCode: regexp },
        { code: regexp },
        { projectNo: regexp }
      ]));
    }
    if (hasYear) {
      const yearPrefix = db.RegExp({
        regexp: "^" + normalizedYear + "-",
        options: "i"
      });
      const dateStart = new Date(normalizedYear + "-01-01T00:00:00.000+08:00");
      const dateEnd = new Date(normalizedYear + "-12-31T23:59:59.999+08:00");
      conditions.push(_.or([
        { startDate: yearPrefix },
        {
          startDate: _.and(
            _.gte(normalizedYear + "-01-01"),
            _.lte(normalizedYear + "-12-31")
          )
        },
        {
          completionTime: _.and(_.gte(dateStart), _.lte(dateEnd))
        },
        { "period.1": yearPrefix },
        { "period.0": yearPrefix }
      ]));
    }

    const query = db.collection("projects").where(_.and(conditions));

    if (normalizedSortBy === 'deliveryDate') {
      // 交付日期排序需合并计算长期/鲜花绿植项目的最新服务记录日期，先全量汇总排序后再分页
      const countResult = await query.count();
      const total = countResult.total || 0;
      let list = [];
      if (total > 0) {
        const batchSize = 100;
        const batchCount = Math.ceil(total / batchSize);
        const batchResults = await Promise.all(
          Array.from({ length: batchCount }, (_, index) => (
            query.orderBy('_id', 'asc').skip(index * batchSize).limit(batchSize).get()
          ))
        );
        const allProjects = batchResults.reduce((acc, item) => acc.concat(item.data || []), []);
        const projectsWithDates = await addServiceRecordDates(allProjects, access.dataScope);
        const sortedProjects = sortProjectsByDeliveryDate(projectsWithDates, normalizedSortOrder || 'desc');
        const pageProjects = usePagination
          ? sortedProjects.slice((currentPage - 1) * currentPageSize, currentPage * currentPageSize)
          : sortedProjects;
        list = pageProjects.map(enrichProjectFinancials);
      }
      if (!usePagination) return { code: 0, message: '查询成功', data: list };
      return {
        code: 0,
        message: '查询成功',
        data: {
          list,
          total,
          page: currentPage,
          pageSize: currentPageSize,
          hasMore: currentPage * currentPageSize < total
        }
      };
    }

    const countResult = usePagination ? await query.count() : null;
    // 未选择排序时保留原有的创建时间倒序，确保既有其他入口列表顺序不变。
    const orderField = normalizedSortBy || "createTime";
    const orderDirection = normalizedSortBy ? (normalizedSortOrder || "desc") : "desc";
    let orderedQuery = query.orderBy(orderField, orderDirection);
    if (usePagination) {
      orderedQuery = orderedQuery.skip((currentPage - 1) * currentPageSize).limit(currentPageSize);
    }
    const res = await orderedQuery.get();
    const projects = (res.data || []).map(enrichProjectFinancials);
    const list = includeServiceRecordDates === true
      ? await addServiceRecordDates(projects, access.dataScope)
      : projects;
    if (!usePagination) return { code: 0, message: "查询成功", data: list };
    const total = countResult.total || 0;
    return {
      code: 0,
      message: "查询成功",
      data: {
        list,
        total,
        page: currentPage,
        pageSize: currentPageSize,
        hasMore: currentPage * currentPageSize < total
      }
    };
  } catch (err) {
    console.error("查询项目列表失败:", err);
    return { code: 500, message: "查询失败", error: err.message };
  }
}

async function listProjectIds(params = {}, access) {
  try {
    const ids = [];
    let page = 1;
    let hasMore = true;
    while (hasMore) {
      const result = await listProjects({ ...params, page, pageSize: 50 }, access);
      if (!result || result.code !== 0) return result;
      const data = result.data || {};
      ids.push(...(data.list || []).map(item => item._id).filter(Boolean));
      hasMore = Boolean(data.hasMore);
      page += 1;
    }
    return {
      code: 0,
      message: '查询成功',
      data: { ids, total: ids.length }
    };
  } catch (err) {
    console.error('查询项目 ID 列表失败:', err);
    return { code: 500, message: '查询失败', error: err.message };
  }
}

async function listFinancialProjects(params = {}, access) {
  const {
    type = '',
    rangeType = 'all',
    startDate = '',
    endDate = '',
    page = 1,
    pageSize = 20
  } = params;
  const allowedTypes = new Set(['unreceived', 'unpaid_cost']);
  const allowedRanges = new Set(['all', 'month', 'quarter', 'year', 'custom']);
  const normalizedType = String(type || '').trim();
  const normalizedRange = String(rangeType || 'all').trim();
  const normalizedStart = String(startDate || '').slice(0, 10);
  const normalizedEnd = String(endDate || '').slice(0, 10);

  if (!allowedTypes.has(normalizedType)) {
    return { code: 400, message: '资金项目筛选类型无效' };
  }
  if (!allowedRanges.has(normalizedRange)) {
    return { code: 400, message: '时间范围类型无效' };
  }
  if (normalizedRange === 'custom' && (!normalizedStart || !normalizedEnd)) {
    return { code: 400, message: '自定义范围请选择开始和结束日期' };
  }
  if (normalizedRange === 'custom' && normalizedStart > normalizedEnd) {
    return { code: 400, message: '开始日期不能晚于结束日期' };
  }

  const currentPage = Math.max(1, Number(page) || 1);
  const currentPageSize = Math.min(50, Math.max(1, Number(pageSize) || 20));

  try {
    const bounds = normalizedRange === 'all'
      ? null
      : getOverviewRangeBounds(normalizedRange, normalizedStart, normalizedEnd);
    if (normalizedRange !== 'all' && !bounds) {
      return { code: 400, message: '时间范围无效' };
    }

    const projectType = String(params.projectType || params.type || '').trim();
    const allProjects = await fetchAllProjectsForOverview(access.dataScope, projectType);
    const allRecords = await fetchAllRecords({ dataScope: access.dataScope });
    const rangeEntries = filterOverviewEntries(buildOverviewEntries(allProjects, allRecords), bounds);
    const matchedProjects = rangeEntries
      .sort((a, b) => (b.date?.getTime() ?? Number.MIN_SAFE_INTEGER) - (a.date?.getTime() ?? Number.MIN_SAFE_INTEGER))
      .map((entry) => {
        const amount = Number(entry.amount) || 0;
        const receivedAmount = Number(entry.receivedAmount) || 0;
        const payableAmount = Number(entry.costAmount) || 0;
        const paidAmount = Number(entry.paidCostAmount) || 0;
        const unreceivedCents = Math.max(
          0,
          moneyToCents(amount) - moneyToCents(receivedAmount)
        );
        const unpaidCostCents = Math.max(
          0,
          moneyToCents(payableAmount) - moneyToCents(paidAmount)
        );
        return {
          ...(entry.sourceProject || {}),
          _id: entry.id || entry.projectId,
          projectId: entry.projectId,
          name: entry.sourceRecord
            ? `${entry.projectName || entry.sourceProject?.name || '长期项目'} · ${entry.name || '服务记录'}`
            : entry.name,
          client: entry.client,
          startDate: entry.sourceRecord?.serviceDate || entry.sourceProject?.startDate,
          completionTime: entry.sourceRecord?.serviceDate || entry.sourceProject?.completionTime,
          statisticsDate: entry.date ? entry.date.toISOString().slice(0, 10) : '',
          createTime: entry.createTime || entry.sourceProject?.createTime,
          isRecord: Boolean(entry.sourceRecord),
          amount,
          receivedAmount,
          unreceivedAmount: centsToMoney(unreceivedCents),
          payableAmount,
          paidAmount,
          profitAmount: centsToMoney(moneyToCents(amount) - moneyToCents(payableAmount)),
          unpaidCostAmount: centsToMoney(unpaidCostCents)
        };
      })
      .filter((project) => (
        normalizedType === 'unreceived'
          ? moneyToCents(project.unreceivedAmount) > 0
          : moneyToCents(project.unpaidCostAmount) > 0
      ));

    const total = matchedProjects.length;
    const startIndex = (currentPage - 1) * currentPageSize;
    const list = matchedProjects.slice(startIndex, startIndex + currentPageSize);
    const summaryAmountCents = matchedProjects.reduce((sum, project) => (
      sum + moneyToCents(
        normalizedType === 'unreceived'
          ? project.unreceivedAmount
          : project.unpaidCostAmount
      )
    ), 0);

    return {
      code: 0,
      message: '查询成功',
      data: {
        list,
        total,
        page: currentPage,
        pageSize: currentPageSize,
        hasMore: currentPage * currentPageSize < total,
        summaryAmount: centsToMoney(summaryAmountCents),
        periodLabel: normalizedRange === 'all'
          ? '全部项目'
          : getOverviewPeriodLabel(normalizedRange, normalizedStart, normalizedEnd, bounds)
      }
    };
  } catch (error) {
    console.error('查询资金项目列表失败:', error);
    return { code: 500, message: '查询失败', error: error.message };
  }
}

function toOverviewDate(value) {
  if (!value) return null;
  const raw = value.$date || value;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  // 以北京时间的自然日归期，用 UTC 零点表示日期以避免运行环境时区影响统计。
  if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return date.toISOString().slice(0, 10) === raw ? date : null;
  }
  return new Date(getBeijingToday(date.getTime()));
}

function isHistoricalOverviewProject(project) {
  return project && (project.type === 'historical' || !!project.isHistorical);
}

function getOverviewProjectDate(project) {
  if (isHistoricalOverviewProject(project)) {
    return toOverviewDate(project.completionTime);
  }
  // 常规项目的交付日期优先取 startDate，兼容只保存 completionTime 的旧记录。
  return toOverviewDate(project.startDate) || toOverviewDate(project.completionTime);
}

function isOverviewCostSettled(value) {
  if (value === undefined || value === null || value === '') return true;
  return normalizeCostSettled(value);
}

function getOverviewProjectAmount(project) {
  return Number(project.amount) || Number(project.totalAmount) || 0;
}

function getOverviewProjectCost(project) {
  if (Number(project.payableAmount)) return Number(project.payableAmount);
  const projectCost = Array.isArray(project.costs)
    ? project.costs.reduce((sum, cost) => sum + (Number(cost.amount) || 0), 0)
    : 0;
  const subProjectCost = Array.isArray(project.subProjects)
    ? project.subProjects.reduce((sum, subProject) => {
      const costs = Array.isArray(subProject.costs) ? subProject.costs : [];
      return sum + costs.reduce((costSum, cost) => costSum + (Number(cost.amount) || 0), 0);
    }, 0)
    : 0;
  return projectCost + subProjectCost;
}

function getOverviewProjectPaidCost(project) {
  if (project.paidAmount !== undefined && project.paidAmount !== null && project.paidAmount !== '') {
    return Number(project.paidAmount) || 0;
  }
  const projectPaid = Array.isArray(project.costs)
    ? project.costs.reduce((sum, cost) => {
      if (!isOverviewCostSettled(cost.isSettled)) return sum;
      return sum + (Number(cost.amount) || 0);
    }, 0)
    : 0;
  const subProjectPaid = Array.isArray(project.subProjects)
    ? project.subProjects.reduce((sum, subProject) => {
      const costs = Array.isArray(subProject.costs) ? subProject.costs : [];
      return sum + costs.reduce((costSum, cost) => {
        if (!isOverviewCostSettled(cost.isSettled)) return costSum;
        return costSum + (Number(cost.amount) || 0);
      }, 0);
    }, 0)
    : 0;
  return projectPaid + subProjectPaid;
}

function getOverviewRangeBounds(rangeType, startDate, endDate) {
  const now = new Date(getBeijingToday());
  if (rangeType === 'custom' && startDate && endDate) {
    const start = toOverviewDate(startDate);
    const end = toOverviewDate(endDate);
    if (!start || !end) return null;
    end.setUTCHours(23, 59, 59, 999);
    return { start, end };
  }

  const end = new Date(now);
  end.setUTCHours(23, 59, 59, 999);

  if (rangeType === 'year') {
    return {
      start: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)),
      end: new Date(Date.UTC(now.getUTCFullYear(), 11, 31, 23, 59, 59, 999))
    };
  }

  const months = rangeType === 'quarter' ? 3 : 1;
  const start = new Date(now);
  start.setUTCMonth(start.getUTCMonth() - months);
  return { start, end };
}

function getPreviousOverviewBounds(bounds) {
  const duration = bounds.end.getTime() - bounds.start.getTime();
  const end = new Date(bounds.start.getTime() - 1);
  const start = new Date(end.getTime() - duration);
  return { start, end };
}

function getRecentOneMonthBounds() {
  // 最近一个月：与顶部筛选无关，固定为「今天往前推 1 个自然月」到今天
  return getOverviewRangeBounds('month');
}

function isRecurringOverviewProject(project) {
  return ['long_term', 'flower_plant'].includes(project && project.type);
}

/**
 * 将项目统一展开为统计业务单元：常规项目为一笔，长期与鲜花绿植为每条服务记录一笔。
 * 所有金额都只在云函数中计算，且长期类记录以 serviceDate 作为交付日期。
 */
function buildOverviewEntries(projects, records) {
  const projectById = new Map(projects.map(project => [String(project._id || ''), project]));
  const entries = projects
    .filter(project => !isRecurringOverviewProject(project))
    .map(project => ({
      id: String(project._id || ''),
      projectId: String(project._id || ''),
      date: getOverviewProjectDate(project),
      name: project.name || '',
      client: project.client || '',
      status: project.status || '',
      type: project.type || 'normal',
      createTime: project.createTime || null,
      amount: getOverviewProjectAmount(project),
      receivedAmount: Number(project.receivedAmount) || 0,
      costAmount: getOverviewProjectCost(project),
      paidCostAmount: getOverviewProjectPaidCost(project),
      sourceProject: project,
    }));

  (records || []).forEach((record) => {
    const project = projectById.get(String(record.projectId || ''));
    if (!project || !isRecurringOverviewProject(project)) return;
    const costs = Array.isArray(record.costs) ? record.costs : [];
    const costAmount = record.costAmount !== undefined && record.costAmount !== null
      ? Number(record.costAmount) || 0
      : costs.reduce((sum, cost) => sum + (Number(cost.amount) || 0), 0);
    const paidCostAmount = costs.length
      ? costs.reduce((sum, cost) => (
        isOverviewCostSettled(cost.settled) ? sum + (Number(cost.amount) || 0) : sum
      ), 0)
      : costAmount;
    entries.push({
      id: String(record._id || ''),
      projectId: String(project._id || ''),
      date: toOverviewDate(record.serviceDate),
      name: record.content || project.name || '',
      projectName: project.name || '',
      client: record.clientName || project.client || '',
      status: project.status || '',
      type: project.type,
      createTime: record.createdAt || record.createdTimestamp || project.createTime || null,
      amount: Number(record.receivableAmount) || 0,
      receivedAmount: Number(record.receivedAmount) || 0,
      costAmount,
      paidCostAmount,
      sourceProject: project,
      sourceRecord: record,
    });
  });
  return entries;
}

function filterOverviewEntries(entries, bounds) {
  if (!bounds) return entries.slice();
  const start = bounds.start.getTime();
  const end = bounds.end.getTime();
  return entries.filter((entry) => {
    if (!entry.date) return false;
    const time = entry.date.getTime();
    return time >= start && time <= end;
  });
}

function buildOverviewMetrics(entries) {
  const totalAmountCents = entries.reduce((sum, item) => sum + moneyToCents(item.amount), 0);
  const receivedAmountCents = entries.reduce((sum, item) => sum + moneyToCents(item.receivedAmount), 0);
  const totalCostCents = entries.reduce((sum, item) => sum + moneyToCents(item.costAmount), 0);
  const paidCostCents = entries.reduce((sum, item) => sum + moneyToCents(item.paidCostAmount), 0);
  const unpaidAmountCents = Math.max(0, totalAmountCents - receivedAmountCents);
  const unpaidCostCents = Math.max(0, totalCostCents - paidCostCents);
  const profitCents = totalAmountCents - totalCostCents;
  const totalAmount = centsToMoney(totalAmountCents);
  const profit = centsToMoney(profitCents);
  const profitRate = totalAmountCents ? (profitCents / totalAmountCents) * 100 : 0;
  const costRate = totalAmountCents ? (totalCostCents / totalAmountCents) * 100 : 0;
  return {
    orderCount: entries.length,
    totalAmount,
    receivedAmount: centsToMoney(receivedAmountCents),
    unpaidAmount: centsToMoney(unpaidAmountCents),
    totalCost: centsToMoney(totalCostCents),
    paidCost: centsToMoney(paidCostCents),
    unpaidCost: centsToMoney(unpaidCostCents),
    profit,
    profitRate: Number(profitRate.toFixed(2)),
    costRate: Number(costRate.toFixed(2))
  };
}

// 按总览使用的记录集合汇总数量和金额，同一长期项目按 ID 合并。
function buildOverviewOrderBreakdown(entries) {
  const normalProjects = [];
  const longTermProjects = new Map();
  let normalAmountCents = 0;
  let longTermCount = 0;
  let longTermAmountCents = 0;
  for (const entry of entries) {
    const { projectId, sourceProject, sourceRecord, date } = entry;
    const amountCents = moneyToCents(entry.amount);
    if (!sourceRecord) {
      normalProjects.push({
        id: projectId,
        name: sourceProject.name || '',
        date: date ? date.toISOString().slice(0, 10) : '',
        amount: centsToMoney(amountCents)
      });
      normalAmountCents += amountCents;
      continue;
    }
    if (!longTermProjects.has(projectId)) {
      longTermProjects.set(projectId, { id: projectId, name: sourceProject.name || '', count: 0, amountCents: 0 });
    }
    const project = longTermProjects.get(projectId);
    project.count += 1;
    project.amountCents += amountCents;
    longTermCount += 1;
    longTermAmountCents += amountCents;
  }
  return {
    normal: {
      count: normalProjects.length,
      amount: centsToMoney(normalAmountCents),
      projects: normalProjects.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name, 'zh-CN'))
    },
    longTerm: {
      count: longTermCount,
      amount: centsToMoney(longTermAmountCents),
      projects: [...longTermProjects.values()]
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'))
        .map(({ amountCents, ...project }) => ({ ...project, amount: centsToMoney(amountCents) }))
    }
  };
}

function getOverviewPeriodLabel(rangeType, startDate, endDate, bounds) {
  if (rangeType === 'custom' && startDate && endDate) {
    return `${String(startDate).slice(0, 10)} ~ ${String(endDate).slice(0, 10)}`;
  }
  const now = new Date(getBeijingToday());
  if (rangeType === 'year') return String(now.getUTCFullYear());
  if (rangeType === 'quarter') {
    return `Q${Math.floor(now.getUTCMonth() / 3) + 1} ${now.getUTCFullYear()}`;
  }
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getOverviewStatusMeta(status) {
  const labels = {
    negotiating: '洽谈中',
    constructing: '施工中',
    completed: '已交付',
    settling: '结账中',
    closed: '已结清',
    archived: '已归档',
    in_cooperation: '合作中',
    terminated: '已终止'
  };
  if (status === 'completed' || status === 'closed' || status === 'archived') {
    return { label: labels[status] || '已完成', tone: 'done' };
  }
  if (status === 'terminated') {
    return { label: labels[status] || '已终止', tone: 'ended' };
  }
  return { label: labels[status] || '进行中', tone: 'doing' };
}

// 总览和资金明细共用项目分类，长期项目包含鲜花绿植账本。
async function fetchAllProjectsForOverview(dataScope = DATA_SCOPE.REAL, projectType = 'all') {
  const MAX_LIMIT = 100;
  const collection = db.collection('projects').where({ dataScope });
  const countResult = await collection.count();
  const total = countResult.total || 0;
  if (!total) return [];

  const batchCount = Math.ceil(total / MAX_LIMIT);
  const tasks = [];
  for (let i = 0; i < batchCount; i += 1) {
    tasks.push(
      collection.orderBy('_id', 'asc').skip(i * MAX_LIMIT).limit(MAX_LIMIT).get()
    );
  }
  const results = await Promise.all(tasks);
  const projects = results.reduce((list, result) => list.concat(result.data || []), []);
  if (projectType === 'long_term') return projects.filter(isRecurringOverviewProject);
  if (['normal', 'flower_plant'].includes(projectType)) {
    return projects.filter(project => (project.type || 'normal') === projectType);
  }
  return projects;
}

async function getOverview(params = {}, access) {
  const rangeType = String(params.rangeType || 'all').trim();
  const startDate = params.startDate ? String(params.startDate).slice(0, 10) : '';
  const endDate = params.endDate ? String(params.endDate).slice(0, 10) : '';
  const allowedRanges = new Set(['all', 'month', 'quarter', 'year', 'custom']);
  if (!allowedRanges.has(rangeType)) {
    return { code: 400, message: '时间范围类型无效' };
  }
  if (rangeType === 'custom' && (!startDate || !endDate)) {
    return { code: 400, message: '自定义范围请选择开始和结束日期' };
  }
  if (rangeType === 'custom' && startDate > endDate) {
    return { code: 400, message: '开始日期不能晚于结束日期' };
  }

  try {
    const bounds = rangeType === 'all'
      ? null
      : getOverviewRangeBounds(rangeType, startDate, endDate);
    if (rangeType !== 'all' && !bounds) return { code: 400, message: '时间范围无效' };

    const projectType = String(params.projectType || params.type || 'all').trim();
    if (!['all', 'normal', 'long_term', 'flower_plant'].includes(projectType)) {
      return { code: 400, message: '项目类型筛选值无效' };
    }
    const allProjects = await fetchAllProjectsForOverview(access.dataScope, projectType);
    const allRecords = await fetchAllRecords({ dataScope: access.dataScope });
    const allEntries = buildOverviewEntries(allProjects, allRecords);
    const currentEntries = filterOverviewEntries(allEntries, bounds);
    const previousEntries = rangeType === 'all'
      ? []
      : filterOverviewEntries(allEntries, getPreviousOverviewBounds(bounds));
    // 最近订单状态按同一业务单元口径统计：长期类展示最近的服务/业务记录。
    const recentProjects = filterOverviewEntries(allEntries, getRecentOneMonthBounds())
      .sort((a, b) => {
        const timeA = (a.date || new Date(0)).getTime();
        const timeB = (b.date || new Date(0)).getTime();
        return timeB - timeA;
      })
      .slice(0, 20)
      .map((item) => {
        const statusMeta = getOverviewStatusMeta(item.status);
        return {
          id: item.projectId,
          name: item.sourceRecord
            ? `${item.projectName || item.sourceProject?.name || '长期项目'} · ${item.name || '服务记录'}`
            : (item.name || ''),
          amount: item.amount,
          status: item.status || '',
          statusLabel: statusMeta.label,
          statusTone: statusMeta.tone,
          time: item.date.toISOString().slice(0, 10),
          createTime: item.createTime || null
        };
      });

    const currentMetrics = buildOverviewMetrics(currentEntries);
    const previousMetrics = buildOverviewMetrics(previousEntries);
    let trendPercent = 0;
    if (rangeType !== 'all') {
      if (previousMetrics.profit !== 0) {
        trendPercent = ((currentMetrics.profit - previousMetrics.profit) / Math.abs(previousMetrics.profit)) * 100;
      } else if (currentMetrics.profit !== 0) {
        trendPercent = 100;
      }
    }

    // 统计期间公司运营支出与净利润
    let operatingExpense = 0;
    // 公司运营支出没有项目类型归属，只在“全部业务”口径中扣减，避免重复摊入每个业务分类。
    if (projectType === 'all') {
      try {
        const _ = db.command;
        const expStartDate = rangeType === 'all' ? '' : (startDate || bounds.start.toISOString().slice(0, 10));
        const expEndDate = rangeType === 'all' ? '' : (endDate || bounds.end.toISOString().slice(0, 10));
        const today = getBeijingToday();
        const actualEndDate = expEndDate && expEndDate < today ? expEndDate : today;
        // 仅统计截至今天的已发生支出；若筛选区间完全在未来则支出为 0
        if (!expStartDate || expStartDate <= actualEndDate) {
          // 真实业务域兼容历史未写入 dataScope 的支出记录，演示域严格隔离防止泄露真实支出
          const scopeCondition = access.dataScope === DATA_SCOPE.REAL
            ? _.or([
              { dataScope: DATA_SCOPE.REAL },
              { dataScope: _.exists(false) },
              { dataScope: '' },
              { dataScope: null }
            ])
            : { dataScope: access.dataScope };
          const dateCondition = expStartDate
            ? { expenseDate: _.gte(expStartDate).and(_.lte(actualEndDate)) }
            : { expenseDate: _.lte(actualEndDate) };
          operatingExpense = await sumOperatingExpenses(_.and([scopeCondition, dateCondition]));
        }
      } catch (e) {
        // 集合未创建或查询失败时记录日志并按 0 处理，避免阻断总览展示
        console.error('统计公司运营支出失败:', e);
        operatingExpense = 0;
      }
    }

    const netProfit = currentMetrics.profit - operatingExpense;
    const netProfitRate = currentMetrics.totalAmount
      ? (netProfit / currentMetrics.totalAmount) * 100
      : 0;

    return {
      code: 0,
      message: '查询成功',
      data: {
        projectType,
        rangeType,
        startDate: rangeType === 'all' ? '' : (startDate || bounds.start.toISOString().slice(0, 10)),
        endDate: rangeType === 'all' ? '' : (endDate || bounds.end.toISOString().slice(0, 10)),
        periodLabel: rangeType === 'all'
          ? '全部'
          : getOverviewPeriodLabel(rangeType, startDate, endDate, bounds),
        metrics: {
          ...currentMetrics,
          operatingExpense: Number(operatingExpense.toFixed(2)),
          netProfit: Number(netProfit.toFixed(2)),
          netProfitRate: Number(netProfitRate.toFixed(2)),
          trendPercent: Number(trendPercent.toFixed(2))
        },
        recentProjects,
        orderBreakdown: buildOverviewOrderBreakdown(currentEntries)
      }
    };
  } catch (err) {
    console.error('查询项目总览失败:', err);
    return { code: 500, message: '总览查询失败', error: err.message };
  }
}

// 格式化日期时间
function formatDateTime(dateValue) {
  if (!dateValue) return '-';
  if (dateValue.$date) {
    dateValue = dateValue.$date;
  }
  const date = new Date(dateValue);
  if (isNaN(date.getTime())) return '-';
  return date.toLocaleString('zh-CN', { 
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function getSmtpConfig() {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 465);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || user;

  if (!host || !port || !user || !pass) {
    throw new Error('SMTP 配置缺失');
  }

  return {
    host,
    port,
    user,
    pass,
    from,
    secure: port === 465
  };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function maskEmail(email) {
  const value = String(email || '');
  const [name, domain] = value.split('@');
  if (!name || !domain) return value ? '***' : '';
  return `${name.slice(0, 2)}***@${domain}`;
}

function getProjectAmount(projectData) {
  return projectData.totalAmount ?? projectData.amount ?? 0;
}

function formatMoney(value) {
  const numberValue = Number(value || 0);
  if (!Number.isFinite(numberValue)) return '0.00';
  return numberValue.toFixed(2);
}

function getProjectCost(projectData) {
  const mainCost = Array.isArray(projectData.costs)
    ? projectData.costs.reduce((sum, item) => sum + (Number(item.amount) || 0), 0)
    : 0;
  const subProjectCost = Array.isArray(projectData.subProjects)
    ? projectData.subProjects.reduce((sum, item) => {
      const costs = Array.isArray(item.costs) ? item.costs : [];
      return sum + costs.reduce((costSum, cost) => costSum + (Number(cost.amount) || 0), 0);
    }, 0)
    : 0;
  return mainCost + subProjectCost;
}

function getProjectTypeText(projectData) {
  const type = projectData.type || (projectData.isHistorical ? 'historical' : 'normal');
  const typeMap = {
    normal: '常规项目',
    historical: '补录项目',
    long_term: '长期项目'
  };
  return projectData.typeLabel || typeMap[type] || type || '-';
}

const CLIENT_ROLE_MAP = {
  pm: '项目经理',
  boss: '老板本身',
  agent: '中间人',
  other: '其他'
};

function getClientRoleText(projectData) {
  const role = projectData.role || projectData.clientRole || '';
  return projectData.roleLabel || CLIENT_ROLE_MAP[role] || role || '-';
}

function getClientSourceText(projectData) {
  return projectData.clientSourceLabel || projectData.sourceLabel || projectData.clientSource || projectData.source || '-';
}

function getProjectDescription(projectData) {
  return projectData.description ?? projectData.desc ?? '';
}

function buildProjectCreatedEmailHtml(projectData, creator) {
  const creatorName = `${creator.username || '-'} (${creator.nickname || creator.username || '-'})`;
  const description = getProjectDescription(projectData);

  return `
    <div style="margin:0;padding:24px;background:#f6f8fb;font-family:Arial,'Microsoft YaHei',sans-serif;color:#1f2937;">
      <div style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:8px;padding:28px;border:1px solid #e5e7eb;">
        <h2 style="margin:0 0 16px;font-size:22px;color:#111827;">新增项目提醒</h2>
        <p style="margin:0 0 20px;font-size:14px;line-height:1.7;color:#4b5563;">系统管理员新增了项目，请及时查看后台管理系统。</p>
        <table style="width:100%;border-collapse:collapse;font-size:14px;">
          <tr><td style="padding:10px 12px;width:132px;background:#f9fafb;border:1px solid #e5e7eb;font-weight:700;">新增人</td><td style="padding:10px 12px;border:1px solid #e5e7eb;">${escapeHtml(creatorName)}</td></tr>
          <tr><td style="padding:10px 12px;background:#f9fafb;border:1px solid #e5e7eb;font-weight:700;">项目名称</td><td style="padding:10px 12px;border:1px solid #e5e7eb;">${escapeHtml(projectData.name)}</td></tr>
          <tr><td style="padding:10px 12px;background:#f9fafb;border:1px solid #e5e7eb;font-weight:700;">客户单位</td><td style="padding:10px 12px;border:1px solid #e5e7eb;">${escapeHtml(projectData.client)}</td></tr>
          <tr><td style="padding:10px 12px;background:#f9fafb;border:1px solid #e5e7eb;font-weight:700;">项目类型</td><td style="padding:10px 12px;border:1px solid #e5e7eb;">${escapeHtml(getProjectTypeText(projectData))}</td></tr>
          <tr><td style="padding:10px 12px;background:#f9fafb;border:1px solid #e5e7eb;font-weight:700;">客户来源</td><td style="padding:10px 12px;border:1px solid #e5e7eb;">${escapeHtml(getClientSourceText(projectData))}</td></tr>
          <tr><td style="padding:10px 12px;background:#f9fafb;border:1px solid #e5e7eb;font-weight:700;">客户角色</td><td style="padding:10px 12px;border:1px solid #e5e7eb;">${escapeHtml(getClientRoleText(projectData))}</td></tr>
          <tr><td style="padding:10px 12px;background:#f9fafb;border:1px solid #e5e7eb;font-weight:700;">项目金额</td><td style="padding:10px 12px;border:1px solid #e5e7eb;">¥${escapeHtml(formatMoney(getProjectAmount(projectData)))}</td></tr>
          <tr><td style="padding:10px 12px;background:#f9fafb;border:1px solid #e5e7eb;font-weight:700;">项目成本</td><td style="padding:10px 12px;border:1px solid #e5e7eb;">¥${escapeHtml(formatMoney(getProjectCost(projectData)))}</td></tr>
          <tr><td style="padding:10px 12px;background:#f9fafb;border:1px solid #e5e7eb;font-weight:700;">新增时间</td><td style="padding:10px 12px;border:1px solid #e5e7eb;">${escapeHtml(formatDateTime(projectData.createdAt || Date.now()))}</td></tr>
          ${description ? `<tr><td style="padding:10px 12px;background:#f9fafb;border:1px solid #e5e7eb;font-weight:700;">项目描述</td><td style="padding:10px 12px;border:1px solid #e5e7eb;">${escapeHtml(description)}</td></tr>` : ''}
        </table>
        <p style="margin:18px 0 0;font-size:13px;color:#6b7280;">此邮件由系统自动发送，请勿直接回复。</p>
      </div>
    </div>
  `;
}

// 获取所有超级管理员的邮箱
async function getSuperAdminEmails() {
  try {
    const res = await db.collection('users')
      .where({
        role: ADMIN_SUPER_ROLE
      })
      .field({
        email: true
      })
      .get();
    
    return Array.from(new Set((res.data || [])
      .map(user => String(user.email || '').trim())
      .filter(isValidEmail)));
  } catch (err) {
    console.error('获取超级管理员邮箱失败:', err);
    return [];
  }
}

// 发送项目创建邮件
async function sendProjectCreatedEmail(emails, projectData, creator) {
  if (!emails || emails.length === 0) return;
  
  try {
    const smtpConfig = getSmtpConfig();
    const transporter = nodemailer.createTransport({
      host: smtpConfig.host,
      port: smtpConfig.port,
      secure: smtpConfig.secure,
      auth: {
        user: smtpConfig.user,
        pass: smtpConfig.pass
      }
    });
    const mailOptions = {
      from: smtpConfig.from,
      to: emails,
      subject: '【系统通知】新增项目提醒',
      html: buildProjectCreatedEmailHtml(projectData, creator)
    };
    
    const result = await transporter.sendMail(mailOptions);
    console.log('新增项目提醒邮件发送成功:', emails.map(maskEmail).join(','), result.response || '');
  } catch (err) {
    console.error('邮件发送失败:', err);
    // 邮件发送失败不影响主流程
  }
}
