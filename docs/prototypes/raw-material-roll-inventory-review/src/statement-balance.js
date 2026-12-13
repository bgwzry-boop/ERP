import { getStatementPaymentBlocker } from "../../../../shared/statementPaymentPolicy.js";
import { optionalFinancialAmount } from "../../../../src/services/officeStatementSelectors.js";
import { money } from "./finance-dialog-model.js";

export const refundMethods = Object.freeze({
  wechat: "微信", alipay: "支付宝", bank_transfer: "银行转账", cash: "现金", other: "其他",
});

const cents = value => Math.round(Number(value) * 100);

export function pendingOverpayment(detail) {
  const received = optionalFinancialAmount(detail.received);
  const receivable = optionalFinancialAmount(detail.receivable);
  return received === null || receivable === null ? 0 : Math.max(0, cents(received) - cents(receivable)) / 100;
}

export function allocationNotice(detail) {
  const hasAllocation = detail.incomingOffsets?.length || detail.varianceRecords?.some(row => row.fundsMovement);
  if (!hasAllocation || getStatementPaymentBlocker(detail) || pendingOverpayment(detail) > 0) return "";
  const receivable = optionalFinancialAmount(detail.receivable);
  const received = optionalFinancialAmount(detail.received);
  if (receivable === null || received === null) return "";
  const intro = "本期累计实收已计入款项分配或抵扣，请勿重复登记。";
  return cents(received) === cents(receivable)
    ? intro + "请核对差额与结清记录。没有与本期实收一致的到账凭证时，请由有权人员办理「授权结算与核销」。"
    : intro + "如有新增到账，登记时应包含本期已分配或抵扣的金额。";
}

export function refundEvidence(detail, row) {
  return Boolean(row?.attachmentId && row.ownerType === "statement" && row.ownerId === detail.id
    && row.purpose === "payment_screenshot" && row.status === "uploaded" && row.hasContent === true
    && row.fileType === "image" && row.mimeType?.startsWith("image/")
    && !detail.payments?.some(payment => payment.attachmentIds?.includes(row.attachmentId))
    && !detail.varianceRecords?.some(record => record.handlingResult === "overpayment_refund" && record.attachmentId === row.attachmentId));
}

// Freeze the destination, amount and revision together before the confirmation
// screen. Neither the review nor a retry can pick a different bill or credit.
export function reviewBalance(detail, handling, fields) {
  const overpaid = pendingOverpayment(detail);
  if (handling === "apply_credit") {
    const credit = detail.availableCredits?.find(row => row.creditId === fields.creditId);
    const unpaid = cents(detail.receivable) - cents(detail.received);
    if (!credit || !(credit.remaining > 0) || unpaid <= 0) throw new Error("请选择当前可用余额，并核对本期未收。");
    const used = Math.min(unpaid, cents(credit.remaining));
    return {
      input: { creditId: credit.creditId, expectedCreditRemaining: Number(credit.remaining), varianceAmount: used / 100 },
      summary: `从 ${credit.statementId} 的余额抵扣 ${money(used / 100)}，抵扣后该笔余额 ${money((cents(credit.remaining) - used) / 100)}，本期未收 ${money((unpaid - used) / 100)}。`,
    };
  }
  if (!overpaid) return null;
  const base = { varianceAmount: overpaid };
  if (handling === "overpayment_credit") {
    return { input: base, summary: `将多收的 ${money(overpaid)} 全额转入该客户余额。` };
  }
  if (handling === "overpayment_offset") {
    const target = detail.offsetTargets?.find(row => row.statementId === fields.targetStatementId);
    if (!target || target.statementId === detail.id || !(target.unpaid >= overpaid) || !(target.revision > 0))
      throw new Error("请选择该客户未收金额足够的另一张账单。");
    return {
      input: { ...base, targetStatementId: target.statementId, targetRevision: target.revision },
      summary: `抵补 ${target.statementId}（${target.period}）${money(overpaid)}，该账单将剩余未收 ${money((cents(target.unpaid) - cents(overpaid)) / 100)}。`,
    };
  }
  if (handling === "overpayment_refund") {
    if (!Object.hasOwn(refundMethods, fields.refundMethod) || !refundEvidence(detail, fields.attachment))
      throw new Error("请选择实际退款方式，并上传或选择本单退款凭证。");
    return {
      input: { ...base, refundMethod: fields.refundMethod, attachmentIds: [fields.attachment.attachmentId] },
      summary: `通过${refundMethods[fields.refundMethod]}退回 ${money(overpaid)}，退款凭证为 ${fields.attachment.fileName}。本次只登记已完成的退款。`,
    };
  }
  throw new Error("请选择多收款去向。");
}
