import { canReopenReceiptException, hasConfirmedRawMaterialAttachment, rawMaterialReceiptCountUnit } from "../../../shared/rawMaterialReceiptStage.js";
import { isPendingStickConfirmRoll } from "../../domain/rawMaterialWholeRollPolicy.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "../../styles/features/office-inbound-flow.css";
import { RawMaterialColorDisplay } from "./RawMaterialColorDisplay.jsx";
import { formatRawMaterialColorDisplay } from "./rawMaterialColorDisplay.js";
import { submitInboundAction } from "./submitInbound.js";
import { getRawMaterialColorValue } from "./RawMaterialInboundWorkbench.jsx";
import { FACTORY_STANDARD_COLORS } from "../../../shared/factoryStandardColors.js";
import { isRawMaterialSupplierReturnFabric, RAW_MATERIAL_SUPPLIER_RETURN_CATEGORIES, hasStrongRawMaterialSupplierReturnEvidence, hasAmbiguousRawMaterialSupplierReturnEvidence, RAW_MATERIAL_MIXED_DIRECTION_MESSAGE } from "../../../shared/rawMaterialSupplierReturn.js";
import {
  applyOfficeRollCorrection,
  buildOfficeReviewRows,
  evaluateOfficeInboundCompletion,
  evaluateOfficeNormalRollCompletion,
  listOfficePrintableRolls,
  officeInboundUsesCountGate,
  officeReviewSubmitBlocker,
  officeSpecGramWeight,
  resolveOfficeInboundStep,
} from "../../domain/officeRawMaterialInboundFlow.js";

export function OfficeInboundFlow({
  reviewGuard,
  actionDock = null,
  actionError = "",
  attachState,
  documentDraft,
  exceptionState,
  inbound,
  lineDrafts,
  onAction,
  onCorrectDirection,
  directionCorrecting = false,
  onOpenColorMapping,
  colorMappingState,
  onDocumentDraftChange,
  onException,
  onLineDraftsChange,
  onPrint,
  onReview,
  onVerifyRoll,
  onViewExceptions,
  printState,
  reviewState,
  submitting = false,
}) {
  const step = resolveOfficeInboundStep(inbound);
  // Once printed, each button must target the physical roll, even if the
  // original OCR row was split, corrected or excluded during review.
  const physicalRolls = step === "complete" ? inbound.rolls ?? [] : null;
  const rows = buildOfficeReviewRows(physicalRolls ? { ...inbound, ocrLines: [] } : inbound, lineDrafts);
  const printableCount = listOfficePrintableRolls(inbound).length;
  const isReturn = inbound?.documentDirection === "supplier_return";
  const unit = rawMaterialReceiptCountUnit(inbound);
  const directionConflict = hasStrongRawMaterialSupplierReturnEvidence(inbound);
  const ambiguousDirection = hasAmbiguousRawMaterialSupplierReturnEvidence(inbound);
  const [resolution, setResolution] = useState("");
  const [directionError, setDirectionError] = useState("");
  const blockedRow = rows.find((row) => row.blocker);
  const [editingId, setEditingId] = useState("");
  const [editorDirty, setEditorDirty] = useState(false);
  const tableRef = useRef(null);
  // The editor owns its input until the operator explicitly saves the row.
  useLayoutEffect(() => {
    if (editorDirty) return reviewGuard?.register?.(() => true);
  }, [editorDirty, reviewGuard]);
  const [completing, setCompleting] = useState(false);
  const completion = evaluateOfficeInboundCompletion(inbound);
  const normalBatch = evaluateOfficeNormalRollCompletion(inbound);
  const heldCount = physicalRolls?.filter(roll => roll.inventoryStatus === "待确认" || roll.labelStatus === "标签已作废/待重打").length || 0;
  const receivedCount = physicalRolls?.filter(hasConfirmedRawMaterialAttachment).length || 0;
  const onlyExceptionsRemain = heldCount > 0 && receivedCount + heldCount === physicalRolls?.length;
  const countGate = officeInboundUsesCountGate(inbound);

  useEffect(() => {
    setEditingId("");
    setResolution("");
    setDirectionError("");
  }, [inbound?.id, inbound?.status]);

  async function completeInbound() {
    const decision = evaluateOfficeInboundCompletion(inbound);
    const normal = evaluateOfficeNormalRollCompletion(inbound);
    if ((!decision.allowed && !normal.allowed) || attachState?.disabled || completing) return;
    setCompleting(true);
    try {
      await submitInboundAction(onAction, inbound, "本单已贴齐/一键入库", normal.allowed ? normal.payload : {
        location: "原料库-可用区",
        verificationNote: "办公室确认本单已贴齐，一键入库。",
      });
    } finally {
      setCompleting(false);
    }
  }

  function closeEditor() {
    const trigger = tableRef.current?.querySelector('button[aria-expanded="true"]');
    setEditingId("");
    if (!trigger) return;
    requestAnimationFrame(() => {
      if (!trigger?.isConnected) return;
      trigger.focus({ preventScroll: true });
      trigger.scrollIntoView({ block: "nearest" });
    });
  }

  function saveCorrection(row, correction) {
    const next = applyOfficeRollCorrection({
      lineDrafts,
      documentDraft,
      row,
      correction,
    });
    onLineDraftsChange?.(next.lineDrafts);
    onDocumentDraftChange?.(next.documentDraft);
    closeEditor();
  }

  const canEdit = step === "review";
  const reviewBlocker = canEdit ? officeReviewSubmitBlocker(inbound, documentDraft) : "";
  const actionAlert = actionError && actionError !== reviewBlocker ? actionError : "";
  const markedException = String(inbound?.status || "").includes("异常");
  async function correctDirection() {
    if (directionCorrecting || submitting || reviewState?.disabled) return;
    setDirectionError("");
    try {
      const result = await onCorrectDirection?.();
      if (!result?.id || result.documentDirection !== "supplier_return") {
        setDirectionError("服务器尚未确认更正，原草稿仍保留，请重试。");
      }
    } catch (error) {
      setDirectionError(error?.message || "更正失败，请重试。");
    }
  }
  const actionControls = (
    <div className="office-inbound-actions">
        {canEdit ? (
          <>
            <button
              className="primary-action"
              disabled={Boolean(reviewState?.disabled) || submitting || directionCorrecting || Boolean(blockedRow) || Boolean(reviewBlocker) || Boolean(editingId)}
              onClick={() => onReview?.()}
              title={blockedRow ? `第 ${blockedRow.physicalRollIndex} ${unit}${blockedRow.blocker}` : reviewBlocker || reviewState?.title || ""}
              type="button"
            >
              {submitting ? "正在保存…" : ambiguousDirection ? "请先核对混合方向" : directionConflict ? "请先核对退货方向" : isReturn ? "确认退货，不入库" : "这批都对，去打印"}
            </button>
            {isReturn ? null : (
              <button
                disabled={Boolean(exceptionState?.disabled) || submitting || editorDirty}
                onClick={() => {
                  if (onException) onException({ reason: "办公室核对时标记异常。" });
                  else submitInboundAction(onAction, inbound, "标记异常", { reason: "办公室核对时标记异常。" });
                }}
                type="button"
              >
                {submitting ? "正在保存…" : "标记异常"}
              </button>
            )}
          </>
        ) : null}
        {step === "print" ? (
          <button
            className="primary-action"
            disabled={Boolean(printState?.disabled) || !printableCount}
            onClick={onPrint}
            title="一卷一标。打印标签只是待贴标，回办公室确认整单已贴齐后才入库"
            type="button"
          >
            打印 {printableCount} 张 · 76×130
          </button>
        ) : null}
        {step === "complete" && onlyExceptionsRemain ? <>
          <p role="status" className="office-inbound-note">已入库 <strong>{receivedCount} {unit}</strong> · 异常待处理 <strong>{heldCount} {unit}</strong></p>
          <button type="button" onClick={onViewExceptions}>查看异常{unit}</button>
        </> : step === "complete" ? (
          <>
            {normalBatch.allowed
              ? <p className="office-inbound-note" role="status">已隔离 <strong>{normalBatch.exceptions.length} {unit}</strong>，本次不入库</p>
              : completion.reason
              ? <p className="office-inbound-block" role="status">{!countGate && completion.pending.length
                ? `还有 ${completion.pending.length} ${unit}待贴标核对，请逐${unit}确认。异常${unit}单独处理。`
                : completion.reason}</p>
              : <p className="office-inbound-note">待确认 <strong>{completion.pending.length} {unit}</strong></p>}
            <button
              className="primary-action"
              disabled={Boolean(attachState?.disabled) || (!completion.allowed && !normalBatch.allowed) || completing}
              onClick={completeInbound}
              type="button"
            >
              {completing ? "正在入库…" : normalBatch.allowed ? `正常 ${normalBatch.pending.length} ${unit}已贴齐，确认入库` : "本单已贴齐/一键入库"}
            </button>
          </>
        ) : null}
        {step === "done" ? <span className="office-inbound-done">{isReturn ? "退货单已复核，不入库" : "已入库"}</span> : null}
      </div>
  );
  return (
    <section className="office-inbound-flow raw-material-ocr-review-panel" aria-label="办公室收货">
      {canEdit && ambiguousDirection ? <p className="office-inbound-block" role="alert">{RAW_MATERIAL_MIXED_DIRECTION_MESSAGE}</p> : null}
      {canEdit && directionConflict ? <section className="office-direction-conflict" aria-label="退货单方向纠正">
        <strong>原单含退货明细，不能按收货入库</strong>
        <p>请对照原图确认。改为退货后，重量和金额按负数核对，不要求补入库颜色、规格，也不生成入库卷标。</p>
        <button disabled={reviewState?.disabled || directionCorrecting || submitting} onClick={correctDirection} type="button">
          {directionCorrecting ? "正在改为退货单…" : "改为退货单核对"}
        </button>
        {directionError ? <p role="alert">{directionError}</p> : null}
      </section> : null}
      {canEdit && blockedRow && !directionConflict && !ambiguousDirection ? (
        <div className="office-inbound-block office-inbound-block-locate" role="status">
          <span>第 {blockedRow.physicalRollIndex} {unit}{blockedRow.blocker}{!blockedRow.lineId ? "。该历史卷缺少可编辑的识别明细，需先核实并维护原始逐卷资料。" : ""}</span>
          {blockedRow.lineId ? <button disabled={editorDirty || submitting || Boolean(reviewState?.disabled)} onClick={() => {
            if (editingId === blockedRow.reviewId) tableRef.current?.querySelector("form")?.scrollIntoView({ block: "nearest" });
            else setEditingId(blockedRow.reviewId);
          }} type="button">定位第 {blockedRow.physicalRollIndex} {unit}</button> : null}
        </div>
      ) : null}
      {!directionConflict && !ambiguousDirection ? <OfficeRollTable
        tableRef={tableRef}
        physicalRolls={physicalRolls}
        onVerifyRoll={onVerifyRoll}
        verificationDisabled={Boolean(attachState?.disabled) || completing}
        editorDirty={editorDirty}
        onDirtyChange={setEditorDirty}
        onClose={closeEditor}
        canEdit={canEdit}
        editingDisabled={submitting || Boolean(reviewState?.disabled)}
        isReturn={isReturn}
        unit={unit}
        onMapColor={onOpenColorMapping ? (row) => onOpenColorMapping({
          supplierName: inbound.supplierName,
          supplierColor: row.supplierColor,
          factoryColor: row.color,
        }) : undefined}
        mappingDisabled={Boolean(colorMappingState?.disabled) || submitting || !inbound.supplierName}
        editingId={editingId}
        onEdit={setEditingId}
        onSave={saveCorrection}
        rows={rows}
      /> : null}
      {!directionConflict && !ambiguousDirection && rows.length
        ? <OfficeRollSummary rows={rows} unit={unit} totalWeightKg={inbound.totalWeightKg} /> : null}
      {reviewBlocker && !directionConflict && !ambiguousDirection ? (
        // Supplier missing: fill it in right here instead of hunting in the OCR section.
        <label className="office-inbound-supplier">
          <span>供应商还没填，填好后就能点「这批都对，去打印」</span>
          <input
            aria-label="供应商"
            onChange={(event) => onDocumentDraftChange?.({ ...(documentDraft || {}), supplierName: event.target.value })}
            placeholder="输入供应商名称"
            value={documentDraft?.supplierName || ""}
          />
        </label>
      ) : null}
      {actionAlert ? <p className="office-inbound-block" role="alert">{actionAlert}</p> : null}
      {markedException && step === "scan" ? <div className="office-inbound-block">
        {canReopenReceiptException(inbound) ? <>
          <label>异常处理依据 <input value={resolution} disabled={reviewState?.disabled || completing}
            onChange={event => setResolution(event.target.value)} placeholder="填写核实结果或处理原因" /></label>
          <button type="button" disabled={reviewState?.disabled || completing || !resolution.trim()}
            onClick={async () => {
              if (completing || !resolution.trim()) return;
              setCompleting(true);
              try { await submitInboundAction(onAction, inbound, "处理异常并返回复核", { reason: resolution.trim() }); }
              finally { setCompleting(false); }
            }}>处理异常并返回复核</button>
        </> : "请核对历史复核及卷标记录，当前单据不能直接退回草稿。"}
      </div> : null}
      {actionDock ? createPortal(actionControls, actionDock) : actionControls}
    </section>
  );
}

function OfficeRollSummary({ rows, unit, totalWeightKg }) {
  const weights = rows.map(row => Number(row.weightKg));
  const missing = weights.filter(weight => !Number.isFinite(weight) || weight === 0).length;
  const weightLabel = missing
    ? (missing === rows.length ? "重量待补" : `${missing} ${unit}重量待补`)
    : `${formatFactNumber(Math.round(weights.reduce((total, value) => total + value, 0) * 1000) / 1000)} kg`;
  const total = Number(totalWeightKg);
  return <div className="office-roll-summary">
    <span>本页明细 <strong>{rows.length}</strong> {unit} · <strong>{weightLabel}</strong></span>
    <span>原单总重 {Number.isFinite(total) && total !== 0 ? `${formatFactNumber(total)} kg` : "待确认"}</span>
  </div>;
}

function OfficeRollTable({ tableRef, physicalRolls, onVerifyRoll, verificationDisabled, canEdit, isReturn, unit, editingDisabled, editingId, editorDirty, onDirtyChange, onClose, onEdit, onSave, onMapColor, mappingDisabled, rows }) {
  if (!rows.length) return null;
  return (
    <div ref={tableRef} className="office-roll-table" role="table" aria-label={unit === "件" ? "核对每一件的颜色、宽幅、公斤" : "核对每一卷的颜色、宽幅、公斤"}>
      <div className="office-roll-head" role="row">
        <span>{unit}</span>
        <span>颜色</span>
        <span>宽幅</span>
        <span>公斤</span>
        <span />
      </div>
      {rows.map((row) => (
        <div className={row.blocker ? "office-roll-row is-blocked" : "office-roll-row"} key={row.reviewId} role="row">
          <strong>第 {row.physicalRollIndex} {unit}</strong>
          <span className="office-roll-fact">
            <i aria-hidden="true" className="raw-material-color-chip" style={{ "--raw-roll-color": getRawMaterialColorValue(row.color, row.supplierColor) }} />
            <span className="office-roll-color-text" title={isReturn ? undefined : formatRawMaterialColorDisplay(row.color, row.supplierColor)}>
              {isReturn ? row.color || row.lineDraft?.returnMaterialCategory || row.supplierColor || "原单未写颜色" : <RawMaterialColorDisplay factoryColor={row.color} supplierColor={row.supplierColor} />}
            </span>
          </span>
          <span className="office-roll-fact">{row.widthCm ? `${formatFactNumber(row.widthCm)}cm` : isReturn ? "原单未写（可留空）" : "宽幅待补"}</span>
          <span className="office-roll-fact">{Number(row.weightKg) ? `${formatFactNumber(row.weightKg)}kg` : "公斤待补"}</span>
          {canEdit && row.lineId ? (
            <button aria-expanded={editingId === row.reviewId} disabled={editingDisabled || editorDirty} onClick={() => editingId === row.reviewId ? onClose() : onEdit(row.reviewId)} type="button">
              {editingId === row.reviewId ? "收起" : !isReturn && !row.color && !row.supplierColor ? "补颜色" : unit === "件" ? "改这一件" : "改这一卷"}
            </button>
          ) : physicalRolls ? <RollVerificationAction roll={physicalRolls[row.physicalRollIndex - 1]}
            onVerifyRoll={onVerifyRoll} disabled={verificationDisabled} /> : <span />}
          {editingId === row.reviewId ? (
            <RollEditor unit={unit} disabled={editingDisabled} isReturn={isReturn} key={row.reviewId} onDirtyChange={onDirtyChange} mappingDisabled={mappingDisabled || editorDirty} onMapColor={onMapColor ? () => { onEdit(""); onMapColor(row); } : undefined} onCancel={onClose} onSave={(correction) => onSave(row, correction)} row={row} />
          ) : null}
        </div>
      ))}
    </div>
  );
}

function RollVerificationAction({ roll, disabled, onVerifyRoll }) {
  if (!roll) return null;
  if (isPendingStickConfirmRoll(roll)) {
    return <button type="button" disabled={disabled} aria-haspopup="dialog"
      onClick={() => onVerifyRoll?.(roll)}>标记异常</button>;
  }
  if (hasConfirmedRawMaterialAttachment(roll)) return <span className="office-roll-verified">已入库</span>;
  return <strong className="office-roll-held" title={roll.labelVerification?.note || roll.labelStatus}>
    {roll.inventoryStatus === "待确认" ? "已隔离" : "待处理"}
  </strong>;
}

function RollEditor({ unit, disabled, isReturn, onDirtyChange, mappingDisabled, onMapColor, onCancel, onSave, row }) {
  const [color, setColor] = useState(row.color || "");
  const [supplierColor, setSupplierColor] = useState(row.supplierColor || "");
  const [widthCm, setWidthCm] = useState(row.widthCm || "");
  const [gramWeightGsm, setGramWeightGsm] = useState(officeSpecGramWeight(row.spec) || "");
  const confirmGram = !isReturn && (!row.widthCm || !officeSpecGramWeight(row.spec)) && Number(widthCm) !== 5;
  const [weightKg, setWeightKg] = useState(row.weightKg || "");
  const [lineUnit, setLineUnit] = useState(row.lineDraft.unit || "");
  const [category, setCategory] = useState(row.lineDraft.returnMaterialCategory || "");
  const returnFabric = isReturn && isRawMaterialSupplierReturnFabric(row.lineDraft);
  const editorRef = useRef(null);
  const inputs = JSON.stringify([color, supplierColor, widthCm, gramWeightGsm, weightKg, lineUnit, category].map(String));
  const initialInputs = useRef(inputs);
  const dirty = inputs !== initialInputs.current;
  useLayoutEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);
  const supplierChanged = supplierColor.trim() !== String(row.supplierColor || "").trim();
  useEffect(() => {
    editorRef.current?.scrollIntoView({ block: "nearest" });
    (editorRef.current?.querySelector(":invalid") || editorRef.current?.querySelector("input"))?.focus({ preventScroll: true });
  }, []);
  return (
    <form
      className="office-roll-editor"
      ref={editorRef}
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled) return;
        onSave({
          ...(isReturn ? { unit: lineUnit, ...(returnFabric ? { returnMaterialCategory: category } : {}) } : { color, supplierColor }),
          ...(confirmGram ? { gramWeightGsm } : {}),
          widthCm,
          ...(!isReturn || String(weightKg) !== String(row.weightKg) ? { weightKg } : {}),
        });
      }}
    >
      {returnFabric ? <label>退货布料类别
        <select aria-label="退货布料类别" disabled={disabled} required value={category} onChange={event => setCategory(event.target.value)}>
          <option value="">请选择</option>
          {RAW_MATERIAL_SUPPLIER_RETURN_CATEGORIES.map(name => <option value={name} key={name}>{name}</option>)}
        </select>
      </label> : null}
      {isReturn ? <label>原单单位<input aria-label="原单单位" disabled={disabled} required value={lineUnit} onChange={event => setLineUnit(event.target.value)} /></label> : null}
      {!isReturn ? <label>厂家票面颜色<input aria-label={`第 ${row.physicalRollIndex} ${unit}厂家票面颜色`} disabled={disabled} onChange={(event) => { setSupplierColor(event.target.value); setColor(""); }} placeholder="照原单填写颜色" required={!color} value={supplierColor} /></label> : null}
      <label>宽幅 cm<input disabled={disabled} inputMode="decimal" min={isReturn ? "0" : "0.1"} onChange={(event) => setWidthCm(event.target.value)} required={!isReturn} step="0.1" type="number" value={widthCm} /></label>
      {confirmGram ? <label>克重 g/㎡<input disabled={disabled} inputMode="decimal" min="20" max="300" onChange={(event) => setGramWeightGsm(event.target.value)} required step="0.1" type="number" value={gramWeightGsm} /></label> : null}
      <label>公斤<input aria-label={`本${unit}公斤`} disabled={disabled} inputMode="decimal" min={isReturn ? undefined : "0.001"} max={isReturn ? "-0.001" : undefined} onChange={(event) => setWeightKg(event.target.value)} required={!isReturn || row.lineRollCount === 1 || Boolean(row.weightKg)} step="0.001" type="number" value={weightKg} /></label>
      {!isReturn ? <label className="office-roll-standard-color">厂内标准色（可待统一）<select disabled={disabled || supplierChanged} onChange={(event) => setColor(event.target.value)} value={color}><option value="">暂用厂家票面色</option>{FACTORY_STANDARD_COLORS.map((name) => <option key={name} value={name}>{name}</option>)}</select></label> : null}
      <p className="office-roll-editor-help">{supplierChanged ? "票面色更改后，原厂内色对应暂不沿用。" : "本页修改将在下方统一复核时提交。"}{row.lineRollCount > 1 ? `此识别行的 ${row.lineRollCount} ${unit}共用${isReturn ? "类别、单位和宽幅" : "颜色和宽幅"}，公斤仅修改本${unit}。` : ""}</p>
      <div className="office-roll-editor-actions">
        {!isReturn && onMapColor && row.supplierColor ? <button disabled={mappingDisabled || supplierChanged} onClick={onMapColor} type="button">维护厂家颜色对应</button> : null}
        <button className="primary-action" disabled={disabled} type="submit">保存这一{unit}</button>
        <button onClick={onCancel} type="button">取消</button>
      </div>
    </form>
  );
}

function formatFactNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  return Number.isInteger(number) ? String(number) : String(number);
}
