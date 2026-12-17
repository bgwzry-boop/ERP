import { useState } from "react";
import { uploadOfficeAttachmentFile } from "../../../../src/services/officeAttachmentApiClient.js";
import { createOfficeIdempotencyKey } from "../../../../src/services/officeApiClientCore.js";
import { hasFinancePermission, money } from "./finance-dialog-model.js";
import { pendingOverpayment, refundEvidence, refundMethods } from "./statement-balance.js";
import { requireApiResult } from "./useFinanceDialogAction.js";

export function StatementBalanceFields({ detail, handling, fields, onChange, authState, action }) {
  const [uploaded, setUploaded] = useState([]);
  const [pending, setPending] = useState(null);
  if (handling === "apply_credit") return <label>可用余额
    <select value={fields.creditId || ""} onChange={event => onChange({ creditId: event.target.value })}>
      <option value="">选择来源账单与余额</option>
      {detail.availableCredits?.map(row => <option key={row.creditId} value={row.creditId}>{row.statementId} · 可用 {money(row.remaining)}</option>)}
    </select>
  </label>;
  if (handling === "overpayment_offset") {
    const targets = (detail.offsetTargets ?? []).filter(row => row.statementId !== detail.id && row.unpaid >= pendingOverpayment(detail));
    return <label>抵补账单
      <select value={fields.targetStatementId || ""} onChange={event => onChange({ targetStatementId: event.target.value })}>
        <option value="">{targets.length ? "选择该客户另一张未收账单" : "暂无可全额抵补的账单"}</option>
        {targets.map(row => <option key={row.statementId} value={row.statementId}>{row.statementId} · {row.period} · 未收 {money(row.unpaid)}</option>)}
      </select>
    </label>;
  }
  if (handling !== "overpayment_refund") return null;
  const evidence = [...uploaded, ...(detail.attachments ?? [])].filter(row => refundEvidence(detail, row));
  function upload() {
    if (!pending) return;
    action.run(async (signal, live) => {
      const result = await uploadOfficeAttachmentFile({
        authState, ownerType: "statement", ownerId: detail.id, purpose: "payment_screenshot",
        fileType: "image", file: pending.file, contentRef: pending.key, remark: "多收款退款凭证",
      }, { serverRequired: true, idempotencyKey: pending.key, signal });
      requireApiResult(result, value => refundEvidence(detail, value.attachment));
      if (!live()) return;
      setUploaded(rows => [result.attachment, ...rows.filter(row => row.attachmentId !== result.attachment.attachmentId)]);
      onChange({ ...fields, attachment: result.attachment });
      setPending(null);
    });
  }
  return <>
    <p className="finance-warning">此处仅登记已退回客户的款项。请核对实际退款凭证，系统不会发起转账。</p>
    <div className="finance-form-grid">
      <label>退款方式<select value={fields.refundMethod || ""} onChange={event => onChange({ ...fields, refundMethod: event.target.value })}>
        <option value="">选择退款方式</option>
        {Object.entries(refundMethods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>退款凭证<select disabled={Boolean(pending)} value={fields.attachment?.attachmentId || ""} onChange={event => onChange({ ...fields, attachment: evidence.find(row => row.attachmentId === event.target.value) })}>
        <option value="">选择本单退款截图</option>
        {evidence.map(row => <option key={row.attachmentId} value={row.attachmentId}>{row.fileName}</option>)}
      </select></label>
    </div>
    {hasFinancePermission(authState, "attachment.create") && <label>添加退款截图<input type="file" accept="image/*" onChange={event => {
      const file = event.target.files?.[0];
      if (file) { setPending({ file, key: createOfficeIdempotencyKey() }); onChange({ ...fields, attachment: null }); }
      event.target.value = "";
    }} /></label>}
    {pending && <div className="finance-file"><span>{pending.file.name}</span>
      <button type="button" onClick={upload}>上传退款凭证</button>
      <button type="button" onClick={() => setPending(null)}>移除</button></div>}
  </>;
}
