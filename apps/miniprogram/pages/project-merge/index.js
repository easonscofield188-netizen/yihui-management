/**
 * 常规项目合并为长期项目核对页：展示合并方式、目标命名、汇总财务指标、逐条待合并明细及附件清单，确认后提交合并
 */
const api = require('../../utils/api');

const MERGE_MODE = Object.freeze({
  CREATE_NEW: 'create_new',
  MERGE_INTO_EXISTING: 'merge_into_existing',
});

function formatMoney(value) {
  const num = Number(value || 0);
  return Number.isFinite(num) ? num.toFixed(2) : '0.00';
}

function getNavMetrics() {
  const systemInfo = wx.getSystemInfoSync();
  const statusBarHeight = systemInfo.statusBarHeight || 0;
  const menuButton = wx.getMenuButtonBoundingClientRect();
  const contentHeight = menuButton && menuButton.height
    ? menuButton.height + Math.max(0, menuButton.top - statusBarHeight) * 2
    : 44;
  return { statusBarHeight, navHeight: statusBarHeight + contentHeight };
}

Page({
  data: {
    ...getNavMetrics(),
    MERGE_MODE,
    projectIds: [],
    loading: true,
    submitting: false,
    errorMessage: '',
    sourceClient: null,
    mode: MERGE_MODE.CREATE_NEW,
    canCreateNew: false,
    existingLongTermProjects: [],
    targetProjectId: '',
    targetName: '',
    isRenamed: false,
    items: [],
    selectedSummary: null,
    combinedSummary: null,
  },

  onLoad(options = {}) {
    if (!api.getToken()) {
      wx.reLaunch({ url: '/pages/login/index' });
      return;
    }
    const rawIds = decodeURIComponent(String(options.ids || ''));
    const projectIds = rawIds.split(',').map(s => s.trim()).filter(Boolean);
    if (!projectIds.length) {
      this.setData({ loading: false, errorMessage: '缺少待合并的项目信息，请返回重新选择' });
      return;
    }
    this.setData({ projectIds }, () => {
      this.loadPreview();
    });
  },

  goBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
    else wx.switchTab({ url: '/pages/index/index' });
  },

  /**
   * 拉取后端计算的合并前预览明细与汇总数据
   */
  async loadPreview() {
    this.setData({ loading: true, errorMessage: '' });
    wx.showLoading({ title: '正在核对合并数据...', mask: true });
    try {
      const result = await api.previewMergeNormalToLongTerm(this.data.projectIds);
      const sourceClient = result.sourceClient || { name: '' };
      const existingList = (result.existingLongTermProjects || []).map(item => ({
        ...item,
        amountText: formatMoney(item.amount),
        costText: formatMoney(item.costAmount),
        profitText: formatMoney(item.profitAmount),
      }));
      const items = (result.items || []).map(item => ({
        ...item,
        amountText: formatMoney(item.amount),
        receivedText: formatMoney(item.receivedAmount),
        unreceivedText: formatMoney(item.unreceivedAmount),
        costText: formatMoney(item.costAmount),
        unpaidCostText: formatMoney(item.unpaidCostAmount),
        profitText: formatMoney(item.profitAmount),
        profitRateText: `${Number(item.profitRate || 0).toFixed(1)}%`,
        profitPositive: Number(item.profitAmount || 0) >= 0,
        hasAssets: Boolean(
          item.voucherCount || item.completionImageCount || item.contractCount
          || item.previewCount || item.caseCount || item.quotationCount
        ),
      }));

      // 保持用户已选模式（如果仍然合法），否则使用后端默认推荐模式
      let nextMode = result.defaultMode || MERGE_MODE.CREATE_NEW;
      if (this.data.targetName && this.data.mode === MERGE_MODE.CREATE_NEW && result.canCreateNew) {
        nextMode = MERGE_MODE.CREATE_NEW;
      } else if (this.data.mode === MERGE_MODE.MERGE_INTO_EXISTING && existingList.length) {
        nextMode = MERGE_MODE.MERGE_INTO_EXISTING;
      }
      const nextTargetId = existingList.some(item => item.id === this.data.targetProjectId)
        ? this.data.targetProjectId
        : (result.defaultTargetProjectId || (existingList[0] ? existingList[0].id : ''));
      const nextName = this.data.targetName || sourceClient.name || '';

      this.setData({
        sourceClient,
        items,
        existingLongTermProjects: existingList,
        canCreateNew: Boolean(result.canCreateNew),
        mode: nextMode,
        targetProjectId: nextTargetId,
        targetName: nextName,
        isRenamed: Boolean(nextName.trim() && nextName.trim() !== sourceClient.name),
        selectedSummary: result.selectedSummary || null,
      }, () => {
        this.refreshCombinedSummary();
      });
    } catch (error) {
      this.setData({ errorMessage: error.message || '合并数据预览失败，请返回重试' });
    } finally {
      this.setData({ loading: false });
      wx.hideLoading();
    }
  },

  /**
   * 计算合并后的最终财务总览（新建模式直接取所选汇总；并入模式叠加已有长期项目数据）
   */
  refreshCombinedSummary() {
    const selected = this.data.selectedSummary;
    if (!selected) return;
    let base = null;
    if (this.data.mode === MERGE_MODE.MERGE_INTO_EXISTING) {
      base = (this.data.existingLongTermProjects || []).find(p => p.id === this.data.targetProjectId) || null;
    }
    const count = (base ? Number(base.serviceRecordsCount || 0) : 0) + Number(selected.count || 0);
    const totalAmount = (base ? Number(base.amount || 0) : 0) + Number(selected.totalAmount || 0);
    const receivedAmount = (base ? Number(base.receivedAmount || 0) : 0) + Number(selected.receivedAmount || 0);
    const unreceivedAmount = Math.max(0, totalAmount - receivedAmount);
    const totalCost = (base ? Number(base.costAmount || 0) : 0) + Number(selected.totalCost || 0);
    const unpaidCost = (base ? Number(base.unpaidCostAmount || 0) : 0) + Number(selected.unpaidCost || 0);
    const profitAmount = totalAmount - totalCost;
    const profitRate = totalAmount > 0 ? (profitAmount / totalAmount) * 100 : 0;
    this.setData({
      combinedSummary: {
        count,
        addedCount: Number(selected.count || 0),
        existingCount: base ? Number(base.serviceRecordsCount || 0) : 0,
        totalAmountText: formatMoney(totalAmount),
        receivedText: formatMoney(receivedAmount),
        unreceivedText: formatMoney(unreceivedAmount),
        totalCostText: formatMoney(totalCost),
        unpaidCost,
        unpaidCostText: formatMoney(unpaidCost),
        profitText: formatMoney(profitAmount),
        profitRateText: `${profitRate.toFixed(1)}%`,
        profitPositive: profitAmount >= 0,
        totalVouchers: Number(selected.totalVouchers || 0),
        totalCompletionImages: Number(selected.totalCompletionImages || 0),
        totalRelatedDocs: Number(selected.totalContracts || 0)
          + Number(selected.totalPreviews || 0)
          + Number(selected.totalCases || 0)
          + Number(selected.totalQuotations || 0),
      },
    });
  },

  onModeTap(event) {
    const mode = event.currentTarget.dataset.mode;
    if (!mode || mode === this.data.mode) return;
    if (mode === MERGE_MODE.CREATE_NEW && !this.data.canCreateNew) {
      wx.showToast({ title: '新建长期项目至少需要 2 个常规项目', icon: 'none' });
      return;
    }
    if (mode === MERGE_MODE.MERGE_INTO_EXISTING && !this.data.existingLongTermProjects.length) return;
    this.setData({ mode }, () => this.refreshCombinedSummary());
  },

  onTargetProjectTap(event) {
    const id = String(event.currentTarget.dataset.id || '');
    if (!id || id === this.data.targetProjectId) return;
    const found = this.data.existingLongTermProjects.find(p => p.id === id);
    const nextName = this.data.isRenamed ? this.data.targetName : (found ? found.name : this.data.targetName);
    const sourceName = (this.data.sourceClient && this.data.sourceClient.name) || '';
    this.setData({
      targetProjectId: id,
      targetName: nextName,
      isRenamed: Boolean(nextName.trim() && nextName.trim() !== sourceName),
    }, () => this.refreshCombinedSummary());
  },

  onTargetNameChange(event) {
    const targetName = String((event.detail && event.detail.value) || '');
    const sourceName = (this.data.sourceClient && this.data.sourceClient.name) || '';
    this.setData({
      targetName,
      isRenamed: Boolean(targetName.trim() && targetName.trim() !== sourceName),
    });
  },

  restoreOriginalName() {
    const sourceName = (this.data.sourceClient && this.data.sourceClient.name) || '';
    this.setData({ targetName: sourceName, isRenamed: false });
  },

  /**
   * 从待合并清单中移除误选的单条常规项目，并实时刷新预览
   */
  removeItem(event) {
    const id = String(event.currentTarget.dataset.id || '');
    if (!id || this.data.submitting) return;
    const nextIds = this.data.projectIds.filter(item => item !== id);
    const minRequired = this.data.existingLongTermProjects.length ? 1 : 2;
    if (nextIds.length < minRequired) {
      wx.showToast({
        title: minRequired === 1 ? '至少保留 1 个待并入项目' : '新建长期项目至少保留 2 个常规项目',
        icon: 'none',
      });
      return;
    }
    this.setData({ projectIds: nextIds }, () => {
      this.loadPreview();
    });
  },

  /**
   * 点击底部确认合并：若修改了客户名称先弹窗二次确认客户改名与建档，再执行合并
   */
  onConfirmMergeTap() {
    if (this.data.submitting || this.data.loading || !this.data.items.length) return;
    const targetName = this.data.targetName.trim();
    if (!targetName) {
      wx.showToast({ title: '请输入长期项目名称', icon: 'none' });
      return;
    }
    if (this.data.mode === MERGE_MODE.CREATE_NEW && this.data.items.length < 2) {
      wx.showToast({ title: '新建长期项目至少需要 2 个常规项目', icon: 'none' });
      return;
    }
    if (this.data.mode === MERGE_MODE.MERGE_INTO_EXISTING && !this.data.targetProjectId) {
      wx.showToast({ title: '请选择要并入的目标长期项目', icon: 'none' });
      return;
    }

    const sourceName = (this.data.sourceClient && this.data.sourceClient.name) || '';
    const isRenamed = targetName !== sourceName;
    const actionText = this.data.mode === MERGE_MODE.MERGE_INTO_EXISTING
      ? `并入长期项目「${targetName}」`
      : `合并新建为长期项目「${targetName}」`;

    if (isRenamed) {
      wx.showModal({
        title: '确认修改客户名称并合并？',
        content: `检测到目标名称「${targetName}」与原客户名称「${sourceName}」不一致。\n\n确认修改后，将统一把合并后的长期项目客户名称更新为「${targetName}」，并在客户库中补充该新客户名称；同时将 ${this.data.items.length} 个常规项目${actionText}（合并后不可撤销）。`,
        cancelText: '返回核对',
        confirmText: '确认修改并合并',
        confirmColor: '#2E9F8B',
        success: (res) => {
          if (res.confirm) this.executeMerge(targetName, true);
        },
      });
      return;
    }

    wx.showModal({
      title: '确认执行合并？',
      content: `即将把已核对的 ${this.data.items.length} 个常规项目${actionText}，原常规项目将转为长期项目的服务记录，此操作不可撤销。`,
      cancelText: '取消',
      confirmText: '确认合并',
      confirmColor: '#2E9F8B',
      success: (res) => {
        if (res.confirm) this.executeMerge(targetName, false);
      },
    });
  },

  async executeMerge(targetName, confirmClientRename) {
    if (this.data.submitting) return;
    this.setData({ submitting: true });
    wx.showLoading({ title: '正在合并项目...', mask: true });
    let loadingClosed = false;
    try {
      const result = await api.mergeNormalToLongTerm({
        projectIds: this.data.projectIds,
        mode: this.data.mode,
        targetProjectId: this.data.mode === MERGE_MODE.MERGE_INTO_EXISTING ? this.data.targetProjectId : '',
        targetName,
        confirmClientRename,
      });
      wx.hideLoading();
      loadingClosed = true;
      wx.showToast({
        title: this.data.mode === MERGE_MODE.MERGE_INTO_EXISTING ? '已并入长期项目' : '已合并为长期项目',
        icon: 'success',
      });
      setTimeout(() => {
        if (result && result.projectId) {
          wx.redirectTo({ url: `/pages/project-detail/index?id=${encodeURIComponent(result.projectId)}` });
        } else {
          wx.switchTab({ url: '/pages/index/index' });
        }
      }, 650);
    } catch (error) {
      wx.hideLoading();
      loadingClosed = true;
      wx.showModal({
        title: '合并失败',
        content: error.message || '合并过程中出现异常，原项目数据未受影响，请重试。',
        showCancel: false,
        confirmText: '我知道了',
        confirmColor: '#2E9F8B',
      });
    } finally {
      this.setData({ submitting: false });
      if (!loadingClosed) wx.hideLoading();
    }
  },
});
