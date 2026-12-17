// 负责人 2026-11-08：布照样整卷领；订单改了 / 领错单时，机边这卷剩下的料转挂到实际做的订单，
// 之后的消耗和成本算新订单，不算到原来那单；已经确认用掉的部分仍算原来那单。
import assert from "node:assert/strict";
import { applyRawMaterialTraceabilityAction } from "../server/rawMaterialTraceabilityActionService.mjs";
import { createRawMaterialCostMarginBuilder } from "../server/rawMaterialCostMarginBuilderService.mjs";
import { assertConsumptionProductionCurrent, newConsumptionAssociations } from "../server/rawMaterialConsumptionProductionGuard.mjs";
import { toRawMaterialInboundActionSlug } from "../shared/rawMaterialInboundActionSlugs.js";
import { buildRawMaterialPickList } from "../src/domain/rawMaterialTaskPicking.js";
import { createLocalRawMaterialInboundRepository } from "../server/rawMaterialInboundRepository.mjs";
import { handleProductionReadRoutes } from "../server/routes/productionReadRoutes.mjs";
import { listOfficeProductionMachineQueue } from "../src/services/officeProductionPackingApiClient.js";

const workspace = {
  productionTasks: [
    { productionTaskId: "PT-A", id: "PT-A", orderLineId: "OL-A", machineId: "BAG-01", taskType: "制袋", taskStatus: "制袋中", publishedScheduleId: "SYNTHETIC-SCHEDULE", plannedQty: 1000 },
    { productionTaskId: "PT-B", id: "PT-B", orderLineId: "OL-B", machineId: "BAG-01", taskType: "制袋", taskStatus: "制袋中", publishedScheduleId: "SYNTHETIC-SCHEDULE", plannedQty: 2000 },
    { productionTaskId: "PT-X", id: "PT-X", orderLineId: "OL-X", machineId: "BAG-01", taskType: "制袋", taskStatus: "已作废", plannedQty: 500 },
  ],
  orderLines: [
    { id: "OL-A", orderLineId: "OL-A", customerId: "C1", productName: "空白袋", size: "30*37*10", bagColor: "大红", qty: 1000, lineStatus: "制袋中", amount: 400 },
    { id: "OL-B", orderLineId: "OL-B", customerId: "C1", productName: "空白袋", size: "30*37*10", bagColor: "大红", qty: 2000, lineStatus: "制袋中", amount: 800 },
    { id: "OL-X", orderLineId: "OL-X", customerId: "C1", productName: "空白袋", size: "30*37*10", bagColor: "大红", qty: 500, lineStatus: "已作废", amount: 200 },
  ],
  customers: [{ id: "C1", name: "客户甲" }],
};
const inbound = {
  id: "RMI-RE-1", materialType: "无纺布", productName: "大红无纺布", spec: "30g", factoryColor: "大红", unit: "kg", unitPrice: 2,
  rolls: [{ id: "ROLL-1", supplierRollNo: "S-1", widthCm: 90, weightKg: 100, labelStatus: "已贴标/可用库存", inventoryStatus: "可用", location: "原料库-可用区" }],
};
const common = { workspace, operatorId: "U-WORKER", operatorName: "制袋工" };
assert.equal(toRawMaterialInboundActionSlug("转挂订单"), "reassign-issue");

// 1) 整卷领给 A 单，用了 20kg
const issued = applyRawMaterialTraceabilityAction({ action: "issue_to_machine", before: inbound, body: { rollId: "ROLL-1", machineId: "BAG-01", productionTaskId: "PT-A" }, now: "2026-11-12T01:00:00.000Z", ...common });
assert.equal(issued.rolls[0].productionTaskOrderLineId, "OL-A");
const usedForA = applyRawMaterialTraceabilityAction({ action: "confirm_consumption", before: issued, body: { rollId: "ROLL-1", consumedWeightKg: 20 }, now: "2026-11-12T02:00:00.000Z", ...common });
assert.equal(usedForA.rolls[0].weightKg, 80);

// 2) 拒绝：没写原因、挂回同一单、挂到作废单、不在机边的卷
const reassign = (before, body, current = workspace) => applyRawMaterialTraceabilityAction({ action: "reassign_issue", before, body, now: "2026-11-12T03:00:00.000Z", ...common, workspace: current });
assert.throws(() => reassign(usedForA, { rollId: "ROLL-1", productionTaskId: "PT-B" }), { code: "RAW_MATERIAL_REASSIGN_REASON_REQUIRED" });
assert.throws(() => reassign(usedForA, { rollId: "ROLL-1", productionTaskId: "PT-A", reason: "试" }), { code: "RAW_MATERIAL_REASSIGN_SAME_TASK" });
assert.throws(() => reassign(usedForA, { rollId: "ROLL-1", productionTaskId: "PT-X", reason: "试" }), { code: "ERP_RAW_MATERIAL_PRODUCTION_CONFLICT" });
assert.throws(() => reassign(inbound, { rollId: "ROLL-1", productionTaskId: "PT-B", reason: "试" }), { code: "RAW_MATERIAL_REASSIGN_REQUIRES_MACHINE_SIDE_ROLL" });

// 30*37*10 要用 90cm 布。过往记录缺宽或错宽时不能把剩余布转给 B 单。
for (const [widthCm, code] of [[0, "RAW_MATERIAL_PRODUCTION_TASK_WIDTH_REQUIRED"], [88, "RAW_MATERIAL_PRODUCTION_TASK_WIDTH_MISMATCH"]]) {
  const invalid = structuredClone(usedForA);
  Object.assign(invalid.rolls[0], { widthCm, ocrLineId: "L2", materialType: "无纺布" });
  invalid.widthCm = 90;
  const unchanged = structuredClone(invalid);
  assert.throws(() => reassign(invalid, { rollId: "ROLL-1", productionTaskId: "PT-B", reason: "转挂复核" }), { code });
  assert.deepEqual(invalid, unchanged, "拒绝时不改领料、已耗重量或原单归属");
}

// 3) A 单改了，剩下 80kg 转挂到 B 单
const before = structuredClone(usedForA);
const moved = reassign(usedForA, { rollId: "ROLL-1", productionTaskId: "PT-B", reason: "A 单客户减量，剩下的布做 B 单" });
assert.deepEqual(usedForA, before, "不改输入");
const [oldIssue, newIssue] = moved.rawMaterialIssueRecords;
assert.equal(oldIssue.consumptionStatus, "已转挂");
assert.equal(oldIssue.reassignedToIssueRecordId, newIssue.issueRecordId);
assert.equal(oldIssue.reassignedWeightKg, 80);
assert.equal(newIssue.issueMode, "转挂订单");
assert.equal(newIssue.productionTaskId, "PT-B");
assert.equal(newIssue.productionTaskOrderLineId, "OL-B");
assert.equal(newIssue.issuedWeightKg, 80);
assert.equal(newIssue.previousOrderLineId, "OL-A");
assert.equal(moved.rolls[0].issueRecordId, newIssue.issueRecordId);
assert.equal(moved.rolls[0].inventoryStatus, "机边领用");
assert.equal(moved.rolls[0].weightKg, 80, "转挂不改重量");
assert.deepEqual(moved.rawMaterialConsumptionRecords, usedForA.rawMaterialConsumptionRecords, "已经用掉的 20kg 不动");

// 剩余机边料会生成一条新领料记录。新任务必须已发布、仍在做，并且落在该任务对应的机台或丝印池。
const destination = (change) => ({ ...workspace,
  productionTasks: workspace.productionTasks.map((task) => task.id === "PT-B" ? { ...task, ...change } : task),
});
const transfer = { rollId: "ROLL-1", productionTaskId: "PT-B", reason: "B 单接着做" };
const provisional = structuredClone(usedForA);
Object.assign(provisional.rolls[0], {
  ocrLineId: "L2", factoryColor: "", supplierColor: "宝蓝", factoryColorMappingStatus: "supplier_provisional",
});
const beforeMismatch = structuredClone(provisional);
assert.throws(() => reassign(provisional, transfer), { code: "RAW_MATERIAL_PRODUCTION_TASK_COLOR_MISMATCH" });
assert.deepEqual(provisional, beforeMismatch);
provisional.rolls[0].supplierColor = "大红";
assert.equal(reassign(provisional, transfer).rolls[0].factoryColor, "");
provisional.rolls[0].supplierColor = "";
assert.throws(() => reassign(provisional, transfer), { code: "RAW_MATERIAL_PRODUCTION_TASK_COLOR_REQUIRED" });
for (const change of [{ publishedScheduleId: "" }, { taskStatus: "已完成" }, { taskStatus: "已关闭" }, { machineId: "" }]) {
  const invalid = destination(change);
  assert.throws(() => reassign(usedForA, transfer, invalid), { code: "ERP_RAW_MATERIAL_PRODUCTION_CONFLICT" });
  assert.throws(() => assertConsumptionProductionCurrent(invalid, usedForA, moved), { code: "ERP_RAW_MATERIAL_PRODUCTION_CONFLICT" });
  assert.deepEqual(usedForA, before, "转挂被拒绝时保留原卷、消耗及任务归属");
}
for (const [change, expected] of [
  [{ machineId: "BAG-02" }, "BAG-02"],
  [{ taskType: "丝印", machineId: "PRINT-02" }, "PRINT-02"],
  [{ taskType: "丝印", machineId: "" }, "丝印车间"],
]) {
  const current = destination(change);
  const reassigned = reassign(usedForA, transfer, current);
  assert.equal(reassigned.rolls[0].machineId, expected);
  assert.equal(reassigned.rawMaterialIssueRecords.at(-1).machineId, expected);
  assert.equal(reassigned.rolls[0].weightKg, 80);
  assert.deepEqual(reassigned.rawMaterialConsumptionRecords, usedForA.rawMaterialConsumptionRecords);
  assert.doesNotThrow(() => assertConsumptionProductionCurrent(current, usedForA, reassigned));
}
assert.deepEqual(newConsumptionAssociations(usedForA, moved), [{
  taskId: "PT-B", orderLineId: "OL-B", requirePublished: true, expectedMachineId: "BAG-01", issueMachineId: "1号机",
}]);
assert.doesNotThrow(() => assertConsumptionProductionCurrent(workspace, usedForA, moved));
const voidedB = { ...workspace, orderLines: workspace.orderLines.map((line) => line.id === "OL-B" ? { ...line, lineStatus: "已作废" } : line) };
assert.throws(() => assertConsumptionProductionCurrent(voidedB, usedForA, moved), { code: "ERP_RAW_MATERIAL_PRODUCTION_CONFLICT" });

// 4) 转挂后不能再按 A 单确认消耗；按 B 单把剩下 80kg 用完
assert.throws(() => applyRawMaterialTraceabilityAction({ action: "confirm_consumption", before: moved, body: { rollId: "ROLL-1", productionTaskId: "PT-A" }, now: "2026-11-12T04:00:00.000Z", ...common }), { code: "RAW_MATERIAL_ISSUE_ASSIGNMENT_CONFLICT" });
const usedForB = applyRawMaterialTraceabilityAction({ action: "confirm_consumption", before: moved, body: { rollId: "ROLL-1" }, now: "2026-11-12T04:00:00.000Z", ...common });
assert.equal(usedForB.rolls[0].inventoryStatus, "已消耗");
const consB = usedForB.rawMaterialConsumptionRecords.at(-1);
assert.equal(consB.issueRecordId, newIssue.issueRecordId);
assert.equal(consB.productionTaskId, "PT-B");
assert.equal(consB.consumedWeightKg, 80);

// 5) 成本：20kg 算 A 单，80kg 算 B 单
const builder = createRawMaterialCostMarginBuilder({
  findProductionTask: (w, id) => w.productionTasks.find((row) => row.productionTaskId === id) ?? null,
  findOrderLine: (w, id) => w.orderLines.find((row) => row.id === id) ?? null,
  findCustomer: (w, id) => w.customers.find((row) => row.id === id) ?? null,
  buildGoodsSpec: (task, line) => `${line.size} ${line.bagColor}`,
});
const drafts = builder.buildCostAllocationDrafts({ inbound: usedForB, workspace, now: "2026-11-12T05:00:00.000Z", operatorId: "U-COST", operatorName: "成本", issueRecords: usedForB.rawMaterialIssueRecords, consumptionRecords: usedForB.rawMaterialConsumptionRecords }).drafts;
const byLine = Object.fromEntries(drafts.map((row) => [row.orderLineId, row.allocatedWeightKg]));
assert.deepEqual(byLine, { "OL-A": 20, "OL-B": 80 }, JSON.stringify(drafts));

// 6) 还没用就发现领错单：整卷 100kg 全部转挂，A 单一点不算
const wrong = reassign(issued, { rollId: "ROLL-1", productionTaskId: "PT-B", reason: "领错单" });
const allB = applyRawMaterialTraceabilityAction({ action: "confirm_consumption", before: wrong, body: { rollId: "ROLL-1" }, now: "2026-11-12T04:00:00.000Z", ...common });
const wrongDrafts = builder.buildCostAllocationDrafts({ inbound: allB, workspace, now: "2026-11-12T05:00:00.000Z", issueRecords: allB.rawMaterialIssueRecords, consumptionRecords: allB.rawMaterialConsumptionRecords }).drafts;
assert.deepEqual(wrongDrafts.map((row) => [row.orderLineId, row.allocatedWeightKg]), [["OL-B", 100]]);

console.log("raw material reassign ok: 机边剩余卷料转挂到实际订单，已用部分仍算原单，之后的消耗和成本算新单；要写原因，不能挂到作废单或同一单");

// 7) 页面上可选的订单：同颜色、还在做的，不含当前这单和作废单
const { buildReassignCandidates } = await import("../docs/prototypes/raw-material-roll-inventory-review/src/rawMaterialReassignCandidates.js");
const options = buildReassignCandidates({ roll: { ...issued.rolls[0], factoryColor: "大红" }, productionTasks: workspace.productionTasks,
  orderLines: [...workspace.orderLines, { id: "OL-W", orderLineId: "OL-W", bagColor: "白色", qty: 1, lineStatus: "制袋中" }] });
assert.deepEqual(options.map((row) => row.productionTaskId), ["PT-B"]);
const candidateTasks = [
  { id: "DRAFT", publishedScheduleId: "" },
  { id: "DONE", taskStatus: "已完成" },
  { id: "UNASSIGNED", machineId: "" },
  { id: "SILK-POOL", taskType: "丝印", machineId: "" },
  { id: "MACHINE-2", machineId: "BAG-02" },
].map((change) => ({ ...workspace.productionTasks[1], ...change, productionTaskId: change.id }));
const eligible = buildReassignCandidates({ roll: issued.rolls[0], productionTasks: candidateTasks, orderLines: workspace.orderLines });
assert.deepEqual(eligible.map((item) => item.productionTaskId).sort(), ["MACHINE-2", "SILK-POOL"]);
console.log("reassign candidates ok: 只列同颜色、还在做的订单");

// The scanner reloads from a live-stock list that excludes fully consumed rolls.
// Its task totals must still include the work that was actually done.
const queueItems = workspace.productionTasks.slice(0, 2).map(task => ({ ...task, size: "30*37*10", bagColor: "大红" }));
const stockPermissions = ["production.read", "raw_material.stock.read", "raw_material.issue.create"];
async function readPickQueue(receipt, permissions = stockPermissions, firstReleaseScope = null) {
  const repository = createLocalRawMaterialInboundRepository({ store: {} });
  const additionalReceipt = { rawMaterialIssueRecords: [{ productionTaskId: "OTHER-MACHINE", rollId: "PRIVATE", issuedWeightKg: 99 }] };
  return listOfficeProductionMachineQueue({ query: { includeMaterialPicks: 1 } }, { fetchImpl: async input => {
    let result;
    await handleProductionReadRoutes({
      url: new URL(input), permissionContext: { user: { defaultMachineId: "BAG-01" }, actionPermissions: permissions },
      workspace: { rawMaterialInboundRepository: repository, rawMaterialInbounds: [receipt, additionalReceipt], firstReleaseScope },
      buildProductionMachineQueueResponse: ({ query }) => {
        assert.equal(query.get("machineId"), "BAG-01");
        return { items: queueItems, total: queueItems.length };
      },
      sendJson: (_, status, body) => {
        assert.doesNotMatch(JSON.stringify(body), /OTHER-MACHINE|PRIVATE|unitPrice|supplierName|issueRecordId/);
        result = Response.json(body, { status });
      },
    });
    return result;
  } });
}
for (const receipt of [moved, usedForB]) {
  const result = await readPickQueue(receipt);
  assert.equal(result.source, "api", result.error?.message);
  assert.deepEqual(result.items.map(item => item.materialPick), [{ rollCount: 1, weightKg: 20 }, { rollCount: 1, weightKg: 80 }]);
  const picks = buildRawMaterialPickList({ queueItems: result.items, inbounds: [] });
  assert.deepEqual(picks.map(task => [task.productionTaskId, task.remainingWeightKg]), [["PT-A", 9.484]]);
  assert.deepEqual(buildRawMaterialPickList({ queueItems, inbounds: [receipt] }), picks);
}
const afterFullTransfer = await readPickQueue(allB);
assert.deepEqual(afterFullTransfer.items[0].materialPick, { rollCount: 0, weightKg: 0 });
assert.deepEqual(afterFullTransfer.items[1].materialPick, { rollCount: 1, weightKg: 100 });
assert.equal((await readPickQueue(moved, stockPermissions.slice(0, 2))).error.code, "RAW_MATERIAL_PICK_ACCESS_DENIED");
assert.equal((await readPickQueue(moved, stockPermissions, "raw_material_only")).error.code, "RAW_MATERIAL_PICK_ACCESS_DENIED");
const incomplete = await listOfficeProductionMachineQueue({ query: { includeMaterialPicks: 1 } }, {
  fetchImpl: async () => Response.json({ items: queueItems }),
});
assert.notEqual(incomplete.source, "api", "没有汇总不能把已领量算为零");
console.log("PASS 机台范围内按净领用显示，整卷用完后仍准确，首批与非领料岗位均不可读。");
