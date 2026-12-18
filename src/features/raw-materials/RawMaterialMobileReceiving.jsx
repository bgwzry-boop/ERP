import { hasConfirmedRawMaterialAttachment } from "../../../shared/rawMaterialReceiptStage.js";
import {
  ArrowLeftOutlined,
  CameraOutlined,
  CheckCircleOutlined,
  CloseOutlined,
  ExclamationCircleOutlined,
  FileImageOutlined,
} from "@ant-design/icons";
import { useMemo, useState } from "react";
import {
  canConfirmRawMaterialAttachment,
  canPrintRawMaterialLabels,
  canReviewRawMaterialInbound,
  formatRawMaterialDeliveryNoteNo,
} from "../../domain/rawMaterialInboundListState.js";

export const RAW_MATERIAL_RECEIVING_STEPS = [
  ["拍单", CameraOutlined],
  ["核对", CheckCircleOutlined],
  ["保存", CheckCircleOutlined],
];

export function RawMaterialMobileReceiving({
  capturedPages = [],
  documentDirectionHint = "supplier_delivery",
  deliveryNoteOcrError,
  deliveryNoteOcrLoading,
  deliveryNoteOcrProgress,
  deliveryNoteOcrResult,
  mobileMessage,
  mobileStage = "home",
  onDeliveryNoteRecognize,
  onDeliveryNotePageSelect,
  onDeliveryNotePageRemove,
  onDeliveryNotePagesClear,
  onDocumentDirectionHintChange,
  onStageChange,
  records = [],
  recordsLoading = false,
  reviewState,
  selected,
  supplierNameHint = "",
  supplierOptions = [],
  onSupplierNameHintChange,
}) {
  const pendingRecords = useMemo(
    () => records.filter(item => item.status !== "已作废" && getReceivingStep(item) === 2),
    [records],
  );
  const completedRecords = useMemo(
    () => records.filter((item) => item.status !== "已作废" && getReceivingStep(item) === 5).slice(0, 2),
    [records],
  );
  const resumableRecord = pendingRecords[0] ?? null;
  const stage = selected && ["review-saved", "return-complete", "receive-complete"].includes(mobileStage)
    ? mobileStage : "home";
  const isSupplierReturn = stage === "home" ? documentDirectionHint === "supplier_return" : stage === "return-complete";
  const currentStep = stage === "home" ? 1 : 3;

  function openRecord(record) {
    onStageChange?.(getMobileStageForRecord(record), record.id);
  }

  return (
    <section className={`raw-material-mobile-receiving is-stage-${stage}`} aria-label="原材料手机收货">
      <MobilePageHeader
        onBack={stage === "home" ? null : () => onStageChange?.("home")}
        loading={recordsLoading && !records.length}
        pendingCount={pendingRecords.length}
        stage={stage}
      />
      <ReceivingProgress currentStep={currentStep} isSupplierReturn={isSupplierReturn} />

      {stage === "home" ? (
        <>
          {mobileMessage ? <MobileActionMessage message={mobileMessage} /> : null}

          {resumableRecord ? (
            <section className="raw-material-mobile-resume" aria-label="未完成的原材料收货单">
              <header>
                <h2>继续未完成</h2>
                <span>{pendingRecords.length} 单</span>
              </header>
              <div>
                <article key={resumableRecord.id}>
                  <div>
                    <strong>{resumableRecord.supplierName || "供应商待确认"}</strong>
                    <span>{resumableRecord.rollCount || resumableRecord.rolls?.length || 0} {getRecordUnit(resumableRecord)}</span>
                  </div>
                  <button onClick={() => openRecord(resumableRecord)} type="button">
                    {getRecordActionLabel(resumableRecord)}
                  </button>
                </article>
              </div>
              {pendingRecords.length > 1 ? (
                <details className="raw-material-mobile-resume-more">
                  <summary>其他 {pendingRecords.length - 1} 单</summary>
                  <div>
                    {pendingRecords.slice(1).map((record) => (
                      <button key={record.id} onClick={() => openRecord(record)} type="button">
                        <span><strong>{record.supplierName || "供应商待确认"}</strong><small>{record.rollCount || record.rolls?.length || 0} {getRecordUnit(record)}</small></span>
                        <em>{getRecordActionLabel(record)}</em>
                      </button>
                    ))}
                  </div>
                </details>
              ) : null}
            </section>
          ) : null}

          <CaptureDeliveryNote
            deliveryNoteOcrError={deliveryNoteOcrError}
            deliveryNoteOcrLoading={deliveryNoteOcrLoading}
            deliveryNoteOcrProgress={deliveryNoteOcrProgress}
            deliveryNoteOcrResult={deliveryNoteOcrResult}
            capturedPages={capturedPages}
            documentDirectionHint={documentDirectionHint}
            onDeliveryNoteRecognize={onDeliveryNoteRecognize}
            onDeliveryNotePageSelect={onDeliveryNotePageSelect}
            onDeliveryNotePageRemove={onDeliveryNotePageRemove}
            onDeliveryNotePagesClear={onDeliveryNotePagesClear}
            onDocumentDirectionHintChange={onDocumentDirectionHintChange}
            onSupplierNameHintChange={onSupplierNameHintChange}
            reviewState={reviewState}
            supplierNameHint={supplierNameHint}
            supplierOptions={supplierOptions}
          />

          {completedRecords.length ? (
            <section className="raw-material-mobile-recent" aria-label="最近完成的原材料收货单">
              <header><h2>最近完成</h2><span>{completedRecords.length} 条</span></header>
              {completedRecords.map((record) => (
                <button key={record.id} onClick={() => openRecord(record)} type="button">
                  <span>
                    <strong>{record.supplierName || "供应商待确认"}</strong>
                    <small>{formatCompletedReceipt(record)}</small>
                  </span>
                  <em>{formatCompletionTime(record)}</em>
                </button>
              ))}
            </section>
          ) : null}
        </>
      ) : null}

      {stage === "review-saved" ? (
        <MobileReviewSaved onHome={() => onStageChange?.("home")} selected={selected} />
      ) : null}

      {stage === "receive-complete" ? (
        <MobileReceiveResult onHome={() => onStageChange?.("home")} selected={selected} />
      ) : null}

      {stage === "return-complete" ? (
        <MobileReturnComplete onHome={() => onStageChange?.("home")} selected={selected} />
      ) : null}
    </section>
  );
}

function MobilePageHeader({ onBack, loading = false, pendingCount, stage }) {
  return (
    <header className="raw-material-mobile-header">
      {onBack ? (
        <button aria-label="返回录原材料首页" onClick={onBack} type="button">
          <ArrowLeftOutlined aria-hidden="true" />
        </button>
      ) : null}
      <div>
        <h1>录原材料</h1>
      </div>
      {stage === "home" ? (
        <strong>{loading ? "正在读取…" : pendingCount ? `${pendingCount} 单未完成` : "可开始拍单"}</strong>
      ) : (
        <strong>{getStageLabel(stage)}</strong>
      )}
    </header>
  );
}

function CaptureDeliveryNote({
  capturedPages = [],
  documentDirectionHint = "supplier_delivery",
  deliveryNoteOcrError,
  deliveryNoteOcrLoading,
  deliveryNoteOcrProgress,
  deliveryNoteOcrResult,
  onDeliveryNoteRecognize,
  onDeliveryNotePageSelect,
  onDeliveryNotePageRemove,
  onDeliveryNotePagesClear,
  onDocumentDirectionHintChange,
  onSupplierNameHintChange,
  reviewState,
  supplierNameHint = "",
  supplierOptions = [],
}) {
  const [previewPageIndex, setPreviewPageIndex] = useState(null);
  const disabled = reviewState.disabled || deliveryNoteOcrLoading;
  const hasPages = capturedPages.length > 0;
  const isSupplierReturn = documentDirectionHint === "supplier_return";
  const previewPage = Number.isInteger(previewPageIndex) ? capturedPages[previewPageIndex] : null;
  return (
    <section className="raw-material-mobile-capture-card" aria-label={isSupplierReturn ? "拍摄厂家退货单" : "拍摄厂家送货单"}>
      <header><h2>{isSupplierReturn ? "录入退货单" : "录入送货单"}</h2></header>
      <div className="raw-material-mobile-direction" role="group" aria-label="单据方向">
        <button
          aria-pressed={!isSupplierReturn}
          className={!isSupplierReturn ? "is-active" : ""}
          disabled={disabled || hasPages}
          onClick={() => onDocumentDirectionHintChange?.("supplier_delivery")}
          type="button"
        >送货单</button>
        <button
          aria-pressed={isSupplierReturn}
          className={isSupplierReturn ? "is-active is-return" : ""}
          disabled={disabled || hasPages}
          onClick={() => onDocumentDirectionHintChange?.("supplier_return")}
          type="button"
        >供应商退货</button>
      </div>
      <p className="raw-material-mobile-direction-note">
        {isSupplierReturn ? "退货只保存负数对账证据，不生成卷码、不增加库存。" : "请选择实际业务方向后再拍单；拍摄后不可切换。"}
      </p>
      {isSupplierReturn ? (
        <label className="raw-material-mobile-return-supplier">
          <span>退给哪家供应商</span>
          <select
            aria-label="退货供应商"
            disabled={disabled || hasPages}
            onChange={(event) => onSupplierNameHintChange?.(event.target.value)}
            required
            value={supplierNameHint}
          >
            <option value="">请选择供应商</option>
            {supplierOptions.map((supplierName) => <option key={supplierName} value={supplierName}>{supplierName}</option>)}
          </select>
          <small>有些退货单不印厂家名称；这里的选择作为正式退货归属，OCR 不再猜厂家。</small>
        </label>
      ) : null}
      <div className={`raw-material-mobile-capture-actions ${hasPages ? "has-pages" : ""}`}>
        {hasPages ? (
          <section className="raw-material-mobile-captured-pages" aria-label={`已添加 ${capturedPages.length} 页送货单`}>
            <div>
              <strong>已拍 {capturedPages.length} 页</strong>
              <span>请确认同一张{isSupplierReturn ? "退货单" : "送货单"}的页面没有遗漏</span>
              {capturedPages.some(page => page.documentSourceFile) ? <span>原 PDF 整份留档，只识别预览中保留的页面。</span> : null}
            </div>
            <button disabled={disabled} onClick={onDeliveryNotePagesClear} type="button">清空重拍</button>
          </section>
        ) : null}
        {hasPages ? (
          <div className="raw-material-mobile-capture-previews" aria-label={`${isSupplierReturn ? "退货单" : "送货单"}逐页预览`}>
            {capturedPages.map((page, index) => {
              const previewUrl = getDeliveryNoteCapturePreviewUrl(page);
              const isPdf = String(page?.mimeType || page?.sourceMimeType).toLowerCase() === "application/pdf";
              return (
                <article key={`${page.captureId || "capture"}-${index}-${page.fileName || "page"}`}>
                  <button
                    aria-label={`查看${isSupplierReturn ? "退货单" : "送货单"}第 ${index + 1} 页大图`}
                    className="raw-material-mobile-capture-preview-open"
                    disabled={!previewUrl}
                    onClick={() => setPreviewPageIndex(index)}
                    type="button"
                  >
                    {isPdf ? (
                      <span className="raw-material-mobile-capture-pdf"><FileImageOutlined aria-hidden="true" />PDF</span>
                    ) : (
                      <img alt={`${isSupplierReturn ? "退货单" : "送货单"}第 ${index + 1} 页缩略图`} src={previewUrl} />
                    )}
                    <strong>第 {index + 1} 页</strong>
                  </button>
                  <button
                    aria-label={`删除${isSupplierReturn ? "退货单" : "送货单"}第 ${index + 1} 页`}
                    className="raw-material-mobile-capture-preview-remove"
                    disabled={disabled}
                    onClick={() => {
                      if (previewPageIndex === index) setPreviewPageIndex(null);
                      onDeliveryNotePageRemove?.(index);
                    }}
                    type="button"
                  >
                    <CloseOutlined aria-hidden="true" />
                  </button>
                </article>
              );
            })}
          </div>
        ) : null}
        <label className={`raw-material-mobile-camera ${disabled ? "is-disabled" : ""}`}>
          <i><CameraOutlined aria-hidden="true" /></i>
          <span><strong>{deliveryNoteOcrLoading ? "正在处理" : hasPages ? "还有第二页" : "拍照上传"}</strong><small>{hasPages ? "继续拍下一页" : `打开相机拍${isSupplierReturn ? "退货单" : "送货单"}`}</small></span>
          <input
            accept="image/jpeg,image/png,image/bmp"
            capture="environment"
            disabled={disabled}
            hidden
            onChange={onDeliveryNotePageSelect}
            type="file"
          />
        </label>
        <label className={`raw-material-mobile-gallery ${disabled ? "is-disabled" : ""}`}>
          <i><FileImageOutlined aria-hidden="true" /></i>
          <span><strong>{hasPages ? "从相册加页" : "照片上传"}</strong><small>{hasPages ? "可继续添加" : "选相册照片或 PDF"}</small></span>
          <input
            accept="image/png,image/jpeg,image/bmp,application/pdf"
            disabled={disabled}
            hidden
            multiple
            onChange={onDeliveryNotePageSelect}
            type="file"
          />
        </label>
      </div>
      {hasPages ? (
        <button
          className="raw-material-mobile-start-ocr"
          disabled={disabled}
          onClick={onDeliveryNoteRecognize}
          type="button"
        >
          {deliveryNoteOcrLoading ? (deliveryNoteOcrProgress || `正在识别整张${isSupplierReturn ? "退货单" : "送货单"}…`) : capturedPages.length === 1 ? "没有第二页，开始识别" : `开始识别 ${capturedPages.length} 页`}
        </button>
      ) : null}
      {deliveryNoteOcrResult ? <p className="raw-material-mobile-success" role="status">{deliveryNoteOcrResult}</p> : null}
      {deliveryNoteOcrError ? (
        <div className="raw-material-mobile-action-message is-danger" role="alert">
          <ExclamationCircleOutlined aria-hidden="true" />
          <div><strong>这张{isSupplierReturn ? "退货单" : "送货单"}没有识别成功</strong><span>{deliveryNoteOcrError}</span></div>
        </div>
      ) : null}
      {previewPage ? (
        <div className="raw-material-mobile-source-modal raw-material-mobile-capture-preview-modal" role="dialog" aria-modal="true" aria-label={`送货单第 ${previewPageIndex + 1} 页预览`}>
          <header>
            <strong>送货单 · 第 {previewPageIndex + 1} 页</strong>
            <button aria-label="关闭送货单预览" onClick={() => setPreviewPageIndex(null)} type="button"><CloseOutlined aria-hidden="true" /></button>
          </header>
          <div>
            {String(previewPage.mimeType || previewPage.sourceMimeType).toLowerCase() === "application/pdf" ? (
              <iframe src={getDeliveryNoteCapturePreviewUrl(previewPage)} title={`送货单第 ${previewPageIndex + 1} 页 PDF 预览`} />
            ) : (
              <img alt={`送货单第 ${previewPageIndex + 1} 页预览`} src={getDeliveryNoteCapturePreviewUrl(previewPage)} />
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function getDeliveryNoteCapturePreviewUrl(page = {}) {
  return String(page.contentDataUrl || page.sourceContentDataUrl || "");
}

function ReceivingProgress({ currentStep, isSupplierReturn = false }) {
  const steps = RAW_MATERIAL_RECEIVING_STEPS;
  return (
    <ol className={`raw-material-mobile-steps ${isSupplierReturn ? "is-return" : ""}`} aria-label={isSupplierReturn ? "原材料退货进度" : "原材料收货进度"}>
      {steps.map(([label, Icon], index) => {
        const stepNumber = index + 1;
        const state = currentStep > stepNumber ? "done" : currentStep === stepNumber ? "active" : "pending";
        return (
          <li className={state} key={label}>
            <span><Icon aria-hidden="true" /></span>
            <small>{label}</small>
          </li>
        );
      })}
    </ol>
  );
}

function MobileReviewSaved({ onHome, selected }) {
  return (
    <section className="raw-material-mobile-stage-sheet raw-material-mobile-result-sheet" aria-label="核对已保存">
      <div className="raw-material-mobile-result-banner is-success" role="status">
        <CheckCircleOutlined aria-hidden="true" />
        <div><strong>核对已保存</strong><span>待办公室电脑打印卷标</span></div>
      </div>
      <dl className="raw-material-mobile-result-facts">
        <div><dt>供应商</dt><dd>{selected.supplierName}</dd></div>
        <div><dt>收货单</dt><dd>{formatRawMaterialDeliveryNoteNo(selected)}</dd></div>
        <div><dt>合计</dt><dd>{formatCompletedReceipt(selected)}</dd></div>
      </dl>
      <div className="raw-material-mobile-result-actions">
        <span />
        <button onClick={onHome} type="button">继续拍下一张</button>
      </div>
    </section>
  );
}

function MobileReceiveResult({ onHome, selected }) {
  const rolls = selected.rolls ?? [];
  const availableCount = rolls.filter(roll => roll.inventoryStatus === "可用").length;
  return (
    <section className="raw-material-mobile-stage-sheet raw-material-mobile-result-sheet" aria-label="原材料入库完成">
      <div className="raw-material-mobile-result-banner is-success">
        <CheckCircleOutlined aria-hidden="true" />
        <strong>{rolls.filter(hasConfirmedRawMaterialAttachment).length} 卷全部入库完成</strong>
      </div>
      <dl className="raw-material-mobile-result-facts">
        <div><dt>供应商</dt><dd>{selected.supplierName || "供应商待确认"}</dd></div>
        <div><dt>收货单</dt><dd>{formatRawMaterialDeliveryNoteNo(selected)}</dd></div>
        <div><dt>可用库存</dt><dd>{availableCount} 卷</dd></div>
      </dl>
      <div className="raw-material-mobile-result-actions">
        <span />
        <button onClick={onHome} type="button">继续拍下一张</button>
      </div>
    </section>
  );
}

function MobileReturnComplete({ onHome, selected }) {
  const itemCount = Number(selected?.rollCount) || selected?.ocrLines?.reduce((total, line) => total + (Number(line?.values?.rollCount) || 0), 0) || 0;
  const totalWeightKg = Number(selected?.totalWeightKg) || 0;
  const amount = Number(selected?.amount) || 0;
  return (
    <section className="raw-material-mobile-stage-sheet raw-material-mobile-result-sheet" aria-label="退货单已复核">
      <div className="raw-material-mobile-result-banner is-success">
        <CheckCircleOutlined aria-hidden="true" />
        <div>
          <strong>退货单已复核</strong>
          <span>本单只保存退货复核和原单证据，不进入原材料入库流程。</span>
        </div>
      </div>
      <dl className="raw-material-mobile-result-facts">
        <div><dt>供应商</dt><dd>{selected?.supplierName || "供应商待确认"}</dd></div>
        <div><dt>退货单</dt><dd>{formatRawMaterialDeliveryNoteNo(selected)}</dd></div>
        <div><dt>退货合计</dt><dd>{itemCount} 件 · {totalWeightKg} kg</dd></div>
        <div><dt>票面金额</dt><dd>{amount}</dd></div>
        <div><dt>后续处理</dt><dd>不生成进货卷码、标签和库存；作为负数厂家对账依据</dd></div>
      </dl>
      <div className="raw-material-mobile-result-actions">
        <span />
        <button onClick={onHome} type="button">继续拍下一张</button>
      </div>
    </section>
  );
}

function MobileActionMessage({ message }) {
  if (!message) return null;
  return (
    <div className={`raw-material-mobile-action-message is-${message.tone || "warning"}`} role={message.tone === "danger" ? "alert" : "status"}>
      <ExclamationCircleOutlined aria-hidden="true" />
      <div><strong>{message.title || "需要处理"}</strong><span>{message.body || ""}</span></div>
    </div>
  );
}

function formatCompletionTime(record = {}) {
  const value = String(record.completedAt || record.updatedAt || record.receivedAt || "").trim();
  if (!value) return "已完成";
  // Stored relative text and time-only values cannot establish the completion day.
  if (!/^\d{4}-\d{2}-\d{2}(?:$|[T\s])/u.test(value)) return "完成时间待核实";
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/iu.test(value);
  if (zoned) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "完成时间待核实";
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(date);
  }
  return value.slice(0, 16).replace("T", " ");
}

function getRecordActionLabel(record) {
  return record.documentDirection === "supplier_return" ? "核对退货明细" : "核对全部卷材";
}

function getRecordUnit(record) {
  return record?.documentDirection === "supplier_return" ? "件" : "卷";
}

function formatCompletedReceipt(record) {
  const isReturn = record.documentDirection === "supplier_return";
  const count = record.rollCount || record.rolls?.length || 0;
  const kg = Number(record.totalWeightKg);
  const weight = Number.isFinite(kg) && kg !== 0 ? `${isReturn ? Math.abs(kg) : kg}kg` : "未填重量";
  return `${isReturn ? "退货" : "收货"} ${count} ${getRecordUnit(record)} ${weight}`;
}

function getMobileStageForRecord(record) {
  const step = getReceivingStep(record);
  if (record?.documentDirection === "supplier_return" && step === 5) return "return-complete";
  if (step === 2) return "review";
  if (step === 5) return "receive-complete";
  return "home";
}

function getStageLabel(stage) {
  return {
    "review-saved": "已核对",
    "receive-complete": "收货完成",
    "return-complete": "退货已复核",
  }[stage] || "处理中";
}

export function getReceivingStep(selected) {
  if (!selected) return 1;
  if (canReviewRawMaterialInbound(selected)) return 2;
  if (selected.documentDirection === "supplier_return" && selected.status === "退货单已复核") return 5;
  if (canPrintRawMaterialLabels(selected)) return 3;
  if (canConfirmRawMaterialAttachment(selected)) return 4;
  const rolls = selected.rolls ?? [];
  if (rolls.some((roll) => (
    roll.labelStatus === "已打印待贴标"
    || roll.labelStatus === "标签或实物不符/待确认"
    || roll.inventoryStatus === "待确认"
  ))) return 4;
  if (rolls.length && rolls.every(hasConfirmedRawMaterialAttachment)) return 5;
  return 1;
}
