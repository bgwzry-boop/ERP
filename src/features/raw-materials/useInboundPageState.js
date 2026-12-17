import { getAuthWorkspaceIdentity } from "../../app/useSignedPreviewSessionRenewal.js";
import { useMobileLabelPrinters } from "./useMobileLabelPrinters.js";
import { useRawMaterialMeasurement } from "./RawMaterialMeasurementDialog.jsx";
import { canApplySupplierColorToReview } from "./supplierColorReviewScope.js";
import { submitInboundAction } from "./submitInbound.js";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { prepareRawMaterialDeliveryNotePages } from "../../services/rawMaterialDeliveryNoteImageClient.js";
import { buildRawMaterialStockLookup, evaluateRawMaterialOrderSupport } from "../../../shared/rawMaterialInventorySupport.js";
import { normalizeRawMaterialSupplierColor } from "../../../shared/rawMaterialFactoryColors.js";
import { buildRawMaterialInboundMetrics, canPrintRawMaterialLabels, canReviewRawMaterialInbound, filterRawMaterialInboundsByKeyword, filterRawMaterialInboundsByTab } from "../../domain/rawMaterialInboundListState.js";
import { RAW_MATERIAL_INBOUND_TABS, selectRawMaterialInboundMetrics } from "./RawMaterialInboundWorkbench.jsx";
import { listRawMaterialCaptureSupplierOptions } from "../../../shared/rawMaterialSupplierProfiles.js";
import { buildOcrLineReviewDraft } from "./rawMaterialInboundOcrDraft.js";
import { findRawMaterialProductionTaskCandidate } from "./rawMaterialInboundWorkflow.js";
import { officeReviewFieldsForSubmit, officeReviewSubmitBlocker } from "../../domain/officeRawMaterialInboundFlow.js";
import { assertRawMaterialDeliveryNotePageCapacity, buildRawMaterialOcrReviewAction, getRawMaterialOcrReviewSaveFailureMessage, prepareRawMaterialCapturePages, resolveRawMaterialAttachStage, resolveRawMaterialOcrReviewCompletion } from "./rawMaterialInboundPageActions.js";
import { confirmInApp } from "../../shared/ui/confirmDialog.js";
import { createRawMaterialLabelPrintFrame, isRawMaterialLabelPrintFrame, printRawMaterialLabelFrame } from "./runRawMaterialLabelPrint.js";



// 2026-11-07：切单据前要知道核对区有没有没保存的改动。
// 基准值就是 prepareOcrReviewDraft 会写回去的那份服务端原值。
export function inboundReviewBaseline(inbound) {
  return {
    fields: Object.fromEntries((inbound?.ocrReviewFields ?? []).map((field) => [field.key, field.value ?? field.recognizedValue ?? ""])),
    lines: Object.fromEntries((inbound?.ocrLines ?? []).map((line) => [line.lineId, buildOcrLineReviewDraft(line, inbound.documentDirection)])),
  };
}

export function isInboundReviewDirty({ fieldDraft, lineDraft, inbound } = {}) {
  if (!inbound?.id) return false;
  const baseline = inboundReviewBaseline(inbound);
  return JSON.stringify(fieldDraft ?? {}) !== JSON.stringify(baseline.fields)
    || JSON.stringify(lineDraft ?? {}) !== JSON.stringify(baseline.lines);
}

export function useInboundPageState({
  authState,
  currentUser,
  inbounds = [],
  meta = {},
  productionTasks = [],
  statementReviews = [],
  statementReviewMeta = {},
  selectedId,
  setSelectedId,
  onAction: serverAction,
  onDeliveryNoteRecognize,
  firstReleaseMode = false,
  initialDesktopView = "卷料库存",
  authoritativeSelectedId = false,
  helpers = {},
}) {
  const { getUiActionState = () => ({ disabled: false, title: "" }), money = (value) => `¥${value}` } = helpers;
  const [activeTab, setActiveTab] = useState(RAW_MATERIAL_INBOUND_TABS[0]);
  const [detailTab, setDetailTab] = useState("入库标签");
  const [keyword, setKeyword] = useState("");
  const [deliveryNoteOcrLoading, setDeliveryNoteOcrLoading] = useState(false);
  const [deliveryNoteOcrError, setDeliveryNoteOcrError] = useState("");
  const [deliveryNoteOcrProgress, setDeliveryNoteOcrProgress] = useState("");
  const [deliveryNoteOcrResult, setDeliveryNoteOcrResult] = useState("");
  const [deliveryNoteCapturePages, setDeliveryNoteCapturePages] = useState([]);
  const [deliveryNoteDirectionHint, setDeliveryNoteDirectionHint] = useState("supplier_delivery");
  const [deliveryNoteSupplierHint, setDeliveryNoteSupplierHint] = useState("");
  const [deliveryNotePreviewByInboundId, setDeliveryNotePreviewByInboundId] = useState({});
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [mobileStage, setMobileStage] = useState("home");
  const [mobileMessage, setMobileMessage] = useState(null);
  const [mobileRecordSnapshot, setMobileRecordSnapshot] = useState(null);
  const [ocrReviewSubmitting, setOcrReviewSubmitting] = useState(false);
  const [ocrDraftDiscarding, setOcrDraftDiscarding] = useState(false);
  const [ocrDirectionCorrecting, setOcrDirectionCorrecting] = useState(false);
  const [ocrReviewSubmitError, setOcrReviewSubmitError] = useState("");
  const [ocrReviewDraft, setOcrReviewDraft] = useState({});
  const [ocrLineReviewDraft, setOcrLineReviewDraft] = useState({});
  const [labelVerification, setLabelVerification] = useState(null);
  const [issueSelection, setIssueSelection] = useState(null);
  const [printSheetInbound, setPrintSheetInbound] = useState(null);
  const [desktopView, setDesktopView] = useState(initialDesktopView);
  const [colorMappingOpen, setColorMappingOpen] = useState(false);
  const [colorMappingContext, setColorMappingContext] = useState(null);
  const deliveryNoteOcrAbortRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      deliveryNoteOcrAbortRef.current?.abort();
    };
  }, []);
  const deliveryNoteSupplierOptions = Array.from(new Set(
    [...listRawMaterialCaptureSupplierOptions(), ...inbounds.map((item) => String(item?.supplierName || "").trim()).filter(Boolean)],
  )).sort((left, right) => left.localeCompare(right, "zh-CN"));
  const records = filterRawMaterialInboundsByTab(inbounds, activeTab);
  const visibleRecords = filterRawMaterialInboundsByKeyword(records, keyword);
  const selected = authoritativeSelectedId || mobileStage !== "home" || mobileDetailOpen
    ? inbounds.find((item) => item.id === selectedId && item.status !== "已作废") ?? null
    : visibleRecords.find((item) => item.id === selectedId) ?? visibleRecords[0] ?? null;
  // The first visible receipt may differ from the workspace's last selection
  // after filtering. Align them before review, or review itself retires the
  // selection-bound callback needed to acknowledge this receipt's labels.
  useEffect(() => {
    if (!authoritativeSelectedId && desktopView === "收货录入" && mobileStage === "home" && !mobileDetailOpen
      && selected?.id && selected.id !== selectedId) setSelectedId(selected.id);
  }, [authoritativeSelectedId, desktopView, mobileStage, mobileDetailOpen, selected?.id, selectedId, setSelectedId]);
  const { handleMeasuredAction: onAction, measurementDialog } = useRawMaterialMeasurement({
    inbounds, selectedId: selected?.id, scope: JSON.stringify([currentUser?.userId, getAuthWorkspaceIdentity(authState), authState?.permissions?.actionPermissions]),
    getUiActionState, onAction: serverAction,
  });
  const selectedStock = selected ? buildRawMaterialStockLookup(inbounds, {
    color: selected.factoryColor || selected.supplierColor,
    widthCm: selected.widthCm,
    gramWeightGsm: selected.gramWeightGsm,
  }) : null;
  const selectedTaskCandidate = selected ? findRawMaterialProductionTaskCandidate(selected, productionTasks) : null;
  const selectedOrderSupport = selectedTaskCandidate
    ? evaluateRawMaterialOrderSupport({ inbounds, order: selectedTaskCandidate })
    : null;
  const costState = getUiActionState("rawMaterial", "查看成本");
  const canViewCost = !costState.disabled;
  const reviewState = getUiActionState("rawMaterial", "复核送货单");
  const voidDraftState = getUiActionState("rawMaterial", "作废误录草稿");
  const printState = getUiActionState("rawMaterial", "打印卷标");
  const attachState = getUiActionState("rawMaterial", "确认贴标入库");
  const issueState = getUiActionState("rawMaterial", "机边领料");
  const consumptionState = getUiActionState("rawMaterial", "确认消耗");
  const leftoverState = getUiActionState("rawMaterial", "余料退回");
  const leftoverReviewState = getUiActionState("rawMaterial", "复核余料可用");
  const exceptionState = getUiActionState("rawMaterial", "标记异常");
  const costDraftState = getUiActionState("rawMaterial", "生成成本草稿");
  const costConfirmState = getUiActionState("rawMaterial", "确认成本草稿");
  const lossCalibrationState = getUiActionState("rawMaterial", "校准损耗");
  const marginSnapshotState = getUiActionState("rawMaterial", "生成毛利快照");
  const marginReviewState = getUiActionState("rawMaterial", "复核毛利快照");
  const payableState = getUiActionState("rawMaterial", "生成应付");
  const paymentState = getUiActionState("rawMaterial", "确认付款");
  const colorMappingState = getUiActionState("rawMaterial", "维护厂家颜色");
  const metrics = selectRawMaterialInboundMetrics(buildRawMaterialInboundMetrics(inbounds), activeTab);
  const mobileOcrReviewActive = selected?.ocrProvider === "tencent_cloud_table_v3" && canReviewRawMaterialInbound(selected);
  const mobileOcrReviewOpen = mobileDetailOpen && mobileOcrReviewActive;
  const mobileSelected = mobileRecordSnapshot?.id === selected?.id ? mobileRecordSnapshot : selected;
  const printerDeviceQa = useMobileLabelPrinters({ authState, inboundId: mobileSelected?.id, stage: mobileStage });

  useEffect(() => {
    if (selected?.id) prepareOcrReviewDraft(selected);
  }, [selected?.id]);

  function prepareOcrReviewDraft(inbound) {
    setOcrReviewSubmitError("");
    setOcrReviewDraft(
      Object.fromEntries((inbound?.ocrReviewFields ?? []).map((field) => [field.key, field.value ?? field.recognizedValue ?? ""])),
    );
    setOcrLineReviewDraft(
      Object.fromEntries((inbound?.ocrLines ?? []).map((line) => [line.lineId, buildOcrLineReviewDraft(line, inbound.documentDirection)])),
    );
  }

  function openSupplierColorMapping(context = null) {
    setColorMappingContext(context ? { ...context, inboundId: selected?.id } : null);
    setColorMappingOpen(true);
  }

  function closeSupplierColorMapping() {
    setColorMappingOpen(false);
    setColorMappingContext(null);
  }

  function applySavedSupplierColorMapping(mapping = {}) {
    const factoryColor = String(mapping.factoryColor || "").trim();
    const supplierColor = normalizeRawMaterialSupplierColor(colorMappingContext?.supplierColor);
    if (!canApplySupplierColorToReview(mapping, colorMappingContext, selected) || !factoryColor || !supplierColor) {
      closeSupplierColorMapping();
      return;
    }
    setOcrLineReviewDraft((current) => Object.fromEntries(Object.entries(current).map(([lineId, draft]) => [
      lineId,
      normalizeRawMaterialSupplierColor(draft?.supplierColor) === supplierColor
        ? { ...draft, factoryColor }
        : draft,
    ])));
    setOcrReviewDraft((current) => ({
      ...current,
      factoryColor: String(current.factoryColor || "").trim() || factoryColor,
    }));
    closeSupplierColorMapping();
  }

  function resetMobileReceiptStep() {
    setMobileStage("home");
    setMobileMessage(null);
    setMobileDetailOpen(false);
    setMobileRecordSnapshot(null);
  }

  function handleSelectInbound(inboundId) {
    setSelectedId(inboundId);
    resetMobileReceiptStep();
    const inbound = inbounds.find((item) => item.id === inboundId);
    prepareOcrReviewDraft(inbound);
  }

  function handleOpenRollSource(roll) {
    if (!roll?.inboundId) return;
    setActiveTab("入库单");
    setKeyword("");
    setDetailTab("入库标签");
    handleSelectInbound(roll.inboundId);
    setDesktopView("收货录入");
  }

  function handleMobileStageChange(stage, inboundId) {
    const inbound = (inboundId ? inbounds.find((item) => item.id === inboundId) : null)
      ?? (mobileRecordSnapshot?.id === selected?.id ? mobileRecordSnapshot : selected);
    if (inbound?.id) {
      setSelectedId(inbound.id);
      setMobileRecordSnapshot(inbound);
      prepareOcrReviewDraft(inbound);
    }
    setMobileMessage(null);
    setMobileStage(stage);
    setMobileDetailOpen(stage === "review" && Boolean(inbound?.id));
    if (stage === "review") setDetailTab("入库标签");
    scrollRawMaterialMobileToTop();
  }

  async function handleDiscardMobileOcrDraft() {
    if (!selected?.id || selected.status !== "已识别待复核") {
      return { ok: false, message: "当前草稿状态已经变化，请返回首页刷新后再处理。" };
    }
    if (voidDraftState.disabled) {
      return { ok: false, message: voidDraftState.title || "当前账号无权放弃这张识别草稿。" };
    }
    setOcrDraftDiscarding(true);
    try {
      const voidedInbound = await onAction?.("作废误录草稿", selected.id, {
        reason: "手机拍单核对时发现颜色或明细识别不正确，放弃当前草稿并重新拍摄下一张单据。",
      });
      if (!voidedInbound?.id || voidedInbound.status !== "已作废") {
        return { ok: false, message: "后台没有确认放弃这张草稿。请重试；当前草稿仍保留，不会误删。" };
      }
      setMobileRecordSnapshot(null);
      setMobileDetailOpen(false);
      setMobileStage("home");
      setMobileMessage({
        tone: "success",
        title: "上一张已放弃",
        body: "它不会再出现在正常收货列表；原图和作废记录仅用于审计。现在可以拍下一张单据。",
      });
      setOcrReviewDraft({});
      setOcrLineReviewDraft({});
      scrollRawMaterialMobileToTop();
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error?.message || "放弃草稿失败，请检查网络后重试。" };
    } finally {
      setOcrDraftDiscarding(false);
    }
  }

  async function handleCorrectMobileOcrToSupplierReturn() {
    if (!selected?.id || selected.status !== "已识别待复核") return null;
    if (reviewState.disabled) return null;
    setOcrDirectionCorrecting(true);
    setOcrReviewSubmitError("");
    try {
      const supplierName = String(selected.supplierName || "").trim();
      const correctedInbound = await onAction?.("纠正为供应商退货", selected.id, {
        documentDirectionHint: "supplier_return",
        supplierNameHint: /待确认|未知/u.test(supplierName) ? "" : supplierName,
        reason: "核对原图发现该 OCR 草稿实际为供应商退货单，使用已保存的 OCR 表格按退货方向重新解析。",
      });
      if (!correctedInbound?.id || correctedInbound.documentDirection !== "supplier_return") return null;
      setMobileRecordSnapshot(correctedInbound);
      prepareOcrReviewDraft(correctedInbound);
      setMobileStage("review");
      setMobileDetailOpen(true);
      scrollRawMaterialMobileToTop();
      return correctedInbound;
    } finally {
      setOcrDirectionCorrecting(false);
    }
  }

  async function handleDeliveryNotePageSelect(event) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length) return;
    setDeliveryNoteOcrError("");
    setDeliveryNoteOcrProgress("");
    setDeliveryNoteOcrResult("");
    try {
      assertRawMaterialDeliveryNotePageCapacity(deliveryNoteCapturePages.length, files.length);
    } catch (error) {
      setDeliveryNoteOcrError(error.message);
      return;
    }
    setDeliveryNoteOcrLoading(true);
    try {
      const preparedPages = await prepareRawMaterialCapturePages({
        files,
        existingPages: deliveryNoteCapturePages,
        prepareFilePages: prepareRawMaterialDeliveryNotePages,
        onProgress: setDeliveryNoteOcrProgress,
      });
      setDeliveryNoteCapturePages((current) => [...current, ...preparedPages]);
    } catch (error) {
      setDeliveryNoteOcrError(error?.message || "送货单文件读取失败，请重新选择。");
    } finally {
      setDeliveryNoteOcrProgress("");
      setDeliveryNoteOcrLoading(false);
    }
  }

  async function handleDeliveryNoteRecognize(preparedPages = deliveryNoteCapturePages) {
    if (!preparedPages.length) return;
    if (deliveryNoteDirectionHint === "supplier_return" && !deliveryNoteSupplierHint) {
      setDeliveryNoteOcrError("退货单请先选择退给哪一家供应商，再开始识别。");
      return;
    }
    deliveryNoteOcrAbortRef.current?.abort();
    const controller = new AbortController();
    deliveryNoteOcrAbortRef.current = controller;
    setDeliveryNoteOcrError("");
    setDeliveryNoteOcrProgress(`正在保存第 1/${preparedPages.length} 页原图…`);
    setDeliveryNoteOcrResult("");
    setDeliveryNoteOcrLoading(true);
    try {
      const firstPage = preparedPages[0];
      const inbound = await onDeliveryNoteRecognize?.({
        ...firstPage,
        documentDirectionHint: deliveryNoteDirectionHint,
        supplierNameHint: deliveryNoteSupplierHint,
        pages: preparedPages,
        signal: controller.signal,
        onProgress: (progress) => {
          if (!controller.signal.aborted && mountedRef.current) {
            setDeliveryNoteOcrProgress(progress?.message || "正在识别送货单…");
          }
        },
      });
      if (controller.signal.aborted || !mountedRef.current) return;
      if (!inbound?.id) {
        setDeliveryNoteOcrError("后台没有生成识别草稿，请查看页面提示后重试。");
        return;
      }
      setActiveTab("入库单");
      setKeyword("");
      setDetailTab("入库标签");
      setSelectedId(inbound.id);
      setDeliveryNotePreviewByInboundId((current) => ({
        ...current,
        [inbound.id]: preparedPages.map((page) => page.sourceContentDataUrl || page.contentDataUrl),
      }));
      setDeliveryNoteCapturePages([]);
      setDeliveryNoteDirectionHint("supplier_delivery");
      setDeliveryNoteSupplierHint("");
      setMobileRecordSnapshot(inbound);
      prepareOcrReviewDraft(inbound);
      setMobileStage("review");
      setMobileMessage(null);
      setMobileDetailOpen(true);
      scrollRawMaterialMobileToTop();
      setDeliveryNoteOcrResult(`识别成功：${inbound.id} · ${inbound.ocrStatus || "等待人工复核"}`);
    } catch (error) {
      if (!controller.signal.aborted && mountedRef.current) {
        setDeliveryNoteOcrError(error?.message || "送货单文件读取失败，请重新选择。");
      }
    } finally {
      if (deliveryNoteOcrAbortRef.current === controller && mountedRef.current) {
        deliveryNoteOcrAbortRef.current = null;
        setDeliveryNoteOcrProgress("");
        setDeliveryNoteOcrLoading(false);
      }
    }
  }

  function handleDeliveryNotePagesClear() {
    deliveryNoteOcrAbortRef.current?.abort();
    deliveryNoteOcrAbortRef.current = null;
    setDeliveryNoteCapturePages([]);
    setDeliveryNoteOcrError("");
    setDeliveryNoteOcrProgress("");
    setDeliveryNoteOcrResult("");
  }

  function handleDeliveryNotePageRemove(sourcePageIndex) {
    setDeliveryNoteCapturePages((current) => current.filter((_, index) => index !== sourcePageIndex));
    setDeliveryNoteOcrError("");
    setDeliveryNoteOcrProgress("");
    setDeliveryNoteOcrResult("");
  }

  async function handleDesktopDeliveryNoteRecognize(request) {
    if (!request?.pages?.length || reviewState.disabled || deliveryNoteOcrAbortRef.current) return null;
    const controller = new AbortController();
    deliveryNoteOcrAbortRef.current = controller;
    try {
      const inbound = await onDeliveryNoteRecognize?.({
        ...request, dialogHandlesRetry: true, signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted || !inbound?.id) return null;
      changeTab(inbound.documentDirection === "supplier_return" ? "退货单" : "入库单");
      setSelectedId(inbound.id);
      prepareOcrReviewDraft(inbound);
      resetMobileReceiptStep();
      return { inbound };
    } catch (error) {
      return { error };
    } finally {
      if (deliveryNoteOcrAbortRef.current === controller) deliveryNoteOcrAbortRef.current = null;
    }
  }

  async function handleOcrReviewConfirm({ excludedRolls = [] } = {}) {
    if (!selected || !canReviewRawMaterialInbound(selected) || ocrReviewSubmitting) return;
    setOcrReviewSubmitError("");
    setOcrReviewSubmitting(true);
    try {
      const reviewAction = buildRawMaterialOcrReviewAction({
        selected,
        reviewFields: ocrReviewDraft,
        lineReviewDraft: ocrLineReviewDraft,
        excludedRolls,
        buildLineReviewDraft: buildOcrLineReviewDraft,
      });
      const { isSupplierReturn } = reviewAction;
      const updatedInbound = await submitInboundAction(onAction, selected, reviewAction.action, reviewAction.payload);
      if (!updatedInbound?.id) {
        setOcrReviewSubmitError(getRawMaterialOcrReviewSaveFailureMessage(isSupplierReturn));
        return;
      }
      const completion = resolveRawMaterialOcrReviewCompletion({ isSupplierReturn, completedInbound: updatedInbound });
      setMobileRecordSnapshot(updatedInbound);
      setMobileStage(completion.stage);
      setMobileMessage(completion.message);
      setMobileDetailOpen(false);
      scrollRawMaterialMobileToTop();
      return updatedInbound;
    } finally {
      setOcrReviewSubmitting(false);
    }
  }

  async function handleOfficeReviewConfirm() {
    if (!selected || !canReviewRawMaterialInbound(selected) || ocrReviewSubmitting) return null;
    setOcrReviewSubmitError("");
    const reviewFields = officeReviewFieldsForSubmit(selected, ocrReviewDraft);
    const blocker = officeReviewSubmitBlocker(selected, reviewFields);
    if (blocker) {
      setOcrReviewSubmitError(blocker);
      return null;
    }
    setOcrReviewSubmitting(true);
    try {
      const reviewAction = buildRawMaterialOcrReviewAction({
        selected,
        reviewFields,
        lineReviewDraft: ocrLineReviewDraft,
        excludedRolls: [],
        buildLineReviewDraft: buildOcrLineReviewDraft,
      });
      if (!reviewAction?.action) return null;
      if (selected.documentDirection !== "supplier_return") {
        reviewAction.payload.note = "OCR 字段已人工复核；请继续打印一卷一标，贴到实物并核对后才进入可用库存。";
      }
      const updatedInbound = await submitInboundAction(onAction, selected, reviewAction.action, reviewAction.payload);
      if (!updatedInbound?.id) return null;
      setOcrReviewSubmitError("");
      return updatedInbound;
    } finally {
      setOcrReviewSubmitting(false);
    }
  }

  async function handleOfficeException(options = {}) {
    if (!selected || exceptionState.disabled || ocrReviewSubmitting) return null;
    setOcrReviewSubmitError("");
    const reason = typeof options?.reason === "string" && options.reason.trim()
      ? options.reason.trim()
      : "办公室核对时标记异常。";
    setOcrReviewSubmitting(true);
    try {
      const updatedInbound = await submitInboundAction(onAction, selected, "标记异常", { reason });
      if (!updatedInbound?.id) return null;
      setOcrReviewSubmitError("");
      return updatedInbound;
    } finally {
      setOcrReviewSubmitting(false);
    }
  }

  async function handlePrintLabels(inboundOverride, preparedFrame, mobilePrinter) {
    // 「这批都对，去打印」passes the freshly reviewed inbound; a click passes an event.
    // The print frame is created in that same click, before the review await.
    const frame = isRawMaterialLabelPrintFrame(inboundOverride)
      ? inboundOverride
      : isRawMaterialLabelPrintFrame(preparedFrame) ? preparedFrame : createRawMaterialLabelPrintFrame();
    const activeInbound = inboundOverride?.id && Array.isArray(inboundOverride.rolls) ? inboundOverride : mobilePrinter ? mobileSelected : selected;
    if (!activeInbound || printState.disabled || !canPrintRawMaterialLabels(activeInbound)) {
      frame?.remove();
      return null;
    }
    flushSync(() => setPrintSheetInbound(activeInbound));
    const sheet = document.body?.querySelector(":scope > .raw-material-label-print-sheet");
    const opened = sheet ? await printRawMaterialLabelFrame(frame, sheet.outerHTML) : false;
    if (!sheet) frame?.remove();
    if (!opened) {
      setPrintSheetInbound(null);
      setOcrReviewSubmitError("打印窗口没有打开。请再点一次打印。");
      if (mobilePrinter) setMobileMessage({
        tone: "danger", title: "打印窗口未打开", body: "请检查手机的打印服务，或回办公室电脑打印。",
      });
      return null;
    }
    setOcrReviewSubmitError("");
    const labelCount = activeInbound.rolls?.filter((roll) => roll.inventoryStatus !== "可用").length || 0;
    const printerName = mobilePrinter ? `${mobilePrinter.name}（${mobilePrinter.id}）` : "打印机";
    if (!(await confirmInApp({ title: "确认打印结果", message: `请看${printerName}，${labelCount} 张 76×130 面单都出来了吗？\n没出来就点取消，系统不会记成已打印。`, confirmLabel: "都已打印" }))) {
      setPrintSheetInbound(null);
      if (!mobilePrinter) return null;
      setMobileMessage({
        tone: "warning",
        title: "没有确认打印成功",
        body: "系统没有修改卷标状态。请检查打印机、纸张和连接后重新打印。",
      });
      setMobileStage("print-result");
      scrollRawMaterialMobileToTop();
      return null;
    }
    const result = await onAction?.("打印卷标", activeInbound.id, {
      expectedRevision: activeInbound.revision,
      ...(mobilePrinter ? { reason: `手机人工确认 ${mobilePrinter.name}（${mobilePrinter.id}）已出纸 ${labelCount} 张，待贴标核对。` } : {}),
    });
    setPrintSheetInbound(null);
    const confirmedRollIds = new Set((result?.rolls ?? [])
      .filter(roll => roll.labelStatus === "已打印待贴标").map(roll => roll.id));
    if (result?.id !== activeInbound.id || result.status !== "已打印待贴标"
      || activeInbound.rolls.some(roll => roll.inventoryStatus !== "可用" && !confirmedRollIds.has(roll.id))) {
      if (!mobilePrinter) {
        setOcrReviewSubmitError("打印回执待核对，请刷新本单后再操作。");
        return null;
      }
      setMobileMessage({
        tone: "danger",
        title: "打印记录待核对",
        body: "没有收到完整回执。请先刷新核对这张收货单，避免重复打印。",
        receiptPending: true,
      });
      setMobileStage("print-result");
      scrollRawMaterialMobileToTop();
      return null;
    }
    // The phone view is mounted even on desktop. Never carry a desktop print
    // step over to the next receipt (a supplier return has no labels).
    if (!mobilePrinter) return result;
    setMobileRecordSnapshot(result);
    setMobileMessage(null);
    setMobileStage("print-success");
    scrollRawMaterialMobileToTop();
    return result;
  }

  async function handleDeferLabels() {
    const activeInbound = mobileSelected ?? selected;
    if (!activeInbound || activeInbound.status !== "已复核待打印标签" || printState.disabled || !canPrintRawMaterialLabels(activeInbound)) return null;
    const result = await onAction?.("暂缓打印卷标", activeInbound.id, {
      expectedRevision: activeInbound.revision,
      reason: "经手人选择暂不打印，先保存到原料待补标区。",
    });
    if (result?.id !== activeInbound.id || result.status !== "已入库待补打标签") {
      setMobileMessage({
        tone: "danger",
        title: "待补标状态没有保存",
        body: "当前单据仍停留在打印步骤，请不要把未贴标卷料当作可用库存。",
      });
      return null;
    }
    setMobileRecordSnapshot(result);
    setMobileMessage(null);
    setMobileStage("label-deferred");
    scrollRawMaterialMobileToTop();
    return result;
  }

  async function handleReprintLabel(roll) {
    if (!selected || !roll || printState.disabled) return null;
    const frame = createRawMaterialLabelPrintFrame();
    flushSync(() => setPrintSheetInbound({ ...selected, rolls: [roll] }));
    const sheet = document.body?.querySelector(":scope > .raw-material-label-print-sheet");
    const opened = sheet ? await printRawMaterialLabelFrame(frame, sheet.outerHTML) : false;
    if (!sheet) frame?.remove();
    if (!opened) {
      setPrintSheetInbound(null);
      return null;
    }
    if (!(await confirmInApp({ title: "确认打印结果", message: `请确认卷标 ${roll.id} 已从打印机正常输出。\n如果取消或打印失败，请点“取消”，系统不会记录本次重打。`, confirmLabel: "已正常打印" }))) {
      setPrintSheetInbound(null);
      return null;
    }
    try {
      return await submitInboundAction(onAction, selected, "重打卷标", { rollId: roll.id, reason: "异常卷重新打印标签。" }) ?? null;
    } finally {
      setPrintSheetInbound(null);
    }
  }

  async function handleMobileAttach(options) {
    const activeInbound = mobileSelected ?? selected;
    if (!activeInbound?.id) return null;
    const result = await onAction?.("确认贴标入库", activeInbound.id, options);
    if (!result?.id) return null;
    setMobileRecordSnapshot(result);
    const nextStage = resolveRawMaterialAttachStage(result);
    if (nextStage) {
      setMobileStage(nextStage);
      scrollRawMaterialMobileToTop();
    }
    return result;
  }

  async function handleMobileOneClickInbound(options = {}) {
    const activeInbound = mobileSelected ?? selected;
    if (!activeInbound?.id) return null;
    const result = await submitInboundAction(onAction, activeInbound, "本单已贴齐/一键入库", options);
    if (!result?.id) return null;
    setMobileRecordSnapshot(result);
    setMobileStage(resolveRawMaterialAttachStage(result) ?? "attach");
    scrollRawMaterialMobileToTop();
    return result;
  }

  function changeTab(tab) {
    setActiveTab(tab);
    setKeyword("");
    setDetailTab(tab === "供应商对账" ? "供应商账" : tab === "机边领料" ? (firstReleaseMode ? "扫码出库" : "领料成本") : "入库标签");
  }

  return {
    isInboundReviewDirty: () => isInboundReviewDirty({ fieldDraft: ocrReviewDraft, lineDraft: ocrLineReviewDraft, inbound: selected }),
    authState,
    currentUser,
    onAction,
    inbounds,
    meta,
    productionTasks,
    statementReviews,
    statementReviewMeta,
    printerDeviceQa,
    firstReleaseMode,
    money,
    activeTab,
    detailTab,
    setDetailTab,
    keyword,
    setKeyword,
    deliveryNoteOcrLoading,
    deliveryNoteOcrError,
    deliveryNoteOcrProgress,
    deliveryNoteOcrResult,
    deliveryNoteCapturePages,
    deliveryNoteDirectionHint,
    setDeliveryNoteDirectionHint,
    deliveryNoteSupplierHint,
    setDeliveryNoteSupplierHint,
    deliveryNotePreviewByInboundId,
    mobileStage,
    mobileMessage,
    ocrReviewSubmitting,
    ocrDraftDiscarding,
    ocrDirectionCorrecting,
    ocrReviewSubmitError,
    ocrReviewDraft,
    setOcrReviewDraft,
    ocrLineReviewDraft,
    setOcrLineReviewDraft,
    labelVerification,
    setLabelVerification,
    issueSelection,
    setIssueSelection,
    printSheetInbound,
    desktopView,
    setDesktopView,
    colorMappingOpen,
    colorMappingContext,
    deliveryNoteSupplierOptions,
    records,
    visibleRecords,
    selected,
    selectedStock,
    selectedTaskCandidate,
    selectedOrderSupport,
    canViewCost,
    reviewState,
    voidDraftState,
    printState,
    attachState,
    issueState,
    consumptionState,
    leftoverState,
    leftoverReviewState,
    exceptionState,
    costDraftState,
    costConfirmState,
    lossCalibrationState,
    marginSnapshotState,
    marginReviewState,
    payableState,
    paymentState,
    colorMappingState,
    metrics,
    mobileOcrReviewActive,
    mobileOcrReviewOpen,
    mobileSelected,
    openSupplierColorMapping,
    closeSupplierColorMapping,
    applySavedSupplierColorMapping,
    measurementDialog,
    handleSelectInbound,
    handleOpenRollSource,
    handleMobileStageChange,
    handleDiscardMobileOcrDraft,
    handleCorrectMobileOcrToSupplierReturn,
    handleDeliveryNotePageSelect,
    handleDeliveryNoteRecognize,
    handleDeliveryNotePagesClear,
    handleDeliveryNotePageRemove,
    handleDesktopDeliveryNoteRecognize,
    handleOcrReviewConfirm,
    handleOfficeReviewConfirm,
    handleOfficeException,
    handlePrintLabels,
    handleDeferLabels,
    handleReprintLabel,
    handleMobileAttach,
    handleMobileOneClickInbound,
    changeTab,
  };
}

function scrollRawMaterialMobileToTop() {
  requestAnimationFrame(() => {
    document.querySelector(".app-shell-mobile-role .content")?.scrollTo({ top: 0, behavior: "auto" });
    window.scrollTo({ top: 0, behavior: "auto" });
  });
}
