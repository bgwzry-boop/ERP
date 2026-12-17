import { incomingRollsLabel } from "../../../shared/externalPrintQuantity.js";
import { getFixedPreviewFieldAccess } from "../../app/fixedPreviewFieldAccess.js";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { isDirectProductionOrderType, isReplenishmentRow, isStockOrderType, normalizeOrderType } from "../../../shared/orderRouting.js";
import {
  AppstoreOutlined,
  BarcodeOutlined,
  InboxOutlined,
  LockOutlined,
  ToolOutlined,
  UnorderedListOutlined,
} from "@ant-design/icons";
import { SilkScreenClaimPool, useSilkScreenClaimPool } from "./SilkScreenClaimPool.jsx";
import { EarlyShipmentPackingPanel } from "../packing/EarlyShipmentPackingPanel.jsx";
import {
  DataState,
  DetailPane,
  InfoGrid,
  MetricStrip,
  OperationalPanel,
  PanelHeader,
  Segmented,
  SemanticTag,
  StatusPill,
  Timeline,
} from "../../shared/ui/operational.jsx";
import {
  getBusinessTypeTagValue,
  getOperationalStateTagValue,
  getStructuredRequirementTagValues,
} from "../../shared/labels.js";
import {
  buildPackingTaskRows,
  formatCompactDateTime,
  formatProductionDailyProgressLabel,
  formatProductionFinishedGoodsPhotoLabel,
  getBooleanInput,
  getNumericInput,
  getProductionDailyProgress,
  getProductionFinishedGoodsPhoto,
  getProductionFinishedGoodsPhotoTone,
  getProductionProcessLabel,
  inferPackageCountFromQty,
  isProductionFinishedGoodsPhotoRequired,
  isProductionPackingTaskListFromApi,
  isProductionReportCandidate,
  productionAssignmentHint,
} from "../production/productionPackingPresentation.js";
import { buildPackingCompletionSummary } from "../../services/packingCompletionConfirmationClient.js";
import { ProductionQuantityFields } from "../production/ProductionQuantityFields.jsx";
import { useProductionReportSubmission } from "../production/useProductionReportSubmission.js";
import { buildProductionReportSummary, productionQuantityDraft } from "../../services/productionReportConfirmationClient.js";
import { MobileRoleBottomNavigation } from "../../shared/ui/MobileRoleBottomNavigation.jsx";

const MOBILE_VIEWS = [
  ["current", "当前任务", InboxOutlined],
  ["pending", "待处理", UnorderedListOutlined],
  ["all", "全部功能", AppstoreOutlined],
];
// P2-02: silk-screen printers also get 领任务 (their pool, grouped by ink order).
const SILK_CLAIM_VIEW = ["claim", "领任务", LockOutlined];
const MixedPackageWorkbench = lazy(() => import("../packing/MixedPackageWorkbench.jsx").then(module => ({ default: module.MixedPackageWorkbench })));
const SinglePackingWorkbench = lazy(() => import("../packing/SinglePackingWorkbench.jsx").then(module => ({ default: module.SinglePackingWorkbench })));

export function WorkshopMobilePage({ authState, signedPreviewMode = false, onPackagesSaved, orderLines, inventoryRecords, productionPacking, onAction, onNavigate, helpers }) {
  const {
    buildProductionTaskId,
    findCustomer,
    findProductionInventoryItem,
    getLineColorSpecLabel,
    getLinePrintSide,
    getLineRemark,
    getOrderLineShortNo,
    getUiActionState,
    currentUser,
    permissionContext,
  } = helpers;
  // Legacy helper falls back to the first cached customer. Never attach that
  // unrelated identity to a server task whose customer is absent locally.
  const findCurrentCustomer = (id) => {
    const customer = findCustomer(id);
    return customer && String(customer.id ?? customer.customerId) === String(id) ? customer : null;
  };
  const roleKeys = new Set([...(permissionContext?.roles ?? []), currentUser?.defaultRole].filter(Boolean));
  const fieldPreviewAccess = getFixedPreviewFieldAccess({ signedPreviewMode, authState });
  const permissionKeys = new Set([...(permissionContext?.buttonPermissions ?? []), ...(permissionContext?.actionPermissions ?? [])]);
  const canUseProductionMode = roleKeys.has("workshop") || fieldPreviewAccess.production;
  const canUsePackingMode = roleKeys.has("packing") || fieldPreviewAccess.packing;
  const canUseRawMaterialScan = permissionKeys.has("raw_material.issue.create");
  const modeItems = [
    canUseProductionMode ? "生产报工" : "",
    canUsePackingMode ? "打包任务" : "",
  ].filter(Boolean);
  const taskListFromApi = isProductionPackingTaskListFromApi(productionPacking);
  const apiProductionLines = Array.isArray(productionPacking.productionTasks) ? productionPacking.productionTasks.filter(Boolean) : [];
  const productionLines = taskListFromApi ? apiProductionLines.filter(isProductionReportCandidate) : orderLines.filter(isProductionReportCandidate);
  const allPackingTasks = buildPackingTaskRows({
    orderLines,
    packingTasks: productionPacking.packingTasks,
    includeLocalProjections: !taskListFromApi,
  });
  const availablePackingTasks = allPackingTasks.filter(task => !["已取消", "已作废"].includes(task.status));
  const openPackingTasks = availablePackingTasks.filter((task) => task.status !== "已完成");
  const [mode, setMode] = useState(modeItems[0] || (productionLines.length ? "生产报工" : "打包任务"));
  const [mobileView, setMobileView] = useState("current");
  const silkClaimPool = useSilkScreenClaimPool({ authState, enabled: canUseProductionMode });
  const canClaimSilk = silkClaimPool.status !== "off";
  const claimableSilkCount = silkClaimPool.items.filter((item) => !String(item.productionTask?.claimedByUserId ?? "").trim()).length;
  const mobileViews = canClaimSilk ? [MOBILE_VIEWS[0], SILK_CLAIM_VIEW, ...MOBILE_VIEWS.slice(1)] : MOBILE_VIEWS;
  const [detailView, setDetailView] = useState("操作");
  const [selectedProductionLineId, setSelectedProductionLineId] = useState(productionLines[0]?.id ?? "");
  const [selectedPackingTaskId, setSelectedPackingTaskId] = useState(openPackingTasks[0]?.packingTaskId ?? "");
  const [reportInputs, setReportInputs] = useState({});
  const [packingInputs, setPackingInputs] = useState({});
  const [packageWritePending,setPackageWritePending]=useState(false);
  const [finishedPhotoInputs, setFinishedPhotoInputs] = useState({});
  const [productionReportConfirmation, setProductionReportConfirmation] = useState(null);
  const productionReportConfirmationRef = useRef(null);
  const productionDailyReportTriggerRef = useRef(null);
  const productionCompleteReportTriggerRef = useRef(null);
  const restoreProductionReportTriggerKindRef = useRef("");
  const [packingCompletionConfirmation, setPackingCompletionConfirmation] = useState(null);
  const packingCompletionConfirmationRef = useRef(null);
  const packingCompletionTriggerRef = useRef(null);
  const restorePackingCompletionTriggerFocusRef = useRef(false);
  const selectedProductionLine = productionLines.find((item) => item.id === selectedProductionLineId) ?? productionLines[0] ?? null;
  const selectedPackingTask = availablePackingTasks.find((item) => item.packingTaskId === selectedPackingTaskId) ?? openPackingTasks[0] ?? availablePackingTasks[0] ?? null;
  const resolveInventoryItem = (line, task = null) => findProductionInventoryItem(line, inventoryRecords) ?? line?.inventoryItem ?? task?.inventoryItem ?? null;
  const selectedLine = mode === "打包任务" ? selectedPackingTask?.orderLine : selectedProductionLine;
  const selectedInventoryItem = selectedLine ? resolveInventoryItem(selectedLine, selectedPackingTask) : null;
  const reportState = getUiActionState("workshopMobile", "报工完成");
  const reportDailyState = getUiActionState("workshopMobile", "报当日数量");
  const productionExceptionState = getUiActionState("workshopMobile", "上报生产异常");
  const uploadFinishedPhotoState = getUiActionState("workshopMobile", "上传成品图");
  const packingState = getUiActionState("workshopMobile", "提交打包完成");
  const selectedFinishedGoodsPhoto = getProductionFinishedGoodsPhoto(selectedProductionLine);
  const selectedFinishedGoodsPhotoFile = selectedProductionLine ? finishedPhotoInputs[selectedProductionLine.id]?.file ?? null : null;
  const selectedFinishedGoodsPhotoRequired = isProductionFinishedGoodsPhotoRequired(selectedProductionLine);
  const selectedTaskKey = selectedProductionLine?.productionTaskId || selectedProductionLine?.id;
  const quantityDraft = productionQuantityDraft(selectedProductionLine, reportInputs[selectedTaskKey]);
  const reportQualifiedQty = quantityDraft.finalInput;
  const reportSubmission = useProductionReportSubmission({
    authState, currentUser, line: selectedProductionLine, taskKey: selectedTaskKey,
    setInputs: setReportInputs, confirmation: productionReportConfirmation, setConfirmation: setProductionReportConfirmation,
  });
  const reportExceptionQty = getNumericInput(reportInputs, selectedTaskKey, "exceptionQty", 0);
  const reportMachineCount = getNumericInput(reportInputs, selectedTaskKey, "machineCount", "");
  const productionExceptionType = String(reportInputs[selectedTaskKey]?.exceptionType ?? "");
  const productionExceptionLossQty = getNumericInput(reportInputs, selectedTaskKey, "estimatedLossQty", 0);
  const productionExceptionAffectsDelivery = getBooleanInput(reportInputs, selectedTaskKey, "exceptionAffectsDelivery", false);
  const productionExceptionRemark = String(reportInputs[selectedTaskKey]?.exceptionRemark ?? "");
  const packingActualQty = getNumericInput(packingInputs, selectedPackingTask?.packingTaskId, "actualPackedQty", selectedPackingTask?.plannedQty ?? 0);
  const packingPackageCount = getNumericInput(packingInputs, selectedPackingTask?.packingTaskId, "packageCount", selectedPackingTask?.packageCount ?? inferPackageCountFromQty(selectedPackingTask?.plannedQty));
  const stats = [
    ...(canUseProductionMode ? [
      ["生产待报工", productionLines.length, productionLines.length ? "warning" : "success"],
      ["跨日继续", productionLines.filter((line) => getProductionDailyProgress(line)?.carryOver).length, "blue"],
    ] : []),
    ...(canUsePackingMode ? [
      ["打包待提交", openPackingTasks.length, openPackingTasks.length ? "blue" : "success"],
      ["已打包", allPackingTasks.filter((task) => task.status === "已完成").length, "success"],
    ] : []),
  ];
  const selectedProductionPaused = String(selectedProductionLine?.status ?? selectedProductionLine?.lineStatus ?? "") === "异常暂停";
  // Signed reporting lets the server validate/create the first maintained SKU.
  // Silk-screen intermediate work and special-size work never require stock.
  const requiresLocalInventory = (line) => !authState?.session?.accessToken
    && getProductionProcessLabel(line) !== "丝印" && !isDirectProductionOrderType(line?.orderType);
  const missingRequiredInventory = requiresLocalInventory(selectedProductionLine) && !selectedInventoryItem;
  const assignmentHint = productionAssignmentHint(selectedProductionLine);
  const reportDisabled = reportSubmission.busy || !!reportSubmission.pending || !quantityDraft.finalValid || reportState.disabled || !selectedProductionLine || missingRequiredInventory || selectedProductionPaused || Boolean(assignmentHint);
  const reportTitle = reportState.title || assignmentHint || (selectedProductionPaused ? "任务因生产异常暂停，需先由生产管理处理" : missingRequiredInventory ? "请连接服务器核对首批商品后报工" : "");
  const reportDailyDisabled = reportSubmission.busy || (!reportSubmission.pending && (!quantityDraft.dailyValid || selectedProductionLine?.status === "待完工确认" || Boolean(assignmentHint))) || reportDailyState.disabled || !selectedProductionLine || selectedProductionPaused;
  const reportDailyTitle = reportDailyState.title || assignmentHint || (selectedProductionPaused ? "任务因生产异常暂停，需先由生产管理处理" : "");
  const productionExceptionDisabled = productionExceptionState.disabled || !selectedProductionLine || !productionExceptionType;
  const productionExceptionTitle = productionExceptionState.title || (!productionExceptionType ? "请先选择异常类型" : "");
  const latestProductionException =
    selectedProductionLine?.latestException ?? productionPacking.productionExceptionsByLineId?.[selectedProductionLine?.id] ?? null;
  const finishedPhotoUploadDisabled = uploadFinishedPhotoState.disabled || !selectedProductionLine || !selectedFinishedGoodsPhotoRequired;
  const finishedPhotoUploadTitle =
    uploadFinishedPhotoState.title ||
    (!selectedProductionLine
      ? "请先选择生产任务"
      : !selectedFinishedGoodsPhotoRequired
        ? "当前任务不强制上传成品图"
        : selectedFinishedGoodsPhotoFile
          ? `上传 ${selectedFinishedGoodsPhotoFile.name || "所选成品图"}`
          : "未选择文件时会登记一张样张，用于原型验证");
  const packingDisabled = packingState.disabled || !selectedPackingTask;
  const packingTitle = packingState.title || "";
  const detailViews = mode === "生产报工" ? ["操作", "任务", "成品图", "记录"] : ["操作", "任务", "记录"];

  useEffect(() => {
    if ((mode === "生产报工" && canUseProductionMode) || (mode === "打包任务" && canUsePackingMode)) return;
    setMode(canUseProductionMode ? "生产报工" : "打包任务");
    setDetailView("操作");
  }, [canUsePackingMode, canUseProductionMode, mode]);

  useEffect(() => {
    setProductionReportConfirmation(null);
  }, [selectedTaskKey, mode, detailView]);

  useEffect(() => {
    if (productionReportConfirmation) {
      productionReportConfirmationRef.current?.focus();
      return;
    }
    const triggerKind = restoreProductionReportTriggerKindRef.current;
    if (!triggerKind) return;
    restoreProductionReportTriggerKindRef.current = "";
    (triggerKind === "daily" ? productionDailyReportTriggerRef : productionCompleteReportTriggerRef).current?.focus();
  }, [productionReportConfirmation]);

  useEffect(() => {
    setPackingCompletionConfirmation(null);
  }, [selectedPackingTask?.packingTaskId, mode, detailView]);

  useEffect(() => {
    if (packingCompletionConfirmation) {
      packingCompletionConfirmationRef.current?.focus();
      return;
    }
    if (restorePackingCompletionTriggerFocusRef.current) {
      restorePackingCompletionTriggerFocusRef.current = false;
      packingCompletionTriggerRef.current?.focus();
    }
  }, [packingCompletionConfirmation]);

  function changeMode(nextMode) {
    setMode(nextMode);
    setDetailView("操作");
  }

  function openMode(nextMode) {
    changeMode(nextMode);
    setMobileView("pending");
  }

  function selectProductionLine(lineId) {
    setSelectedProductionLineId(lineId);
    setMode("生产报工");
    setDetailView("操作");
    setMobileView("current");
  }

  function selectPackingTask(taskId) {
    setSelectedPackingTaskId(taskId);
    setMode("打包任务");
    setDetailView("操作");
    setMobileView("current");
  }

  function updateReportInput(field, value) {
    if (!selectedProductionLine) return;
    setReportInputs((current) => ({
      ...current,
      [selectedTaskKey]: {
        ...(current[selectedTaskKey] ?? {}),
        ...(field === "additionalQualifiedQty" ? { finalQty: undefined, quantityCorrectionReason: "" } : {}),
        [field]: value,
      },
    }));
  }

  function buildProductionReportPayload(kind) {
    if (!selectedProductionLine) return null;
    const customer = findCurrentCustomer(selectedProductionLine.customerId);
    const qualifiedQty = Number(kind === "daily" ? quantityDraft.additionalInput : reportQualifiedQty);
    return {
      entryLabel: "车间手机端",
      productionTaskId: selectedProductionLine.productionTaskId || buildProductionTaskId(selectedProductionLine),
      productionTask: selectedProductionLine.productionTask ?? selectedProductionLine,
      orderLineId: selectedProductionLine.id,
      orderLine: selectedProductionLine,
      customerName: customer?.name ?? selectedProductionLine.customerName ?? "",
      goodsSummary: [
        selectedProductionLine.product ?? selectedProductionLine.productName,
        selectedProductionLine.size,
        getLineColorSpecLabel(selectedProductionLine),
        selectedProductionLine.printColor,
        getLinePrintSide(selectedProductionLine),
        getLineRemark(selectedProductionLine),
      ].filter(Boolean).join(" · "),
      ...(kind === "daily" ? { dailyQualifiedQty: qualifiedQty } : { qualifiedQty, ...quantityDraft.completion }),
      exceptionQty: Number(reportExceptionQty || 0),
      machineCount: reportMachineCount === "" ? undefined : Number(reportMachineCount),
    };
  }

  function submitProductionException(continuationMode) {
    if (!selectedProductionLine || !productionExceptionType) return;
    onAction("上报生产异常", {
      entryLabel: "车间手机端",
      productionTaskId: selectedProductionLine.productionTaskId || buildProductionTaskId(selectedProductionLine),
      orderLineId: selectedProductionLine.id,
      orderLine: selectedProductionLine,
      exceptionType: productionExceptionType,
      continuationMode,
      estimatedLossQty: Number(productionExceptionLossQty || 0),
      affectsDelivery: productionExceptionAffectsDelivery,
      remark: productionExceptionRemark,
    });
  }

  function requestProductionReportConfirmation(kind) {
    const payload = buildProductionReportPayload(kind);
    if (!payload) return;
    const pending = kind === "daily" && reportSubmission.pending;
    if (pending) Object.assign(payload, pending);
    setProductionReportConfirmation({
      kind, uncertain: Boolean(pending),
      action: kind === "daily" ? "报当日数量" : "报工完成",
      payload,
      summary: buildProductionReportSummary({
        kind,
        productionTask: payload.productionTask,
        orderLine: selectedProductionLine,
        customerName: payload.customerName,
        payload,
      }),
    });
  }

  function confirmProductionReport() {
    if (!productionReportConfirmation) return;
    const { action, payload } = productionReportConfirmation;
    return reportSubmission.submit(() => onAction(action, { ...payload, productionReportConfirmed: true }));
  }

  function returnToProductionReportEdit() {
    if (reportSubmission.busy || productionReportConfirmation?.uncertain) return;
    restoreProductionReportTriggerKindRef.current = productionReportConfirmation?.kind ?? "";
    setProductionReportConfirmation(null);
  }

  function handleProductionReportConfirmationKeyDown(event) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    returnToProductionReportEdit();
  }

  function updateFinishedPhotoFile(file) {
    if (!selectedProductionLine) return;
    setFinishedPhotoInputs((current) => ({
      ...current,
      [selectedProductionLine.id]: {
        ...(current[selectedProductionLine.id] ?? {}),
        file: file ?? null,
      },
    }));
  }

  function updatePackingInput(field, value) {
    if (!selectedPackingTask) return;
    setPackingInputs((current) => ({
      ...current,
      [selectedPackingTask.packingTaskId]: {
        ...(current[selectedPackingTask.packingTaskId] ?? {}),
        [field]: value,
      },
    }));
  }

  function buildPackingCompletionPayload() {
    if (!selectedPackingTask?.orderLine) return null;
    const orderLine = selectedPackingTask.orderLine;
    const customer = findCurrentCustomer(orderLine.customerId);
    return {
      entryLabel: "打包手机端",
      packingTaskId: selectedPackingTask.packingTaskId,
      packingTask: selectedPackingTask,
      orderLineId: selectedPackingTask.orderLineId,
      orderLine,
      customerName: customer?.name ?? orderLine.customerName ?? "",
      goodsSummary: [
        orderLine.product ?? orderLine.productName,
        orderLine.size,
        getLineColorSpecLabel(orderLine),
        getLinePrintSide(orderLine),
        getLineRemark(orderLine),
      ].filter(Boolean).join(" · "),
      actualPackedQty: Number(packingActualQty || 0),
      packageCount: Number(packingPackageCount || 1),
    };
  }

  function requestPackingCompletion() {
    const payload = buildPackingCompletionPayload();
    if (!payload) return;
    setPackingCompletionConfirmation({
      payload,
      summary: buildPackingCompletionSummary({
        packingTask: selectedPackingTask,
        orderLine: selectedPackingTask.orderLine,
        customerName: payload.customerName,
        payload,
      }),
    });
  }

  function confirmPackingCompletion() {
    if (!packingCompletionConfirmation) return;
    const { payload } = packingCompletionConfirmation;
    setPackingCompletionConfirmation(null);
    onAction("提交打包完成", { ...payload, packingCompletionConfirmed: true });
  }

  function returnToPackingCompletionEdit() {
    restorePackingCompletionTriggerFocusRef.current = true;
    setPackingCompletionConfirmation(null);
  }

  function handlePackingCompletionConfirmationKeyDown(event) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    returnToPackingCompletionEdit();
  }

  const pendingCount = mode === "打包任务" ? openPackingTasks.length : productionLines.length;
  const roleTitle = mode === "打包任务" ? "打包任务" : `${getProductionProcessLabel(selectedLine || productionLines[0]) || "车间"}报工`;
  const selectedTaskStatus = mode === "打包任务"
    ? selectedPackingTask?.status
    : missingRequiredInventory ? "待服务器核对" : selectedProductionLine?.status;

  return (
    <section className={`guided-mobile-page workshop-mobile-workbench view-${mobileView}`}>
      <header className="guided-mobile-hero">
        <div>
          <h1>{roleTitle}</h1>
        </div>
        <strong>{pendingCount}<small>待处理</small></strong>
      </header>

      {mobileView === "pending" ? <OperationalPanel className="table-pane mobile-role-task-panel workshop-task-panel" ariaLabel={mode === "打包任务" ? "打包移动任务" : "车间移动任务"}>
        <MetricStrip items={stats} ariaLabel={mode === "打包任务" ? "打包任务摘要" : "车间任务摘要"} />
        <PanelHeader
          title={mode === "打包任务" ? "打包任务" : "生产任务"}
          actions={modeItems.length > 1 ? <Segmented ariaLabel="现场任务模式" value={mode} onChange={changeMode} items={modeItems} /> : null}
        />
        {mode === "生产报工" && canClaimSilk ? (
          <button type="button" className="silk-claim-entry" onClick={() => setMobileView("claim")}>
            <LockOutlined aria-hidden="true" /> 领丝印任务<small>{claimableSilkCount} 个可领</small>
          </button>
        ) : null}
        {mode === "打包任务" && canUsePackingMode && authState?.session?.accessToken ? (
          <EarlyShipmentPackingPanel authState={authState} onChanged={onPackagesSaved} />
        ) : null}
        <div className="mobile-task-list">
          {mode === "生产报工" ? (
            productionLines.length ? productionLines.map((line) => {
              const customer = findCurrentCustomer(line.customerId);
              const inventoryItem = resolveInventoryItem(line);
              const lineTitle = `${getProductionProcessLabel(line)} · ${getOrderLineShortNo(line)}`;
              return (
                <button className={`mobile-task-row ${line.id === selectedProductionLine?.id ? "active" : ""}`} key={line.id} onClick={() => selectProductionLine(line.id)}>
                  <div>
                    <strong>{lineTitle}</strong>
                    <span>{customer?.name || line.customerName || "客户待核对"} · {line.product} {line.size}</span>
                    <small>{getLineColorSpecLabel(line)} · {incomingRollsLabel(line) || `${line.qty} 个`} · {formatProductionDailyProgressLabel(line) || line.latest}</small>
                  </div>
                  <WorkshopTaskTagGroup
                    line={line}
                    stateLabel={!inventoryItem && requiresLocalInventory(line) ? "待服务器核对" : line.status}
                  />
                </button>
              );
            }) : <DataState title="暂无待报工生产任务" compact />
          ) : (
            openPackingTasks.length ? openPackingTasks.map((task) => {
              const line = task.orderLine;
              const customer = findCurrentCustomer(line.customerId);
              return (
                <button className={`mobile-task-row ${task.packingTaskId === selectedPackingTask?.packingTaskId ? "active" : ""}`} key={task.packingTaskId} onClick={() => selectPackingTask(task.packingTaskId)}>
                  <div>
                    <strong>打包 · {getOrderLineShortNo(line)}</strong>
                    <span>{customer?.name || line.customerName || "客户待核对"} · {line.product} {line.size}</span>
                    <small>{getLineColorSpecLabel(line)} · 计划 {task.plannedQty} 个 · {task.packageCount ?? inferPackageCountFromQty(task.plannedQty)} 包</small>
                  </div>
                  <WorkshopTaskTagGroup line={line} stateLabel={task.status} />
                </button>
              );
            }) : <DataState title="暂无待打包任务" compact />
          )}
        </div>
      </OperationalPanel> : null}
      {mobileView === "current" ? <DetailPane
        className="mobile-role-detail-pane workshop-detail-pane"
        title={mode === "打包任务" ? selectedPackingTask?.packingTaskId ?? "打包任务" : selectedProductionLine ? buildProductionTaskId(selectedProductionLine) : "生产报工"}
        subtitle={selectedLine ? `${findCurrentCustomer(selectedLine.customerId)?.name || selectedLine.customerName || "客户待核对"} · ${selectedLine.id}` : "未选择"}
      >
        {selectedLine ? (
          <>
            <div className="mobile-role-detail-tabs">
              <Segmented ariaLabel="车间任务详情" value={detailView} onChange={setDetailView} items={detailViews} />
            </div>
            <WorkshopTaskTagGroup
              className="workshop-current-task-tags"
              line={selectedLine}
              size="standard"
              stateLabel={selectedTaskStatus}
            />
            {detailView === "操作" && selectedLine.handleColor ? (
              <strong className="workshop-current-task-tags">{selectedLine.size} · {getLineColorSpecLabel(selectedLine)} · {selectedLine.handle}</strong>
            ) : null}
            {mode === "生产报工" && selectedProductionLine?.productionTask?.earlyShipRequestedAt ? (
              <p className="workshop-early-ship-notice" role="note">
                <strong>客户要今天先发一部分</strong>：照常生产、照常「报当日数量」；打包工按整包装好就先发，剩下的明天接着做。
                {selectedProductionLine.productionTask.earlyShipNote ? `（${selectedProductionLine.productionTask.earlyShipNote}）` : ""}
              </p>
            ) : null}
            {isSuppliedMaterialLine(selectedLine) ? (
              <p className="workshop-supplied-material-warning" role="note">
                <strong>来料加工</strong>：用客户送来的布料印，不要领本厂卷料。印完填的数量要先减掉调机试印的。{[incomingRollsLabel(selectedLine), selectedLine.printColor, selectedLine.printSide].filter(Boolean).join(" · ")}
              </p>
            ) : null}
            {detailView === "任务" ? (
              <section className="mobile-role-stage mobile-role-summary-stage">
                <InfoGrid
                  rows={[
                    ["货品", `${selectedLine.product} / ${selectedLine.size}`],
                    ["颜色/单双面", `${getLineColorSpecLabel(selectedLine)} / ${getLinePrintSide(selectedLine)}`],
                    ["数量", incomingRollsLabel(selectedLine) || `${selectedLine.qty} 个`],
                    ["交付", `${selectedLine.fulfillment} · ${selectedLine.latest}`],
                    ["库存键", isDirectProductionOrderType(selectedLine.orderType) ? "按单生产，不入通货库" : selectedInventoryItem ? `${selectedInventoryItem.id} / ${selectedInventoryItem.zone}` : "未找到匹配库存键"],
                    ["跨日进度", formatProductionDailyProgressLabel(selectedLine) || "暂无日报数"],
                    ["成品图", mode === "生产报工" ? formatProductionFinishedGoodsPhotoLabel(selectedFinishedGoodsPhoto) : "生产侧确认"],
                    ["生产异常", mode === "生产报工" && latestProductionException ? `${latestProductionException.exceptionType} · ${latestProductionException.continuationMode}` : "无"],
                    ["备注", getLineRemark(selectedLine) || "无"],
                  ]}
                />
              </section>
            ) : null}
            {mode === "生产报工" && detailView === "操作" ? (
              <>
                {!productionReportConfirmation ? (
                  <>
                  <section className="detail-section">
                  <h3>车间报工</h3>
                  {assignmentHint && !reportSubmission.pending ? <p role="status">{assignmentHint}</p> : null}
                  <div className="detail-form">
                    {quantityDraft.hasProgress ? <ProductionQuantityFields draft={quantityDraft} onChange={updateReportInput} /> : <label>
                      <span>{isSuppliedMaterialLine(selectedLine) ? "实际印好数量（已减调机试印）" : "合格数量"}</span>
                      <input type="number" min="1" value={reportQualifiedQty} onChange={(event) => updateReportInput("qualifiedQty", event.target.value)} />
                    </label>}
                    <label>
                      <span>异常/废品数</span>
                      <input type="number" min="0" value={reportExceptionQty} onChange={(event) => updateReportInput("exceptionQty", event.target.value)} />
                    </label>
                    <label>
                      <span>机器计数/动作次数</span>
                      <input type="number" min="0" placeholder="只作凭证" value={reportMachineCount} onChange={(event) => updateReportInput("machineCount", event.target.value)} />
                    </label>
                  </div>
                  <p>{isSuppliedMaterialLine(selectedLine) ? "报当日数量只记录跨日进度，外加工印完后按实印数交给打包。"
                    : isReplenishmentRow(selectedLine) ? "报当日数量只记录跨日进度，补库单制袋完成后入本厂库存。"
                    : isStockOrderType(selectedLine.orderType) ? "报当日数量只记录跨日进度，不入库；丝印完成交给制袋，制袋完成才进入库存和后续打包。"
                    : "报当日数量只记录跨日进度，丝印完成交给制袋，制袋完成后进入打包。"}</p>
                </section>
                <section className="detail-section production-exception-report">
                  <div className="section-title-row">
                    <h3>生产异常</h3>
                    <StatusPill tone={latestProductionException?.continuationMode === "暂停等确认" ? "danger" : "warning"}>
                      {latestProductionException?.status || "未上报"}
                    </StatusPill>
                  </div>
                  <div className="detail-form">
                    <label>
                      <span>异常类型</span>
                      <select value={productionExceptionType} onChange={(event) => updateReportInput("exceptionType", event.target.value)}>
                        <option value="">请选择</option>
                        <option>印刷问题</option>
                        <option>材料问题</option>
                        <option>机器问题</option>
                        <option>尺寸/模具问题</option>
                        <option>数量异常</option>
                        <option>客户/订单信息不清</option>
                        <option>其他</option>
                      </select>
                    </label>
                    <label>
                      <span>预估异常数</span>
                      <input type="number" min="0" value={productionExceptionLossQty} onChange={(event) => updateReportInput("estimatedLossQty", event.target.value)} />
                    </label>
                    <label>
                      <span>异常说明</span>
                      <input value={productionExceptionRemark} placeholder="其他类型必填" onChange={(event) => updateReportInput("exceptionRemark", event.target.value)} />
                    </label>
                    <label className="check-row">
                      <input type="checkbox" checked={productionExceptionAffectsDelivery} onChange={(event) => updateReportInput("exceptionAffectsDelivery", event.target.checked)} />
                      <span>可能影响交付时间</span>
                    </label>
                  </div>
                  <p>异常数量只作追溯；上报会建待办，不会写库存、占用、打包或对账。</p>
                  <div className="action-row mobile-role-stage-actions">
                    <button disabled={productionExceptionDisabled} title={productionExceptionTitle} onClick={() => submitProductionException("继续生产")}>报异常并继续</button>
                    <button className="danger-action" disabled={productionExceptionDisabled} title={productionExceptionTitle} onClick={() => submitProductionException("暂停等确认")}>报异常并暂停</button>
                  </div>
                </section>
                </>
                ) : null}
                <div className="action-row mobile-role-stage-actions">
                  <button
                    disabled={reportDailyDisabled || Boolean(productionReportConfirmation)}
                    ref={productionDailyReportTriggerRef}
                    title={reportDailyTitle}
                    onClick={() => requestProductionReportConfirmation("daily")}
                  >
                    {reportSubmission.pending ? "重试原当日报数" : "报当日数量"}
                  </button>
                  <button
                    className="primary-action"
                    disabled={reportDisabled || Boolean(productionReportConfirmation)}
                    ref={productionCompleteReportTriggerRef}
                    title={reportTitle}
                    onClick={() => requestProductionReportConfirmation("complete")}
                  >
                    报工完成
                  </button>
                </div>
                {productionReportConfirmation ? (
                  <section
                    aria-describedby="workshop-production-report-confirmation-summary"
                    aria-labelledby="workshop-production-report-confirmation-title"
                    aria-live="assertive"
                    className="production-report-confirmation"
                    onKeyDown={handleProductionReportConfirmationKeyDown}
                    ref={productionReportConfirmationRef}
                    role="region"
                    tabIndex={-1}
                  >
                    <div className="production-report-confirmation-head">
                      <div>
                        <strong id="workshop-production-report-confirmation-title">{productionReportConfirmation.summary.title}</strong>
                        <span id="workshop-production-report-confirmation-summary">
                          {productionReportConfirmation.uncertain ? "上次提交结果未确认，请核对后重试原请求。" : productionReportConfirmation.kind === "daily"
                            ? "确认后才会写入当日进度；按 Esc 可返回修改。"
                            : "确认后按当前工序提交报工，后续处理见下方核对说明；按 Esc 可返回修改。"}
                        </span>
                      </div>
                      <StatusPill tone="warning">{productionReportConfirmation.summary.isSilkScreenCompletion ? "丝印完工确认" : "高风险写入"}</StatusPill>
                    </div>
                    <div className="production-report-confirmation-grid">
                      {productionReportConfirmation.summary.fields.map((item) => (
                        <div key={item.label}>
                          <span>{item.label}</span>
                          <strong>{item.value}</strong>
                        </div>
                      ))}
                    </div>
                    <ul className="production-report-confirmation-effects">
                      {productionReportConfirmation.summary.effects.map((item) => <li key={item}>{item}</li>)}
                    </ul>
                    <div className="production-report-confirmation-actions">
                      <button type="button" disabled={reportSubmission.busy || productionReportConfirmation.uncertain} onClick={returnToProductionReportEdit}>{productionReportConfirmation.summary.isSilkScreenCompletion ? "还没印完" : "返回修改"}</button>
                      <button
                        className="primary-action"
                        type="button"
                        disabled={productionReportConfirmation.kind === "daily" ? reportDailyDisabled : reportDisabled}
                        onClick={confirmProductionReport}
                      >
                        {productionReportConfirmation.uncertain ? "重试原当日报数" : productionReportConfirmation.summary.confirmLabel}
                      </button>
                    </div>
                  </section>
                ) : null}
              </>
            ) : null}
            {mode === "生产报工" && detailView === "成品图" ? (
              <section className="detail-section finished-goods-photo-section mobile-role-stage">
                  <div className="section-title-row">
                    <h3>定制成品图</h3>
                    <StatusPill tone={getProductionFinishedGoodsPhotoTone(selectedFinishedGoodsPhoto)}>
                      {selectedFinishedGoodsPhoto.status}
                    </StatusPill>
                  </div>
                  <InfoGrid
                    rows={[
                      ["当前附件", selectedFinishedGoodsPhoto.fileName || selectedFinishedGoodsPhoto.attachmentId || "未上传"],
                      ["上传时间", selectedFinishedGoodsPhoto.uploadedAt ? formatCompactDateTime(selectedFinishedGoodsPhoto.uploadedAt) : "未上传"],
                      ["办公室复核", selectedFinishedGoodsPhoto.reviewedAt ? formatCompactDateTime(selectedFinishedGoodsPhoto.reviewedAt) : "待确认"],
                      ["退回原因", selectedFinishedGoodsPhoto.rejectedReason || "无"],
                    ]}
                  />
                  <div className="detail-form single">
                    <label>
                      <span>拍照/选择图片</span>
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        disabled={finishedPhotoUploadDisabled}
                        onChange={(event) => updateFinishedPhotoFile(event.target.files?.[0] ?? null)}
                      />
                    </label>
                  </div>
                  <p>车间只上传或重拍成品图；是否合格和是否通知客户由办公室复核确认。</p>
                  <div className="action-row">
                    <button
                      disabled={finishedPhotoUploadDisabled}
                      title={finishedPhotoUploadTitle}
                      onClick={() =>
                        onAction("上传成品图", {
                          entryLabel: "车间手机端",
                          orderLineId: selectedProductionLine.id,
                          orderLine: selectedProductionLine,
                          productionTaskId: selectedProductionLine.productionTaskId || buildProductionTaskId(selectedProductionLine),
                          photoFile: selectedFinishedGoodsPhotoFile,
                        })
                      }
                    >
                      {selectedFinishedGoodsPhoto.attachmentId ? "重拍/重传成品图" : "上传成品图"}
                    </button>
                  </div>
              </section>
            ) : null}
            {mode === "打包任务" && detailView === "操作" ? (
              authState?.session?.accessToken ? <>
                <label className="detail-section">选择打包或更正的订单明细
                  <select aria-label="打包与更正明细" disabled={packageWritePending} value={selectedPackingTask?.packingTaskId || ""} onChange={event => selectPackingTask(event.target.value)}>
                    {availablePackingTasks.map(task => <option key={task.packingTaskId} value={task.packingTaskId}>{getOrderLineShortNo(task.orderLine)} · {task.orderLine.size} · {getLineColorSpecLabel(task.orderLine) || task.orderLine.bagColor} · {task.status}</option>)}
                  </select>
                </label>
                {isStockOrderType(selectedPackingTask?.orderLine?.orderType) || selectedPackingTask?.status === "已完成"
                  ? <Suspense fallback={<p role="status">正在读取实物分包…</p>}><MixedPackageWorkbench
                    key={`${selectedPackingTask?.orderLineId || ""}:${authState.session.accessToken}`}
                    singleLineCorrection={!isStockOrderType(selectedPackingTask?.orderLine?.orderType)}
                    authState={authState} orderLineId={selectedPackingTask?.orderLineId}
                    onSaved={onPackagesSaved} onBusyChange={setPackageWritePending}/></Suspense>
                  : <Suspense fallback={<p role="status">正在读取本明细打包任务…</p>}><SinglePackingWorkbench key={`${selectedPackingTask?.packingTaskId || ""}:${authState.session.accessToken}`} authState={authState} packingTaskId={selectedPackingTask?.packingTaskId} orderLineId={selectedPackingTask?.orderLineId} disabled={packingState.disabled} onSaved={onPackagesSaved} onBusyChange={setPackageWritePending} /></Suspense>}
              </> : <>
                {!packingCompletionConfirmation ? (
                  <section className="detail-section">
                    <h3>打包提交</h3>
                    <div className="detail-form">
                      <label>
                        <span>实际打包数量</span>
                        <input type="number" min="1" value={packingActualQty} onChange={(event) => updatePackingInput("actualPackedQty", event.target.value)} />
                      </label>
                      <label>
                        <span>包裹数</span>
                        <input type="number" min="1" value={packingPackageCount} onChange={(event) => updatePackingInput("packageCount", event.target.value)} />
                      </label>
                    </div>
                    <p>打包完成生成包裹；快递快运统一等待服务端确认标签打印完成。不会扣库存，仍由出库完成或快递快运拉走确认扣减。</p>
                  </section>
                ) : null}
                <div className="action-row mobile-role-stage-actions">
                  <button
                    className="primary-action"
                    disabled={packingDisabled || Boolean(packingCompletionConfirmation)}
                    ref={packingCompletionTriggerRef}
                    title={packingTitle}
                    onClick={requestPackingCompletion}
                  >
                    提交打包完成
                  </button>
                </div>
                {packingCompletionConfirmation ? (
                  <section
                    aria-describedby="workshop-packing-completion-confirmation-summary"
                    aria-labelledby="workshop-packing-completion-confirmation-title"
                    aria-live="assertive"
                    className="packing-completion-confirmation"
                    onKeyDown={handlePackingCompletionConfirmationKeyDown}
                    ref={packingCompletionConfirmationRef}
                    role="region"
                    tabIndex={-1}
                  >
                    <div className="packing-completion-confirmation-head">
                      <div>
                        <strong id="workshop-packing-completion-confirmation-title">{packingCompletionConfirmation.summary.title}</strong>
                        <span id="workshop-packing-completion-confirmation-summary">确认后才会生成包裹并写入打包结果；按 Esc 可返回修改。</span>
                      </div>
                      <StatusPill tone="warning">高风险写入</StatusPill>
                    </div>
                    <div className="packing-completion-confirmation-grid">
                      {packingCompletionConfirmation.summary.fields.map((item) => (
                        <div key={item.label}>
                          <span>{item.label}</span>
                          <strong>{item.value}</strong>
                        </div>
                      ))}
                    </div>
                    <ul className="packing-completion-confirmation-effects">
                      {packingCompletionConfirmation.summary.effects.map((item) => <li key={item}>{item}</li>)}
                    </ul>
                    <div className="packing-completion-confirmation-actions">
                      <button type="button" onClick={returnToPackingCompletionEdit}>返回修改</button>
                      <button className="primary-action" type="button" disabled={packingDisabled} onClick={confirmPackingCompletion}>确认提交打包完成</button>
                    </div>
                  </section>
                ) : null}
              </>
            ) : null}
            {detailView === "记录" ? (
              <section className="mobile-role-stage mobile-role-history-stage">
                <Timeline
                  items={[
                    mode === "打包任务" ? "生产完成进入打包手机端" : "发布任务到车间手机端",
                    mode === "打包任务" ? "打包工填写实包数量和包裹数" : "岗位工填写合格数量和机器计数",
                    mode === "打包任务" ? "包裹进入标签/出库下一步" : "合格品入库并占用给订单",
                    "关键动作写后端 API 和操作日志",
                  ]}
                />
              </section>
            ) : null}
          </>
        ) : (
          <DataState title="当前岗位暂无任务" detail="切换任务模式或刷新任务池后重试。" compact />
        )}
      </DetailPane> : null}

      {mobileView === "claim" && canClaimSilk ? (
        <SilkScreenClaimPool authState={authState} pool={silkClaimPool} onChanged={onPackagesSaved} />
      ) : null}

      {mobileView === "all" ? (
        <section className="guided-mobile-functions" aria-label="现场岗位全部功能">
          <header><h2>全部功能</h2></header>
          <div>
            {canUseProductionMode ? <button onClick={() => openMode("生产报工")} type="button"><ToolOutlined /><strong>生产报工</strong><span>{productionLines.length} 条</span></button> : null}
            {canClaimSilk ? <button onClick={() => setMobileView("claim")} type="button"><LockOutlined /><strong>领丝印任务</strong><span>{claimableSilkCount} 个可领</span></button> : null}
            {canUsePackingMode ? <button onClick={() => openMode("打包任务")} type="button"><InboxOutlined /><strong>打包任务</strong><span>{openPackingTasks.length} 条</span></button> : null}
            {canUseRawMaterialScan ? <button onClick={() => onNavigate?.("rawMaterialScanner")} type="button"><BarcodeOutlined /><strong>原料扫码</strong><span>扫卷领料</span></button> : null}
            <button disabled={!selectedLine} onClick={() => { setDetailView("记录"); setMobileView("current"); }} type="button"><UnorderedListOutlined /><strong>任务记录</strong><span>{selectedLine ? "查看" : "暂无"}</span></button>
          </div>
        </section>
      ) : null}

      <MobileRoleBottomNavigation
        ariaLabel="现场岗位手机导航"
        badgeCount={(key) => key === "pending" ? pendingCount : key === "claim" ? claimableSilkCount : 0}
        items={mobileViews}
        onChange={setMobileView}
        value={mobileView}
      />
    </section>
  );
}

// 外加工印刷 = 客户送来的布料（负责人 2026-11-03）。
function isSuppliedMaterialLine(line) {
  return normalizeOrderType(line?.orderType) === "external_print";
}

function WorkshopTaskTagGroup({ line, stateLabel, size = "compact", className = "" }) {
  const requirementValue = getStructuredRequirementTagValues(line)[0];
  const stateValue = getOperationalStateTagValue(stateLabel);
  return (
    <span className={`workshop-task-tag-group ${className}`.trim()} aria-label="任务标签">
      <SemanticTag kind="business" size={size} value={getBusinessTypeTagValue(line?.orderType)} />
      {requirementValue ? <SemanticTag kind="requirement" size={size} value={requirementValue} /> : null}
      <SemanticTag kind="state" label={stateLabel} size={size} value={stateValue} />
    </span>
  );
}
