import { hasConfirmedRawMaterialAttachment } from "../../../shared/rawMaterialReceiptStage.js";
import { rawMaterialLabelColor } from "../../../shared/rawMaterialLabelVerification.js";
import {
  ArrowLeftOutlined,
  CameraOutlined,
  CheckCircleOutlined,
  CloseOutlined,
  ExclamationCircleOutlined,
  FileImageOutlined,
  PrinterOutlined,
  TagOutlined,
} from "@ant-design/icons";
import { useMemo, useRef, useState } from "react";
import {
  canConfirmRawMaterialAttachment,
  canPrintRawMaterialLabels,
  canReviewRawMaterialInbound,
  formatRawMaterialDeliveryNoteNo,
} from "../../domain/rawMaterialInboundListState.js";
import { RawMaterialCode39 } from "./RawMaterialLabelPrintSheet.jsx";
import { formatRawMaterialMobileSpec, rawMaterialRollSpecHeader, rawMaterialRollWidthCm } from "../../../shared/rawMaterialSpec.js";
import { evaluateRawMaterialOneClickInbound } from "../../domain/rawMaterialWholeRollPolicy.js";

export const RAW_MATERIAL_RECEIVING_STEPS = [
  ["拍单", CameraOutlined],
  ["核对", CheckCircleOutlined],
  ["打印", PrinterOutlined],
  ["贴标", TagOutlined],
];

const RAW_MATERIAL_RETURN_STEPS = [
  ["拍单", CameraOutlined],
  ["核对", CheckCircleOutlined],
  ["完成", CheckCircleOutlined],
];

export function RawMaterialMobileReceiving({
  attachState,
  capturedPages = [],
  documentDirectionHint = "supplier_delivery",
  deliveryNoteOcrError,
  deliveryNoteOcrLoading,
  deliveryNoteOcrProgress,
  deliveryNoteOcrResult,
  mobileMessage,
  mobileStage = "home",
  onAttach,
  onOneClickInbound,
  onDeliveryNoteRecognize,
  onDeliveryNotePageSelect,
  onDeliveryNotePageRemove,
  onDeliveryNotePagesClear,
  onDocumentDirectionHintChange,
  onDeferPrint,
  onPrint,
  onStageChange,
  printState,
  printerDeviceQa = {},
  records = [],
  recordsLoading = false,
  reviewState,
  selected,
  supplierNameHint = "",
  supplierOptions = [],
  onSupplierNameHintChange,
}) {
  const pendingRecords = useMemo(
    () => records.filter((item) => {
      if (item.status === "已作废") return false;
      const step = getReceivingStep(item);
      return step >= 2 && step <= 4;
    }),
    [records],
  );
  const completedRecords = useMemo(
    () => records.filter((item) => item.status !== "已作废" && getReceivingStep(item) === 5).slice(0, 2),
    [records],
  );
  const resumableRecord = pendingRecords[0] ?? null;
  const isSupplierReturn = selected?.documentDirection === "supplier_return";
  const needsRolls = ["print", "print-success", "print-result", "attach", "receive-partial", "receive-complete", "label-deferred"].includes(mobileStage);
  const stage = !selected || (needsRolls && (isSupplierReturn || !selected.rolls?.length)) ? "home" : mobileStage;
  const currentStep = getStageStep(stage);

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

      {stage === "print" ? (
        <MobilePrintStage
          mobileMessage={mobileMessage}
          onPrint={onPrint}
          onDeferPrint={onDeferPrint}
          printState={printState}
          printerDeviceQa={printerDeviceQa}
          selected={selected}
        />
      ) : null}

      {stage === "print-success" ? (
        <MobilePrintStage
          mobileMessage={mobileMessage}
          onPrint={onPrint}
          onDeferPrint={onDeferPrint}
          onSuccessClose={() => onStageChange?.("print", selected?.id)}
          onSuccessNext={() => onStageChange?.("attach", selected?.id)}
          printState={printState}
          printerDeviceQa={printerDeviceQa}
          selected={selected}
          showSuccess
        />
      ) : null}

      {stage === "print-result" ? (
        <MobilePrintResult
          message={mobileMessage}
          onHome={() => onStageChange?.("home")}
          onNext={() => onStageChange?.("print", selected?.id)}
          printerDeviceQa={printerDeviceQa}
          selected={selected}
        />
      ) : null}

      {stage === "attach" ? (
        <section className="raw-material-mobile-stage-sheet" aria-label="逐卷贴标页面">
          <StageHeading
            badge={`${countResolvedRolls(selected)}/${selected?.rolls?.length || 0}`}
            title="逐卷贴标"
          />
          <MobileLabelVerification key={selected?.id || "no-inbound"} attachState={attachState} onAttach={onAttach} onOneClickInbound={onOneClickInbound} selected={selected} />
        </section>
      ) : null}

      {stage === "receive-partial" || stage === "receive-complete" ? (
        <MobileReceiveResult
          onHome={() => onStageChange?.("home")}
          onReview={() => onStageChange?.("attach", selected?.id)}
          partial={stage === "receive-partial"}
          selected={selected}
        />
      ) : null}

      {stage === "return-complete" ? (
        <MobileReturnComplete onHome={() => onStageChange?.("home")} selected={selected} />
      ) : null}

      {stage === "label-deferred" ? (
        <MobileLabelDeferred onHome={() => onStageChange?.("home")} selected={selected} />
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
        >收货入库</button>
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
  const steps = isSupplierReturn ? RAW_MATERIAL_RETURN_STEPS : RAW_MATERIAL_RECEIVING_STEPS;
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

function StageHeading({ badge, description, title }) {
  return (
    <header className="raw-material-mobile-stage-heading">
      <div>
        <h2>{title}</h2>
        {description ? <p>{description}</p> : null}
      </div>
      {badge ? <em>{badge}</em> : null}
    </header>
  );
}

function MobilePrintStage({
  mobileMessage,
  onDeferPrint,
  onPrint,
  onSuccessClose,
  onSuccessNext,
  printState,
  printerDeviceQa,
  selected,
  showSuccess = false,
}) {
  const printer = getMobilePrinter(printerDeviceQa);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  async function runPrintAction(action) {
    if (inFlight.current || printState.disabled) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await action();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const rolls = selected?.rolls ?? [];
  const pendingRolls = rolls.filter((roll) => (
    roll.inventoryStatus !== "可用" && !String(roll.labelStatus || "").includes("已打印")
  ));
  const displayRolls = pendingRolls.length ? pendingRolls : rolls;
  const previewRoll = displayRolls[0] ?? null;
  const printedCount = (selected?.rolls ?? []).filter((roll) => String(roll.labelStatus || "").includes("已打印")).length
    || selected?.rolls?.length
    || 0;
  return (
    <section className="raw-material-mobile-stage-sheet" aria-label="卷标打印设置">
      <StageHeading
        badge={`${displayRolls.length} 张不同卷标`}
        title="打印卷标"
      />

      <section className="raw-material-mobile-label-preview" aria-label="卷料标签预览">
        <header>{selected?.supplierName || "供应商待确认"}</header>
        <div className="raw-material-mobile-label-facts">
          <span>本卷重量</span>
          <b>{previewRoll?.weightKg ? `${previewRoll.weightKg} kg` : "重量待补"}</b>
          <strong>{getRollColor(previewRoll, selected)}</strong>
          <small>{getRollSpec(previewRoll, selected)}</small>
        </div>
        <div className="raw-material-mobile-barcode-preview"><RawMaterialCode39 value={previewRoll?.id || ""} /></div>
        <footer>{previewRoll?.id || "卷码待生成"}</footer>
      </section>

      <section className="raw-material-mobile-print-list" aria-label="本次不同卷标">
        <header><h3>送货单逐卷明细</h3><span>已核对</span></header>
        {displayRolls.map((roll, index) => (
          <div key={roll.id}>
            <span>第 {index + 1} 卷</span>
            <strong>{getRollColor(roll, selected)} · {getRollSpec(roll, selected)}</strong>
            <small>{roll.weightKg ? `${roll.weightKg} kg` : "重量待补"}</small>
          </div>
        ))}
      </section>

      <MobilePrinterFacts printer={printer} printerDeviceQa={printerDeviceQa} busy={busy || showSuccess} />

      {mobileMessage ? <MobileActionMessage message={mobileMessage} /> : null}
      {!printerDeviceQa.loading && !printerDeviceQa.devices?.length ? (
        <p className="raw-material-mobile-stage-note" role="status">{printerDeviceQa.error || "暂无已验收的 76×130 标签机，可回办公室电脑打印。"}</p>
      ) : null}
      <button
        className="raw-material-mobile-next"
        disabled={busy || printState.disabled || printerDeviceQa.loading || !printer.ready || pendingRolls.length === 0}
        onClick={() => printer.ready && pendingRolls.length > 0 && runPrintAction(() => onPrint(undefined, undefined, printer))}
        type="button"
      >
        <PrinterOutlined aria-hidden="true" /> {pendingRolls.length ? `打印 ${pendingRolls.length} 张卷标` : "卷标已打印"}
      </button>
      {pendingRolls.length && selected?.status === "已复核待打印标签" ? (
        <button
          className="raw-material-mobile-defer-print"
          disabled={busy || printState.disabled}
          onClick={() => runPrintAction(onDeferPrint)}
          type="button"
        >暂不打印，保存为待补标</button>
      ) : null}
      <p className="raw-material-mobile-defer-note">每卷独立卷码已经生成。暂缓打印后卷料保存在待补标区，补打并贴标核对前不计入可用库存。</p>
      {showSuccess ? (
        <div className="raw-material-mobile-print-success" role="dialog" aria-modal="true" aria-label="打印完成">
          <section>
            <button aria-label="关闭打印完成提示" onClick={onSuccessClose} type="button"><CloseOutlined aria-hidden="true" /></button>
            <CheckCircleOutlined aria-hidden="true" />
            <strong>{printedCount} 张卷标已打印</strong>
            <span>{printer.name}</span>
            <button className="primary" onClick={onSuccessNext} type="button">开始贴标</button>
          </section>
        </div>
      ) : null}
    </section>
  );
}

function MobilePrinterFacts({ printer, printerDeviceQa, busy }) {
  const devices = printerDeviceQa.devices ?? [];
  return (
    <section className="raw-material-mobile-printer-facts" aria-label="打印设备">
      <i><PrinterOutlined aria-hidden="true" /></i>
      <div>
        <select aria-label="选择已验收的卷标打印机" disabled={busy || printerDeviceQa.loading || !devices.length}
          value={printer.id} onChange={event => printerDeviceQa.select?.(event.target.value)}>
          <option value="">{printerDeviceQa.loading ? "正在读取标签机…" : "请选择标签机"}</option>
          {devices.map(device => <option key={device.printDeviceId} value={device.printDeviceId}>{device.name} · {device.printDeviceId}</option>)}
        </select>
        {printer.ready ? <span>请在系统打印窗口选择同一台标签机。</span> : null}
      </div>
      <button type="button" disabled={busy || printerDeviceQa.loading} onClick={printerDeviceQa.refresh}>刷新</button>
    </section>
  );
}

function MobilePrintResult({ message, onHome, onNext, printerDeviceQa, selected, success = false }) {
  const printer = getMobilePrinter(printerDeviceQa);
  const printedRolls = (selected?.rolls ?? []).filter((roll) => (
    roll.inventoryStatus === "可用" || String(roll.labelStatus || "").includes("已打印")
  ));
  const count = printedRolls.length || selected?.rolls?.length || 0;
  return (
    <section className="raw-material-mobile-stage-sheet raw-material-mobile-result-sheet" aria-label={success ? "打印完成" : "打印未确认"}>
      <div className={`raw-material-mobile-result-banner ${success ? "is-success" : "is-warning"}`}>
        {success ? <CheckCircleOutlined aria-hidden="true" /> : <ExclamationCircleOutlined aria-hidden="true" />}
        <div>
          <strong>{success ? `${count} 张不同卷标已确认输出` : "本次打印没有确认成功"}</strong>
          <span>{success ? "每卷只有一张当前有效标签，打印设备和操作人已由后台记录。" : message?.body || "库存状态没有改变，可以检查设备后重试。"}</span>
        </div>
      </div>
      <dl className="raw-material-mobile-result-facts">
        <div><dt>收货单</dt><dd>{formatRawMaterialDeliveryNoteNo(selected)}</dd></div>
        <div><dt>打印机</dt><dd>{printer.name}</dd></div>
        <div><dt>标签数</dt><dd>{count} 张不同卷标</dd></div>
        <div><dt>下一步</dt><dd>{success ? "到实物旁逐卷贴标" : message?.receiptPending ? "刷新核对打印记录" : "检查连接后重新打印"}</dd></div>
      </dl>
      <div className="raw-material-mobile-result-actions">
        <button onClick={onHome} type="button">返回首页</button>
        {!message?.receiptPending ? <button onClick={onNext} type="button">{success ? "开始逐卷贴标" : "重新打印"}</button> : null}
      </div>
    </section>
  );
}

function MobileLabelVerification({ attachState, onAttach, onOneClickInbound, selected }) {
  const [location, setLocation] = useState("原料库-待上架区");
  const [mismatchRollId, setMismatchRollId] = useState("");
  const [mismatchDrafts, setMismatchDrafts] = useState({});
  const [submittingRollId, setSubmittingRollId] = useState("");
  const rolls = selected?.rolls ?? [];
  const oneClickGate = evaluateRawMaterialOneClickInbound(selected);

  async function submitRoll(roll, matchResult, draft = {}) {
    if (!roll || attachState.disabled || submittingRollId) return;
    setSubmittingRollId(roll.id);
    try {
      const updatedInbound = await onAttach?.({
        rollId: roll.id,
        expectedLabelVersion: draft.expectedLabelVersion ?? Math.max(1, Number(roll.labelVersion) || 1),
        matchResult,
        checkedWeightKg: draft.checkedWeightKg ?? roll.weightKg ?? "",
        checkedColor: draft.checkedColor ?? rawMaterialLabelColor(roll, selected),
        checkedSpec: draft.checkedSpec ?? roll.spec ?? selected?.spec ?? "",
        location: matchResult === "mismatched" ? "原料隔离区" : location,
        verificationNote: draft.verificationNote ?? "",
      });
      if (!updatedInbound?.id) return;
      setMismatchRollId("");
    } finally {
      setSubmittingRollId("");
    }
  }

  function openMismatch(roll) {
    setMismatchRollId(roll.id);
    setMismatchDrafts((current) => ({
      ...current,
      [roll.id]: current[roll.id] ?? {
        expectedLabelVersion: Math.max(1, Number(roll.labelVersion) || 1),
        checkedWeightKg: roll.weightKg ?? "",
        checkedColor: rawMaterialLabelColor(roll, selected),
        checkedSpec: roll.spec ?? selected?.spec ?? "",
        verificationNote: "",
      },
    }));
  }

  function updateMismatch(rollId, key, value) {
    setMismatchDrafts((current) => ({
      ...current,
      [rollId]: { ...(current[rollId] ?? {}), [key]: value },
    }));
  }

  async function submitAllPending() {
    if (attachState.disabled || submittingRollId || !oneClickGate.allowed) return;
    setSubmittingRollId("__all__");
    try {
      await onOneClickInbound?.({
        location,
        verificationNote: "办公室确认本单已贴齐，一键入库。",
      });
    } finally {
      setSubmittingRollId("");
    }
  }

  if (!rolls.length) {
    return <p className="raw-material-mobile-error" role="alert">这张收货单还没有生成卷料明细，暂时不能贴标。</p>;
  }

  return (
    <section className="raw-material-mobile-verification" aria-label="逐卷无序贴标">
      <label className="raw-material-mobile-location">收货位置
        <select onChange={(event) => setLocation(event.target.value)} value={location}>
          <option value="原料库-待上架区">原料库-待上架区</option>
          <option value="原料库-可用区">原料库-可用区</option>
          <option value="原料隔离区">原料隔离区</option>
        </select>
      </label>
      <button
        className="raw-material-mobile-attach-all"
        disabled={attachState.disabled || Boolean(submittingRollId) || !oneClickGate.allowed}
        onClick={submitAllPending}
        title={oneClickGate.blocker}
        type="button"
      >
        <CheckCircleOutlined aria-hidden="true" /> {submittingRollId === "__all__" ? "正在入库…" : "本单已贴齐/一键入库"}
      </button>
      {oneClickGate.blocker ? <p className="raw-material-mobile-error" role="status">{oneClickGate.blocker}</p> : null}
      <div className="raw-material-mobile-roll-list">
        {rolls.map((roll, index) => {
          const completed = hasConfirmedRawMaterialAttachment(roll);
          const mismatch = roll.labelStatus === "标签或实物不符/待确认";
          const pending = roll.labelStatus === "已打印待贴标" && !completed;
          const missingWidth = !rawMaterialRollWidthCm(roll, selected);
          const draft = mismatchDrafts[roll.id] ?? {};
          const editingMismatch = mismatchRollId === roll.id;
          const submitting = submittingRollId === roll.id;
          return (
            <article className={completed ? "is-complete" : mismatch ? "is-blocked" : pending ? "is-pending" : "is-blocked"} key={roll.id}>
              <header>
                <div>
                  <span>第 {index + 1} 卷</span>
                  <strong>{roll.id}</strong>
                </div>
                <em>{completed ? "已确认" : mismatch ? "异常已隔离" : pending ? (missingWidth ? "宽幅待核对" : "待贴标") : roll.labelStatus || "待处理"}</em>
              </header>
              <p>{getRollColor(roll, selected)} · {getRollSpec(roll, selected)} · {roll.weightKg ? `${roll.weightKg} kg` : "重量待补"}</p>
              {mismatch ? <small className="raw-material-mobile-roll-warning">这一卷已隔离，不影响其他正确卷继续入库。</small> : null}
              {!completed && pending ? (
                <div className="raw-material-mobile-roll-actions">
                  <button disabled={missingWidth || attachState.disabled || Boolean(submittingRollId)} onClick={() => submitRoll(roll, "matched")} type="button">
                    <CheckCircleOutlined aria-hidden="true" /> {submitting ? "提交中…" : "确认已贴"}
                  </button>
                  <button disabled={attachState.disabled || Boolean(submittingRollId)} onClick={() => openMismatch(roll)} type="button">
                    <ExclamationCircleOutlined aria-hidden="true" /> 标签/实物不符
                  </button>
                </div>
              ) : null}
              {editingMismatch ? (
                <form onSubmit={(event) => { event.preventDefault(); submitRoll(roll, "mismatched", draft); }}>
                  <p role="alert">只隔离这一卷，其他正确卷可以继续确认。</p>
                  <div>
                    <label>实物重量<input min="0" onChange={(event) => updateMismatch(roll.id, "checkedWeightKg", event.target.value)} step="0.001" type="number" value={draft.checkedWeightKg ?? ""} /></label>
                    <label>实物颜色<input onChange={(event) => updateMismatch(roll.id, "checkedColor", event.target.value)} value={draft.checkedColor ?? ""} /></label>
                    <label>实物规格<input onChange={(event) => updateMismatch(roll.id, "checkedSpec", event.target.value)} value={draft.checkedSpec ?? ""} /></label>
                  </div>
                  <label>不符说明<textarea onChange={(event) => updateMismatch(roll.id, "verificationNote", event.target.value)} placeholder="写清哪里不一致" value={draft.verificationNote ?? ""} /></label>
                  <footer>
                    <button onClick={() => setMismatchRollId("")} type="button">取消</button>
                    <button disabled={!String(draft.verificationNote || "").trim() || Boolean(submittingRollId)} type="submit">确认隔离这卷</button>
                  </footer>
                </form>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}

function MobileReceiveResult({ onHome, onReview, partial, selected }) {
  const rolls = selected?.rolls ?? [];
  const confirmedCount = rolls.filter(hasConfirmedRawMaterialAttachment).length;
  const availableCount = rolls.filter((roll) => roll.inventoryStatus === "可用").length;
  const mismatchCount = rolls.filter((roll) => roll.labelStatus === "标签或实物不符/待确认").length;
  return (
    <section className="raw-material-mobile-stage-sheet raw-material-mobile-result-sheet" aria-label={partial ? "部分卷已入库" : "原材料入库完成"}>
      <div className={`raw-material-mobile-result-banner ${partial ? "is-warning" : "is-success"}`}>
        {partial ? <ExclamationCircleOutlined aria-hidden="true" /> : <CheckCircleOutlined aria-hidden="true" />}
        <div>
          <strong>{partial ? `${confirmedCount} 卷已入库，${mismatchCount} 卷已隔离` : `${confirmedCount} 卷全部入库完成`}</strong>
          <span>{partial ? "异常卷单独等待处理，其他卷的收货确认已保留。" : "标签、实物、操作人和时间均已由后台留痕。"}</span>
        </div>
      </div>
      <dl className="raw-material-mobile-result-facts">
        <div><dt>供应商</dt><dd>{selected?.supplierName || "供应商待确认"}</dd></div>
        <div><dt>收货单</dt><dd>{formatRawMaterialDeliveryNoteNo(selected)}</dd></div>
        <div><dt>可用库存</dt><dd>{availableCount} 卷</dd></div>
        <div><dt>异常隔离</dt><dd>{mismatchCount} 卷</dd></div>
      </dl>
      <div className="raw-material-mobile-result-actions">
        {partial ? <button onClick={onReview} type="button">查看贴标清单</button> : <span />}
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

function MobileLabelDeferred({ onHome, selected }) {
  const rollCount = selected?.rolls?.length || Number(selected?.rollCount) || 0;
  return (
    <section className="raw-material-mobile-stage-sheet raw-material-mobile-result-sheet" aria-label="卷标待补打">
      <div className="raw-material-mobile-result-banner is-warning">
        <CheckCircleOutlined aria-hidden="true" />
        <div>
          <strong>{rollCount} 卷已保存，标签待补打</strong>
          <span>每卷独立卷码已经生成，原单和核对记录也已保存。</span>
        </div>
      </div>
      <dl className="raw-material-mobile-result-facts">
        <div><dt>供应商</dt><dd>{selected?.supplierName || "供应商待确认"}</dd></div>
        <div><dt>收货单</dt><dd>{formatRawMaterialDeliveryNoteNo(selected)}</dd></div>
        <div><dt>卷码</dt><dd>{rollCount} 个独立编号</dd></div>
        <div><dt>当前库位</dt><dd>原料待补标区</dd></div>
        <div><dt>库存状态</dt><dd>补打并贴标核对前不可领料</dd></div>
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

function getMobilePrinter(printerDeviceQa = {}) {
  const devices = printerDeviceQa.devices ?? [];
  const selectedDevice = devices.find((item) => item.printDeviceId === printerDeviceQa.selectedDeviceId) ?? null;
  const record = selectedDevice && printerDeviceQa.latestRecord?.printDeviceId === selectedDevice.printDeviceId
    ? printerDeviceQa.latestRecord : selectedDevice?.latestFieldTestRecord;
  const accepted = Boolean(selectedDevice
    && record?.printDeviceId === selectedDevice.printDeviceId
    && record?.summary?.acceptance?.ready === true);
  const mobilePrinterReady = Boolean(selectedDevice?.status === "active" && accepted
    && !printerDeviceQa.loading && !printerDeviceQa.error);
  return {
    id: selectedDevice?.printDeviceId || "",
    name: selectedDevice?.name || "未选择打印机",
    ready: mobilePrinterReady,
  };
}

function getRollColor(roll = {}, selected = {}) {
  return rawMaterialLabelColor(roll, selected) || "颜色待补";
}

function getRollSpec(roll = {}, selected = {}) {
  const value = roll.spec || roll.specRaw || roll.specDisplay || rawMaterialRollSpecHeader(roll, selected).spec || "";
  return formatRawMaterialMobileSpec(value) || "规格待补";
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

function countResolvedRolls(selected = {}) {
  return (selected.rolls ?? []).filter((roll) => (
    hasConfirmedRawMaterialAttachment(roll) || roll.labelStatus === "标签或实物不符/待确认"
  )).length;
}

function getRecordActionLabel(record) {
  const step = getReceivingStep(record);
  if (step === 2) return record?.documentDirection === "supplier_return" ? "核对退货明细" : "核对全部卷材";
  if (step === 3) return record?.status === "已入库待补打标签" ? "补打卷标" : "打印卷标";
  if (step === 4) {
    return (record.rolls ?? []).some((roll) => roll.labelStatus === "已打印待贴标")
      ? "继续贴标"
      : "查看隔离卷";
  }
  return "查看";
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
  if (step === 3) return "print";
  if (step === 4) return "attach";
  if (step === 5) return "receive-complete";
  return "home";
}

function getStageLabel(stage) {
  return {
    attach: "第 4 步",
    print: "第 3 步",
    "print-result": "打印待重试",
    "print-success": "打印完成",
    "receive-complete": "收货完成",
    "receive-partial": "部分完成",
    "return-complete": "退货已复核",
    "label-deferred": "已保存待补标",
  }[stage] || "处理中";
}

function getStageStep(stage) {
  if (stage === "return-complete") return 3;
  if (stage === "label-deferred" || stage === "print" || stage === "print-result") return 3;
  if (stage === "print-success" || stage === "attach" || stage === "receive-partial" || stage === "receive-complete") return 4;
  return 1;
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
