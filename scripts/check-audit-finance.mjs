import assert from "node:assert/strict";
import { createApiSharedServiceRegistry } from "../server/apiSharedServiceRegistry.mjs";
import { createLocalFulfillmentActionTransactionRepository, buildRecordFulfillmentActionTransactionQuery } from "../server/fulfillmentActionTransactionRepository.mjs";
import { createLocalStatementExportRepository } from "../server/statementExportRepository.mjs";
import { createLocalStatementPaymentTransactionRepository } from "../server/statementPaymentTransactionRepository.mjs";
import { buildStatementDetail, buildVerifiedStatementImage } from "../server/services/statementDetailProjectionService.mjs";
import { exactPaymentFixture, exactPaymentBody } from "./helpers/statementExactPaymentFixture.mjs";
import { getOfficeStatementDetail, handleOfficeStatementVariance } from "../src/services/officeStatementApiClient.js";
import { allocationNotice, reviewBalance, pendingOverpayment } from "../docs/prototypes/raw-material-roll-inventory-review/src/statement-balance.js";

const registry = createApiSharedServiceRegistry();
const operatorId = "U-OFFICE-A";
const dates = ["2026-11-11", "2026-11-12", "2026-12-01"];
function createWorkspace(cycle = "月结", rate = 0.386) {
  const amount = Math.round(rate * 10000);
  const workspace = {
    orderLines: dates.map((_, index) => ({ id: `O${index}`, orderId: `ORDER-${index}`, customerId: "C1", qty: 10000, amount, productName: "3037", orderType: "common_stock" })),
    fulfillments: dates.map((_, index) => ({ id: `F${index}`, orderLineId: `O${index}`, customerId: "C1", method: "快递快运", revision: 1,
      status: "已出库", physicalOutboundAt: "2026-11-10T12:00:00Z", physicalOutboundDocumentId: `P${index}`, expectedQty: 10000, actualQty: 10000 })),
    priceSnapshots: dates.map((_, index) => ({ id: `PS${index}`, orderLineId: `O${index}`, snapshotType: "confirmation", bagPrice: rate,
      printPrice: 0, chargeableQty: 10000, finalAmount: amount, versionNo: 1, createdAt: "2026-11-01T00:00:00Z" })),
    customers: [{ id: "C1", name: "合成测试", settlementCycle: cycle, debt: 0 }], statements: [], statementLines: [], paymentRecords: [],
    varianceRecords: [], operationLogs: [], todos: [], statementExportFiles: [],
    statementExportRepository: createLocalStatementExportRepository(),
    statementPaymentTransactionRepository: createLocalStatementPaymentTransactionRepository(),
    fulfillmentActionTransactionRepository: createLocalFulfillmentActionTransactionRepository(),
  };
  const local = workspace.fulfillmentActionTransactionRepository.recordFulfillmentAction;
  workspace.fulfillmentActionTransactionRepository.recordFulfillmentAction = input => {
    const query = buildRecordFulfillmentActionTransactionQuery(input);
    assert.match(query.text, /variance_amount = CASE WHEN EXCLUDED.receivable_amount/);
    if (input.statementCandidate.periodEvidence.orderId) {
      assert.match(query.text, /sl.statement_id=statements.id AND ol.order_id=/);
      assert.match(query.text, /period_end = GREATEST/);
    } else assert.match(query.text, /period_start <= .*period_end >=/);
    if (input.statementCandidate.periodEvidence.priorRevision === null) assert.match(query.text, /btrim\(settlement_cycle\)/);
    else assert.match(query.text, /bool_and\(b.id=/);
    return local(input);
  };
  return workspace;
}
const deliver = async (workspace, index, date = dates[index]) => registry.fulfillmentActionCommandService.updateFulfillmentStatus({
  workspace, operatorId, fulfillmentId: `F${index}`, action: "确认已拉走",
  body: { expectedRevision: 1, idempotencyKey: `finance-audit-ship-${index}`, confirmedFinalDelivery: true, actualHandoffAt: date + "T12:00:00Z" },
});

let exportId = 0;
async function checkOutputs(workspace, unpaid, rate) {
  const statement = workspace.statements[0];
  assert.equal(buildStatementDetail(workspace, statement).currentUnpaid, unpaid);
  assert.equal(buildVerifiedStatementImage(workspace, statement, String(statement.revision)).response.currentUnpaid, unpaid);
  const { response } = await registry.statementCommunicationCommandService.previewStatement({ workspace, operatorId,
    statementId: statement.id, body: { idempotencyKey: `audit-export-${++exportId}`, previewType: "customer_send" } });
  assert.equal(response.summary.variance, unpaid);
  const file = workspace.statementExportFiles.find(row => row.downloadToken === response.downloadToken);
  // The workbook writer stores each XML member uncompressed in the XLSX archive.
  const xml = Buffer.from(file.content, "base64").toString();
  assert.ok(xml.includes(`<c r="F6" s="${unpaid ? 9 : 8}"><v>${unpaid}</v></c>`));
  assert.ok(xml.includes(`<c r="I3" s="13"><v>${rate}</v></c>`));
  assert.ok(xml.includes('<numFmt numFmtId="166" formatCode="&quot;¥&quot;#,##0.00##"/>'));
  assert.ok(xml.includes('<xf numFmtId="166"'));
  return xml;
}

const monthly = createWorkspace();
await deliver(monthly, 0);
assert.equal(monthly.statements[0].variance, 3860);
await checkOutputs(monthly, 3860, 0.386);
monthly.statements[0].variance = 0; // Existing records with the old draft default.
await checkOutputs(monthly, 3860, 0.386);
await deliver(monthly, 1);
assert.equal(monthly.statements.length, 1);
assert.equal(monthly.statements[0].period, "2026-11-01 至 2026-11-30");
assert.equal(monthly.statements[0].variance, 7720);
await checkOutputs(monthly, 7720, 0.386);
await deliver(monthly, 2);
assert.equal(monthly.statements.length, 2);
assert.equal(monthly.statements[0].period, "2026-12-01 至 2026-12-31");
assert.equal(monthly.statements[1].receivable, 7720);

// 每单结清：同一天的不同订单不得合账，第一单发送、收款也不能阻断第二单。
for (const first of ["open", "sent", "paid"]) {
  const w = createWorkspace("每单结清");
  const one = await deliver(w, 0);
  if (first === "sent") w.statements[0].lastSentAt = "2026-11-11T12:01:00Z";
  if (first === "paid") {
    const result = await registry.statementFinancialCommandService.recordPayment({ workspace: w, statementId: w.statements[0].id, operatorId,
      body: { amount: 3860, method: "wechat", expectedRevision: 1, remark: "合成到账", idempotencyKey: "order-paid-1" } });
    assert.ok(result.response);
  }
  const frozen = structuredClone(w.statements[0]);
  const two = await deliver(w, 1, dates[0]);
  assert.notEqual(one.response.statementId, two.response.statementId);
  assert.deepEqual(w.statements[1], frozen);
  assert.deepEqual(w.statements.map(row => [row.lineIds, row.receivable]), [[["O1"], 3860], [["O0"], 3860]]);
  assert.equal((await deliver(w, 1, dates[0])).response.replayed, true);
  assert.equal(w.statementLines.length, 2);
}

// A cycle edit must not silently convert a prior order bill to a period bill.
for (const cycle of ["月结", "周结", "日结", "10天一结"]) {
  const w = createWorkspace("每单结清");
  await deliver(w, 0);
  const original = structuredClone(w.statements[0]);
  w.customers[0].settlementCycle = cycle;
  await assert.rejects(deliver(w, 1, dates[0]), { code: "FULFILLMENT_BILLING_CYCLE_CONFLICT" });
  assert.deepEqual(w.statements, [original]);
  assert.equal(w.statementLines.length, 1);
  assert.equal(w.fulfillments.find(row => row.id === "F1").status, "已出库");
  const next = await deliver(w, 2);
  assert.notEqual(next.response.statementId, original.id);
  assert.deepEqual(w.statements.find(row => row.id === original.id), original);
}

{
  const w = createWorkspace("月结");
  const original = createWorkspace("每单结清");
  await deliver(original, 0);
  const sent = { ...original.statements[0], lastSentAt: "2026-11-11T12:01:00Z" };
  const repo = w.fulfillmentActionTransactionRepository;
  const save = repo.recordFulfillmentAction;
  repo.recordFulfillmentAction = input => {
    w.statements.push(sent);
    return save(input);
  };
  await assert.rejects(deliver(w, 1), { code: "BUSINESS_WRITE_CONFLICT" });
  assert.deepEqual(w.statements, [sent]);
  assert.equal(w.statementLines.length, 0);
}

// Different lines + split shipments on one order. A late report may expand either end.
{
  const w = createWorkspace("每单结清");
  w.orderLines[1].orderId = w.orderLines[0].orderId;
  Object.assign(w.fulfillments[0], { expectedQty: 6000, actualQty: 6000 });
  Object.assign(w.fulfillments[2], { orderLineId: "O0", expectedQty: 4000, actualQty: 4000 });
  await deliver(w, 0, dates[1]);
  await deliver(w, 1, dates[0]);
  await deliver(w, 2);
  assert.equal(w.statements.length, 1);
  assert.deepEqual(w.statements[0].lineIds, ["O0", "O1"]);
  assert.equal(w.statements[0].period, "2026-11-11 至 2026-12-01");
  assert.equal(w.statements[0].receivable, 7720);
  assert.equal(w.statementLines.length, 3);
  await checkOutputs(w, 7720, 0.386);
}
{
  const w = createWorkspace("每单结清");
  w.orderLines[1].orderId = w.orderLines[0].orderId;
  await deliver(w, 0);
  w.statements[0].lastSentAt = "2026-11-11T12:01:00Z";
  await assert.rejects(deliver(w, 1), { code: "FULFILLMENT_BILLING_PERIOD_CLOSED" });
  w.statements[0].lastSentAt = "";
  w.statements[0].lineIds.push("O2");
  await assert.rejects(deliver(w, 1), { code: "FULFILLMENT_STATEMENT_PERIOD_AMBIGUOUS" });
  delete w.orderLines[1].orderId;
  await assert.rejects(deliver(w, 1), { code: "FULFILLMENT_BILLING_ORDER_REQUIRED" });
  assert.equal(w.statementLines.length, 1);
  assert.equal(w.statements[0].receivable, 3860);
}
for (const change of ["cycle", "order", "sent", "paid", "revision"]) {
  const w = createWorkspace("每单结清");
  w.orderLines[1].orderId = w.orderLines[0].orderId;
  await deliver(w, 0);
  const repo = w.fulfillmentActionTransactionRepository;
  const save = repo.recordFulfillmentAction;
  repo.recordFulfillmentAction = input => {
    if (change === "cycle") w.customers[0].settlementCycle = "月结";
    if (change === "order") w.orderLines[1].orderId = "OTHER";
    if (change === "sent") w.statements[0].lastSentAt = "2026-11-11T12:01:00Z";
    if (change === "paid") w.statements[0].received = 100;
    if (change === "revision") w.statements[0].revision++;
    return save(input);
  };
  await assert.rejects(deliver(w, 1), { code: "BUSINESS_WRITE_CONFLICT" });
  assert.equal(w.fulfillments.find(f => f.id === "F1").status, "已出库");
  assert.equal(w.statementLines.length, 1);
  assert.equal(w.statements[0].receivable, 3860);
}

const daily = createWorkspace("每单结清", 0.3867);
await deliver(daily, 0);
await checkOutputs(daily, 3867, 0.3867);
await deliver(daily, 1);
assert.equal(daily.statements.length, 2);
daily.priceSnapshots = [];
assert.match(await checkOutputs(daily, 3867, 0.3867), /分摊均价/);
// Existing customer records keep their original cycle text for the SQL guard.
for (const [cycle, end] of [["周结", "17"], ["每7天结一次", "17"], ["10天一结", "20"]]) {
  const w = createWorkspace(cycle);
  await deliver(w, 0);
  await deliver(w, 1);
  assert.deepEqual(w.statements.map(s => [s.period, s.receivable]), [[`2026-11-11 至 2026-11-${end}`, 7720]]);
  assert.equal(w.customers[0].settlementCycle, cycle);
}
{
  const w = createWorkspace("看情况结");
  await assert.rejects(deliver(w, 0), { code: "CUSTOMER_SETTLEMENT_CYCLE_INVALID" });
  assert.equal(w.statements.length, 0);
  assert.equal(w.fulfillments[0].status, "已出库");
}
const weekly = createWorkspace("7天一结");
await deliver(weekly, 0);
assert.equal(weekly.statements[0].period, "2026-11-11 至 2026-11-17");
weekly.statements[0].sent = true;
await assert.rejects(deliver(weekly, 1), { code: "FULFILLMENT_BILLING_PERIOD_CLOSED" });
assert.equal(weekly.statements[0].receivable, 3860);
Object.assign(weekly.statements[0], { sent: false, lastSentAt: "2026-11-11T13:00:00Z" });
await assert.rejects(deliver(weekly, 1), { code: "FULFILLMENT_BILLING_PERIOD_CLOSED" });
assert.equal(weekly.statements.length, 1);

for (const amount of [3860, 3800]) {
  const w = createWorkspace();
  await deliver(w, 0);
  const paid = await registry.statementFinancialCommandService.recordPayment({ workspace: w, statementId: w.statements[0].id, operatorId,
    body: { amount, method: "wechat", expectedRevision: 1, remark: "合成到账", roundingReasonKind: "抹零头", idempotencyKey: "test-paid-0001" } });
  assert.ok(paid.response, JSON.stringify(paid));
  await checkOutputs(w, 0, 0.386);
}

const corrected = exactPaymentFixture();
const statement = corrected.statements[0];
statement.correctedAfterSendAt = "2026-10-03T00:00:00Z";
Object.assign(corrected.statementConfirmationRecords[0], { confirmedAt: "2026-10-02T00:00:00Z", content: "旧账单80元" });
const settle = () => registry.statementFinancialCommandService.settleExactPayment({ workspace: corrected,
  statementId: statement.id, operatorId, body: exactPaymentBody(), actionPermissions: ["statement.exact_payment.settle"] });
for (const resend of [false, true]) {
  if (resend) corrected.statementSendRecords.push({ ...corrected.statementSendRecords[0], sendRecordId: "SEND-NEW", sentAt: "2026-10-04T00:00:00Z" });
  const detail = buildStatementDetail(corrected, statement);
  assert.equal(detail.needsResendAfterCorrection, !resend);
  assert.equal(detail.confirmationRecords.length, 1);
  assert.equal(detail.customerConfirmationStatus, "");
  await assert.rejects(settle(), { code: "STATEMENT_CORRECTION_REPLY_REQUIRED" });
  assert.equal(corrected.statementWriteOffRecords.length, 0);
}
corrected.statementConfirmationRecords[0].sendRecordId = "SEND-NEW";
await assert.rejects(settle(), { code: "STATEMENT_CORRECTION_REPLY_REQUIRED" });
Object.assign(corrected.statementConfirmationRecords[0], { confirmedAt: "2026-10-05T00:00:00Z", content: "新账单100元" });
assert.equal((await settle()).response.writeOffRecord.receiptConfirmation.sendRecordId, "SEND-NEW");

const excess = { id: "S1", revision: 5, receivable: 3860, received: 4000, offsetTargets: [{ statementId: "S2", period: "10月", revision: 4, unpaid: 150 }] };
const credit = { id: "S3", revision: 2, receivable: 80, received: 0, availableCredits: [{ creditId: "CR1", statementId: "S1", remaining: 140 }] };
assert.equal(pendingOverpayment(excess), 140);
const details = {
  ...credit, received: 80, variance: 0, overpaymentAmount: 0, offsetTargets: excess.offsetTargets,
  incomingOffsets: [{ sourceStatementId: "S1", amount: 80, operatorId, recordedAt: "2026-10-05T00:00:00Z", varianceRecordId: "VR1" }],
};
const records = [{ varianceRecordId: "VR2", fundsMovement: { kind: "apply_credit", creditId: "CR1", creditStatementId: "S1", creditAfterCents: 6000 } }];
const { detail } = await getOfficeStatementDetail({ statementId: details.id }, {
  serverRequired: true, fetchImpl: async () => new Response(JSON.stringify({ statement: details, varianceRecords: records })),
});
for (const key of ["overpaymentAmount", "availableCredits", "offsetTargets", "incomingOffsets"]) assert.deepEqual(detail[key], details[key]);
assert.deepEqual(detail.varianceRecords, records);
assert.match(allocationNotice({ ...detail, varianceRecords: [] }), /授权结算与核销/);
assert.match(allocationNotice({ ...detail, incomingOffsets: [] }), /授权结算与核销/);
assert.equal(allocationNotice(excess), "");
const attachment = { ownerType: "statement", ownerId: "S1", purpose: "payment_screenshot", status: "uploaded", hasContent: true,
  fileType: "image", mimeType: "image/png", attachmentId: "REFUND-1", fileName: "合成凭证.png" };
assert.throws(() => reviewBalance(excess, "overpayment_refund", { refundMethod: "cash", attachment: { ...attachment, ownerId: "other" } }));
assert.throws(() => reviewBalance(excess, "overpayment_offset", { targetStatementId: "other" }));
for (const [bill, handlingResult, fields, expected] of [
  [excess, "overpayment_refund", { refundMethod: "wechat", attachment }, { varianceAmount: 140, refundMethod: "wechat", attachmentIds: ["REFUND-1"] }],
  [excess, "overpayment_credit", {}, { varianceAmount: 140 }],
  [excess, "overpayment_offset", { targetStatementId: "S2" }, { varianceAmount: 140, targetStatementId: "S2", targetRevision: 4 }],
  [credit, "apply_credit", { creditId: "CR1" }, { varianceAmount: 80, creditId: "CR1", expectedCreditRemaining: 140 }],
]) {
  const review = reviewBalance(bill, handlingResult, fields);
  assert.deepEqual(review.input, expected);
  let body;
  await handleOfficeStatementVariance({ statement: bill, handlingResult, ...review.input, idempotencyKey: "test-finance-review" },
    { serverRequired: true, fetchImpl: async (_, options) => { body = JSON.parse(options.body); return new Response("{}"); } });
  assert.equal(body.handlingResult, handlingResult);
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(body[key], value);
}
console.log("PASS finance audit: delivered balance, per-order, monthly and cross-period grouping, XLSX values and formats, corrected evidence, credit/refund/offset UI requests.");
