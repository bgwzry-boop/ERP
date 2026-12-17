import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createLocalBusinessDecisionEvidenceRepository } from "../server/businessDecisionEvidenceRepository.mjs";
import { createLocalStatementPaymentTransactionRepository } from "../server/statementPaymentTransactionRepository.mjs";
import { createLocalStatementSettlementTransactionRepository, buildHandleStatementVarianceTransactionQuery } from "../server/statementSettlementTransactionRepository.mjs";
import { createStatementFinancialCommandService } from "../server/services/statementFinancialCommandService.mjs";
import { statementFundsView } from "../server/services/statementFundsService.mjs";
import { getStatementCustomers } from "../server/seedData.mjs";
import { mapStatementCustomerSummaryToLocal } from "../src/services/officeStatementSelectors.js";
import { normalizeCoreWorkspaceState } from "../server/coreWorkspaceReadRepository.mjs";
import { operationalReadWorkspace } from "../server/services/operationalReadWorkspace.mjs";
import { markStatementSent, recordStatementCustomerConfirmation, confirmStatementPayment, confirmStatementVariance, confirmStatementWriteOff, getStatementWriteOffBlocker } from "../src/state/officeStatementActions.js";
import { statementVarianceLabel, resolveStatementVarianceHandling } from "../shared/statementVarianceCatalog.js";

const operatorId = "U-OFFICE-A";
const now = () => "2026-12-13T10:30:00.000Z";
const service = createStatementFinancialCommandService({
  now, confirmStatementPayment, confirmStatementVariance, confirmStatementWriteOff, getStatementWriteOffBlocker,
  buildOperationLog: (_, input) => ({ id: randomUUID(), occurredAt: now(), ...input }),
  buildTodo: (_, input) => ({ id: randomUUID(), ...input }),
  findStatement: (w, id) => w.statements.find(row => row.id === id),
  findAttachment: (w, id) => w.attachments.find(row => row.attachmentId === id),
  nextId: () => randomUUID(),
  businessDecisionEvidenceService: {
    prepareDecision(input) {
      return { record: {
        id: randomUUID(), decisionScope: input.decisionScope, businessType: "statement", businessId: input.businessId,
        decisionType: "delegated", decisionMakerEmployeeId: "ERP-MOTHER", decisionMakerEmployeeNoSnapshot: "031",
        decisionMakerNameSnapshot: "负责人", decisionChannel: "wechat", decisionContent: { summary: "审批多收处理" },
        authorizationId: "AUTH-STATEMENT", authorizationSnapshot: { authorizationId: "AUTH-STATEMENT", maxAmount: 50000 },
        authorizationBasis: "已批准", amountSnapshot: input.authorizationAmount, currency: "CNY", evidenceAttachmentIds: [],
        enteredByUserId: operatorId, decidedAt: now(), enteredAt: now(), status: "active", lateEntry: false, revision: 1,
        operationLogId: input.operationLogId, createdAt: now(), updatedAt: now(),
      }, attachmentLinks: [] };
    },
    toProjection: record => record,
  },
});
const bill = (id, receivable, customerId = "C002") => ({
  id, customerId, receivable, received: 0, variance: receivable, revision: 1, status: "已发送待回款",
});
const payment = (workspace, amount, expectedRevision, statementId = "A") => service.recordPayment({
  workspace, statementId, operatorId, body: { amount, expectedRevision, idempotencyKey: randomUUID(),
    method: "wechat", remark: "银行回单", attachmentIds: statementId === "A" ? ["PAY"] : [] },
});
const handle = (workspace, handlingResult, options = {}, statementId = "A") => service.handleVariance({
  workspace, operatorId, statementId, body: { handlingResult, reason: "与客户核实后处理", expectedRevision: statementId === "A" ? 2 : 1,
    idempotencyKey: randomUUID(), ...options },
});
async function setup() {
  const repo = createLocalStatementSettlementTransactionRepository();
  const commit = repo.handleStatementVariance;
  repo.handleStatementVariance = input => {
    const { text, values } = buildHandleStatementVarianceTransactionQuery(input);
    const indexes = new Set(Array.from(text.matchAll(/\$(\d+)/g), m => Number(m[1])));
    assert.equal(indexes.size, values.length);
    assert.equal(Math.max(...indexes), values.length);
    return commit(input);
  };
  const workspace = {
    statements: [bill("A", 3860), bill("B", 200), bill("C", 100), bill("D", 800, "C003")],
    paymentRecords: [], varianceRecords: [], statementWriteOffRecords: [], operationLogs: [], operationIdempotencyRecords: [],
    todos: [], businessDecisionRecords: [], businessDecisionAuthorizations: [], attachmentLinks: [],
    attachments: ["PAY", "REFUND"].map(attachmentId => ({ attachmentId, ownerType: "statement", ownerId: "A",
      purpose: "payment_screenshot", fileType: "image", mimeType: "image/png", hasContent: true, status: "uploaded", uploadedBy: operatorId })),
    statementPaymentTransactionRepository: createLocalStatementPaymentTransactionRepository(),
    statementSettlementTransactionRepository: repo,
    businessDecisionEvidenceRepository: createLocalBusinessDecisionEvidenceRepository(),
  };
  const result = await payment(workspace, 4000, 1);
  assert.ok(result.response, result.message);
  assert.equal(workspace.statements[0].status, "多收待处理");
  assert.equal(workspace.todos[0].type, "多收待处理");
  const [summary] = getStatementCustomers({ ...workspace, customers: [] });
  assert.equal(mapStatementCustomerSummaryToLocal(summary).status, "多收待处理");
  const resent = markStatementSent(workspace.statements, "A");
  assert.equal(resent[0].status, "多收待处理");
  assert.equal(recordStatementCustomerConfirmation(resent, "A")[0].status, "多收待处理");
  const blocked = await service.writeOffStatement({ workspace, statementId: "A", operatorId, body: { expectedRevision: 2 } });
  assert.equal(blocked.code, "STATEMENT_OVERPAYMENT_REQUIRES_RESOLUTION");
  assert.equal(statementFundsView(workspace, workspace.statements[0]).overpaymentAmount, 140);
  assert.equal((await payment(workspace, 3860, 2)).code, "STATEMENT_OVERPAYMENT_REQUIRES_RESOLUTION");
  assert.equal((await handle(workspace, "carry_to_debt")).code, "STATEMENT_OVERPAYMENT_REQUIRES_RESOLUTION");
  return workspace;
}
function assertAllocated(w) {
  assert.equal(w.paymentRecords.length, 1);
  assert.equal(w.paymentRecords[0].amount, 4000);
  assert.equal(w.statements[0].received, 3860);
  assert.equal(w.statements[0].revision, 3);
  assert.equal(w.varianceRecords.length, 1);
  assert.equal(w.varianceRecords[0].amount, 140);
  assert.equal(w.todos[0].handled, true);
  assert.equal(w.businessDecisionRecords[0].amountSnapshot, 140);
}
{
  const w = await setup();
  const key = { idempotencyKey: "credit-again" };
  const result = await handle(w, "overpayment_credit", key);
  assert.ok(result.response, result.message);
  const replay = await handle(w, "overpayment_credit", key);
  assert.equal(replay.response.operationLogId, result.response.operationLogId);
  assertAllocated(w);
  assert.equal((await payment(w, 3859, 3)).code, "STATEMENT_FUNDS_ALLOCATED");
  const { creditId, remaining } = statementFundsView(w, w.statements[2]).availableCredits[0];
  assert.equal(remaining, 140);
  const args = { creditId, expectedCreditRemaining: remaining };
  assert.ok((await handle(w, "apply_credit", args, "D")).error);
  assert.ok((await handle(w, "apply_credit", args, "C")).response);
  assert.equal(w.statements[2].received, 100);
  assert.equal(statementFundsView(w, w.statements[1]).availableCredits[0].remaining, 40);
  assert.equal((await handle(w, "apply_credit", args, "B")).code, "BUSINESS_WRITE_CONFLICT");
  assert.ok((await handle(w, "apply_credit", { ...args, expectedCreditRemaining: 40 }, "B")).response);
  assert.equal(w.statements[1].received, 40);
  assert.equal(statementFundsView(w, w.statements[1]).availableCredits.length, 0);
  assert.equal(w.paymentRecords.length, 1);
}
{
  const w = await setup();
  const offset = (targetStatementId, targetRevision = 1) => handle(w, "overpayment_offset", { targetStatementId, targetRevision });
  for (const [id, version] of [["A", 2], ["B", 2], ["C", 1], ["D", 1]]) assert.ok((await offset(id, version)).error);
  assert.equal(w.varianceRecords.length, 0);
  assert.ok((await offset("B")).response);
  assertAllocated(w);
  assert.equal(w.statements[1].received, 140);
  const [entry] = statementFundsView(w, w.statements[1]).incomingOffsets;
  assert.equal(entry.sourceStatementId, "A");
  assert.equal(entry.amount, 140);
  assert.equal(statementFundsView(w, w.statements[3]).incomingOffsets.length, 0);
  assert.equal(w.statements[1].variance, 60);
  assert.equal(w.statements[1].revision, 2);
  assert.equal((await payment(w, 120, 2, "B")).code, "STATEMENT_FUNDS_ALLOCATED");
}
{
  const w = await setup();
  const refund = (...attachmentIds) => handle(w, "overpayment_refund", { refundMethod: "wechat", attachmentIds });
  assert.ok((await refund()).error);
  assert.ok((await refund("PAY")).error);
  assert.ok((await refund("MISSING")).error);
  assert.ok((await refund("REFUND")).response);
  assertAllocated(w);
  assert.equal(w.varianceRecords[0].attachmentId, "REFUND");
  const closed = await service.writeOffStatement({ workspace: w, statementId: "A", operatorId,
    body: { expectedRevision: 3, idempotencyKey: randomUUID(), confirmReason: "退款已核对" } });
  assert.ok(closed.response, closed.message);
  assert.equal(w.statements[0].status, "已核销");
  assert.equal(w.varianceRecords[0].fundsMovement.refundMethod, "wechat");
  assert.equal(statementVarianceLabel("overpayment_refund"), "登记已退款");
  assert.equal(resolveStatementVarianceHandling("overpayment_refund"), null);
}
{
  // The second request can land on a worker that did not process the receipt.
  const saved = await setup();
  const stale = {
    statements: [bill("A", 3860)], paymentRecords: [],
    coreWorkspaceReadRepository: { kind: "postgres", loadState: async () => ({ ...normalizeCoreWorkspaceState(null),
      statements: saved.statements, varianceRecords: saved.varianceRecords, todos: saved.todos }) },
    paymentRecordRepository: { kind: "postgres", loadState: async () => ({ paymentRecords: saved.paymentRecords }) },
  };
  const fresh = await operationalReadWorkspace(stale, "/api/statements/A/variance", "POST");
  assert.equal(fresh.statements[0].received, 4000);
  assert.equal(fresh.paymentRecords.length, 1);
  assert.equal(stale.statements[0].received, 0);
  assert.equal(stale.paymentRecords.length, 0);
}
console.log("F3 多收款、余额抵用、同客户冲抵、独立退款凭证、重复与过期请求验证通过。");
