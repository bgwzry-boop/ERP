import { useEffect, useRef, useState } from "react";
import { rawMaterialReceiptCountUnit } from "../../../shared/rawMaterialReceiptStage.js";
import { buildRawMaterialPickList, checkRollAgainstPickTask, PRINT_WORKSHOP } from "../../domain/rawMaterialTaskPicking.js";
import { getAuthApiBaseUrl } from "../../services/officeAuthService.js";
import { listOfficeProductionMachineQueue } from "../../services/officeProductionPackingLazyApi.js";
import { isPendingStickConfirmRoll, rawMaterialRollWidthCm, RAW_MATERIAL_WHOLE_ROLL_MACHINE_LABELS, RAW_MATERIAL_WHOLE_ROLL_PRINT_MACHINE_LABELS, resolveRawMaterialWholeRollMachine } from "../../domain/rawMaterialWholeRollPolicy.js";
import { InfoGrid, StatusPill } from "../../shared/ui/operational.jsx";
import { OfficeInboundFlow } from "./OfficeInboundFlow.jsx";
import { RawMaterialSourceEvidence } from "./RawMaterialSourceEvidence.jsx";
import { officeInboundUsesCountGate, shouldOpenLabelPrintAfterReview } from "../../domain/officeRawMaterialInboundFlow.js";
import { createRawMaterialLabelPrintFrame } from "./runRawMaterialLabelPrint.js";
import {
  canConfirmRawMaterialConsumptionRoll,
  canIssueRawMaterialRoll,
  canReviewRawMaterialInbound,
  formatRawMaterialDeliveryNoteNo,
} from "../../domain/rawMaterialInboundListState.js";
import { formatRawMaterialWeight } from "./RawMaterialInboundWorkbench.jsx";
import {
  buildRawMaterialConsumptionOptions,
  buildRawMaterialIssueOptions,
  buildRawMaterialLabelVerificationDraft,
  buildRawMaterialPartialConsumptionOptions,
  formatRawMaterialCost,
  formatRawMaterialLabelVerification,
  formatRawMaterialOptionalAttachment,
  formatRawMaterialOrderSupport,
  formatRawMaterialStructuredSpec,
  getRawMaterialRollTone,
} from "./rawMaterialInboundWorkflow.js";
import {
  OCR_LINE_REVIEW_FIELDS,
  buildOcrLineReviewDraft,
  formatOcrLineRecognizedValue,
  isNumericOcrField,
  isNumericOcrLineField,
} from "./rawMaterialInboundOcrDraft.js";

// 2026-11-08 原料走查：送货单上没有厂家卷号时，识别会先填「OCR待核对N」占位。
// 入库后不再显示这个占位，只写第几卷，免得以为这卷还没核对。
function formatSupplierRollNo(value) {
  const text = String(value ?? "").trim();
  const placeholder = text.match(/^OCR待核对(\d+)$/u);
  if (placeholder) return `第 ${placeholder[1]} 卷`;
  return text || "无厂家卷号";
}

export function RawMaterialInboundReceivingSections({
  reviewGuard,
  actionDock = null,
  authState,
  allInbounds,
  operatorId,
  sourcePreviewDataUrls,
  rollId = "",
  actionError = "",
  actionStates,
  canViewCost,
  detailTab,
  firstReleaseMode,
  issueSelection,
  labelVerification,
  money,
  ocrLineReviewDraft,
  ocrReviewDraft,
  ocrReviewSubmitting = false,
  directionCorrecting = false,
  onCorrectDirection,
  onOpenColorMapping,
  colorMappingState,
  onAction,
  onOfficeException,
  onOfficeReviewConfirm,
  onPrintLabels,
  onReprintLabel,
  selected,
  selectedOrderSupport,
  selectedStock,
  selectedTaskCandidate,
  setIssueSelection,
  setLabelVerification,
  setOcrLineReviewDraft,
  setOcrReviewDraft,
}) {
  const {
    attach: attachState,
    consumption: consumptionState,
    exception: exceptionState,
    issue: issueState,
    print: printState,
    review: reviewState,
    voidDraft: voidDraftState,
  } = actionStates;
  const handlePrintLabels = onPrintLabels;
  const handleReprintLabel = onReprintLabel;
  // Individual verification remains available after partial receipt or reprint.
  const individualChecks = detailTab === "入库标签" && !officeInboundUsesCountGate(selected);
  const verificationRoll = labelVerification && selected?.rolls?.find(roll => roll.id === labelVerification.rollId);
  const missingWidth = verificationRoll && !rawMaterialRollWidthCm(verificationRoll, selected);
  const invalidMatch = missingWidth && labelVerification.matchResult === "matched";
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState("");
  const verificationDialog = useRef(null);
  const labelList = useRef(null);
  const unit = rawMaterialReceiptCountUnit(selected);
  const isolating = labelVerification?.matchResult === "mismatched";
  const verifyingId = labelVerification?.inboundId === selected?.id ? verificationRoll?.id : null;
  useEffect(() => {
    const dialog = verificationDialog.current;
    if (!dialog || !verifyingId) return;
    setVerifyError("");
    dialog.showModal();
    return () => dialog.close();
  }, [verifyingId]);

  return (
    <>
<section className="detail-section operational-detail-section-first" hidden={detailTab !== "入库标签"}>
  <div className="office-receipt-sources">
  <RawMaterialSourceEvidence authState={authState} operatorId={operatorId} selected={selected} sourcePreviewDataUrls={sourcePreviewDataUrls} />
  <details className="office-receive-more">
  <summary>单据与识别明细</summary>
  {(selected.ocrLines || []).length ? <ol className="office-source-lines" aria-label="原单识别原文">{selected.ocrLines.map((line, index) => <li key={line.lineId || index}><span>第 {index + 1} 行{Number.isInteger(line.sourcePageIndex) ? ` · 第 ${line.sourcePageIndex + 1} 页` : ""}</span><p>{line.sourceText || Object.values(line.recognizedValues || {}).filter(value => value != null && typeof value !== "object").join(" · ") || "未保留识别原文，请查看原单照片。"}</p></li>)}</ol> : <p className="office-source-empty">该单未保留逐行识别文字，请查看原单照片及下方单据信息。</p>}
  {(selected.ocrProvider === "tencent_cloud_table_v3" || selected.ocrLines?.length > 0) && canReviewRawMaterialInbound(selected) ? (
    <details className="office-receive-edit-fields"><summary>修改识别字段</summary><div className="raw-material-ocr-review-panel">
      <div className="raw-material-ocr-review-heading">
        <div>
          <strong>核对单据信息与识别字段</strong>
          <span>修改先保留在本页；逐卷核对后，在下方统一确认。</span>
        </div>
        <span>{selected.ocrStatus}</span>
      </div>
      <div className="raw-material-ocr-review-grid">
        {(selected.ocrReviewFields ?? []).map((field) => (
          <label key={field.key}>
            <span>{field.label}{field.required && field.key !== "factoryColor" ? " *" : ""}</span>
            <input
              aria-label={`${field.label} OCR 复核值`}
              inputMode={isNumericOcrField(field.key) ? "decimal" : undefined}
              min={field.key === "rollCount" ? "1" : undefined}
              onChange={(event) => setOcrReviewDraft((current) => ({
                ...current,
                [field.key]: isNumericOcrField(field.key) ? event.target.value : event.target.value,
              }))}
              step={field.key === "rollCount" ? "1" : isNumericOcrField(field.key) ? "0.001" : undefined}
              type={isNumericOcrField(field.key) ? "number" : "text"}
              value={ocrReviewDraft[field.key] ?? ""}
            />
            <small>
              识别值：{String(field.recognizedValue || "未识别")} · 可信度 {Math.round(Number(field.confidence) || 0)}% · {field.reviewStatus || "待人工复核"}
            </small>
          </label>
        ))}
      </div>
      {(selected.ocrLines ?? []).length ? (
        <div className="raw-material-ocr-lines" aria-label="OCR 逐行复核">
          {(selected.ocrLines ?? []).map((line, index) => {
            const lineDraft = ocrLineReviewDraft[line.lineId] ?? buildOcrLineReviewDraft(line, selected.documentDirection);
            const recognizedValues = line.recognizedValues ?? line.values ?? {};
            return (
              <div className="raw-material-ocr-line-review" key={line.lineId}>
                <div className="raw-material-ocr-line-heading">
                  <strong>第 {index + 1} 行</strong>
                  <span>{line.sourceText || Object.values(recognizedValues).filter(Boolean).join(" | ") || "该行未识别到有效文字"}</span>
                  <em>{line.reviewStatus || "待人工复核"}</em>
                </div>
                <div className="raw-material-ocr-line-grid">
                  {OCR_LINE_REVIEW_FIELDS.map(([key, label]) => (
                    <label key={key}>
                      <span>{label}</span>
                      <input
                        aria-label={`OCR 明细 ${line.lineId} ${label}`}
                        inputMode={isNumericOcrLineField(key) ? "decimal" : undefined}
                        min={key === "rollCount" ? "1" : undefined}
                        onChange={(event) => setOcrLineReviewDraft((current) => ({
                          ...current,
                          [line.lineId]: {
                            ...(current[line.lineId] ?? buildOcrLineReviewDraft(line, selected.documentDirection)),
                            ...(key === "supplierColor" ? { factoryColor: "" } : {}),
                            [key]: event.target.value,
                          },
                        }))}
                        step={key === "rollCount" ? "1" : isNumericOcrLineField(key) ? "0.001" : undefined}
                        type={isNumericOcrLineField(key) ? "number" : "text"}
                        value={lineDraft[key] ?? ""}
                      />
                      <small>识别值：{formatOcrLineRecognizedValue(recognizedValues[key])} · {Math.round(Number(line.confidences?.[key]) || 0)}%</small>
                    </label>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div></details>
  ) : null}
  <InfoGrid
    rows={[
      ["原料", `${selected.productName || selected.materialType} / ${selected.materialType}`],
      ["外部/内部单号", formatRawMaterialDeliveryNoteNo(selected)],
      ["规格颜色", `${formatRawMaterialStructuredSpec(selected)} / ${selected.supplierColor} -> ${selected.factoryColor}`],
      ["主要查询键", `${selected.factoryColor || selected.supplierColor || "颜色待补"} / ${selected.widthCm || "?"}cm / ${selected.gramWeightGsm || "?"}克`],
      ...(selectedStock ? [["同色同宽可用", `${selectedStock.availableWeightKg || 0}kg / ${selectedStock.availableRollCount || 0}卷`]] : []),
      ...(firstReleaseMode || !selectedOrderSupport ? [] : [["订单支持", formatRawMaterialOrderSupport(selectedOrderSupport, selectedTaskCandidate)]]),
      ["卷/件数", `${selected.rollCount || selected.rolls?.length || 0}`],
      ["重量/单位", `${formatRawMaterialWeight(selected)} / ${selected.unit || "未填"}`],
      ["单价/金额", canViewCost ? formatRawMaterialCost(selected, money) : "成本权限可见"],
      ["库位", selected.location || "待分配"],
      ["OCR", selected.ocrStatus || "待识别"],
      ["单据附件", formatRawMaterialOptionalAttachment(selected.signedNoteStatus)],
    ]}
  />
  </details>
  </div>
  <h3 className="office-receiving-title">{selected.documentDirection === "supplier_return" ? "退货核对" : "收货核对"}</h3>
  <OfficeInboundFlow
    reviewGuard={reviewGuard}
    actionDock={actionDock}
    actionError={actionError}
    attachState={attachState}
    documentDraft={ocrReviewDraft}
    exceptionState={exceptionState}
    inbound={selected}
    lineDrafts={ocrLineReviewDraft}
    onAction={onAction}
    onCorrectDirection={onCorrectDirection}
    directionCorrecting={directionCorrecting}
    onOpenColorMapping={onOpenColorMapping}
    colorMappingState={colorMappingState}
    onDocumentDraftChange={setOcrReviewDraft}
    onException={onOfficeException}
    onLineDraftsChange={setOcrLineReviewDraft}
    onPrint={handlePrintLabels}
    onReview={async () => {
      // Open the print frame in this click, before the review request, so the
      // browser still treats the later print as the same gesture.
      const frame = selected.documentDirection === "supplier_return" ? null : createRawMaterialLabelPrintFrame();
      try {
        const reviewed = await onOfficeReviewConfirm();
        if (shouldOpenLabelPrintAfterReview(reviewed, { printDisabled: Boolean(printState?.disabled) })) {
          await handlePrintLabels(reviewed, frame);
        } else {
          frame?.remove();
        }
        return reviewed;
      } catch (error) {
        frame?.remove();
        throw error;
      }
    }}
    onVerifyRoll={(roll) => setLabelVerification({
      ...buildRawMaterialLabelVerificationDraft(selected, roll),
      matchResult: "mismatched", location: "原料隔离区", exceptionOnly: true,
    })}
    onViewExceptions={() => {
      labelList.current?.focus({ preventScroll: true });
      labelList.current?.scrollIntoView({ block: "nearest" });
    }}
    printState={printState}
    reviewState={reviewState}
    submitting={ocrReviewSubmitting}
  />
  <details className="office-receive-other-actions"><summary>其他单据操作</summary>
  <div className="action-row raw-material-actions">
    <button
      disabled={voidDraftState.disabled || selected.status !== "已识别待复核"}
      title={voidDraftState.title || (selected.status !== "已识别待复核" ? "只有未复核、未打印、未形成库存的误录草稿可以作废" : "保留原图和操作审计，不形成库存")}
      onClick={() => {
        const reason = globalThis.prompt?.("请输入作废误录草稿的原因（必填）：", "");
        if (!String(reason ?? "").trim()) return;
        onAction?.("作废误录草稿", selected.id, { reason: String(reason).trim() });
      }}
      type="button"
    >
      作废误录草稿
    </button>
  </div>
  </details>
</section>
<section className="detail-section raw-material-roll-section" hidden={!(["入库标签", "领料成本", "扫码出库"].includes(detailTab))}>
<h3>{detailTab === "入库标签" ? "卷/件标签" : firstReleaseMode ? "按卷扫码出库" : "卷/件领料与消耗"}</h3>
<div className="raw-material-roll-list" ref={labelList} tabIndex={-1}>
  {(selected.rolls ?? []).filter((roll) => (!rollId || roll.id === rollId) && (
    detailTab !== "入库标签" || /不符|作废|重打/.test(roll.labelStatus || "") || (individualChecks && isPendingStickConfirmRoll(roll))
  )).map((roll) => {
    const canAttachRoll = individualChecks && isPendingStickConfirmRoll(roll);
    const canIssueRoll = canIssueRawMaterialRoll(roll);
    const canConfirmConsumption = canConfirmRawMaterialConsumptionRoll(roll);
    const canPartialConsumeRoll = canConfirmConsumption && Number(roll.weightKg || 0) > 0;
    return (
      <div className="raw-material-roll-row" key={roll.id}>
        <div>
          <strong>{roll.id}</strong>
          <span>{formatSupplierRollNo(roll.supplierRollNo)} / {roll.weightKg ? `${roll.weightKg}kg` : selected.unit || "件"}</span>
        </div>
        <StatusPill tone={getRawMaterialRollTone(roll)}>{roll.labelStatus} / {roll.inventoryStatus || "不可用"}</StatusPill>
        <span>{roll.location || "待分配"}</span>
        <span>{formatRawMaterialLabelVerification(roll)}</span>
        <button
          hidden={!canAttachRoll}
          disabled={attachState.disabled}
          title={attachState.title}
          onClick={() => setLabelVerification(buildRawMaterialLabelVerificationDraft(selected, roll))}
        >
          核对并确认
        </button>
        <button
          hidden={detailTab !== "入库标签" || roll.labelStatus !== "标签或实物不符/待确认"}
          disabled={printState.disabled}
          title={printState.title || "只作废当前异常卷的旧标签，不影响其他已确认卷"}
          onClick={() => onAction?.("作废卷标", selected.id, { expectedRevision: selected.revision, rollId: roll.id, reason: "标签与实物不符，作废当前卷旧标签。" })}
        >
          作废旧标签
        </button>
        <button
          hidden={detailTab !== "入库标签" || roll.labelStatus !== "标签已作废/待重打"}
          disabled={printState.disabled}
          title={printState.title || "只重打当前异常卷的标签，重打后仍需重新逐卷核对"}
          onClick={() => handleReprintLabel(roll)}
        >
          重打本卷标签
        </button>
        <button
          hidden={firstReleaseMode || !(["领料成本", "扫码出库"].includes(detailTab))}
          disabled={issueState.disabled || !canIssueRoll}
          title={issueState.title || (!canIssueRoll ? "该卷/件还不是可用库存，或已经领到机边" : "")}
          onClick={() => setIssueSelection(buildRawMaterialIssueOptions(selected, roll, [], true))}
        >
          {firstReleaseMode ? "扫码出库" : "机边领料"}
        </button>

        <button
          hidden={firstReleaseMode || detailTab !== "领料成本"}
          disabled={consumptionState.disabled || !canConfirmConsumption}
          title={consumptionState.title || (!canConfirmConsumption ? "只有机边领用且待消耗确认的卷/件才能确认消耗" : "")}
          onClick={() => onAction?.("确认消耗", selected.id, buildRawMaterialConsumptionOptions(selected, roll))}
        >
          确认消耗
        </button>
        <button
          hidden={firstReleaseMode || detailTab !== "领料成本"}
          disabled={consumptionState.disabled || !canPartialConsumeRoll}
          title={consumptionState.title || (!canPartialConsumeRoll ? "只有有重量的机边卷料才能登记部分消耗" : "")}
          onClick={() => onAction?.("确认消耗", selected.id, buildRawMaterialPartialConsumptionOptions(selected, roll))}
        >
          部分消耗
        </button>


      </div>
    );
  })}
</div>
{verifyingId ? (
  <dialog ref={verificationDialog} className="office-roll-dialog" aria-label={isolating ? "标记异常" : "逐卷贴标核对"}
    onCancel={event => { event.preventDefault(); if (!verifying) setLabelVerification(null); }}>
  <form
    className="raw-material-label-verification"
    onSubmit={async (event) => {
      event.preventDefault();
      if (invalidMatch || !labelVerification.matchResult || labelVerification.inboundId !== selected.id || verifying || attachState.disabled) return;
      setVerifying(true);
      setVerifyError("");
      try {
        const result = await onAction?.("确认贴标入库", selected.id, {
          rollId: labelVerification.rollId,
          expectedRevision: labelVerification.expectedRevision,
          expectedLabelVersion: labelVerification.expectedLabelVersion,
          matchResult: labelVerification.matchResult,
          checkedWeightKg: labelVerification.checkedWeightKg,
          checkedColor: labelVerification.checkedColor,
          checkedSpec: labelVerification.checkedSpec,
          location: isolating && labelVerification.location === "原料库-可用区" ? "原料隔离区" : labelVerification.location,
          verificationNote: labelVerification.verificationNote,
        });
        const updatedRoll = result?.rolls?.find(roll => roll.id === verifyingId);
        if (result?.id === selected.id && updatedRoll?.inventoryStatus === (isolating ? "待确认" : "可用")) {
          setLabelVerification(null);
        } else {
          setVerifyError("未收到本卷核对结果，请刷新单据核实。");
        }
      } catch (error) {
        setVerifyError(error?.message || "保存失败，请重试。");
      } finally {
        setVerifying(false);
      }
    }}
  >
    <div>
      <strong>第 {selected.rolls.indexOf(verificationRoll) + 1} {unit} · {isolating ? "标记异常" : "贴标核对"}</strong>
      <span>{labelVerification.rollId}</span>
    </div>
    {labelVerification.exceptionOnly ? null : <label>结果
      <select
        onChange={(event) => setLabelVerification((current) => ({ ...current, matchResult: event.target.value,
          location: event.target.value === "mismatched" ? "原料隔离区" : "原料库-可用区" }))}
        value={labelVerification.matchResult}
      >
        <option value="">请选择</option>
        <option disabled={missingWidth} value="matched">{missingWidth ? "宽幅待核对，不能入库" : "标签与实物一致"}</option>
        <option value="mismatched">标签与实物不一致</option>
      </select>
    </label>}
    <label>实物重量 kg<input min="0" onChange={(event) => setLabelVerification((current) => ({ ...current, checkedWeightKg: event.target.value }))} step="0.001" type="number" value={labelVerification.checkedWeightKg} /></label>
    <label>实物颜色<input onChange={(event) => setLabelVerification((current) => ({ ...current, checkedColor: event.target.value }))} value={labelVerification.checkedColor} /></label>
    <label>实物规格<input onChange={(event) => setLabelVerification((current) => ({ ...current, checkedSpec: event.target.value }))} value={labelVerification.checkedSpec} /></label>
    <label>库位<input onChange={(event) => setLabelVerification((current) => ({ ...current, location: event.target.value }))} value={labelVerification.location} /></label>
    {isolating ? <div className="office-roll-reasons" role="group" aria-label="常见异常">
      {["标签贴错", "重量不符", "颜色不符", "规格不符", "实物缺损"].map(reason =>
        <button key={reason} type="button" aria-pressed={labelVerification.verificationNote === reason}
          onClick={() => setLabelVerification(current => ({ ...current, verificationNote: reason }))}>{reason}</button>
      )}
    </div> : null}
    <label>说明<textarea placeholder={isolating ? "选择上方原因或填写实际情况" : ""} onChange={(event) => setLabelVerification((current) => ({ ...current, verificationNote: event.target.value }))} value={labelVerification.verificationNote} /></label>
    {actionError || verifyError ? <div role="alert">{actionError || verifyError}</div> : null}
    <div className="action-row">
      <button disabled={verifying} onClick={() => setLabelVerification(null)} type="button">取消</button>
      <button className="primary-action" disabled={verifying || invalidMatch || attachState.disabled || !labelVerification.matchResult} type="submit">{verifying ? "保存中…" : isolating ? `只隔离这一${unit}` : "确认本卷核对"}</button>
    </div>
  </form>
  </dialog>
) : null}
{issueSelection ? (
  <DesktopRawMaterialIssueForm key={issueSelection.rollId} authState={authState} allInbounds={allInbounds}
    inbound={selected} selection={issueSelection} setSelection={setIssueSelection}
    disabled={issueState.disabled} onAction={onAction} />
) : null}
</section>
    </>
  );
}


function DesktopRawMaterialIssueForm({ authState, allInbounds, inbound, selection, setSelection, onAction, disabled }) {
  const [queue, setQueue] = useState({ loading: true, items: [], error: "" });
  const [untaskedAllowed, setUntaskedAllowed] = useState(false);
  const [taskId, setTaskId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => {
    let active = true;
    listOfficeProductionMachineQueue({ authState, query: { pageSize: 200 } }, { serverRequired: true })
      .then(result => {
        if (active) setQueue({ loading: false, items: result?.source === "api" ? result.items : [],
          error: result?.source === "api" ? "" : result?.error?.message || "生产任务读取失败。" });
      });
    fetch(`${getAuthApiBaseUrl()}/health`)
      .then(response => response.ok ? response.json() : null)
      .then(health => { if (active) setUntaskedAllowed(health?.rawMaterialUntaskedIssue?.allowed === true); })
      .catch(() => {});
    return () => { active = false; };
  }, [authState]);
  const tasks = buildRawMaterialPickList({ queueItems: queue.items, inbounds: allInbounds ?? [inbound] });
  const task = tasks.find(item => item.productionTaskId === taskId);
  const roll = inbound.rolls?.find(item => item.id === selection.rollId);
  const check = task && roll ? checkRollAgainstPickTask(task, roll, inbound) : null;
  const manual = taskId === "trial" && untaskedAllowed;
  const machineId = task?.target || (manual ? resolveRawMaterialWholeRollMachine(selection.machineId) : "");
  const canIssue = !disabled && !submitting && roll && machineId && (manual || check?.ok);
  const changeSelection = (key, value) => setSelection(current => ({ ...current, [key]: value }));
  async function submit(event) {
    event.preventDefault();
    if (!canIssue) return;
    setSubmitting(true);
    try {
      const result = await onAction?.("扫码出库", inbound.id, { ...selection, machineId, productionTaskId: task?.productionTaskId || "",
        note: selection.note?.trim() || (task ? `按生产任务 ${task.productionTaskId} 整卷领料。` : "试用期无任务领料。"),
        ...(task ? { issuePurpose: task.workshop === PRINT_WORKSHOP ? "印刷（先印后制袋）" : "制袋" } : {}) });
      if (result) setSelection(null);
    } finally {
      setSubmitting(false);
    }
  }
  return <form className="raw-material-label-verification raw-material-issue-selection" onSubmit={submit}>
    <strong>整卷出库：{selection.rollId}</strong>
    <span>出库后整卷转为机边，剩余重量继续留在机边。</span>
    <label>生产任务
      <select required value={taskId} onChange={event => setTaskId(event.target.value)}>
        <option value="">{queue.loading ? "正在读取生产任务…" : "请选择已发布的生产任务"}</option>
        {tasks.map(item => <option key={item.productionTaskId} value={item.productionTaskId}>
          {item.target} · {item.customerName || item.productionTaskId} · {item.size} · {item.requiredColor}
        </option>)}
        {untaskedAllowed ? <option value="trial">试用期无任务领料</option> : null}
      </select>
    </label>
    {queue.error ? <p role="alert">{queue.error}</p> : null}
    {check?.problems.length ? <p role="alert">{check.problems.join("；")}</p> : null}
    {task ? <span>领到 {task.target}</span> : null}
    {manual ? <label>机台
      <select required value={selection.machineId || ""} onChange={event => changeSelection("machineId", event.target.value)}>
        <option value="">请选择机台或丝印车间</option>
        {[...RAW_MATERIAL_WHOLE_ROLL_MACHINE_LABELS, ...RAW_MATERIAL_WHOLE_ROLL_PRINT_MACHINE_LABELS, PRINT_WORKSHOP].map(machine =>
          <option key={machine} value={machine}>{machine}</option>)}
      </select>
    </label> : null}
    <label>说明<textarea value={selection.note || ""} onChange={event => changeSelection("note", event.target.value)} /></label>
    <div className="action-row">
      <button className="primary-action" disabled={!canIssue} type="submit">确认整卷出库到机边</button>
      <button disabled={submitting} onClick={() => setSelection(null)} type="button">取消</button>
    </div>
  </form>;
}
