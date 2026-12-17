import { selectUncalibratedRawMaterialConfirmations } from "../shared/rawMaterialLossScope.js";
import assert from "node:assert/strict";
import { applyRawMaterialCostMarginAction } from "../server/rawMaterialCostMarginActionService.mjs";
import { applyRawMaterialCostMarginLocalAction } from "../src/domain/rawMaterialCostMarginLocalActions.js";
import { canGenerateRawMaterialMarginSnapshot, canReviewRawMaterialMarginSnapshot } from "../src/features/raw-materials/rawMaterialInboundWorkflow.js";

const workspace = {
  productionTasks: [{ id: "TASK-1", orderLineId: "LINE-1", plannedQty: 1_000, machineId: "BAG-01" }],
  orderLines: [{
    id: "LINE-1",
    customerId: "CUSTOMER-1",
    orderNo: "ORDER-1",
    productName: "无纺布袋",
    size: "30*38",
    bagColor: "大红",
    qty: 1_000,
    amount: 900,
  }],
  customers: [{ id: "CUSTOMER-1", name: "测试客户" }],
};
const inbound = {
  id: "RMI-ACTION-1",
  supplierName: "测试供应商",
  deliveryNoteNo: "NOTE-1",
  materialType: "无纺布",
  productName: "大红无纺布",
  spec: "30g",
  factoryColor: "大红",
  unit: "kg",
  unitPrice: 9,
  rawMaterialIssueRecords: [{
    issueRecordId: "ISSUE-1",
    inboundId: "RMI-ACTION-1",
    rollId: "ROLL-1",
    productionTaskId: "TASK-1",
    productionTaskOrderLineId: "LINE-1",
    productionTaskMachineId: "BAG-01",
    productionTaskMatchStatus: "已匹配",
  }],
  rawMaterialConsumptionRecords: [{
    consumptionRecordId: "CONSUMPTION-1",
    inboundId: "RMI-ACTION-1",
    issueRecordId: "ISSUE-1",
    rollId: "ROLL-1",
    consumedWeightKg: 30,
  }],
};
const original = structuredClone(inbound);
const common = {
  workspace,
  operatorId: "U-MANAGER-A",
  operatorName: "管理A",
};

assert.equal(
  applyRawMaterialCostMarginAction({ action: "review", before: inbound, ...common }),
  null,
  "non-cost actions should remain owned by the inbound action router",
);

const drafted = applyRawMaterialCostMarginAction({
  action: "generate_cost_draft",
  before: inbound,
  body: { note: "生成成本草稿" },
  now: "2026-09-02T01:00:00.000Z",
  ...common,
});
assert.deepEqual(inbound, original, "cost action service must not mutate its input inbound");
assert.equal(drafted.costAllocationStatus, "成本草稿待复核");
assert.equal(drafted.costAllocationDraftAmount, 270);
assert.equal(drafted.rawMaterialCostAllocationDrafts[0].orderLineId, "LINE-1");
assert.equal(drafted.rawMaterialIssueRecords[0].costAllocationStatus, "成本草稿待复核");

const confirmed = applyRawMaterialCostMarginAction({
  action: "confirm_cost_draft",
  before: drafted,
  body: { note: "确认成本草稿" },
  now: "2026-09-02T01:01:00.000Z",
  ...common,
});
assert.equal(confirmed.costAllocationStatus, "成本已复核待损耗校准");
assert.equal(confirmed.costAllocationConfirmedAmount, 270);
assert.match(confirmed.rawMaterialCostAllocationConfirmations[0].costConfirmationId, /^RMCC-/);

const doneConfirmation = {...confirmed.rawMaterialCostAllocationConfirmations[0],costConfirmationId:'CC-DONE'};
const withHistory = {...confirmed,rawMaterialCostAllocationConfirmations:[...confirmed.rawMaterialCostAllocationConfirmations,doneConfirmation],rawMaterialCostLossCalibrations:[{lossCalibrationId:'LC-HISTORY',costConfirmationId:'CC-DONE'}]};
const expectedScope = selectUncalibratedRawMaterialConfirmations(withHistory.rawMaterialCostAllocationConfirmations, withHistory.rawMaterialCostLossCalibrations).map(row=>row.costConfirmationId);
const scoped = applyRawMaterialCostMarginAction({action:'calibrate_loss',before:withHistory,body:{expectedOutputQuantity:100,actualQualifiedOutputQuantity:95},now:'2026-09-02T01:02:00.000Z',...common});
assert.deepEqual(scoped.rawMaterialCostLossCalibrations.at(-1).costConfirmationIds,expectedScope);
assert.equal(expectedScope.length,1,'Existing legacy singular calibration excludes its confirmation');
assert.equal(scoped.rawMaterialCostAllocationConfirmations.find(row=>row.costConfirmationId==='CC-DONE').lossCalibrationId,doneConfirmation.lossCalibrationId || '');
assert.deepEqual(selectUncalibratedRawMaterialConfirmations([{costConfirmationId:'A'},{costConfirmationId:'B'},{costConfirmationId:'C',lossCalibrationStatus:'已校准/待毛利确认'},{}],[{costConfirmationIds:['A','B']}]),[]);

const calibrated = applyRawMaterialCostMarginAction({
  action: "calibrate_loss",
  before: confirmed,
  body: { expectedOutputQuantity: 1_000, actualQualifiedOutputQuantity: 950 },
  now: "2026-09-02T01:02:00.000Z",
  ...common,
});
assert.equal(calibrated.costAllocationStatus, "损耗已校准待毛利确认");
assert.equal(calibrated.rawMaterialCostLossCalibrations[0].lossRatePercent, 5);
assert.equal(calibrated.rawMaterialCostLossCalibrations[0].marginEffect, "pending_margin_snapshot");

const snapshotted = applyRawMaterialCostMarginAction({
  action: "generate_margin_snapshot",
  before: calibrated,
  body: { note: "生成毛利快照" },
  now: "2026-09-02T01:03:00.000Z",
  ...common,
});
assert.equal(snapshotted.costAllocationStatus, "毛利快照待复核");
assert.equal(snapshotted.rawMaterialOrderMarginSnapshots[0].totalSalesAmount, 900);
assert.equal(snapshotted.rawMaterialOrderMarginSnapshots[0].grossProfitAmount, 630);

const reviewed = applyRawMaterialCostMarginAction({
  action: "review_margin_snapshot",
  before: snapshotted,
  body: { note: "财务复核毛利快照" },
  now: "2026-09-02T01:04:00.000Z",
  ...common,
});
assert.equal(reviewed.costAllocationStatus, "毛利已复核/报表可用");
assert.equal(reviewed.rawMaterialOrderMarginReports[0].grossProfitAmount, 630);
assert.equal(reviewed.rawMaterialOrderMarginSnapshots[0].reviewStatus, "已财务复核/报表可用");

{
  const now = "2026-09-02T02:01:00.000Z";
  const generate = (before, active) => applyRawMaterialCostMarginAction({ ...common, action: "generate_margin_snapshot", before, workspace: active, now });
  const check = (before, active) => applyRawMaterialCostMarginAction({ ...common, action: "review_margin_snapshot", before, workspace: active, now });
  const noPrice = { ...workspace, orderLines: workspace.orderLines.map(row => ({ ...row, amount: 0, finalAmount: 900 })) };
  assert.throws(() => generate(calibrated, noPrice), { code: "RAW_MATERIAL_MARGIN_SNAPSHOT_REQUIRES_ORDER_REVENUE" });
  assert.equal(calibrated.rawMaterialOrderMarginSnapshots, undefined);
  const legacy = structuredClone(snapshotted);
  const historical = legacy.rawMaterialOrderMarginSnapshots[0];
  historical.lineItems[0].salesAmount = 0;
  historical.lineItems[0].marginStatus = "需补订单收入";
  historical.warnings = ["LINE-1：缺少订单销售金额"];
  historical.totalSalesAmount = 0;
  historical.grossProfitAmount = 0;
  const frozen = JSON.stringify(legacy);
  assert.equal(canGenerateRawMaterialMarginSnapshot(legacy), true);
  assert.equal(canReviewRawMaterialMarginSnapshot(legacy), false);
  assert.throws(() => check(legacy, workspace), { code: "RAW_MATERIAL_MARGIN_REVIEW_REQUIRES_ORDER_REVENUE" });
  assert.throws(() => generate(legacy, noPrice), { code: "RAW_MATERIAL_MARGIN_SNAPSHOT_REQUIRES_ORDER_REVENUE" });
  const repaired = generate(legacy, workspace);
  assert.equal(JSON.stringify(legacy), frozen);
  assert.deepEqual(repaired.rawMaterialOrderMarginSnapshots[1].supersedesMarginSnapshotIds, [historical.marginSnapshotId]);
  assert.equal(canGenerateRawMaterialMarginSnapshot(repaired), false);
  assert.equal(canReviewRawMaterialMarginSnapshot(repaired), true);
  const final = check(repaired, workspace);
  assert.equal(final.rawMaterialOrderMarginReports[0].grossProfitAmount, 630);
  assert.deepEqual(final.rawMaterialOrderMarginSnapshots[0], historical);
  assert.deepEqual(final.rawMaterialOrderMarginReports[0].marginSnapshotIds, [repaired.marginSnapshotId]);
  const local = applyRawMaterialCostMarginLocalAction(legacy, { action: "生成毛利快照", now, ...workspace });
  assert.equal(local.rawMaterialOrderMarginSnapshots[1].totalSalesAmount, 900);
  assert.deepEqual(local.rawMaterialOrderMarginSnapshots[0], historical);
  const other = { ...calibrated, id: "RMI-PENDING", rawMaterialCostAllocationDrafts: [], rawMaterialCostLossCalibrations: [] };
  assert.throws(() => generate(calibrated, { ...workspace, rawMaterialInbounds: [other] }), { code: "RAW_MATERIAL_MARGIN_SOURCE_CONFLICT" });
  assert.throws(() => check(snapshotted, { ...workspace, rawMaterialInbounds: [other] }), { code: "RAW_MATERIAL_MARGIN_SOURCE_CONFLICT" });
  assert.throws(() => check(snapshotted, noPrice), { code: "RAW_MATERIAL_MARGIN_SOURCE_CONFLICT" });
  const openIssue = { ...calibrated, rawMaterialIssueRecords: [
    ...calibrated.rawMaterialIssueRecords, { ...inbound.rawMaterialIssueRecords[0], issueRecordId: "ISSUE-OPEN" },
  ] };
  assert.throws(() => generate(openIssue, workspace), { code: "RAW_MATERIAL_MARGIN_SOURCE_CONFLICT" });
  openIssue.rawMaterialIssueRecords[1].consumptionStatus = "已转挂";
  assert.equal(generate(openIssue, workspace).marginSnapshotGrossProfitAmount, 630);
  const partial = { ...calibrated, rawMaterialIssueRecords: calibrated.rawMaterialIssueRecords.map(row =>
    ({ ...row, consumptionStatus: "部分消耗/机边" })) };
  assert.equal(generate(partial, workspace).marginSnapshotGrossProfitAmount, 630);
  partial.rawMaterialConsumptionRecords = [...partial.rawMaterialConsumptionRecords,
    { ...inbound.rawMaterialConsumptionRecords[0], consumptionRecordId: "NOT-COSTED-YET" }];
  assert.throws(() => generate(partial, workspace), { code: "RAW_MATERIAL_MARGIN_SOURCE_CONFLICT" });
  console.log("PASS prior missing revenue snapshot retained, successor reconciled once, incomplete second receipt or changed sale blocked.");

  // Early releases could persist one pending snapshot per receipt for the same line.
  // A subsequent unrelated cost on the second receipt must not revive that prior sale.
  const secondary = "RMI-ACTION-2";
  const twoLines = { ...workspace, orderLines: [...workspace.orderLines,
    { ...workspace.orderLines[0], id: "LINE-2", amount: 400 }], productionTasks: [...workspace.productionTasks,
    { ...workspace.productionTasks[0], id: "TASK-2", orderLineId: "LINE-2" }] };
  const calibrateSecondary = (id, weight) => {
    const receipt = { ...inbound, id: secondary,
      rawMaterialIssueRecords: [{ ...inbound.rawMaterialIssueRecords[0], inboundId: secondary, issueRecordId: "OTHER-I-" + id,
        rollId: "OTHER-R-" + id, productionTaskId: "TASK-" + id, productionTaskOrderLineId: "LINE-" + id }],
      rawMaterialConsumptionRecords: [{ ...inbound.rawMaterialConsumptionRecords[0], inboundId: secondary,
        issueRecordId: "OTHER-I-" + id, rollId: "OTHER-R-" + id, consumptionRecordId: "OTHER-C-" + id, consumedWeightKg: weight }] };
    return ["generate_cost_draft", "confirm_cost_draft", "calibrate_loss"].reduce((before, action) =>
      applyRawMaterialCostMarginAction({ ...common, workspace: twoLines, action, before, now,
        body: { expectedOutputQuantity: 1000, actualQualifiedOutputQuantity: 980 } }), receipt);
  };
  const duplicate = generate(calibrateSecondary(1, 10), twoLines);
  const both = { ...twoLines, rawMaterialInbounds: [duplicate] };
  const combined = generate(snapshotted, both);
  assert.equal(combined.marginSnapshotGrossProfitAmount, 540);
  const merged = check(combined, both);
  assert.equal(merged.rawMaterialOrderMarginReports[0].totalSalesAmount, 900);
  assert.equal(merged.rawMaterialOrderMarginReports[0].totalMaterialCostAmount, 360);
  const next = calibrateSecondary(2, 20);
  const nextInput = { ...duplicate };
  for (const key of ["rawMaterialIssueRecords", "rawMaterialConsumptionRecords", "rawMaterialCostAllocationDrafts",
    "rawMaterialCostAllocationConfirmations", "rawMaterialCostLossCalibrations"]) {
    nextInput[key] = [...duplicate[key], ...next[key]];
  }
  const after = { ...twoLines, rawMaterialInbounds: [merged] };
  const secondReport = check(generate(nextInput, after), after);
  assert.equal(secondReport.rawMaterialOrderMarginReports[0].totalSalesAmount, 400);
  assert.equal(secondReport.rawMaterialOrderMarginReports[0].totalMaterialCostAmount, 180);
  assert.deepEqual(secondReport.rawMaterialOrderMarginSnapshots[0], duplicate.rawMaterialOrderMarginSnapshots[0]);
  console.log("PASS old pending snapshots across receipts yield one sale, unrelated subsequent line stays independent.");
}

console.log("Raw-material cost/margin action checks passed: routing isolation, input immutability, and the full draft-to-report lifecycle are covered.");

for (const changed of [
 {rawMaterialCostAllocationDrafts:[]},
 {rawMaterialCostAllocationDrafts:confirmed.rawMaterialCostAllocationDrafts.map(row=>({...row,confirmedCostAmount:999}))},
 {rawMaterialCostAllocationDrafts:confirmed.rawMaterialCostAllocationDrafts.map(row=>({...row,costConfirmationId:'OTHER-CONFIRMATION'}))},
]) {
 const before={...confirmed,...changed};const frozen=JSON.stringify(before);
 assert.throws(()=>applyRawMaterialCostMarginAction({action:'calibrate_loss',before,body:{expectedOutputQuantity:1000,actualQualifiedOutputQuantity:950},now:'2026-09-02T01:02:00.000Z',...common}),error=>error.code==='RAW_MATERIAL_COST_CONFIRMATION_SOURCE_INVALID');
 assert.equal(JSON.stringify(before),frozen,'Rejected source must not mutate the inbound or append calibration evidence');
}
console.log('PASS actual calibration action rejects missing/mismatched/cross-confirmation sources without changing its input.');

for(const drafts of [
 [...drafted.rawMaterialCostAllocationDrafts,...drafted.rawMaterialCostAllocationDrafts],
 drafted.rawMaterialCostAllocationDrafts.map(row=>({...row,inboundId:'OTHER-INBOUND'})),
 drafted.rawMaterialCostAllocationDrafts.map(row=>({...row,marginSnapshotId:'OLD-SNAPSHOT'})),
]) {
 const before={...drafted,rawMaterialCostAllocationDrafts:drafts};const frozen=JSON.stringify(before);
 assert.throws(()=>applyRawMaterialCostMarginAction({action:'confirm_cost_draft',before,body:{},now:'2026-09-02T01:01:00.000Z',...common}),e=>e.code==='RAW_MATERIAL_COST_DRAFT_SOURCE_INVALID');
 assert.equal(JSON.stringify(before),frozen);
}
console.log('PASS actual cost confirmation rejects duplicate/cross-inbound/later-stage drafts without mutating source.');
