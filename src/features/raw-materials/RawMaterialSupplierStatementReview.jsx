import { useEffect, useRef, useState } from "react";
import { readCompleteCollection } from "../../../shared/readCompleteCollection.js";
import { supplierPayableHold } from "../../../shared/supplierSettlementMoney.js";
import { listOfficeRawMaterialInbounds } from "../../services/officeRawMaterialLazyApi.js";
import { precheckRawMaterialSupplierStatementWorkbook } from "../../domain/rawMaterialSupplierStatementImport.js";
import { pendingSupplierAction, SupplierSettlementActionPanel, SupplierStatementUpload } from "./SupplierSettlementActions.jsx";
import { nextSupplierSettlementAction, supplierPaymentTotals } from "./supplier-settlement-model.js";
import "../../styles/features/raw-material-supplier-statement.css";

function settlementActions(props, isCurrent) {
  const { authState, currentUser, onStatementReviewDraftCreate, onStatementPeriodSave,
    onStatementReviewConfirm, onStatementConfirm, onPayableDraftGenerate, onPaymentConfirm } = props;
  const operatorId = authState?.session?.userId || currentUser?.userId;
  const receipt = { returnReceipt: true };
  return { authState, operatorId, actions: {
    async precheckSupplierStatement(file, supplierName) {
      // A receipt queue, selected inbound or stale partial page cannot support reconciliation.
      const inbounds = await readCompleteCollection((page) => listOfficeRawMaterialInbounds(
        { authState, operatorId, ...page }, { serverRequired: true },
      ), { isCurrent });
      if (!inbounds.complete) return inbounds;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const result = await precheckRawMaterialSupplierStatementWorkbook({
        bytes, fileName: file.name, supplierName, existingInbounds: inbounds.items,
      });
      const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
      const sourceFileDigest = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      return { source: "local_precheck", result: { ...result, sourceFileDigest } };
    },
    saveSupplierStatementReviewDraft: (result, idempotencyKey) => onStatementReviewDraftCreate(result, {
      ...receipt, idempotencyKey, fileName: result.fileName, supplierName: result.supplierName,
    }),
    setSupplierStatementPeriod: (id, options) => onStatementPeriodSave(id, { ...receipt, ...options }),
    confirmSupplierStatementReview: (id, decision, options) => onStatementReviewConfirm(id, { ...receipt, decision, ...options }),
    confirmSupplierStatement: (id, idempotencyKey, expectedRevision) => onStatementConfirm(id, { ...receipt, idempotencyKey, expectedRevision }),
    generateSupplierPayable: (id, idempotencyKey, expectedRevision) => onPayableDraftGenerate(id, { ...receipt, idempotencyKey, expectedRevision }),
    confirmSupplierPayment: (id, options) => onPaymentConfirm(id, { ...receipt, ...options }),
  } };
}

const money = (amount) => `¥${Number(amount).toFixed(2)}`;

export function SupplierStatementWorkspace(props) {
  const { onBack, statementReviews = [], statementReviewMeta: meta = {}, reviewState, payableState, paymentState } = props;
  const [selectedId, setSelectedId] = useState("");
  const [keyword, setKeyword] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const formal = settlementActions(props, () => mounted.current);
  const ready = meta.source === "api" && !meta.error && !meta.loading;
  const rows = ready ? statementReviews.filter((item) =>
    [item.supplierName, item.reviewId, item.fileName, item.status].some((text) => String(text || "").includes(keyword.trim()))) : [];
  const selected = rows.find((item) => item.reviewId === selectedId) || rows[0];
  const next = nextSupplierSettlementAction(selected);
  // A lost response can leave the server one step ahead. Resolve the old
  // command under its own permission, not the next operator's permission.
  const command = pendingSupplierAction(formal, selected) || next?.key;
  const permission = ["pay", "payment"].includes(command) ? paymentState
    : ["generate-payable", "payable"].includes(command) ? payableState : reviewState;
  const totals = supplierPaymentTotals(selected);
  return <section className="supplier-workspace" aria-label="供应商月结">
    <header><h2>供应商月结</h2><button type="button" onClick={onBack}>返回收货录入</button></header>
    {meta.loading ? <p role="status">正在读取供应商月结…</p> : null}
    {!ready && !meta.loading ? <p role="alert">{meta.error || "尚未获取供应商账单，请刷新后核对。"}</p> : null}
    {ready ? <div className="supplier-workspace-columns">
      <aside>
        {reviewState?.disabled === false ? <div className="supplier-upload-row">
          <p>支持白侯重1-重5、北陈批号明细和通用模板。保存复核草稿不会写库存、应付或付款。</p>
          <SupplierStatementUpload formal={formal} onSaved={(item) => { setKeyword(""); setSelectedId(item.reviewId); }} />
        </div> : null}
        <label>查找账单<input type="search" value={keyword} placeholder="供应商、单号、文件名或状态" onChange={(event) => setKeyword(event.target.value)} /></label>
        <div className="supplier-statement-review-list" aria-label="供应商月结单">
          {rows.map((item) => <button type="button" key={item.reviewId} aria-pressed={selected?.reviewId === item.reviewId}
            onClick={() => setSelectedId(item.reviewId)}>
            <strong>{item.supplierName || "供应商待核对"}</strong>
            <span>{supplierPayableHold(item) || item.paymentStatus || item.status} · {item.periodStart || "待补账期"} {item.periodEnd ? `至 ${item.periodEnd}` : ""}</span>
            <small>{item.fileName} · {item.reviewId}</small>
          </button>)}
          {!rows.length ? <p>{keyword ? "没有匹配的账单。" : "暂无供应商月结单。"}</p> : null}
        </div>
      </aside>
      {selected ? <article aria-label="月结明细">
        <h3>{selected.supplierName} · {supplierPayableHold(selected) || selected.status}</h3>
        <p>{selected.reviewId} · {selected.fileName}</p>
        <p>{selected.periodStart ? `${selected.periodStart} 至 ${selected.periodEnd}` : "账期待核对"}</p>
        <p>{selected.summaryText}</p>
        {selected.supplierPayableId ? <p>{selected.payableStatus || "待财务复核"}</p> : null}
        {selected.supplierPayableId ? <p>应付单 {selected.supplierPayableId} · 应付 {money(totals.payable)} · 已付 {money(totals.paid)} · 抹零 {money(totals.rounding)} · 未付 {money(totals.remaining)}</p> : null}
        {next && !next.key.startsWith("blocked") && permission?.disabled !== false
          ? <p role="status">当前账号没有“{next.label}”权限，请交有权限的同事处理。</p> : null}
        <fieldset className="supplier-action-scope" disabled={permission?.disabled !== false}>
          <SupplierSettlementActionPanel key={selected.reviewId} record={selected} formal={formal} />
        </fieldset>
      </article> : null}
    </div> : null}
  </section>;
}
