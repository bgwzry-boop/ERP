import { closedStatementPaymentStatuses, isVoidedStatement } from "../../shared/statementPaymentPolicy.js";
import { statementFundsOptions } from "../../shared/statementVarianceCatalog.js";

const clean = value => String(value ?? "").trim();
const idOf = row => clean(row?.varianceRecordId ?? row?.id);
const refundMethods = new Set(["bank_transfer", "wechat", "alipay", "cash", "other"]);
const error = (message, code = "STATEMENT_FUNDS_INVALID") => ({ error: true, statusCode: 409, code, message });
function cents(value) {
  if (!["string", "number"].includes(typeof value) || !clean(value)) return null;
  const raw = Number(value) * 100, valueCents = Math.round(raw);
  return Number.isSafeInteger(valueCents) && valueCents >= 0 && valueCents < 1e14 &&
    Math.abs(valueCents - raw) < .000001 ? valueCents : null;
}

export function statementFundsView(workspace, statement) {
  const customerId = clean(statement.customerId);
  const own = (workspace.statements ?? []).filter(s => customerId && s.customerId === customerId);
  const ownIds = new Set(own.filter(s => !isVoidedStatement(s)).map(s => s.id));
  const availableCredits = [], incomingOffsets = [];
  for (const row of workspace.varianceRecords ?? []) {
    const info = row.fundsMovement;
    if (info?.kind === "overpayment_offset" && row.handlingResult === info.kind &&
        info.customerId === customerId && info.targetStatementId === statement.id && ownIds.has(row.statementId)) {
      incomingOffsets.push({ sourceStatementId: row.statementId, varianceRecordId: idOf(row),
        amount: row.amount ?? row.varianceAmount, recordedAt: info.recordedAt, operatorId: row.operatorId ?? row.createdBy });
    }
    if (row.handlingResult !== "overpayment_credit" || info?.kind !== row.handlingResult ||
        info.customerId !== customerId || !ownIds.has(row.statementId) || statement.id === row.statementId ||
        !Number.isSafeInteger(info.remainingCents) || info.remainingCents <= 0 ||
        info.remainingCents > cents(row.amount ?? row.varianceAmount)) continue;
    availableCredits.push({ creditId: idOf(row), statementId: row.statementId, remaining: info.remainingCents / 100 });
  }
  const received = cents(statement.received), receivable = cents(statement.receivable);
  const excess = received === null || receivable === null ? 0 : Math.max(0, received - receivable);
  const offsetTargets = [];
  if (excess > 0) for (const s of own) {
    if (s.id === statement.id || isVoidedStatement(s) ||
      (closedStatementPaymentStatuses.includes(s.status) && s.status !== "已确认欠款")) continue;
    const charge = cents(s.receivable), collected = cents(s.received);
    if (charge === null || collected === null || charge - collected < excess) continue;
    if (s.status === "已确认欠款" && cents(s.variance) !== charge - collected) continue;
    offsetTargets.push({ statementId: s.id, period: s.period, revision: Number(s.revision ?? 1), unpaid: (charge - collected) / 100 });
  }
  return { availableCredits, offsetTargets, incomingOffsets, overpaymentAmount: excess / 100 };
}

// Only a financial decision can allocate cash. A transfer is not a second receipt.
export function planStatementFunds({ workspace, statement, body, attachmentIds, operatorId, now }) {
  const choice = statementFundsOptions.find(o => o.value === body.handlingResult);
  if (!choice) return null;
  const received = cents(statement.received), receivable = cents(statement.receivable);
  const reason = clean(body.reason);
  if (received === null || receivable === null || !statement.customerId || !operatorId ||
      !reason || reason.length > 1000 || !clean(body.idempotencyKey)) return error("请核对账单、处理依据和提交编号。");
  if (Number(statement.revision ?? 1) !== body.expectedRevision) return error("账单已变化，请重新核对。", "BUSINESS_WRITE_CONFLICT");
  const { availableCredits, offsetTargets } = statementFundsView(workspace, statement);
  const kind = choice.value;
  const movement = { kind, customerId: statement.customerId, recordedAt: now, receivedBefore: statement.received };
  const applying = kind === "apply_credit";
  const refund = kind === "overpayment_refund";
  if (!refund && attachmentIds.length) return error("只有退款登记使用退款凭证。");
  let amount = received - receivable;
  let paymentRecordId = "";
  let target = null;
  if (applying) {
    const credit = availableCredits.find(c => c.creditId === body.creditId);
    if (amount >= 0 || !credit || cents(credit.remaining) !== cents(body.expectedCreditRemaining)) {
      return error("可抵余额或本单未收金额已变化，请刷新核对。", "BUSINESS_WRITE_CONFLICT");
    }
    const before = cents(credit.remaining);
    amount = Math.min(-amount, before);
    Object.assign(movement, { creditId: credit.creditId, creditStatementId: credit.statementId,
      creditBeforeCents: before, creditAfterCents: before - amount });
  } else {
    if (amount <= 0) return error("当前账单没有可处理的多收款。");
    const payments = (workspace.paymentRecords ?? []).filter(p => p.statementId === statement.id &&
      p.customerId === statement.customerId && ["confirmed", "recorded"].includes(p.status) && cents(p.amount) === received)
      .sort((a, b) => clean(b.createdAt ?? b.paidAt).localeCompare(clean(a.createdAt ?? a.paidAt)));
    paymentRecordId = clean(payments[0]?.paymentRecordId ?? payments[0]?.id);
    if (!paymentRecordId || (workspace.varianceRecords ?? []).some(r => r.paymentRecordId === paymentRecordId && r.fundsMovement)) {
      return error("未找到本次多收对应的有效实收记录，或该笔已处理。");
    }
    if (refund) {
      if (!refundMethods.has(body.refundMethod) || attachmentIds.length !== 1) return error("请填写实际退款方式并提供一张本账单的退款凭证。");
      if ((workspace.varianceRecords ?? []).some(r => r.attachmentId === attachmentIds[0] && r.handlingResult === kind) ||
          (workspace.paymentRecords ?? []).some(p => (p.attachmentIds ?? []).includes(attachmentIds[0]))) return error("请上传独立退款凭证，不能重复使用到账凭证。");
      movement.refundMethod = body.refundMethod;
    } else if (kind === "overpayment_credit") {
      movement.remainingCents = amount;
    } else {
      const match = offsetTargets.find(t => t.statementId === body.targetStatementId && t.revision === body.targetRevision);
      if (!match) return error("请核对同一客户的待补账单、未收金额和版本。", "BUSINESS_WRITE_CONFLICT");
      const other = workspace.statements.find(s => s.id === match.statementId);
      const balance = cents(match.unpaid) - amount;
      const debt = other.status === "已确认欠款";
      target = { id: other.id, revision: match.revision + 1, customerId: other.customerId,
        received: (cents(other.received) + amount) / 100, variance: balance / 100, receivable: other.receivable,
        status: debt ? (balance ? "已确认欠款" : "已结清") : "收款待确认", varianceHandling: "", varianceHandledAt: "" };
      Object.assign(movement, { targetStatementId: other.id, targetRevision: match.revision,
        targetReceivedBefore: other.received, targetStatusBefore: other.status });
    }
  }
  const net = applying ? received + amount : receivable;
  return { choice, paymentRecordId, movement, target, amount: amount / 100, reason,
    statement: { ...statement, received: net / 100, variance: (receivable - net) / 100,
      varianceHandling: "", varianceHandledAt: "", status: "收款待确认" } };
}

export function applyFundsSideEffects(workspace, record, target, operatorId) {
  const move = record?.fundsMovement;
  if (!move) return;
  const conflict = () => { throw Object.assign(new Error("关联账单或客户余额已变化，请刷新核对。"), { statusCode: 409, code: "BUSINESS_WRITE_CONFLICT" }); };
  if (move.kind === "apply_credit") {
    const credit = workspace.varianceRecords.find(v => idOf(v) === move.creditId);
    if (credit?.fundsMovement?.remainingCents !== move.creditBeforeCents || credit.fundsMovement.customerId !== move.customerId) conflict();
    workspace.varianceRecords = workspace.varianceRecords.map(v => v === credit ?
      { ...credit, fundsMovement: { ...credit.fundsMovement, remainingCents: move.creditAfterCents } } : v);
    return;
  }
  if (target) {
    const row = workspace.statements.find(s => s.id === target.id);
    if (!row || row.customerId !== move.customerId || Number(row.revision ?? 1) !== move.targetRevision ||
        row.status !== move.targetStatusBefore || Number(row.received) !== Number(move.targetReceivedBefore)) conflict();
    workspace.statements = workspace.statements.map(s => s === row ? { ...s, ...target } : s);
  }
  workspace.todos = (workspace.todos ?? []).map(t => t.type === "多收待处理" && !t.handled &&
    (t.refId ?? t.ref) === record.statementId ? { ...t, handled: true, handledAt: move.recordedAt, handledBy: operatorId, handlingResult: record.handlingResult } : t);
}
