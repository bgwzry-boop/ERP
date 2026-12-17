import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_RAW_MATERIAL_ROLL_INVENTORY_STATUS,
  RAW_MATERIAL_ONE_CLICK_INBOUND_ACTION,
  RAW_MATERIAL_WHOLE_ROLL_MACHINE_LABELS,
  evaluateRawMaterialOneClickInbound,
  rawMaterialRollWidthCm,
  resolveRawMaterialWholeRollMachine,
} from "../src/domain/rawMaterialWholeRollPolicy.js";
import { buildOfficeReviewRows, applyOfficeRollCorrection, replaceWidthInSpec } from "../src/domain/officeRawMaterialInboundFlow.js";
import { buildRawMaterialRollLabelModel } from "../src/domain/rawMaterialRollLabel.js";
import { buildRawMaterialRollLedger } from "../src/domain/rawMaterialRollInventoryState.js";
import { buildRawMaterialStockLookup } from "../shared/rawMaterialInventorySupport.js";
import { resolveRollWidth } from "../shared/rawMaterialRollInventory.js";
import { formatRawMaterialMobileSpec, parseRawMaterialSpec } from "../shared/rawMaterialSpec.js";
import { RAW_MATERIAL_MACHINE_OPTIONS } from "../src/domain/rawMaterialScanOutbound.js";
import { applyLocalRawMaterialInboundLabelAction } from "../src/domain/rawMaterialInboundLocalLabelActions.js";
import { applyRawMaterialInboundAction } from "../server/services/rawMaterialInboundCommandService.mjs";

assert.equal(DEFAULT_RAW_MATERIAL_ROLL_INVENTORY_STATUS, "可用");
assert.equal(RAW_MATERIAL_ONE_CLICK_INBOUND_ACTION, "本单已贴齐/一键入库");
assert.deepEqual(RAW_MATERIAL_MACHINE_OPTIONS, RAW_MATERIAL_WHOLE_ROLL_MACHINE_LABELS);
assert.deepEqual([...RAW_MATERIAL_WHOLE_ROLL_MACHINE_LABELS], ["1号机", "2号机", "3号机", "4号机", "5号机", "6号机", "7号机", "8号机", "9号机"]);
assert.equal(resolveRawMaterialWholeRollMachine("BAG-09"), "9号机");
assert.equal(resolveRawMaterialWholeRollMachine("制袋机-03"), "3号机");
assert.equal(resolveRawMaterialWholeRollMachine("PRINT-01"), "1号丝印机", "printing workshop picks rolls too (2026-10-29)");
assert.equal(resolveRawMaterialWholeRollMachine("3号丝印机"), "3号丝印机");
assert.equal(resolveRawMaterialWholeRollMachine("切袋机-01"), "");
assert.equal(resolveRawMaterialWholeRollMachine("丝印车间"), "丝印车间", "丝印 tasks share one pool");
assert.equal(resolveRawMaterialWholeRollMachine("10号机"), "");

const workbenchSource = readFileSync(new URL("../src/features/raw-materials/RawMaterialInboundWorkbench.jsx", import.meta.url), "utf8");
const reviewSource = readFileSync(new URL("../docs/prototypes/raw-material-roll-inventory-review/src/App.jsx", import.meta.url), "utf8");
assert.match(workbenchSource, /useState\(DEFAULT_RAW_MATERIAL_ROLL_INVENTORY_STATUS\)/);
assert.match(workbenchSource, /setStatus\(DEFAULT_RAW_MATERIAL_ROLL_INVENTORY_STATUS\)/);
assert.match(workbenchSource, /widthLabel\}::\$\{item\.color\}/);
assert.match(reviewSource, /useState\("可用"\)/);
assert.match(reviewSource, /setStatus\("可用"\)/);

function roll(id, overrides = {}) {
  return {
    id,
    supplierRollNo: id,
    weightKg: 80,
    labelStatus: "已打印待贴标",
    inventoryStatus: "待贴标",
    ...overrides,
  };
}

const pendingInbound = {
  id: "RMI-WHOLE-1",
  revision: 1,
  supplierName: "测试供应商",
  materialType: "无纺布",
  productName: "本白布",
  spec: "78*80*2000",
  factoryColor: "本白",
  widthCm: 80,
  unit: "kg",
  status: "已打印待贴标",
  rolls: [roll("RM-WHOLE-01"), roll("RM-WHOLE-02")],
};

const blocked = evaluateRawMaterialOneClickInbound({
  rolls: [roll("RM-A"), roll("RM-B", { labelStatus: "待打印标签", inventoryStatus: "不可用" })],
});
assert.equal(blocked.allowed, false);
assert.equal(blocked.printedLabelCount, 1);
assert.equal(blocked.rollCount, 2);
assert.match(blocked.blocker, /不能一键入库/);

const exceptionGate = evaluateRawMaterialOneClickInbound({
  rolls: [
    roll("RM-OK"),
    roll("RM-BAD", { labelStatus: "标签或实物不符/待确认", inventoryStatus: "待确认" }),
  ],
});
assert.equal(exceptionGate.allowed, false);
assert.equal(exceptionGate.exceptionCount, 1);

// An OCR header comes from the first row. A missing width on a later row
// must block the entire batch without changing any roll or its label version.
const unknownWidth = {
  ...pendingInbound,
  rolls: [
    roll("RM-A", { ocrLineId: "A", widthCm: 80 }),
    roll("RM-B", { ocrLineId: "B", spec: "90g*1600m", widthCm: 0 }),
  ],
};
const beforeWidthCheck = structuredClone(unknownWidth);
const widthGate = evaluateRawMaterialOneClickInbound(unknownWidth);
assert.equal(widthGate.allowed, false);
assert.equal(widthGate.missingWidthCount, 1);
assert.match(widthGate.blocker, /1 卷宽幅还没看清/);
const missingWidthError = error => error.code === "RAW_MATERIAL_ONE_CLICK_INBOUND_BLOCKED"
  && error.statusCode === 409 && error.details.missingWidthCount === 1;
assert.throws(() => applyRawMaterialInboundAction({
  inbounds: [unknownWidth], inboundId: unknownWidth.id, action: "one-click-inbound",
  operatorId: "U-OFFICE-A", body: { expectedRevision: 1 },
}), missingWidthError);
assert.throws(() => applyLocalRawMaterialInboundLabelAction(unknownWidth, {
  action: RAW_MATERIAL_ONE_CLICK_INBOUND_ACTION,
}), missingWidthError);
assert.deepEqual(unknownWidth, beforeWidthCheck);
assert.equal(evaluateRawMaterialOneClickInbound({
  rolls: [roll("RM-A", { widthCm: -1 }), roll("RM-B", { widthCm: Infinity })],
}).missingWidthCount, 2);
assert.equal(rawMaterialRollWidthCm({ spec: "70*82*2000" }), 0);
assert.equal(rawMaterialRollWidthCm({ spec: "85*78*1500" }, pendingInbound), 85);
assert.equal(rawMaterialRollWidthCm({}, { spec: "78*90*2000" }), 90);
assert.equal(rawMaterialRollWidthCm({ widthCm: "60", supplierColor: "天兰条" }), 60);
assert.equal(rawMaterialRollWidthCm({ spec: "65*5" }), 5);
assert.equal(rawMaterialRollWidthCm({ materialCategory: "提手条" }), 5);
assert.equal(rawMaterialRollWidthCm({ supplierColor: "天兰条" }), 5);
assert.equal(evaluateRawMaterialOneClickInbound({
  rolls: [roll("RM-A", { spec: "78*80*1300" }), roll("RM-B", { spec: "65*5" })],
}).allowed, true);

// Reproduce a mixed-width supplier note through the actual office correction,
// command service, label, ledger and stock lookup (no live data or printer).
const sourceLines = ["78*80*1500", "78*90"].map((spec, index) => ({
  lineId: "L" + index,
  values: { materialType: "无纺布", supplierColor: index ? "宝蓝" : "大红", spec, rollCount: 1,
    unit: "kg", totalWeightKg: 100, rollWeightsKg: [100], unitPrice: 5, amount: 500 },
}));
const mixedReceipt = {
  id: "RMI-MIXED-WIDTH", revision: 1, status: "已识别待复核", supplierName: "测试",
  ocrProvider: "tencent_cloud_table_v3", documentDirection: "supplier_delivery",
  ...sourceLines[0].values, widthCm: 80, lengthM: 1500, rollCount: 2, totalWeightKg: 200, amount: 1000,
  ocrLines: sourceLines,
};
function receiptAction(item, action, body = {}) {
  return applyRawMaterialInboundAction({ inbounds: [item], inboundId: item.id, action,
    operatorId: "U-OFFICE-A", body: { expectedRevision: item.revision, ...body } }).inbound;
}
const secondRow = buildOfficeReviewRows(mixedReceipt)[1];
assert.equal(secondRow.widthCm, 0);
assert.match(secondRow.blocker, /宽幅/);
assert.throws(() => receiptAction(mixedReceipt, "review", { lineReviews: sourceLines }), /宽幅/);
const corrected = applyOfficeRollCorrection({ row: secondRow, correction: { widthCm: "90" } });
assert.equal(buildOfficeReviewRows(mixedReceipt, corrected.lineDrafts)[1].widthCm, 90);
const correctedLines = [sourceLines[0], { lineId: "L1", values: { ...sourceLines[1].values, spec: corrected.lineDrafts.L1.spec } }];
const reviewed = receiptAction(mixedReceipt, "review", { lineReviews: correctedLines });
assert.equal(reviewed.ocrLines[1].recognizedValues.spec, "78*90");
assert.equal(reviewed.ocrLines[1].reviewStatus, "人工修改");
assert.deepEqual(reviewed.rolls.map(item => item.widthCm), [80, 90]);
const printedMixed = receiptAction(reviewed, "print_labels");
const secondLabel = buildRawMaterialRollLabelModel(printedMixed, printedMixed.rolls[1]);
assert.equal(secondLabel.widthText, "90");
assert.equal(secondLabel.lengthText, "");
const posted = receiptAction(printedMixed, "one_click_inbound");
const issueSecond = bagColor => applyRawMaterialInboundAction({
  workspace: {
    rawMaterialUntaskedIssueAllowed: false,
    productionTasks: [{ id: "PT", orderLineId: "OL", machineId: "BAG-01", publishedScheduleId: "SCH", taskStatus: "制袋中", plannedQty: 1000 }],
    orderLines: [{ id: "OL", size: "30*37*10", bagColor, lineStatus: "制袋中" }],
  },
  inbounds: [posted], inboundId: posted.id, action: "issue_to_machine", operatorId: "U-WORKSHOP",
  body: { expectedRevision: posted.revision, rollId: posted.rolls[1].id, machineId: "BAG-01", productionTaskId: "PT" },
}).inbound;
assert.equal(posted.rolls[1].factoryColorMappingStatus, "supplier_provisional");
assert.throws(() => issueSecond("大红"), { code: "RAW_MATERIAL_PRODUCTION_TASK_COLOR_MISMATCH" });
assert.equal(posted.rolls[1].inventoryStatus, "可用");
const blueIssue = issueSecond("宝蓝");
assert.equal(blueIssue.rolls[1].inventoryStatus, "机边领用");
assert.equal(blueIssue.rolls[1].factoryColor, "", "票面色用于核实，不能自动写为厂色");
assert.equal(blueIssue.rolls[1].supplierColor, "宝蓝");
assert.deepEqual(buildRawMaterialRollLedger([posted]).map(item => item.widthCm), [80, 90]);
for (const widthCm of [80, 90]) assert.equal(buildRawMaterialStockLookup([posted], { widthCm }).availableRollCount, 1);
assert.equal(resolveRollWidth(unknownWidth, unknownWidth.rolls[1]).widthCm, 0);
assert.equal(buildRawMaterialRollLabelModel(unknownWidth, unknownWidth.rolls[1]).widthText, "待补");
assert.equal(applyLocalRawMaterialInboundLabelAction(unknownWidth, {
  action: "确认贴标入库", options: { rollId: "RM-B", expectedLabelVersion: 1, matchResult: "matched" },
}), unknownWidth);
assert.equal(replaceWidthInSpec("90g*1.6米", 160), "90克*160cm");
assert.equal(replaceWidthInSpec("", 87, 70), "70克*87cm");
assert.equal(replaceWidthInSpec("70*82*2000", 82), "70*82*2000");
assert.equal(parseRawMaterialSpec(formatRawMaterialMobileSpec(replaceWidthInSpec("70*82*2000", 82, 70))).widthCm, 82);
assert.equal(rawMaterialRollWidthCm({ spec: "55cm / 60g" }), 55);
assert.equal(rawMaterialRollWidthCm({ spec: "90克*1.6米" }), 0);
assert.equal(rawMaterialRollWidthCm({ spec: "78*90" }, mixedReceipt), 0);

const incompleteInbound = {
  ...pendingInbound,
  id: "RMI-WHOLE-BLOCKED",
  rolls: [roll("RM-BLOCK-01"), roll("RM-BLOCK-02", { labelStatus: "待打印标签", inventoryStatus: "不可用" })],
};
assert.throws(() => applyRawMaterialInboundAction({
  inbounds: [incompleteInbound],
  inboundId: incompleteInbound.id,
  action: "one_click_inbound",
  operatorId: "U-OFFICE-A",
  operatorName: "办公室A",
  serverNow: "2026-10-21T02:00:00.000Z",
  body: { expectedRevision: 1 },
}), (error) => error.code === "RAW_MATERIAL_ONE_CLICK_INBOUND_BLOCKED");

const opened = applyRawMaterialInboundAction({
  inbounds: [pendingInbound],
  inboundId: pendingInbound.id,
  action: "本单已贴齐/一键入库",
  operatorId: "U-OFFICE-A",
  operatorName: "办公室A",
  serverNow: "2026-10-21T02:00:00.000Z",
  body: { expectedRevision: 1, location: "原料库-可用区" },
});
assert.equal(opened.inbound.rolls.every((item) => item.inventoryStatus === "可用"), true);
assert.equal(opened.inbound.rolls.every((item) => item.labelStatus === "已贴标/可用库存"), true);
assert.equal(opened.inbound.labelVerificationSummary.oneClickInbound, true);

const reviewedForPrint = {
  ...pendingInbound,
  id: "RMI-WHOLE-PRINT",
  status: "已复核待打印标签",
  rolls: [
    roll("RM-PRINT-01", { labelStatus: "待打印标签", inventoryStatus: "不可用" }),
    roll("RM-PRINT-02", { labelStatus: "待打印标签", inventoryStatus: "不可用" }),
  ],
};
const printedOnly = applyRawMaterialInboundAction({
  inbounds: [reviewedForPrint],
  inboundId: reviewedForPrint.id,
  action: "打印卷标",
  operatorId: "U-OFFICE-A",
  operatorName: "办公室A",
  serverNow: "2026-10-21T01:00:00.000Z",
  body: { expectedRevision: 1 },
});
assert.equal(printedOnly.inbound.status, "已打印待贴标");
assert.equal(printedOnly.inbound.rolls.every((item) => item.labelStatus === "已打印待贴标"), true);
assert.equal(printedOnly.inbound.rolls.every((item) => item.inventoryStatus === "不可用"), true, "printing alone must not mark rolls available");
assert.equal(evaluateRawMaterialOneClickInbound(printedOnly.inbound).allowed, true);

const exceptionInbound = {
  ...pendingInbound,
  id: "RMI-WHOLE-EX",
  rolls: [
    roll("RM-EX-01"),
    roll("RM-EX-02", { labelStatus: "标签或实物不符/待确认", inventoryStatus: "待确认" }),
  ],
};
assert.throws(() => applyRawMaterialInboundAction({
  inbounds: [exceptionInbound],
  inboundId: exceptionInbound.id,
  action: "one_click_inbound",
  operatorId: "U-OFFICE-A",
  operatorName: "办公室A",
  serverNow: "2026-10-21T02:05:00.000Z",
  body: { expectedRevision: 1 },
}), (error) => error.code === "RAW_MATERIAL_ONE_CLICK_INBOUND_BLOCKED" && error.details.exceptionCount === 1);
assert.equal(exceptionInbound.rolls[1].inventoryStatus, "待确认", "exception rolls stay out of available stock");

const availableInbound = {
  ...pendingInbound,
  id: "RMI-WHOLE-OUT",
  status: "已贴标入库/可用",
  rolls: [roll("RM-OUT-01", { labelStatus: "已贴标/可用库存", inventoryStatus: "可用", weightKg: 96.5 })],
};

assert.throws(() => applyRawMaterialInboundAction({
  inbounds: [availableInbound],
  inboundId: availableInbound.id,
  action: "issue_to_machine",
  operatorId: "U-WAREHOUSE-A",
  operatorName: "库房A",
  serverNow: "2026-10-21T03:00:00.000Z",
  body: { expectedRevision: 1, rollId: "RM-OUT-01", machineId: "1号机", issuedWeightKg: 40 },
}), (error) => error.code === "RAW_MATERIAL_PARTIAL_ISSUE_DISABLED");

assert.throws(() => applyRawMaterialInboundAction({
  inbounds: [availableInbound],
  inboundId: availableInbound.id,
  action: "issue_to_machine",
  operatorId: "U-WAREHOUSE-A",
  operatorName: "库房A",
  serverNow: "2026-10-21T03:01:00.000Z",
  body: { expectedRevision: 1, rollId: "RM-OUT-01", machineId: "切袋机-01" },
}), (error) => error.code === "RAW_MATERIAL_ISSUE_MACHINE_NOT_ALLOWED");

const issued = applyRawMaterialInboundAction({
  inbounds: [availableInbound],
  inboundId: availableInbound.id,
  action: "扫码出库",
  operatorId: "U-WAREHOUSE-A",
  operatorName: "库房A",
  serverNow: "2026-10-21T03:02:00.000Z",
  body: { expectedRevision: 1, rollId: "RM-OUT-01", machineId: "BAG-04" },
});
assert.equal(issued.inbound.rolls.length, 1);
assert.equal(issued.inbound.rolls[0].inventoryStatus, "机边领用");
assert.equal(issued.inbound.rolls[0].machineId, "4号机");
assert.equal(issued.inbound.rolls[0].weightKg, 96.5);
assert.equal(issued.inbound.rawMaterialSplitRecords.length, 0);
assert.notEqual(issued.inbound.rolls[0].inventoryStatus, "可用");

for (const action of ["return_leftover", "余料退回", "review_leftover", "复核余料可用"]) {
  const before = structuredClone(issued.inbound);
  assert.throws(() => applyRawMaterialInboundAction({
    inbounds: [issued.inbound],
    inboundId: availableInbound.id,
    action,
    operatorId: "U-WAREHOUSE-A",
    operatorName: "库房A",
    serverNow: "2026-10-21T03:03:00.000Z",
    body: { expectedRevision: issued.inbound.revision, rollId: "RM-OUT-01", reviewedWeightKg: 96.5, leftoverWeightKg: 96.5 },
  }), (error) => error.code === "RAW_MATERIAL_LEFTOVER_RETURN_TO_AVAILABLE_DISABLED", action);
  assert.deepEqual(issued.inbound, before, `${action} must not restore available stock`);
  assert.equal(issued.inbound.rolls[0].inventoryStatus, "机边领用");
}

const pendingLeftover = {
  ...issued.inbound,
  rolls: [{ ...issued.inbound.rolls[0], inventoryStatus: "余料待复核", leftoverWeightKg: 20 }],
};
for (const action of ["review_leftover", "复核余料可用", "return_leftover"]) {
  const before = structuredClone(pendingLeftover);
  assert.throws(() => applyRawMaterialInboundAction({
    inbounds: [pendingLeftover],
    inboundId: availableInbound.id,
    action,
    operatorId: "U-WAREHOUSE-A",
    operatorName: "库房A",
    serverNow: "2026-10-21T03:04:00.000Z",
    body: { expectedRevision: pendingLeftover.revision, rollId: "RM-OUT-01", reviewedWeightKg: 20 },
  }), (error) => error.code === "RAW_MATERIAL_LEFTOVER_RETURN_TO_AVAILABLE_DISABLED", action);
  assert.deepEqual(pendingLeftover, before);
  assert.equal(pendingLeftover.rolls[0].inventoryStatus, "余料待复核");
  assert.notEqual(pendingLeftover.rolls[0].inventoryStatus, "可用");
}

console.log("raw-material whole-roll policy checks passed");

await import("./check-raw-material-machine-range.mjs");
