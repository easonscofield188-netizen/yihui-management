// 项目提交页，保存订单并管理完工图与凭证上传。
const api = require("../../utils/api");
const { getPdfDisplayName, openPdfFile } = require("../../utils/file-preview");
const { buildVoucherCloudPath } = require("../../utils/voucher-path");
const { CREATION_CHANNEL } = require("../../utils/dictionary");

const DRAFT_KEY = "projectCreateDraft";
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MAX_VOUCHER_COUNT = 80;
const IMAGE_COMPRESS_QUALITY = 85;
const UPLOAD_TIMEOUT_MS = 45000;
const SAVE_VOUCHER_TIMEOUT_MS = 20000;
const UPLOAD_MAX_RETRY = 3;
const UPLOAD_CONCURRENCY = 2;
const UPLOAD_QUEUE_PREFIX = "projectVoucherUploadQueue:";

function withTimeout(promise, timeout, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeout);
    Promise.resolve(promise).then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function getNavMetrics() {
  const systemInfo = wx.getSystemInfoSync();
  const statusBarHeight = systemInfo.statusBarHeight || 0;
  const menuButton = wx.getMenuButtonBoundingClientRect();
  const contentHeight = menuButton && menuButton.height
    ? menuButton.height + Math.max(0, menuButton.top - statusBarHeight) * 2
    : 88;
  return { statusBarHeight, navHeight: statusBarHeight + contentHeight };
}

function fileExtension(path) {
  const match = String(path || "").match(/\.([a-zA-Z0-9]+)$/);
  return match ? match[1].toLowerCase() : "jpg";
}

function isImageFile(file) {
  return file.fileType === "image" || /\.(jpg|jpeg|png|webp)$/i.test(file.tempFilePath || file.path || "");
}

function toUploadFile(file) {
  const tempFilePath = file.tempFilePath || file.path;
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    tempFilePath,
    name: file.name || `凭证.${fileExtension(tempFilePath)}`,
    pdfDisplayName: getPdfDisplayName(file.name || `凭证.${fileExtension(tempFilePath)}`),
    size: Number(file.size) || 0,
    isImage: isImageFile(file),
    isExisting: false,
    uploadStatus: "pending",
    uploadError: "",
    isSavedFile: Boolean(file.isSavedFile),
  };
}

function queueKey(projectId) {
  return `${UPLOAD_QUEUE_PREFIX}${projectId || "draft"}`;
}

function saveLocalFile(tempFilePath) {
  return new Promise((resolve, reject) => {
    wx.saveFile({ tempFilePath, success: resolve, fail: reject });
  });
}

function getLocalFileSize(filePath, fallbackSize = 0) {
  return new Promise((resolve) => {
    wx.getFileSystemManager().stat({
      path: filePath,
      success: ({ stats }) => resolve(Number(stats && stats.size) || Number(fallbackSize) || 0),
      fail: () => resolve(Number(fallbackSize) || 0),
    });
  });
}

async function prepareFile(file) {
  const sourcePath = file.tempFilePath || file.path;
  const sourceSize = await getLocalFileSize(sourcePath, file.size);
  if (isImageFile(file)) {
    try {
      const result = await new Promise((resolve, reject) => wx.compressImage({
        src: sourcePath, quality: IMAGE_COMPRESS_QUALITY, success: resolve, fail: reject,
      }));
      const compressedPath = result.tempFilePath || sourcePath;
      const compressedSize = await getLocalFileSize(compressedPath, sourceSize);
      if (compressedSize > 0) return { ...file, tempFilePath: compressedPath, size: compressedSize, compressed: true };
    } catch (error) {
      // 少数格式不支持压缩时仍上传原文件，不能阻断项目创建。
    }
  }
  return { ...file, tempFilePath: sourcePath, size: sourceSize, compressed: false };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapWithConcurrency(list, concurrency, worker) {
  const results = new Array(list.length);
  let nextIndex = 0;

  async function run() {
    while (nextIndex < list.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(list[current], current);
    }
  }

  const runners = Array.from({ length: Math.min(concurrency, list.length) }, () => run());
  await Promise.all(runners);
  return results;
}

Page({
  data: {
    statusBarHeight: 0,
    navHeight: 88,
    pageTitle: "新建项目",
    submitText: "提交",
    isEditMode: false,
    projectId: "",
    projectName: "",
    invoiceEnabled: true,
    files: [],
    completionImagesEnabled: false,
    completionFiles: [],
    submitting: false,
    createdProjectId: "",
    uploadProgressText: "",
    completionUploadProgressText: "",
    isLongTerm: false,
  },

  onLoad() {
    wx.setNavigationBarColor({ frontColor: "#000000", backgroundColor: "#f9f9ff" });
    const draft = wx.getStorageSync(DRAFT_KEY) || {};
    const isEditMode = draft._mode === "edit" && Boolean(draft._projectId);
    const createdProjectId = draft._createdProjectId || "";
    const queueProjectId = isEditMode ? draft._projectId : createdProjectId;
    const savedQueue = wx.getStorageSync(queueKey(queueProjectId)) || [];
    this.setData({
      ...getNavMetrics(),
      pageTitle: isEditMode ? "编辑项目" : "新建项目",
      submitText: isEditMode ? "保存" : "提交",
      isEditMode,
      isLongTerm: draft.type === "long_term",
      projectId: isEditMode ? draft._projectId : (createdProjectId || ""),
      projectName: String(draft.name || "").trim(),
      createdProjectId,
      invoiceEnabled: draft.invoiceEnabled !== false,
      completionImagesEnabled: draft.type === "normal" && Boolean(draft.completionImagesEnabled),
      completionFiles: Array.isArray(draft.completionFiles) ? draft.completionFiles : [],
      files: Array.isArray(savedQueue) ? savedQueue.map((item) => ({
        ...item,
        pdfDisplayName: item.pdfDisplayName || getPdfDisplayName(item.name),
        cloudFileName: item.cloudFileName || "",
        uploadStatus: item.uploadStatus === "uploading" ? "pending" : (item.uploadStatus || "pending"),
        uploadError: item.uploadError || "",
        isExisting: false,
      })) : [],
    });
    if (queueProjectId) this.loadExistingVouchers(queueProjectId);
  },

  persistUploadQueue(projectId = this.data.createdProjectId || this.data.projectId) {
    const tasks = this.data.files
      .filter((item) => !item.isExisting)
      .map((item) => ({
        id: item.id,
        tempFilePath: item.tempFilePath,
        name: item.name,
        pdfDisplayName: item.pdfDisplayName || getPdfDisplayName(item.name),
        cloudFileName: item.cloudFileName || "",
        size: item.size,
        isImage: item.isImage,
        isSavedFile: item.isSavedFile,
        uploadStatus: item.uploadStatus === "uploading" ? "pending" : item.uploadStatus,
        uploadError: item.uploadError || "",
      }));
    const key = queueKey(projectId);
    if (tasks.length) wx.setStorageSync(key, tasks);
    else wx.removeStorageSync(key);
    if (!projectId) {
      const draft = wx.getStorageSync(DRAFT_KEY) || {};
      wx.setStorageSync(DRAFT_KEY, { ...draft, invoiceEnabled: this.data.invoiceEnabled });
    }
  },

  cleanupSavedFiles(files) {
    (files || []).filter((item) => item.isSavedFile && item.tempFilePath).forEach((item) => {
      wx.removeSavedFile({ filePath: item.tempFilePath, fail: () => {} });
    });
  },

  onInvoiceChange(event) {
    if (this.data.isEditMode && !event.detail.value) {
      wx.showToast({ title: "编辑时请在项目详情管理凭证", icon: "none" });
      this.setData({ invoiceEnabled: true });
      return;
    }
    this.setData({ invoiceEnabled: event.detail.value });
  },

  onCompletionImagesChange(event) {
    const enabled = Boolean(event.detail.value);
    this.setData({
      completionImagesEnabled: enabled,
      // 项目尚未创建时关闭开关，已选择的完工图不应继续保留或触发上传。
      completionFiles: enabled ? this.data.completionFiles : [],
    });
  },

  chooseCompletionImages() {
    const remaining = 80 - this.data.completionFiles.length;
    if (remaining <= 0) return wx.showToast({ title: "最多上传 80 张完工图", icon: "none" });
    wx.chooseMedia({
      count: Math.min(9, remaining), mediaType: ["image"], sourceType: ["album", "camera"], sizeType: ["original"],
      success: ({ tempFiles }) => this.setData({
        completionFiles: this.data.completionFiles.concat((tempFiles || []).map((file, index) => ({
          id: `completion-${Date.now()}-${index}`, tempFilePath: file.tempFilePath, size: Number(file.size) || 0,
          uploadStatus: "pending",
        }))).slice(0, 80),
      }),
    });
  },

  removeCompletionImage(event) {
    const id = event.currentTarget.dataset.id;
    this.setData({ completionFiles: this.data.completionFiles.filter((file) => file.id !== id) });
  },

  async uploadCompletionImages(projectId, projectName) {
    const safeName = String(projectName || "未命名项目").replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 40) || "未命名项目";
    const folder = `project_completion/${safeName}_${projectId}`;
    const total = this.data.completionFiles.length;
    let successCount = 0;
    this.setData({ completionUploadProgressText: `完工图上传：共需上传 ${total} 张，已成功 0 张` });
    const uploaded = await mapWithConcurrency(this.data.completionFiles, 2, async (file, index) => {
      this.updateCompletionUploadState(file.id, "uploading");
      try {
        const cloudPath = `${folder}/${new Date().toISOString().slice(0, 7)}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${String(index + 1).padStart(2, "0")}.jpg`;
        const prepared = await prepareFile({ ...file, isImage: true });
        const result = await wx.cloud.uploadFile({ cloudPath, filePath: prepared.tempFilePath });
        const optimized = await api.optimizeVoucherImageLossless(result.fileID);
        successCount += 1;
        this.updateCompletionUploadState(file.id, "success");
        this.setData({ completionUploadProgressText: `完工图上传：共需上传 ${total} 张，已成功 ${successCount} 张` });
        return optimized.fileId;
      } catch (error) {
        this.updateCompletionUploadState(file.id, "failed");
        this.setData({ completionUploadProgressText: `完工图上传：共需上传 ${total} 张，已成功 ${successCount} 张` });
        return "";
      }
    });
    return uploaded.filter(Boolean);
  },

  updateCompletionUploadState(id, uploadStatus) {
    const completionFiles = this.data.completionFiles.map((file) => (
      file.id === id ? { ...file, uploadStatus } : file
    ));
    this.setData({ completionFiles });
  },

  async loadExistingVouchers(projectId) {
    try {
      const vouchers = await api.getVouchers(projectId);
      const list = Array.isArray(vouchers) ? vouchers : [];
      const fileIds = list.map((item) => item.fileId).filter(Boolean);
      const urlMap = {};
      if (fileIds.length) {
        const result = await wx.cloud.getTempFileURL({ fileList: fileIds });
        (result.fileList || []).forEach((item) => {
          urlMap[item.fileID] = item.tempFileURL;
        });
      }
      const existingFiles = list.map((item) => {
        const path = urlMap[item.fileId] || item.fileUrl || "";
        const name = item.fileName || "已有凭证";
        return {
          id: item._id || item.id || item.fileId,
          voucherId: item._id || item.id || "",
          fileId: item.fileId,
          tempFilePath: path,
          name,
          pdfDisplayName: getPdfDisplayName(name),
          size: Number(item.fileSize) || 0,
          isImage: !/\.pdf$/i.test(name) && item.mimeType !== "application/pdf",
          isExisting: true,
          uploadStatus: "success",
          uploadError: "",
          clientUploadId: item.clientUploadId || "",
        };
      });
      const existingTaskIds = new Set(existingFiles.map((item) => item.clientUploadId).filter(Boolean));
      const completedLocalTasks = this.data.files.filter((item) => !item.isExisting && existingTaskIds.has(item.id));
      this.cleanupSavedFiles(completedLocalTasks);
      const pendingFiles = this.data.files.filter((item) => !item.isExisting && !existingTaskIds.has(item.id));
      this.setData({
        files: [...existingFiles, ...pendingFiles],
        invoiceEnabled: existingFiles.length > 0 || pendingFiles.length > 0 || this.data.invoiceEnabled,
      }, () => this.persistUploadQueue(projectId));
    } catch (error) {
      wx.showToast({ title: "已有凭证加载失败", icon: "none" });
    }
  },

  chooseFile() {
    if (this.data.submitting || !this.data.invoiceEnabled) return;
    const remaining = MAX_VOUCHER_COUNT - this.data.files.length;
    if (remaining <= 0) {
      wx.showToast({ title: `最多上传 ${MAX_VOUCHER_COUNT} 个附件`, icon: "none" });
      return;
    }
    wx.showActionSheet({
      itemList: ["选择图片", "选择 PDF 文件"],
      success: ({ tapIndex }) => {
        if (tapIndex === 0) this.chooseImages(remaining);
        else this.choosePdf(remaining);
      },
    });
  },

  chooseImages(count) {
    wx.chooseMedia({
      count: Math.min(9, count),
      mediaType: ["image"],
      sourceType: ["album", "camera"],
      // 统一在 appendFiles 中控制压缩质量，避免系统预压缩后再次损伤画质。
      sizeType: ["original"],
      success: ({ tempFiles }) => this.appendFiles(tempFiles || []),
    });
  },

  choosePdf(count) {
    wx.chooseMessageFile({
      count: Math.min(9, count),
      type: "file",
      extension: ["pdf"],
      success: ({ tempFiles }) => this.appendFiles(tempFiles || []),
    });
  },

  async appendFiles(files) {
    if (!files.length) return;
    wx.showLoading({ title: "正在压缩图片", mask: true });
    const accepted = [];
    let oversizedCount = 0;
    for (const file of files) {
      try {
        const prepared = await prepareFile(file);
        if (prepared.size > MAX_FILE_SIZE) {
          oversizedCount += 1;
          continue;
        }
        // 尝试持久化到本地存储，保证小程序重启后仍可重试上传。
        // 若 saveFile 失败（本地空间不足、系统限制等），降级使用临时路径，
        // 本次会话内仍可正常上传，重启后该文件无法恢复属于可接受的降级行为。
        let finalPath = prepared.tempFilePath;
        let isSavedFile = false;
        try {
          const saved = await saveLocalFile(prepared.tempFilePath);
          finalPath = saved.savedFilePath;
          isSavedFile = true;
        } catch (saveError) {
          console.warn("[凭证] saveFile 降级为 tempFilePath:", saveError && saveError.errMsg);
        }
        accepted.push(toUploadFile({ ...prepared, tempFilePath: finalPath, isSavedFile }));
      } catch (error) {
        // prepareFile / 其他异常：跳过该文件，不影响其他文件入队
        console.error("[凭证] 文件预处理失败:", error && error.message);
      }
    }
    wx.hideLoading();
    if (oversizedCount) wx.showToast({ title: "已忽略压缩后仍超过 10MB 的文件", icon: "none" });
    if (!accepted.length) return;
    this.setData({ files: [...this.data.files, ...accepted].slice(0, MAX_VOUCHER_COUNT) }, () => this.persistUploadQueue());
  },

  async removeFile(event) {
    if (this.data.submitting) {
      wx.showToast({ title: "正在提交，请稍候", icon: "none" });
      return;
    }
    const id = event.currentTarget.dataset.id;
    const target = this.data.files.find((item) => item.id === id);
    if (!target) return;
    if (this.data.isEditMode && target.isExisting) {
      wx.showToast({ title: "已有凭证请在项目详情中管理", icon: "none" });
      return;
    }

    if (target.isExisting) {
      const voucherId = target.voucherId || target.id;
      if (!voucherId || !target.fileId) {
        wx.showToast({ title: "凭证信息不完整，请重试", icon: "none" });
        return;
      }
      wx.showLoading({ title: "正在删除", mask: true });
      try {
        await api.deleteVoucher({ id: voucherId, fileId: target.fileId });
      } catch (error) {
        wx.hideLoading();
        wx.showToast({ title: error.message || "删除失败", icon: "none" });
        return;
      }
      wx.hideLoading();
    }

    if (target.isSavedFile) this.cleanupSavedFiles([target]);
    const files = this.data.files.filter((item) => item.id !== id);
    this.setData({ files }, async () => {
      this.persistUploadQueue();
      if (target.isExisting && (this.data.createdProjectId || this.data.projectId)) {
        const hasVoucher = files.some((item) => item.isExisting || item.uploadStatus === "success");
        await this.syncVoucherFlag(this.data.createdProjectId || this.data.projectId, hasVoucher);
      }
    });
  },

  async previewFile(event) {
    const id = event.currentTarget.dataset.id;
    const target = this.data.files.find((item) => item.id === id);
    if (!target) return;

    if (target.isImage) {
      const current = target.tempFilePath;
      const images = this.data.files
        .filter((item) => item.isImage && item.tempFilePath)
        .map((item) => item.tempFilePath);
      if (current && images.includes(current)) {
        wx.previewImage({ current, urls: images });
      }
      return;
    }

    wx.showLoading({ title: "打开中...", mask: true });
    try {
      await openPdfFile({
        filePath: target.tempFilePath,
        fileId: target.fileId,
        fileUrl: target.tempFilePath,
      });
    } catch (error) {
      wx.showToast({ title: (error && error.message) || "无法打开 PDF", icon: "none" });
    } finally {
      wx.hideLoading();
    }
  },

  previous() {
    wx.navigateBack();
  },

  close() {
    if (this.data.isEditMode) wx.navigateBack();
    else wx.switchTab({ url: "/pages/index/index" });
  },

  async uploadVoucherOnce(projectId, file) {
    let extension = fileExtension(file.tempFilePath);
    const existingCount = (this.data.files || []).filter((item) => item.isExisting).length;
    const pendingIndex = (this.data.files || []).findIndex((item) => item.id === file.id);
    const seqIndex = existingCount + (pendingIndex >= 0 ? pendingIndex : 0) + 1;
    const seqStr = String(seqIndex).padStart(2, "0");
    const extDot = extension.startsWith(".") ? extension : `.${extension}`;
    let formattedFileName = `成本凭证_${seqStr}${extDot}`;
    const pathInfo = buildVoucherCloudPath(this.data.projectName, extension, file.cloudFileName);
    file.cloudFileName = pathInfo.fileName;
    if (!this.data.files.find((item) => item.id === file.id && item.cloudFileName === pathInfo.fileName)) {
      this.markFileUploadState(file.id, { cloudFileName: pathInfo.fileName });
    }
    const cloudPath = pathInfo.cloudPath;
    try {
      const uploadResult = await withTimeout(
        wx.cloud.uploadFile({ cloudPath, filePath: file.tempFilePath }),
        UPLOAD_TIMEOUT_MS,
        `${formattedFileName} 上传超时`
      );
      let fileId = uploadResult.fileID;
      let fileUrl = "";
      if (file.isImage) {
        const optimized = await withTimeout(
          api.optimizeVoucherImageLossless(fileId),
          SAVE_VOUCHER_TIMEOUT_MS,
          `${formattedFileName} 无损处理超时`
        );
        fileId = optimized.fileId;
        fileUrl = optimized.fileUrl || "";
      }
      if (!fileUrl) {
        const urlResult = await withTimeout(
          wx.cloud.getTempFileURL({ fileList: [fileId] }),
          SAVE_VOUCHER_TIMEOUT_MS,
          `${formattedFileName} 获取地址超时`
        );
        fileUrl = urlResult.fileList[0] && urlResult.fileList[0].tempFileURL;
      }
      if (!fileUrl) throw new Error(`${formattedFileName} 获取访问地址失败`);
      const voucher = await withTimeout(
        api.addVoucher({
          projectId,
          fileName: formattedFileName,
          fileId,
          fileUrl,
          fileSize: file.size,
          mimeType: file.isImage ? `image/${extension === "jpg" ? "jpeg" : extension}` : "application/pdf",
          clientUploadId: file.id,
          uploadSeq: seqIndex,
        }),
        SAVE_VOUCHER_TIMEOUT_MS,
        `${formattedFileName} 保存记录超时`
      );
      return { success: true, fileId, voucherId: voucher && voucher.id };
    } catch (error) {
      // 超时不代表底层请求已取消。保留固定路径文件，后续重试会覆盖同一路径，
      // 服务端也会按 clientUploadId 幂等写入，避免误删已成功关联的凭证。
      throw error;
    }
  },

  async uploadVoucher(projectId, file) {
    let lastError = null;
    for (let attempt = 1; attempt <= UPLOAD_MAX_RETRY; attempt += 1) {
      try {
        const result = await this.uploadVoucherOnce(projectId, file);
        return { success: true, file, fileId: result.fileId, voucherId: result.voucherId };
      } catch (error) {
        lastError = error;
        if (attempt < UPLOAD_MAX_RETRY) {
          await sleep(600 * attempt);
        }
      }
    }
    return {
      success: false,
      file,
      error: lastError || new Error(`${file.name} 上传失败`),
    };
  },

  markFileUploadState(fileId, patch) {
    // 同步写回 this.data，避免并发 setData 互相覆盖
    const files = this.data.files.map((item) => (
      item.id === fileId ? { ...item, ...patch } : item
    ));
    this.data.files = files;
    this.setData({ files });
    this.persistUploadQueue();
  },

  refreshSubmitText() {
    const hasFailed = this.data.files.some((file) => file.uploadStatus === "failed");
    const submitText = hasFailed
      ? "重试上传"
      : (this.data.isEditMode ? "保存" : "提交");
    this.setData({ submitText });
  },

  async uploadVouchers(projectId, onlyFailed = false) {
    const pendingFiles = this.data.files.filter((file) => {
      if (file.isExisting) return false;
      if (onlyFailed) return file.uploadStatus === "failed";
      return file.uploadStatus !== "success";
    });
    if (!pendingFiles.length) return [];

    let successCount = 0;
    const total = pendingFiles.length;
    this.setData({ uploadProgressText: `凭证上传：共需上传 ${total} 张，已成功 0 张` });

    const results = await mapWithConcurrency(pendingFiles, UPLOAD_CONCURRENCY, async (file) => {
      this.markFileUploadState(file.id, { uploadStatus: "uploading", uploadError: "" });
      const result = await this.uploadVoucher(projectId, file);
      if (result.success) {
        successCount += 1;
        this.markFileUploadState(file.id, {
          uploadStatus: "success",
          uploadError: "",
          isExisting: true,
          fileId: result.fileId,
          voucherId: result.voucherId,
        });
      } else {
        this.markFileUploadState(file.id, {
          uploadStatus: "failed",
          uploadError: (result.error && result.error.message) || "上传失败",
        });
      }
      this.setData({ uploadProgressText: `凭证上传：共需上传 ${total} 张，已成功 ${successCount} 张` });
      return result;
    });

    this.setData({ uploadProgressText: "" });
    this.refreshSubmitText();
    return results.filter((item) => !item.success);
  },

  async syncVoucherFlag(projectId, hasVoucher) {
    for (let attempt = 1; attempt <= UPLOAD_MAX_RETRY; attempt += 1) {
      try {
        await api.updateProject({ id: projectId, isHasVoucher: hasVoucher ? "是" : "否" });
        return true;
      } catch (error) {
        if (attempt < UPLOAD_MAX_RETRY) await sleep(500 * attempt);
      }
    }
    return false;
  },

  countUploadedVouchers() {
    return this.data.files.filter((file) => file.isExisting || file.uploadStatus === "success").length;
  },

  goToResultPage(projectId, isEditMode) {
    this.cleanupSavedFiles(this.data.files);
    wx.removeStorageSync(queueKey(projectId));
    wx.removeStorageSync(DRAFT_KEY);
    if (isEditMode) {
      const pages = getCurrentPages();
      const detailIndex = pages.findIndex((page) => page.route === "pages/project-detail/index");
      const delta = detailIndex >= 0 ? pages.length - 1 - detailIndex : 0;
      if (delta > 0) {
        wx.navigateBack({ delta });
        return;
      }
      wx.reLaunch({ url: `/pages/project-detail/index?id=${projectId}` });
      return;
    }
    wx.reLaunch({ url: "/pages/index/index" });
  },

  async retryFailedUploads() {
    if (this.data.submitting) return;
    const projectId = this.data.createdProjectId || this.data.projectId;
    if (!projectId) {
      wx.showToast({ title: "请先提交项目", icon: "none" });
      return;
    }
    const failedCount = this.data.files.filter((file) => file.uploadStatus === "failed").length;
    if (!failedCount) {
      wx.showToast({ title: "没有待重试的凭证", icon: "none" });
      return;
    }

    this.setData({ submitting: true });
    wx.showLoading({ title: "正在重试上传", mask: true });
    try {
      const failedVouchers = await this.uploadVouchers(projectId, true);
      const uploadedCount = this.countUploadedVouchers();
      await this.syncVoucherFlag(projectId, uploadedCount > 0);
      wx.hideLoading();

      if (failedVouchers.length) {
        wx.showModal({
          title: "仍有凭证上传失败",
          content: `还有 ${failedVouchers.length} 个凭证失败，请继续重试。上传队列已保存，重新进入本页也可恢复。`,
          confirmText: "继续重试",
          showCancel: false,
          success: ({ confirm }) => {
            if (confirm) this.retryFailedUploads();
          },
        });
        return;
      }

      wx.showToast({ title: "凭证上传完成", icon: "success" });
      setTimeout(() => this.goToResultPage(projectId, this.data.isEditMode), 800);
    } catch (error) {
      wx.hideLoading();
      wx.showToast({ title: error.message || "重试失败", icon: "none" });
    } finally {
      this.setData({ submitting: false });
    }
  },

  async retrySingleVoucher(event) {
    if (this.data.submitting) return;
    const id = String(event.currentTarget.dataset.id || "");
    const projectId = this.data.createdProjectId || this.data.projectId;
    const file = this.data.files.find((item) => item.id === id);
    if (!projectId || !file || file.uploadStatus !== "failed") return;
    this.markFileUploadState(id, { uploadStatus: "uploading", uploadError: "" });
    try {
      const result = await this.uploadVoucher(projectId, file);
      this.markFileUploadState(id, {
        uploadStatus: "success",
        uploadError: "",
        isExisting: true,
        fileId: result.fileId,
        voucherId: result.voucherId,
      });
      await this.syncVoucherFlag(projectId, true);
      wx.showToast({ title: "该凭证已上传", icon: "success" });
    } catch (error) {
      this.markFileUploadState(id, { uploadStatus: "failed", uploadError: error.message || "上传失败" });
      wx.showToast({ title: "该凭证重试失败", icon: "none" });
    }
  },

  async submit() {
    if (this.data.submitting) return;
    const draft = wx.getStorageSync(DRAFT_KEY) || {};
    if (!draft.name || !draft.client || !draft.role || !draft.startDate || !draft.amount || !Array.isArray(draft.costs)) {
      wx.showToast({ title: "请先完成前 3 步信息", icon: "none" });
      return;
    }
    if (!draft.clientId) {
      wx.showToast({ title: "请选择已有客户，或先新增客户", icon: "none" });
      return;
    }
    if (draft.type === "normal" && this.data.completionImagesEnabled && !this.data.completionFiles.length) {
      wx.showToast({ title: "请上传至少一张项目完工图", icon: "none" });
      return;
    }

    // 新建且开启凭证时，必须先选文件，避免创建出无凭证项目
    const validVoucherFiles = this.data.files.filter((file) => file && (file.tempFilePath || file.fileId));
    if (!this.data.isEditMode && this.data.invoiceEnabled && !validVoucherFiles.length) {
      wx.showToast({ title: "请先选择凭证图片，或关闭“是否有发票”", icon: "none" });
      return;
    }

    // 项目已创建但凭证失败时，改为继续补传
    if (this.data.createdProjectId && this.data.files.some((file) => file.uploadStatus === "failed")) {
      await this.retryFailedUploads();
      return;
    }

    this.setData({ submitting: true });
    const isEditMode = draft._mode === "edit" && Boolean(draft._projectId);
    const isClosedEdit = isEditMode && ["closed", "archived"].includes(draft._originalStatus);
    const deliveryDate = String(draft.startDate).slice(0, 10);
    const needUpload = this.data.invoiceEnabled && this.data.files.some((file) => !file.isExisting && file.uploadStatus !== "success");
    wx.showLoading({ title: isEditMode ? "正在保存修改" : "正在创建项目", mask: true });
    let projectId = this.data.createdProjectId || '';
    let projectSaved = Boolean(projectId);
    try {
      const commonData = {
        name: draft.name.trim(),
        receivedAmount: Number(draft.receivedAmount) || 0,
        desc: isEditMode ? (String(draft.desc || "").trim() || "无") : "无",
        costs: draft.costs,
        // 创建时先标记为无凭证，至少一张凭证真正落库后再同步为“是”。
        isHasVoucher: this.countUploadedVouchers() > 0 ? "是" : "否",
        hasCompletionImages: "否",
      };

      if (!projectId) {
        if (isEditMode) {
          const editableData = isClosedEdit ? {
            startDate: deliveryDate,
          } : {
            scene: draft.scene || "",
            client: draft.client.trim(),
            clientId: draft.clientId || "",
            role: draft.role,
            clientSource: draft.source || "",
            staffCount: Number(draft.staffCount) || 1,
            amount: Number(draft.amount),
            startDate: deliveryDate,
          };
          await api.updateProject({
            id: draft._projectId,
            ...commonData,
            ...editableData,
          });
          projectId = draft._projectId;
        } else {
          const result = await api.createProject({
            ...commonData,
            type: draft.type || "normal",
            startDate: deliveryDate,
            period: [deliveryDate, deliveryDate],
            scene: draft.scene || "",
            client: draft.client.trim(),
            clientId: draft.clientId || "",
            role: draft.role,
            clientSource: draft.source || "",
            staffCount: Number(draft.staffCount) || 1,
            amount: Number(draft.amount),
            isHistorical: false,
            // 与后台管理系统共用 projects 集合，明确记录首次创建入口。
            creationChannel: CREATION_CHANNEL.MINIPROGRAM,
          });
          projectId = result.id;
        }
        projectSaved = true;
        this.setData({ createdProjectId: projectId });
        const draftQueue = wx.getStorageSync(queueKey("")) || [];
        if (draftQueue.length) {
          wx.setStorageSync(queueKey(projectId), draftQueue);
          wx.removeStorageSync(queueKey(""));
        }
        this.persistUploadQueue(projectId);
      }

      if (!isEditMode && draft.type === "normal" && this.data.completionImagesEnabled) {
        wx.showLoading({ title: "正在上传完工图", mask: true });
        const completionImageFileIds = await this.uploadCompletionImages(projectId, draft.name);
        if (!completionImageFileIds.length) throw new Error("项目完工图上传失败");
        await api.updateProject({ id: projectId, hasCompletionImages: "是", completionImageFileIds });
      }

      let failedVouchers = [];
      if (needUpload) {
        wx.showLoading({ title: "正在上传凭证", mask: true });
        failedVouchers = await this.uploadVouchers(projectId, false);
      }

      const uploadedCount = this.countUploadedVouchers();
      await this.syncVoucherFlag(projectId, uploadedCount > 0);
      wx.hideLoading();

      if (failedVouchers.length) {
        // 保留草稿与页面状态，方便直接重试失败凭证，避免项目无图
        wx.setStorageSync(DRAFT_KEY, {
          ...draft,
          _createdProjectId: projectId,
          invoiceEnabled: this.data.invoiceEnabled,
        });
        await new Promise((resolve) => {
          wx.showModal({
            title: isEditMode ? "修改已保存" : "项目已创建",
            content: `${failedVouchers.length} 个凭证上传失败，请立即重试。上传队列已安全保存。`,
            confirmText: "立即重试",
            showCancel: false,
            success: ({ confirm }) => {
              if (confirm) {
                // submit 尚未退出，此处需先释放锁，否则 retryFailedUploads 会直接返回。
                this.setData({ submitting: false }, () => {
                  this.retryFailedUploads().finally(resolve);
                });
              }
            },
            fail: resolve,
          });
        });
        return;
      }

      wx.removeStorageSync(DRAFT_KEY);
      wx.showToast({ title: isEditMode ? "修改保存成功" : "项目创建成功", icon: "success" });
      setTimeout(() => this.goToResultPage(projectId, isEditMode), 900);
    } catch (error) {
      wx.hideLoading();
      if (api.showDuplicateOrder(error)) return;
      if (projectSaved && projectId) {
        this.setData({ createdProjectId: projectId });
        wx.setStorageSync(DRAFT_KEY, {
          ...draft,
          _createdProjectId: projectId,
          invoiceEnabled: this.data.invoiceEnabled,
        });
        wx.showModal({
          title: isEditMode ? "修改已保存" : "项目已创建",
          content: `项目资料处理未完成：${error.message || "请点击提交继续处理"}`,
          showCancel: false,
          confirmText: "知道了",
        });
      } else {
        wx.showToast({
          title: error.message || (isEditMode ? "保存修改失败" : "创建项目失败"),
          icon: "none",
        });
      }
    } finally {
      this.setData({ submitting: false });
    }
  },
});
