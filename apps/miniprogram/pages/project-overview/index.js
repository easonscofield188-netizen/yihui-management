/**
 * 小程序项目总览页：展示业务分类与时间区间内的利润、订单、成本、运营支出及近期订单统计
 */
const api = require("../../utils/api");

const RANGE_OPTIONS = [
  { label: "全部", value: "all" },
  { label: "月度", value: "month" },
  { label: "季度", value: "quarter" },
  { label: "本年度", value: "year" },
];

function getNavMetrics() {
  const systemInfo = wx.getSystemInfoSync();
  const statusBarHeight = systemInfo.statusBarHeight || 0;
  const menuButton = wx.getMenuButtonBoundingClientRect();
  const contentHeight = menuButton && menuButton.height
    ? menuButton.height + Math.max(0, menuButton.top - statusBarHeight) * 2
    : 44;
  return { statusBarHeight, navHeight: statusBarHeight + contentHeight };
}

function formatMoney(value) {
  const amount = Number(value || 0);
  return Number.isFinite(amount)
    ? amount.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : "0.00";
}

function formatDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseDateOnly(value) {
  const text = String(value || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = new Date(`${text}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 自定义筛选默认：结束日=服务器当天，开始日=往前 90 天 */
function getDefaultCustomRange(serverToday) {
  const end = parseDateOnly(serverToday) || (() => {
    const local = new Date();
    local.setHours(0, 0, 0, 0);
    return local;
  })();
  const start = new Date(end);
  start.setDate(start.getDate() - 90);
  return {
    startDate: formatDate(start),
    endDate: formatDate(end),
  };
}

function decorateOverview(result) {
  const metrics = (result && result.metrics) || {};
  const trendPercent = Number(metrics.trendPercent || 0);
  const orderPeriod = result?.startDate && result?.endDate
    ? { startDate: result.startDate, endDate: result.endDate }
    : null;
  const orderBreakdown = result?.orderBreakdown;
  const orderSections = orderBreakdown ? [
    { key: 'normal', label: '常规项目', unit: '单', ...orderBreakdown.normal },
    { key: 'long_term', label: '长期项目', unit: '条', ...orderBreakdown.longTerm },
  ].filter(section => result.projectType === 'all' || section.key === result.projectType)
    .map(section => ({
      ...section,
      amountText: section.amount == null ? '' : formatMoney(section.amount),
      projects: section.projects.map(project => ({ ...project, amountText: formatMoney(project.amount) })),
    })) : null;
  const recentProjects = Array.isArray(result && result.recentProjects)
    ? result.recentProjects.map((item, index) => ({
      id: item.id || `project-${index}`,
      name: item.name || `订单 #${String(item.id || "").slice(-5).toUpperCase()}`,
      timeText: String(item.time?.$date || item.time || '').slice(0, 10) || '-',
      amountText: formatMoney(item.amount),
      statusLabel: item.statusLabel || "进行中",
      status: item.status || "",
      statusTone: item.statusTone || "doing",
      usesCheckIcon: ["completed", "closed", "archived"].includes(item.status),
      statusIconColor: {
        completed: "#002045",
        closed: "#0f7a45",
        archived: "#6b7280",
      }[item.status] || "#002045",
      icon: ["completed", "closed", "archived"].includes(item.status) ? "check-circle" : "time",
    }))
    : [];

  return {
    periodLabel: (result && result.periodLabel) || "",
    orderSections,
    orderPeriod,
    orderPeriodText: orderPeriod ? `${orderPeriod.startDate} ~ ${orderPeriod.endDate}` : '全部时间',
    metrics: {
      profitText: formatMoney(metrics.profit),
      totalAmountText: formatMoney(metrics.totalAmount),
      orderCountText: String(metrics.orderCount || 0),
      unpaidText: `¥${formatMoney(metrics.unpaidAmount)}`,
      unpaidCostText: `¥${formatMoney(metrics.unpaidCost)}`,
      costText: `¥${formatMoney(metrics.totalCost)}`,
      profitRateText: `${Number(metrics.profitRate || 0).toFixed(1)}%`,
      costRateText: `${Number(metrics.costRate || 0).toFixed(1)}%`,
      profitRateWidth: Math.max(0, Math.min(100, Number(metrics.profitRate || 0))),
      costRateWidth: Math.max(0, Math.min(100, Number(metrics.costRate || 0))),
      trendText: `${trendPercent >= 0 ? "+" : ""}${trendPercent.toFixed(1)}%`,
      trendPositive: trendPercent >= 0,
      operatingExpenseText: formatMoney(metrics.operatingExpense),
      netProfitText: formatMoney(metrics.netProfit),
      netProfitRateText: `${Number(metrics.netProfitRate || 0).toFixed(1)}%`,
      netProfitRateWidth: Math.max(0, Math.min(100, Number(metrics.netProfitRate || 0))),
      netProfitPositive: Number(metrics.netProfit || 0) >= 0,
    },
    recentProjects,
  };
}

const TYPE_OPTIONS = [
  { label: "全部业务", value: "all" },
  { label: "常规项目", value: "normal" },
  { label: "长期项目", value: "long_term" },
];

Page({
  data: {
    statusBarHeight: 0,
    navHeight: 88,
    typeOptions: TYPE_OPTIONS,
    typeValue: "all",
    rangeOptions: RANGE_OPTIONS,
    rangeIndex: 0,
    rangeValue: "all",
    customRange: [],
    customRangeText: "",
    periodLabel: "",
    loading: false,
    loadingMessage: "正在加载项目总览...",
    metrics: {
      profitText: "0.00",
      totalAmountText: "0.00",
      orderCountText: "0",
      unpaidText: "¥0.00",
      unpaidCostText: "¥0.00",
      costText: "¥0.00",
      profitRateText: "0.0%",
      costRateText: "0.0%",
      profitRateWidth: 0,
      costRateWidth: 0,
      trendText: "0.0%",
      trendPositive: true,
      operatingExpenseText: "0.00",
      netProfitText: "0.00",
      netProfitRateText: "0.0%",
      netProfitRateWidth: 0,
      netProfitPositive: true,
    },
    recentProjects: [],
    orderSections: null,
    orderPeriod: null,
    orderPeriodText: '',
    orderBreakdownMode: '',
    explainDialogVisible: false,
    explainDialogTitle: '',
    explainNormalLines: [],
    explainInlinePrefix: '',
    explainHighlightText: '',
    customPopupVisible: false,
    customStartDate: "",
    customEndDate: "",
    datePickerVisible: false,
    datePickerField: "",
    datePickerValue: "",
    today: "",
  },

  onLoad() {
    this.setData({ ...getNavMetrics() });
    this.loadServerDate();
  },

  async loadServerDate() {
    let serverToday = "";
    try {
      const result = await api.getServerDate();
      serverToday = String((result && result.date) || "").slice(0, 10);
    } catch (error) {
      serverToday = "";
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(serverToday)) {
      serverToday = formatDate(new Date());
    }
    const { startDate, endDate } = getDefaultCustomRange(serverToday);
    this.setData({
      today: endDate,
      customStartDate: startDate,
      customEndDate: endDate,
      datePickerValue: endDate,
    });
    return endDate;
  },

  onShow() {
    if (!api.getToken()) {
      wx.reLaunch({ url: "/pages/login/index" });
      return;
    }
    this.loadOverview();
  },

  goBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
    else wx.switchTab({ url: "/pages/profile/index" });
  },

  onTypeTap(event) {
    const value = String(event.currentTarget.dataset.value || "all");
    if (value === this.data.typeValue) return;
    this.setData({ typeValue: value }, () => this.loadOverview());
  },

  onRangeTap(event) {
    const rangeIndex = Number(event.currentTarget.dataset.index);
    const range = this.data.rangeOptions[rangeIndex];
    if (!range || (rangeIndex === this.data.rangeIndex && !this.data.customRange.length)) return;
    this.setData({
      rangeIndex,
      rangeValue: range.value,
      customRange: [],
      customRangeText: "",
    }, () => this.loadOverview());
  },

  async openCustomRange() {
    const serverToday = await this.loadServerDate();
    const defaults = getDefaultCustomRange(serverToday || this.data.today);
    const [start = defaults.startDate, end = defaults.endDate] = this.data.customRange;
    this.setData({
      customPopupVisible: true,
      customStartDate: start,
      customEndDate: end,
      today: defaults.endDate,
    });
  },

  closeCustomPopup(event) {
    if (event && event.detail && event.detail.visible === true) return;
    this.setData({ customPopupVisible: false, datePickerVisible: false });
  },

  openDatePicker(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({
      datePickerField: field,
      datePickerValue: field === "start" ? this.data.customStartDate : this.data.customEndDate,
      datePickerVisible: true,
    });
  },

  closeDatePicker() {
    this.setData({ datePickerVisible: false });
  },

  onDateConfirm(event) {
    const value = String(event.detail.value || "").slice(0, 10);
    if (this.data.datePickerField === "start") {
      this.setData({ customStartDate: value, datePickerVisible: false });
    } else {
      this.setData({ customEndDate: value, datePickerVisible: false });
    }
  },

  confirmCustomRange() {
    const start = this.data.customStartDate;
    const end = this.data.customEndDate;
    if (!start || !end) {
      wx.showToast({ title: "请选择完整日期范围", icon: "none" });
      return;
    }
    if (start > end) {
      wx.showToast({ title: "开始日期不能晚于结束日期", icon: "none" });
      return;
    }
    this.setData({
      customRange: [start, end],
      customRangeText: `${start} ~ ${end}`,
      customPopupVisible: false,
      rangeValue: "custom",
    }, () => this.loadOverview());
  },

  async loadOverview() {
    const requestId = (this.overviewRequestId || 0) + 1;
    this.overviewRequestId = requestId;
    this.setData({ loading: true, loadingMessage: "正在加载项目总览...", orderSections: null, orderPeriod: null });
    try {
      const isCustom = this.data.customRange.length === 2;
      const result = await api.getProjectOverview({
        rangeType: isCustom ? "custom" : this.data.rangeValue,
        startDate: isCustom ? this.data.customRange[0] : "",
        endDate: isCustom ? this.data.customRange[1] : "",
        projectType: this.data.typeValue || "all",
      });
      if (requestId !== this.overviewRequestId) return;
      const decorated = decorateOverview(result);
      this.setData(decorated);
    } catch (error) {
      if (requestId !== this.overviewRequestId) return;
      wx.showToast({ title: error.message || "总览加载失败", icon: "none" });
    } finally {
      if (requestId === this.overviewRequestId) {
        this.setData({ loading: false });
      }
    }
  },

  openProject(event) {
    const id = event.currentTarget.dataset.id;
    if (!id || this.data.loading) return;
    const period = this.data.orderPeriod;
    const query = period ? `&startDate=${encodeURIComponent(period.startDate)}&endDate=${encodeURIComponent(period.endDate)}` : '';
    wx.navigateTo({ url: `/pages/project-detail/index?id=${encodeURIComponent(id)}&fromOverview=1${query}` });
  },

  openOrderBreakdown(event) {
    if (this.data.loading) return;
    const mode = event.currentTarget.dataset.mode;
    const sections = this.data.orderSections;
    if (!sections || (mode === 'amount' && sections.some(section => !section.amountText))) {
      wx.showToast({ title: '暂时无法查看订单分布', icon: 'none' });
      return;
    }
    this.setData({ orderBreakdownMode: mode });
  },

  closeOrderBreakdown() {
    this.setData({ orderBreakdownMode: '' });
  },

  openFinancialProjects(event) {
    const type = String(event.currentTarget.dataset.type || "");
    if (!["unreceived", "unpaid_cost"].includes(type)) return;
    const isCustom = this.data.customRange.length === 2;
    const rangeType = isCustom ? "custom" : this.data.rangeValue;
    const startDate = isCustom ? this.data.customRange[0] : "";
    const endDate = isCustom ? this.data.customRange[1] : "";
    const query = [
      `type=${encodeURIComponent(type)}`,
      `rangeType=${encodeURIComponent(rangeType)}`,
      `startDate=${encodeURIComponent(startDate)}`,
      `endDate=${encodeURIComponent(endDate)}`,
      `projectType=${encodeURIComponent(this.data.typeValue || "all")}`,
    ].join("&");
    wx.navigateTo({ url: `/pages/project-financial-list/index?${query}` });
  },

  openExpenseList() {
    wx.navigateTo({ url: "/pages/expense-list/index" });
  },

  // 展示总项目成本统计范围与计算逻辑说明
  showProjectCostExplain() {
    this.setData({
      explainDialogVisible: true,
      explainDialogTitle: '总项目成本计算说明',
      explainNormalLines: [
        '统计规则：汇总当前筛选范围内所有常规项目、长期项目及鲜花绿植流水的订单直接成本（含已支付与待支付成本）。',
      ],
      explainInlinePrefix: '不含费用：',
      explainHighlightText: '不含房租、水电、物业、办公行政等公司日常运营支出（此类支出单独统计在下方“公司运营支出”中，避免在综合净利润里重复扣减）。',
    });
  },

  // 展示运营效率中总利润率与总成本率的计算规则说明
  showEfficiencyExplain() {
    this.setData({
      explainDialogVisible: true,
      explainDialogTitle: '运营效率计算说明',
      explainNormalLines: [
        '1. 总利润率 (Margin) = 纯项目利润 ÷ 总订单金额 × 100%（纯项目利润 = 总订单金额 - 总项目成本）',
        '2. 总成本率 (Ratio) = 总项目成本 ÷ 总订单金额 × 100%',
      ],
      explainInlinePrefix: '说明：总订单金额为 0 时两项均为 0.0%。两项指标仅按订单直接成本计算，',
      explainHighlightText: '不含房租、水电、物业、办公行政等公司日常运营支出；扣除日常运营支出后的比率请查看下方“综合净利率”。',
    });
  },

  closeExplainDialog() {
    this.setData({ explainDialogVisible: false });
  },

  onExplainDialogVisibleChange(event) {
    if (!event.detail || !event.detail.visible) {
      this.setData({ explainDialogVisible: false });
    }
  },

  stopPropagation() {},
});
