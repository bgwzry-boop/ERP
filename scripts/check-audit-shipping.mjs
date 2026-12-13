// 合成数据，全程内存，不连接打印机、网络或数据库。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createApiSharedServiceRegistry } from "../server/apiSharedServiceRegistry.mjs";
import { createLocalBusinessDecisionEvidenceRepository } from "../server/businessDecisionEvidenceRepository.mjs";
import { createLocalFulfillmentActionTransactionRepository } from "../server/fulfillmentActionTransactionRepository.mjs";
import { buildNoteCorrectionQuery } from "../server/fulfillmentNoteCorrectionTransaction.mjs";
import { createFulfillmentNoteCorrectionService } from "../server/services/fulfillmentNoteCorrectionService.mjs";
import { getOfficeFulfillment, listOfficeFulfillments, correctOfficeFulfillmentNote } from "../src/services/officeFulfillmentApiClient.js";

const { fulfillmentPrintCommandService: service, fulfillmentReadProjectionService: projection,
  fulfillmentActionCommandService: actions } = createApiSharedServiceRegistry();
const planner = createFulfillmentNoteCorrectionService({ findInventoryItem: (workspace, id) => workspace.inventories.find(item => item.id === id) });
const timestamp = "2026-11-04T06:00:00Z";
const device = { printDeviceId: "PRN", status: "active", supportedDocumentTypes: ["pickup_note"],
  defaultDocumentTypes: ["pickup_note"], settings: { driverMode: "browser_download" } };

function setup({ delivered = false, deducted = 0, orderType = "现货有货", expectedQty = 100, actualQty = expectedQty, freeQty = 0 } = {}) {
  const chargeableQty = actualQty - freeQty;
  const amount = chargeableQty * 0.4;
  const workspace = {
    customers: [{ id: "C", name: "合成客户" }],
    orderLines: [{ id: "L", customerId: "C", qty: expectedQty, orderType, status: "待出库" }],
    fulfillments: [{ id: "F", orderLineId: "L", customerId: "C", customerSnapshot: { name: "合成客户" }, method: "自提",
      status: delivered ? "已交付" : "待出库", expectedQty, actualQty, receiverName: "王师傅", revision: 1,
      stockDeductedAt: deducted ? timestamp : "", stockDeductionNote: deducted ? "已扣库存 100 个" : "",
      physicalOutboundAt: delivered ? timestamp : "", finalDeliveryAt: delivered ? timestamp : "" }],
    inventoryReservations: [], inventories: [{ id: "I", inStock: 150, reserved: 0, locked: 0, pending: 0 }],
    inventoryLedgers: deducted ? [{ inventoryItemId: "I", sourceType: "fulfillment_note_print", sourceId: "F", qtyChange: -deducted }] : [],
    printRecords: [{ id: "PR", printRecordId: "PR", targetType: "fulfillment", targetId: "F", documentType: "pickup_note",
      status: "printed", printedAt: timestamp, createdAt: timestamp }],
    paperOutboundDocuments: [{ id: "P", fulfillmentId: "F", printRecordId: "PR", instructionQty: expectedQty, status: "已打印待交库房",
      documentType: "pickup_note", documentVersion: 1, revision: 1 }],
    statements: delivered ? [{ id: "ST", status: "待生成", received: 0, receivable: amount, revision: 1, lineIds: ["L"] }] : [],
    statementLines: delivered ? [{ id: "SL", statementId: "ST", orderLineId: "L", fulfillmentId: "F", revision: 1,
      deliveredQty: actualQty, freeQty, chargeableQty, amount, finalAmount: amount }] : [],
    priceSnapshots: [{ id: "PRICE", orderLineId: "L", snapshotType: "confirmation", versionNo: 1, createdAt: timestamp,
      bagPrice: 0.4, printPrice: 0, chargeableQty: expectedQty, finalAmount: expectedQty * 0.4 }],
    fulfillmentActionTransactionRepository: createLocalFulfillmentActionTransactionRepository(),
    printDeviceRepository: { getDefaultPrintDevice: async () => device, listPrintDevices: async () => [device] },
    printJobRepository: { createPrintJob: ({ printJob }) => ({ printJob }) },
    operationLogs: [], packages: [], printJobs: [], todos: [], fulfillmentExceptions: [],
  };
  return { workspace, fulfillmentId: "F", operatorId: "U-OFFICE-A" };
}
const correction = (request, fields) => ({ ...request, body: {
  expectedRevision: 1, reason: "合成核对", idempotencyKey: "audit-correction", ...fields,
} });
const reprint = request => service.printFulfillment({ ...request, body: {
  printAction: "reprint", documentType: "pickup_note", previousPrintRecordId: "PR", reprintReason: "已核对", idempotencyKey: "audit-reprint",
} });
const hold = (id, orderLineId, qty) => ({ id, inventoryItemId: "I", orderLineId, qty, status: "生效", revision: 1 });
const commit = (workspace, plan) => workspace.fulfillmentActionTransactionRepository.recordNoteCorrection({ workspace, plan });

// S1 同一库存项上多笔占用和别单并存。重复提交不能再次释放。
for (const deducted of [0, 40]) {
  const request = setup({ deducted });
  const w = request.workspace;
  w.inventoryReservations = [hold("A", "L", 50), hold("B", "L", 50 - deducted), hold("X", "OTHER", 50)];
  w.inventories[0].reserved = 150 - deducted;
  const command = correction(request, { voidWhole: true });
  const { plan } = planner.planFulfillmentNoteCorrection(command);
  const query = buildNoteCorrectionQuery(plan);
  assert.match(query.text, /UPDATE inventory_reservations r SET reserved_qty = 0/);
  assert.deepEqual(query.orderLineLockIds, ["L"]);
  const saved = await service.correctFulfillmentNote(command);
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(await service.correctFulfillmentNote(command), saved);
  assert.deepEqual(w.inventoryReservations.map(row => row.qty), [0, 0, 50]);
  assert.equal(w.inventoryReservations[2].status, "生效");
  assert.deepEqual([w.inventories[0].inStock, w.inventories[0].reserved], [150 + deducted, 50]);
  assert.equal(w.inventoryLedgers.filter(row => row.changeType === "取消出库释放占用").length, 2);
  assert.equal(w.paperOutboundDocuments[0].status, "已作废");
  assert.equal(w.fulfillments[0].status, "已取消");
}
{
  const request = setup();
  const w = request.workspace;
  w.inventoryReservations.push(hold("A", "L", 100));
  w.inventories[0].reserved = 100;
  const command = correction(request, { voidWhole: true });
  const { plan } = planner.planFulfillmentNoteCorrection(command);
  w.inventoryReservations[0].revision++;
  await assert.rejects(commit(w, plan), { code: "NOTE_CORRECTION_CHANGED" });
  w.fulfillments.push({ id: "OTHER-BATCH", orderLineId: "L", status: "待出库" });
  assert.equal((await service.correctFulfillmentNote(command)).code, "FULFILLMENT_RESERVATION_AMBIGUOUS");
  assert.equal((await actions.cancelFulfillment(command)).code, "FULFILLMENT_RESERVATION_AMBIGUOUS");
  assert.deepEqual([w.printRecords[0].status, w.inventories[0].reserved, w.inventoryLedgers.length], ["printed", 100, 0]);
}

// S2 只能动用可用量。确认前占用变化时整笔回滚。
for (const available of [0, 5, 30]) {
  const request = setup({ delivered: true, deducted: 100 });
  const w = request.workspace;
  Object.assign(w.inventories[0], { inStock: 50, reserved: 15, locked: 5, pending: 30 - available });
  const command = correction(request, { correctedQty: 130 });
  const { plan } = planner.planFulfillmentNoteCorrection(command);
  assert.match(buildNoteCorrectionQuery(plan).text, /on_hand_qty - reserved_qty - waiting_pickup_locked_qty - pending_handling_qty/);
  if (available) {
    w.inventories[0].reserved++;
    await assert.rejects(commit(w, plan), { code: "NOTE_CORRECTION_CHANGED" });
    assert.deepEqual([w.inventories[0].inStock, w.printRecords[0].status, w.statements[0].receivable], [50, "printed", 40]);
    w.inventories[0].reserved--;
  }
  const result = await service.correctFulfillmentNote(command);
  assert.equal(result.response.stockShortfallQty ?? 0, 30 - available);
  assert.equal(projection.getFulfillment(request).lastCorrectionStockShortfallQty, 30 - available);
  assert.deepEqual([w.inventories[0].inStock, w.inventories[0].reserved, w.statementLines[0].deliveredQty], [50 - available, 15, 130]);
}

// S3 1% 自动赠送双向变化，重打纸单、订单快照、应收和计费数量必须相同。
for (const [before, after] of [[5000, 5010], [5010, 5000]]) {
  const request = setup({ delivered: true, expectedQty: 5000, actualQty: before, freeQty: before - 5000, orderType: "custom_print" });
  const w = request.workspace;
  const result = await service.correctFulfillmentNote(correction(request, { correctedQty: after }));
  assert.equal(result.statusCode, 200, JSON.stringify(result));
  const line = w.statementLines[0];
  const snapshot = w.priceSnapshots.at(-1);
  assert.deepEqual([line.freeQty, line.chargeableQty, snapshot.chargeableQty], [after - 5000, 5000, 5000]);
  assert.deepEqual([line.amount, w.statements[0].receivable, snapshot.finalAmount], [2000, 2000, 2000]);
  const paper = (await reprint(request)).printTemplate.fields;
  assert.deepEqual([paper.totalQuantity, paper.totalAmount, paper.lineItems[0].chargeableQty], [after, 2000, 5000]);
}
{
  const request = setup({ delivered: true, expectedQty: 100, actualQty: 105, freeQty: 5 });
  request.workspace.fulfillmentQuantityVarianceResolutions = [{ id: "V", fulfillmentId: "F", resolutionResult: "赠送数量",
    expectedQty: 100, actualQty: 105, businessDecisionId: "DECISION" }];
  const result = await service.correctFulfillmentNote(correction(request, { correctedQty: 103 }));
  assert.equal(result.code, "FULFILLMENT_GIFT_QUANTITY_CONFLICT");
  assert.equal(request.workspace.printRecords[0].status, "printed");
}

// S4 通过真实读取接口适配器和桌面组件，不直接给组件手填前端字段。
const component = await build({ entryPoints: ["docs/prototypes/raw-material-roll-inventory-review/src/DesktopFulfillmentOperations.jsx"],
  platform: "node", bundle: true, format: "cjs", jsx: "automatic", define: { "import.meta.env": "{}" }, external: ["react", "react-dom"], loader: { ".css": "empty" }, write: false });
const module = { exports: {} };
new Function("require", "module", "exports", component.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const formal = { permissionContext: { actionPermissions: ["fulfillment.warehouse.execute", "fulfillment.quantity_variance.resolve",
  "fulfillment.quantity_variance.direct", "fulfillment.print"] }, data: { orderLines: [] } };
for (const status of ["待出库", "数量差异待处理"]) {
  const request = setup({ deducted: 100 });
  const w = request.workspace;
  Object.assign(w.fulfillments[0], { status, actualQty: status === "待出库" ? 100 : 90 });
  const options = { fetchImpl: async url => Response.json(String(url).endsWith("/F") ? projection.getFulfillment(request)
    : { ...projection.listFulfillments(request), total: 1 }) };
  const detail = await getOfficeFulfillment(request, options);
  const collection = await listOfficeFulfillments(request, options);
  for (const fulfillment of [detail.fulfillment, collection.items[0]]) {
    const html = renderToStaticMarkup(createElement(module.exports.DesktopFulfillmentOperations, { fulfillment, formal }));
    assert.match(html, /已扣库存 100 个/);
    assert.match(html, /数量不符/);
    if (status === "数量差异待处理") assert.match(html, /核对并保存决定/);
  }
}

// 纸单已扣 100、实点 90，未出库时先批准、退回差额、重新备货和打单，全程不产生应收。
{
  const request = setup({ deducted: 100 });
  const w = request.workspace;
  w.businessDecisionEvidenceRepository = createLocalBusinessDecisionEvidenceRepository();
  w.users = [{ userId: request.operatorId, employeeId: "E" }];
  w.employees = [{ id: "E", name: "测试经手人", profileStatus: "active" }];
  w.businessDecisionAuthorizations = [{ id: "AUTH", employeeId: "E", decisionScope: "fulfillment_quantity_variance",
    activeFrom: "2020-01-01", status: "active" }];
  const revision = () => w.fulfillments[0].revision;
  const adjust = () => service.correctFulfillmentNote(correction(request, { correctedQty: 90, expectedRevision: revision() }));
  assert.equal((await adjust()).code, "NOTE_CORRECTION_VARIANCE_APPROVAL_REQUIRED");
  const mismatch = await actions.recordWarehouseOutboundExecution({ ...request, body: {
    expectedRevision: revision(), paperOutboundDocumentId: "P", paperDocumentVersion: 1, paperDocumentRevision: 1,
    result: "数量不符", actualQty: 90, physicalExecutorEmployeeId: "E", feedbackChannel: "当面", idempotencyKey: "audit-mismatch" } });
  assert.equal(mismatch.response?.status, "数量差异待处理", JSON.stringify(mismatch));
  assert.equal((await adjust()).code, "NOTE_CORRECTION_VARIANCE_APPROVAL_REQUIRED");
  const approval = await actions.resolveFulfillmentQuantityVariance({ ...request,
    actionPermissions: ["business_decision.act_directly", "fulfillment.quantity_variance.direct"], body: {
      expectedRevision: revision(), resolutionResult: "按实际数量出库", directDecisionContent: "核对实数 90 个", idempotencyKey: "audit-approved" } });
  assert.equal(approval.response?.quantityVarianceResolution.actualQty, 90, JSON.stringify(approval));
  const saved = await adjust();
  assert.equal(saved.response?.previousPrintRecordId, "PR", JSON.stringify(saved));
  assert.equal(w.inventories[0].inStock, 160);
  assert.equal(w.printRecords[0].status, "voided");
  assert.equal((await reprint(request)).code, "FULFILLMENT_NOTE_NOT_READY");
  const prep = await actions.recordStockPreparation({ ...request, body: {
    expectedRevision: revision(), employeeId: "E", preparedQty: 90, idempotencyKey: "audit-prepared" } });
  assert.ok(prep.response, JSON.stringify(prep));
  const replacement = await reprint(request);
  assert.equal(replacement.printTemplate?.fields.totalQuantity, 90, JSON.stringify(replacement));
  assert.equal(w.inventories[0].inStock, 160);
  assert.equal(w.statementLines.length, 0);
  assert.ok(!w.fulfillments[0].physicalOutboundAt);
}

// S5 仅改地址、修改姓名、明确清空，均从提交后的履约记录生成新模板。
for (const [input, name] of [[{ address: "合成街道", pickerName: "" }, "王师傅"], [{ pickerName: "刘师傅" }, "刘师傅"], [{ clearPickerName: true }, ""]]) {
  const request = setup({ delivered: true });
  const w = request.workspace;
  const result = await correctOfficeFulfillmentNote({ ...correction(request, input).body, fulfillment: w.fulfillments[0] },
    { fetchImpl: async (_url, init) => Response.json((await service.correctFulfillmentNote({ ...request, body: JSON.parse(init.body) })).response) });
  assert.equal(result.reprint, true);
  assert.equal(w.fulfillments[0].receiverName, name);
  if (name !== "王师傅") assert.deepEqual([w.operationLogs[0].before.receiverName, w.operationLogs[0].after.receiverName], ["王师傅", name]);
  const printed = await reprint(request);
  assert.equal(printed.printTemplate.fields.pickerName, name);
  assert.equal(projection.getFulfillment(request).receiverName, name);
  assert.equal(w.printRecords.find(row => row.id === "PR").status, "voided");
}

console.log("PASS S1–S5: 取消释放与重试、可用库存与并发、赠送重算、实际桌面审批入口、提货人保留/改名/清空。");
