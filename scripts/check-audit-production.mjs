import assert from "node:assert/strict";
import { createLocalProductionPackingTransactionRepository, buildCompletePackingTaskTransactionQuery } from "../server/productionPackingTransactionRepository.mjs";
import { createProductionReportingCommandService } from "../server/services/productionReportingCommandService.mjs";
import { createEarlyShipmentSplitService } from "../server/services/earlyShipmentSplitService.mjs";
import { createPackingCommandService } from "../server/services/packingCommandService.mjs";
import { projectWorkerTask } from "../server/services/businessReadAccessService.mjs";
import { mapPackingTaskListItemToTask, mapProductionTaskListItemToLine } from "../src/state/officeProductionPackingState.js";
import { buildPackingTaskRows, isProductionReportCandidate } from "../src/features/production/productionPackingPresentation.js";
import { buildProductionReportSummary, productionQuantityDraft } from "../src/services/productionReportConfirmationClient.js";
import { reportOfficeProductionDailyProgress, reportOfficeProductionComplete } from "../src/services/officeProductionPackingApiClient.js";
import { fulfillmentNoteReadiness } from "../shared/fulfillmentNoteReadiness.js";
import { isStockOrderType } from "../shared/orderRouting.js";

const find = key => (workspace, id) => workspace[key].find(row => row.id === id);
const dependencies = {
  buildOperationLog: (workspace, value) => ({ id: "LG-" + (workspace.operationLogs.length + 1), ...value, occurredAt: "2026-10-30T11:00:00Z" }),
  buildTodo: (_, value) => ({ ...value, todoId: value.id }),
  buildProductionTaskFromBody: () => null,
  findInventoryItem: find("inventories"),
  findOrderLine: find("orderLines"),
  findProductionTask: find("productionTasks"),
  isProductionTaskCompletedStatus: status => status === "已完成",
  resolvePersistableCreatedBy: (_, candidate, fallback) => candidate || fallback,
  summarizeOrderLineForChange: value => value,
};
const reporting = createProductionReportingCommandService(dependencies);
const packing = createPackingCommandService(dependencies);
function fixture(orderType = "stock") {
  const attributes = { size: "3037", color: "红色", handle: "普通提", style: "纯色", revision: 1 };
  const line = { ...attributes, id: "L-1", orderLineId: "L-1", orderType, qty: 1000, status: "制袋中" };
  const task = { id: "T-1", productionTaskId: "T-1", orderLineId: "L-1", taskType: "制袋", plannedQty: 1000,
    taskStatus: "制袋中", machineId: "BAG-01", publishedScheduleId: "SCH-1", revision: 1 };
  const workspace = {
    productionPackingTransactionRepository: createLocalProductionPackingTransactionRepository(),
    productionTasks: [task], orderLines: [line],
    inventories: [{ ...attributes, id: "I-1", inStock: 0, reserved: 0, state: "可用" }],
    workshopReports: [], operationLogs: [], todos: [], fulfillments: [], packingTasks: [], packages: [],
  };
  const params = { workspace, operatorId: "U-1", productionTaskId: task.id };
  const complete = body => reporting.completeProductionReport({ ...params, body });
  const daily = body => reporting.recordDailyProgress({ ...params, body });
  return { workspace, line, task, daily, complete };
}

// A packing-only user has no order list. A stale cache must not override the signed task type.
for (const orderType of ["stock", "stock_printed", "custom_print", "custom_special", "external_print"]) {
  const item = projectWorkerTask({ packingTaskId: "P", packingTask: { orderLineId: "L", status: "待打包", plannedQty: 1000 },
    orderLine: { orderLineId: "L", orderType, unitPrice: 188 } }, "packing");
  for (const orderLines of [[], [{ id: "L", orderType: "unknown" }]]) {
    const task = mapPackingTaskListItemToTask(item, orderLines);
    const [row] = buildPackingTaskRows({ orderLines, packingTasks: [task], includeLocalProjections: false });
    assert.equal(row.orderLine.orderType, orderType);
    assert.equal(isStockOrderType(row.orderLine.orderType), orderType.startsWith("stock"));
    assert.equal(row.orderLine.unitPrice, undefined);
  }
}

// Simulate a commit, then a lost reply and an incomplete reply. Only a verified receipt unlocks a new segment.
{
  const { workspace, line, task, daily } = fixture();
  const input = { authState: { session: { userId: "U-1", accessToken: "synthetic" } }, operatorId: "U-1",
    orderLine: line, productionTaskId: task.id, dailyQualifiedQty: 300 };
  const requests = [];
  const options = { serverRequired: true, fetchImpl: async (_, init) => {
    const key = init.headers["idempotency-key"];
    requests.push({ key, body: init.body });
    const saved = await daily({ ...JSON.parse(init.body), idempotencyKey: key });
    if (requests.length === 1) throw Error("synthetic lost response");
    return { ok: true, status: 200, json: async () => requests.length === 2 ? {} : saved.response };
  } };
  const send = values => reportOfficeProductionDailyProgress({ ...input, ...values }, options);
  assert.equal((await send()).uncertain, true);
  assert.equal(workspace.workshopReports.length, 1);
  assert.equal((await send({ dailyQualifiedQty: 301 })).blocked, true);
  assert.equal((await reportOfficeProductionComplete({ ...input, qualifiedQty: 1000 }, options)).blocked, true);
  assert.equal(requests.length, 1);
  assert.equal((await send()).uncertain, true);
  assert.equal((await send()).cumulativeQualifiedQty, 300);
  assert.ok(requests[0].key && JSON.parse(requests[0].body).reportedAt);
  assert.deepEqual(requests[1], requests[0]);
  assert.deepEqual(requests[2], requests[0]);
  assert.equal(workspace.workshopReports.length, 1);
  assert.equal((await send()).cumulativeQualifiedQty, 600);
  assert.notEqual(requests[3].key, requests[0].key);
  assert.equal(workspace.workshopReports.length, 2);
  workspace.productionTasks[0].taskStatus = "已完成";
  const afterCompletion = await daily({ ...JSON.parse(requests[0].body), idempotencyKey: requests[0].key });
  assert.equal(afterCompletion.response.cumulativeQualifiedQty, 300);
  assert.equal(workspace.workshopReports.length, 2);
}

for (const corrected of [false, true]) {
  const { workspace, line, daily, complete } = fixture();
  const first = (await daily({ dailyQualifiedQty: 600 })).response;
  const next = productionQuantityDraft({ ...line, dailyProgress: first }, { additionalQualifiedQty: 400 });
  assert.equal(next.finalInput, 1000);
  const prior = (await daily({ dailyQualifiedQty: 400 })).response;
  assert.equal((await daily({ dailyQualifiedQty: 1 })).code, "PRODUCTION_COMPLETION_PENDING");
  const form = { ...line, dailyProgress: prior };
  const draft = productionQuantityDraft(form, { qualifiedQty: 400 });
  assert.equal(draft.finalInput, 1000);
  assert.equal(draft.additionalInput, 0);
  assert.equal(productionQuantityDraft(form, { finalQty: 400 }).finalValid, false);
  assert.equal((await complete({ qualifiedQty: 400, quantityCorrectionReason: " " })).code, "PRODUCTION_QUANTITY_CORRECTION_REQUIRED");
  assert.equal((await complete({ qualifiedQty: 1000, ...next.completion })).code, "PRODUCTION_PROGRESS_CHANGED");
  assert.equal(workspace.inventories[0].inStock, 0);
  assert.equal(workspace.packingTasks.length, 0);
  const qualifiedQty = corrected ? 400 : 1000;
  const correction = corrected ? "复核已剔除重复计数" : "";
  const result = await complete({ ...draft.completion, qualifiedQty, quantityCorrectionReason: correction });
  assert.equal(result.response.qualifiedQty, qualifiedQty);
  assert.equal(workspace.inventories[0].inStock, qualifiedQty);
  assert.equal(workspace.inventories[0].reserved, qualifiedQty);
  assert.equal(workspace.packingTasks[0].plannedQty, qualifiedQty);
  const evidence = workspace.workshopReports.find(row => row.reportId === result.response.reportId).evidence;
  assert.equal(evidence.previousQualifiedQty, 1000);
  assert.equal(evidence.quantityCorrectionReason, correction);
  assert.equal(evidence.correctionQty, qualifiedQty - 1000);
}

// Carry the 120 counted pieces outside the first shipment forward; never add them twice.
{
  const { workspace, line, task, daily } = fixture("custom_print");
  workspace.fulfillments = [{ id: "F", orderLineId: line.id, method: "自提", expectedQty: 1000, qty: 1000, status: "待出库", revision: 1 }];
  workspace.priceSnapshots = [{ id: "PS", orderLineId: line.id, snapshotType: "order_confirm", versionNo: 1,
    chargeableQty: 1000, finalAmount: 300, bagPrice: 0.30, createdAt: "2026-11-01T00:00:00.000Z" }];
  await daily({ dailyQualifiedQty: 520 });
  const split = createEarlyShipmentSplitService({ buildOperationLog: dependencies.buildOperationLog,
    completeProductionReport: input => reporting.completeProductionReport(input) });
  const saved = await split.splitForEarlyShipment({ workspace, productionTaskId: task.id, operatorId: "U-1",
    body: { expectedRevision: workspace.productionTasks[0].revision, officeAuthorized: true, shipQty: 400, idempotencyKey: "audit-early" } });
  assert.equal(saved.response?.completion.status, "completed", JSON.stringify(saved));
  assert.equal(workspace.packingTasks[0].plannedQty, 400);
  const done = workspace.workshopReports.find(row => row.evidence.reportKind === "completion");
  assert.equal(done.qualifiedQty, 400);
  assert.match(done.evidence.quantityCorrectionReason, /120.*续做/);
  assert.equal(workspace.workshopReports.find(row => row.evidence.carriedFromSplit).qualifiedQty, 120);
}

for (const orderType of ["custom_print", "stock", "stock_printed"]) for (const actual of [601, 989, 990, 1000, 1010, 1011, 400]) {
  const { workspace, line, complete } = fixture(orderType);
  const expected = actual === 400 ? 400 : 1000;
  workspace.fulfillments.push({ id: "F", orderLineId: line.id, method: "自提", expectedQty: expected, status: "待打包", revision: 1 });
  const made = (await complete({ qualifiedQty: expected })).response;
  const first = actual === 400 ? 300 : 500;
  const packages = [first, actual - first].map(packedQty => ({ packedQty, confirmed: true }));
  const save = (overrides = {}) => packing.completePackingTask({ workspace, packingTaskId: made.packingTaskId, operatorId: "U-1",
    body: { actualPackedQty: actual, packageCount: 2, packages, remark: "现场逐包清点", idempotencyKey: "synthetic-pack", ...overrides } });
  for (const invalid of [{ packages: undefined }, { packages: [packages[0]] }, { remark: " " },
    { packages: [packages[0], { ...packages[1], confirmed: false }] },
    { packages: [packages[0], { ...packages[1], packedQty: actual }] }]) {
    assert.equal((await save(invalid)).statusCode, 422);
  }
  assert.equal(workspace.packages.length, 0);
  const repo = workspace.productionPackingTransactionRepository;
  const persist = repo.completePackingTask;
  let sql;
  repo.completePackingTask = input => {
    sql = buildCompletePackingTaskTransactionQuery(input);
    return persist(input);
  };
  const saved = await save();
  assert.equal(saved.response.actualPackedQty, actual);
  assert.deepEqual((await save()).response, saved.response);
  const [batch] = workspace.fulfillments;
  assert.equal(batch.revision, 2, "审批从已提交的打包版本开始，相同请求重试不重复增加版本");
  const ready = () => fulfillmentNoteReadiness(workspace, batch, workspace.orderLines[0]).ready;
  const review = isStockOrderType(orderType) ? actual !== expected : Math.abs(actual - expected) > 10;
  assert.equal(ready(), !review);
  assert.equal(workspace.packages.length, 2);
  assert.equal(batch.status, review ? "数量差异待处理" : "已备货");
  assert.equal((workspace.fulfillmentExceptions ?? []).length, review ? 1 : 0);
  assert.equal(workspace.todos.filter(row => row.type === "数量差异待处理").length, review ? 1 : 0);
  assert.equal(sql.text.includes("INSERT INTO fulfillment_exceptions"), review);
  if (review) {
    const [exception] = workspace.fulfillmentExceptions;
    assert.equal(exception.actualQty, actual);
    assert.equal(exception.todoId, saved.response.todoId);
    batch.status = "差异已确认待重新出库";
    exception.status = "已解决";
    assert.equal(ready(), false);
    workspace.businessDecisionRecords = [{ id: "D", businessId: "F", decisionScope: "fulfillment_quantity_variance", status: "active" }];
    const approval = { fulfillmentId: "F", expectedQty: expected, actualQty: actual - 1, businessDecisionId: "D",
      resolutionResult: actual > expected ? "赠送数量" : "按实际数量出库" };
    workspace.fulfillmentQuantityVarianceResolutions = [approval];
    assert.equal(ready(), false);
    approval.actualQty = actual;
    assert.equal(ready(), true);
  }
}

for (const alias of ["external_print", "外加工印刷", "外加工", "同行加工印刷"]) {
  const { workspace, line, task, complete } = fixture(alias);
  Object.assign(line, { qty: 0, qtyBasis: "incoming_rolls", incomingRollCount: 10, printColor: "单色", printSide: "单面" });
  Object.assign(task, { taskType: "丝印", taskStatus: "丝印中", plannedQty: 0, machineId: "PRINT-01" });
  workspace.priceSnapshots = [{ orderLineId: line.id, sourceEvidence: { pricedOnActualPrints: true, colorCount: 1, printSide: "单面" } }];
  const item = projectWorkerTask({ productionTask: task, orderLine: line });
  for (const cache of [[], [line]]) {
    const mapped = mapProductionTaskListItemToLine(item, cache);
    assert.ok(isProductionReportCandidate(mapped));
    assert.equal(mapped.printColor, "单色");
    assert.equal(mapped.printSide, "单面");
    const summary = buildProductionReportSummary({ productionTask: task, orderLine: mapped, payload: { qualifiedQty: 4960 } });
    assert.match(JSON.stringify(summary.fields), /10 卷/);
    assert.match(summary.effects.join(""), /4960.*打包/);
    assert.doesNotMatch(JSON.stringify(summary), /交给制袋|计划 0 个|按下单数量/);
  }
  const saved = await complete({ qualifiedQty: 4960 });
  assert.ok(saved.response?.packingTaskId, JSON.stringify(saved));
  assert.equal(saved.response.downstreamProductionTaskId, "");
  assert.equal(saved.response.inventoryItemId, "");
}

{
  const { workspace, line, task, complete } = fixture();
  line.fulfillment = "补库入库";
  const summary = buildProductionReportSummary({ productionTask: task, orderLine: line, payload: { qualifiedQty: 1000 } });
  assert.match(summary.effects.join(""), /本厂成品库/);
  assert.doesNotMatch(summary.effects.join(""), /占用给当前订单|待打包/);
  const saved = await complete({ qualifiedQty: 1000 });
  assert.equal(saved.response.orderLineStatus, "已入库");
  assert.equal(workspace.inventories[0].inStock, 1000);
  assert.equal(workspace.inventories[0].reserved, 0);
  assert.equal(workspace.packingTasks.length, 0);
}
console.log("Production audit P1–P7 passed using synthetic worker projections, API retries and in-memory transactions.");
