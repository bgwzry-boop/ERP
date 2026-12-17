import assert from "node:assert/strict";
import { createApiSharedServiceRegistry } from "../../server/apiSharedServiceRegistry.mjs";
import { createPostgresPoolClient } from "../../server/postgresPoolClient.mjs";
import { createPostgresCoreWorkspaceReadRepository } from "../../server/coreWorkspaceReadRepository.mjs";
import { createPostgresAttachmentRepository } from "../../server/attachmentRepository.mjs";
import { createPostgresBusinessDecisionEvidenceRepository } from "../../server/businessDecisionEvidenceRepository.mjs";
import { createPostgresPaymentRecordRepository } from "../../server/paymentRecordRepository.mjs";
import { createPostgresStatementPaymentTransactionRepository } from "../../server/statementPaymentTransactionRepository.mjs";
import { createPostgresStatementSettlementTransactionRepository } from "../../server/statementSettlementTransactionRepository.mjs";
import { buildStatementDetail } from "../../server/services/statementDetailProjectionService.mjs";

// Isolated database initialized with postgresLiveBusinessSeedSql. Start each
// command from a fresh read so a successful in-process mutation cannot hide
// a missing write, a lost receipt, or a stale credit balance in PostgreSQL.
export async function checkStatementFundsPersistence(pool) {
  const options = { postgresClient: createPostgresPoolClient({ pool }) };
  const reader = createPostgresCoreWorkspaceReadRepository(options);
  const decisions = createPostgresBusinessDecisionEvidenceRepository(options);
  const payments = createPostgresPaymentRecordRepository(options);
  const attachments = createPostgresAttachmentRepository(options);
  const statementPaymentTransactionRepository = createPostgresStatementPaymentTransactionRepository(options);
  const statementSettlementTransactionRepository = createPostgresStatementSettlementTransactionRepository(options);
  const { statementFinancialCommandService: service } = createApiSharedServiceRegistry();
  const operatorId = "U-MANAGER-A";
  const actionPermissions = ["business_decision.act_directly", "statement.variance.direct", "statement.variance.handle"];
  const cold = async () => ({
    ...await reader.loadState(), ...await payments.loadState(), ...await attachments.loadState(), ...await decisions.loadState(),
    statementPaymentTransactionRepository, statementSettlementTransactionRepository,
    users: [{ userId: operatorId, employeeId: "EMP-LIVE-MANAGER-001" }],
  });
  const bill = (w, id) => w.statements.find(row => row.id === id);
  const addBill = id => pool.query(`INSERT INTO statements
      (id, biz_no, customer_id, period_start, period_end, status, receivable_amount, received_amount, variance_amount, created_by)
      VALUES ($1, $1, 'C001', '2026-07-01', '2026-07-31', '待生成', 3860, 0, 3860, 'U-MANAGER-A')`, [id]);
  async function receive(statementId, amount) {
    const workspace = await cold();
    const result = await service.recordPayment({ workspace, statementId, operatorId,
      body: { idempotencyKey: "pay-" + statementId, expectedRevision: bill(workspace, statementId).revision,
        amount, method: "wechat", remark: "合成累计实收" } });
    assert.ok(result.response, result.message);
  }
  async function apply(statementId, handlingResult, data = {}, snapshot) {
    const workspace = snapshot ?? await cold();
    const body = { ...data, expectedRevision: bill(workspace, statementId).revision,
      idempotencyKey: statementId + "-" + handlingResult, handlingResult, reason: "已核实多收 140 元",
      directDecisionContent: { summary: "核对到账并确认分配" } };
    const request = { statementId, operatorId, actionPermissions, body };
    const first = await service.handleVariance({ ...request, workspace });
    assert.ok(first.response, first.message);
    const replay = await service.handleVariance({ ...request, workspace: await cold() });
    assert.equal(replay.response.varianceRecord.varianceRecordId, first.response.varianceRecord.varianceRecordId);
    return first.response.varianceRecord;
  }

  for (const kind of ["credit", "offset", "refund"]) {
    const id = "FUNDS-" + kind, target = id + "-target";
    await addBill(id);
    await addBill(target);
    await receive(id, 4000);
    const before = await cold();
    assert.equal(bill(before, id).status, "多收待处理");
    assert.equal(buildStatementDetail(before, bill(before, id)).overpaymentAmount, 140);
    if (kind === "credit") {
      await addBill("FUNDS-stale");
      const entry = await apply(id, "overpayment_credit");
      const snapshot = await cold();
      const args = { creditId: entry.varianceRecordId, expectedCreditRemaining: 140 };
      assert.equal(buildStatementDetail(snapshot, bill(snapshot, target)).availableCredits.find(c => c.creditId === args.creditId).remaining, 140);
      await apply(target, "apply_credit", args);
      await assert.rejects(apply("FUNDS-stale", "apply_credit", args, snapshot), { code: "BUSINESS_WRITE_CONFLICT" });
      assert.equal(bill(await cold(), "FUNDS-stale").received, 0);
    } else if (kind === "offset") {
      await apply(id, "overpayment_offset", { targetStatementId: target, targetRevision: bill(before, target).revision });
    } else {
      await pool.query(`INSERT INTO attachments (id,file_name,file_type,purpose,mime_type,has_content,uploaded_by,status)
        VALUES ('ATT-FUNDS-REFUND','合成退款.png','image','payment_screenshot','image/png',true,'U-MANAGER-A','uploaded')`);
      await pool.query(`INSERT INTO attachment_links (id,attachment_id,owner_type,owner_id,purpose)
        VALUES ('LINK-FUNDS-REFUND','ATT-FUNDS-REFUND','statement','FUNDS-refund','payment_screenshot')`);
      await apply(id, "overpayment_refund", { refundMethod: "wechat", attachmentIds: ["ATT-FUNDS-REFUND"] });
    }
    const final = await cold();
    const source = buildStatementDetail(final, bill(final, id), { includeAttachments: true });
    assert.equal(source.received, 3860);
    assert.equal(source.payments[0].amount, 4000);
    assert.equal(source.varianceRecords[0].fundsMovement.kind, "overpayment_" + kind);
    const todo = final.todos.find(row => row.type === "多收待处理" && (row.refId ?? row.ref) === id);
    assert.equal(todo?.handled, true);
    if (kind === "refund") {
      assert.equal(source.varianceRecords[0].attachmentId, "ATT-FUNDS-REFUND");
      continue;
    }
    const dest = buildStatementDetail(final, bill(final, target));
    assert.equal(dest.received, 140);
    assert.equal(dest.variance, 3720);
    if (kind === "credit") assert.equal(dest.varianceRecords[0].fundsMovement.creditStatementId, id);
    else assert.equal(dest.incomingOffsets[0].sourceStatementId, id);
    await receive(target, 3860);
    const payment = (await cold()).paymentRecords.find(row => row.statementId === target);
    assert.equal(payment.statementReceivedBefore, 140);
  }
  console.log("PASS statement funds PostgreSQL: original cash, refund, credit, offset, receipts and stale balance.");
}
