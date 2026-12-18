import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { buildXlsxWorkbookFromWorksheets } from "../src/domain/xlsxWorkbook.js";
import { precheckRawMaterialSupplierStatementWorkbook as parse } from "../src/domain/rawMaterialSupplierStatementImport.js";
import {
  createReviewDraftPayload, applySupplierStatementPeriod, applyReviewConfirmation, applyStatementConfirmation, applyPayableDraftGeneration,
} from "../server/rawMaterialSupplierStatementReviewRepository.mjs";
import { applyRawMaterialInboundAction } from "../server/services/rawMaterialInboundCommandService.mjs";
import { buildRawMaterialInboundListResponse } from "../server/services/rawMaterialInboundReadProjectionService.mjs";
import { buildRawMaterialOcrReviewedRolls } from "../shared/rawMaterialOcrLineReview.js";
import { toRawMaterialInboundActionSlug } from "../shared/rawMaterialInboundActionSlugs.js";
import { buildOfficeMatchedAttachPayload, evaluateOfficeInboundCompletion, resolveOfficeInboundStep } from "../src/domain/officeRawMaterialInboundFlow.js";
import { initialRawMaterialInbounds } from "../src/data/fixtures.js";

const receipt = { id: "B2", supplierName: "北陈", status: "已入库", deliveryNoteNo: "DD-01", totalWeightKg: 100,
  rolls: [{ id: "S2", supplierRollNo: "X", originalWeightKg: 100, weightKg: 50 }] };
const other = { id: "B1", supplierName: "其他供应商", status: "已识别待复核", deliveryNoteNo: "DD-NO",
  rolls: [{ id: "S1", supplierRollNo: "", weightKg: 500 }] };
const returned = { id: "R1", supplierName: "北陈", status: "退货单已复核", documentDirection: "supplier_return",
  receivedAt: "2026-11-03", deliveryNoteNo: "TH-02", totalWeightKg: -10, amount: -100 };
const line = ["2026-11-02", "DD-01", "布料", "X", 100, 1000];
const footer = (label, amount) => [label, "", "", "", 10, amount];
async function workbook(rows, existingInbounds = [receipt]) {
  const bytes = buildXlsxWorkbookFromWorksheets({ worksheets: [{ name: "北陈", rows: [
    ["日期", "单号", "品名", "批号", "重量", "金额"], ...rows,
  ] }] });
  return parse({ bytes, existingInbounds, fileName: "十一月.xlsx" });
}
function draft(statementResult, rawMaterialInbounds = [receipt]) {
  const workspace = { rawMaterialInbounds };
  const args = { workspace, statementResult, reviewId: "AUDIT-M", operatorId: "OFFICE",
    periodStart: "2026-11-01", periodEnd: "2026-11-30", decision: "一致" };
  workspace.rawMaterialSupplierStatementReviews = [createReviewDraftPayload(args).review];
  return args;
}
function confirm(args) {
  args.workspace.rawMaterialSupplierStatementReviews = applyReviewConfirmation(args).reviews;
  args.workspace.rawMaterialSupplierStatementReviews = applyStatementConfirmation(args).reviews;
}
function payable(args) {
  confirm(args);
  return applyPayableDraftGeneration(args).payableDraft.payableAmount;
}
const unresolved = { code: "RAW_MATERIAL_SUPPLIER_REVIEW_UNRESOLVED" };

// M1. The supplier's own subtotal and final total are reconciliation evidence.
for (const label of ["合计", "小计", "应付总计"]) {
  const parsed = await workbook([line, footer(label, 1000)]);
  assert.equal(parsed.adjustments[0].isCurrentPeriod, false);
  assert.equal(payable(draft(parsed)), 1000);
  const off = await workbook([line, footer(label, 1010)]);
  assert.equal(off.summary.status, "blocked");
  assert.match(off.issues.find(issue => issue.severity === "error").message, /差额 10.00/);
  assert.throws(() => draft({ ...off, issues: [] }), { code: "RAW_MATERIAL_STATEMENT_TOTAL_DIFFERENT" });
}

// M2. A standalone credit is not silently signed or booked, even after reloading.
for (const amount of [100, -100]) {
  const parsed = await workbook([line, footer("减退货", amount), footer("应付总计", 900)]);
  const args = draft(parsed);
  const adjustment = args.workspace.rawMaterialSupplierStatementReviews[0].adjustments[0];
  assert.equal(adjustment.amount, amount);
  assert.throws(() => applyReviewConfirmation(args), unresolved);
  args.adjustments = [{ id: adjustment.id, amount, confirmed: true }];
  assert.throws(() => applyReviewConfirmation(args), { code: "RAW_MATERIAL_SUPPLIER_RETURN_CONFIRMATION_REQUIRED" });
  args.adjustments[0].note = "已核实供应商退货凭证";
  assert.equal(payable(args), 900);
  const linked = draft(parsed, [receipt, returned]);
  assert.deepEqual(linked.workspace.rawMaterialSupplierStatementReviews[0].linkedSupplierReturnIds, ["R1"]);
  assert.equal(payable(linked), 900);
  const detailed = await workbook([line, ["2026-11-03", "TH-02", "布料", "", -10, -100],
    footer("退货合计", amount), footer("应付总计", 900)], [receipt, returned]);
  assert.equal(detailed.adjustments[0].isCurrentPeriod, false);
  assert.equal(payable(draft(detailed, [receipt, returned])), 900);
}

// Re-saving a period must not split one adjustment into a second ERP credit.
// Older drafts lack a supplier or weight on the adjustment itself.
for (const old of [false, true]) {
  const parsed = await workbook([line, footer("减退货", 100), footer("退货合计", 100), footer("应付总计", 900)]);
  assert.equal(parsed.adjustments[1].isCurrentPeriod, false);
  const linked = draft(parsed, [receipt, returned]);
  const before = linked.workspace.rawMaterialSupplierStatementReviews[0];
  assert.equal(before.adjustments[0].supplierName, before.supplierName);
  assert.equal(before.adjustments[0].totalWeightKg, 10);
  if (old) {
    delete before.adjustments[0].supplierName;
    delete before.adjustments[0].totalWeightKg;
  }
  const resaved = applySupplierStatementPeriod({ ...linked, expectedRevision: before.revision });
  linked.workspace.rawMaterialSupplierStatementReviews = resaved.reviews;
  assert.deepEqual(resaved.review.linkedSupplierReturnIds, ["R1"]);
  assert.deepEqual(resaved.review.addedSupplierReturnIds, []);
  assert.equal(resaved.review.adjustments.filter(item => item.isCurrentPeriod).length, 1);
  assert.equal(payable(linked), 900);
}
const wrongTotal = await workbook([line, footer("减退货", 100), footer("退货合计", 110)]);
assert.equal(wrongTotal.summary.status, "blocked");
assert.throws(() => draft(wrongTotal), { code: "RAW_MATERIAL_STATEMENT_TOTAL_DIFFERENT" });
const standalone = draft(await workbook([line, footer("退货合计", 100)]));
assert.throws(() => applyReviewConfirmation(standalone), unresolved);
const conflict = draft(await workbook([line, footer("减退货", 100), footer("应付总计", 900)]),
  [receipt, { ...returned, totalWeightKg: -17 }]);
const discrepancy = conflict.workspace.rawMaterialSupplierStatementReviews[0];
assert.deepEqual(discrepancy.linkedSupplierReturnIds, []);
conflict.adjustments = [{ id: discrepancy.adjustments[0].id, amount: 100, confirmed: true, note: "核实扣款" }];
assert.throws(() => applyReviewConfirmation(conflict), { code: "RAW_MATERIAL_STATEMENT_TOTAL_DIFFERENT" });

// M3. Server rechecks supplier, direction, status, roll identity and weight.
const unrelated = ["2026-11-12", "XX999", "卷材", "UNRELATED", 90, 900];
const foreign = await workbook([unrelated], [other]);
assert.equal(foreign.rows[0].matchingStatus, "unmatched");
for (const sources of [
  [other], [{ ...receipt, supplierName: "北陈新厂" }], [{ ...receipt, status: "已作废" }],
  [{ ...receipt, status: "已识别待复核" }], [{ ...receipt, documentDirection: "supplier_return", status: "退货单已复核" }],
  [receipt, { ...receipt, id: "TWIN" }],
]) {
  const parsed = await workbook([line], sources);
  assert.notEqual(parsed.rows[0].matchingStatus, "matched");
  Object.assign(parsed.rows[0], { matchingStatus: "matched", matchedInboundId: sources[0].id });
  assert.throws(() => applyReviewConfirmation(draft(parsed, sources)), unresolved);
}
const noBatch = { ...receipt, deliveryNoteNo: "", rolls: [{ id: "W", supplierRollNo: "", weightKg: 90 }] };
assert.equal((await workbook([unrelated], [noBatch])).rows[0].matchingStatus, "unmatched");
assert.equal((await workbook([[...line.slice(0, 4), 90, 900]])).rows[0].matchingStatus, "candidate");
const stale = draft(await workbook([line]));
confirm(stale);
stale.workspace.rawMaterialInbounds = [{ ...receipt, status: "已作废" }];
assert.throws(() => applyPayableDraftGeneration(stale), unresolved);

function action(before, name, body = {}) {
  return applyRawMaterialInboundAction({ inbounds: [before], inboundId: before.id, action: name,
    operatorId: "OFFICE", body: { expectedRevision: before.revision, ...body } });
}
const ready = { id: "MOBILE", revision: 1, status: "已复核待打印标签", supplierName: "测试厂", factoryColor: "红色",
  rolls: buildRawMaterialOcrReviewedRolls({ inboundId: "MOBILE", lines: ["海兰", "米色"].map((supplierColor, index) =>
    ({ lineId: String(index + 1), values: { rollCount: 1, supplierColor, factoryColor: "", spec: "78*80*1500", rollWeightsKg: [118] } })) }) };
const printed = action(ready, "print_labels").inbound;
const unknownPrinted = { ...printed, widthCm: 70, rolls: printed.rolls.map(roll => ({
  ...roll, widthCm: 0, spec: "78*80", specRaw: "78*80", specDisplay: "78*80",
})) };

// M4. Office label checks use the actual supplier colour until a mapping is verified.
const checks = printed.rolls.map(roll => buildOfficeMatchedAttachPayload(printed, roll));
assert.deepEqual(checks.map(check => check.checkedColor), ["海兰", "米色"]);
assert.throws(() => action(printed, "attach_confirm", { ...checks[0], checkedColor: "红色" }),
  { code: "RAW_MATERIAL_LABEL_FACTS_MISMATCH" });
const attached = checks.reduce((inbound, body) => action(inbound, "attach_confirm", body).inbound, printed);
assert.deepEqual(attached.rolls.map(roll => roll.labelVerification.checked.color), ["海兰", "米色"]);
assert(attached.rolls.every(roll => roll.inventoryStatus === "可用" && roll.factoryColor === "" && roll.factoryColorMappingStatus === "supplier_provisional"));
assert.throws(() => action(attached, "attach_confirm", checks[0]), { code: "RAW_MATERIAL_ROLL_ALREADY_AVAILABLE" });

// Mount the real phone view and page state below, with only in-memory transport.
const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  stdin: { contents: `export { RawMaterialMobileReceiving, getReceivingStep } from "./src/features/raw-materials/RawMaterialMobileReceiving.jsx";
    export { useInboundPageState } from "./src/features/raw-materials/useInboundPageState.js";
    export { OfficeInboundFlow } from "./src/features/raw-materials/OfficeInboundFlow.jsx";`,
    resolveDir: process.cwd(), loader: "jsx" },
  define: { "import.meta.env": "{}" }, loader: { ".css": "empty" }, bundle: true, format: "cjs", platform: "node", write: false, jsx: "automatic",
  external: ["react", "react-dom", "@ant-design/icons"],
});
const renderer = require("react-test-renderer");
const { createElement } = require("react");
const compiled = { exports: {} };
const testRequire = key => key === "@ant-design/icons" ? new Proxy({}, { get: () => () => null }) : require(key);
new Function("module", "exports", "require", outputFiles[0].text)(compiled, compiled.exports, testRequire);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let view;

// M5. Only an unposted exception draft can return to review with a reason.
const source = { ...initialRawMaterialInbounds.find(item => item.id === "RMI-0704-001"), sourceAttachmentId: "ORIGINAL" };
const marked = action(source, "exception", { reason: "需核实重量" }).inbound;
const resolve = toRawMaterialInboundActionSlug("处理异常并返回复核");
assert.throws(() => action(marked, resolve), { code: "RAW_MATERIAL_EXCEPTION_REASON_REQUIRED" });
const reopened = action(marked, resolve, { reason: "已逐卷复秤" });
assert.equal(resolveOfficeInboundStep(reopened.inbound), "review");
assert.equal(reopened.inbound.sourceAttachmentId, source.sourceAttachmentId);
assert.deepEqual(reopened.inbound.ocrLines, marked.ocrLines);
assert.equal(reopened.inbound.revision, marked.revision + 1);
assert.equal(reopened.operationLog.reason, "已逐卷复秤");
assert.equal(action(reopened.inbound, "void_draft", { reason: "误录" }).inbound.status, "已作废");
assert.throws(() => action(reopened.inbound, resolve, { reason: "重复" }), { statusCode: 409 });
assert.throws(() => action({ ...marked, reviewedAt: "2026-11-02" }, resolve, { reason: "已审核" }), { statusCode: 409 });
assert.throws(() => action(attached, "exception"), { statusCode: 409 });

// M6. A roll may leave the warehouse before its sibling's attachment.
function queue(item, receiptStage, expected) {
  const result = buildRawMaterialInboundListResponse([item, returned], { receiptStage });
  assert.equal(result.receiptStageCounts[receiptStage], expected);
  assert.equal(result.total, expected);
}
const deferred = action(ready, "defer_labels").inbound;
queue(deferred, "待打印", 1);
const attach = index => ({ rollId: printed.rolls[index].id, matchResult: "matched", expectedLabelVersion: 1 });
const first = action(printed, "attach_confirm", attach(0)).inbound;
queue(first, "待贴标", 1);
const issued = action(first, "issue_to_machine", { rollId: first.rolls[0].id, machineId: "1号机" }).inbound;
queue(issued, "待贴标", 1);
const complete = action(issued, "attach_confirm", attach(1)).inbound;
queue(complete, "待贴标", 0);
queue(first, "退货单", 1);
assert.doesNotMatch(complete.nextStep, /继续逐卷/);
const { RawMaterialMobileReceiving, getReceivingStep, useInboundPageState } = compiled.exports;
assert.equal(getReceivingStep(null), 1);
assert.equal(getReceivingStep(source), 2);
assert.equal(getReceivingStep(ready), 3);
assert.equal(getReceivingStep(deferred), 3);
assert.equal(getReceivingStep(printed), 4);
assert.equal(getReceivingStep(issued), 4);
assert.equal(getReceivingStep(complete), 5);
assert.equal(getReceivingStep(returned), 5);
assert.equal(complete.rolls[0].inventoryStatus, "机边领用");
assert.equal(complete.rolls[1].inventoryStatus, "可用");
for (const status of ["机边领用", "已消耗", "已退厂"]) {
  const moved = { ...complete, rolls: complete.rolls.map(roll => ({ ...roll, inventoryStatus: status })) };
  assert.equal(getReceivingStep(moved), 5);
  assert.equal(resolveOfficeInboundStep(moved), "done");
}
// A two-part OCR spec alone cannot justify a width. Only the office posts stock.
assert.throws(() => action(unknownPrinted, "attach_confirm", attach(0)), { code: "RAW_MATERIAL_ATTACH_WIDTH_REQUIRED" });
assert.equal(evaluateOfficeInboundCompletion(unknownPrinted).allowed, false);
const quarantined = action(unknownPrinted, "attach_confirm", { ...attach(0), matchResult: "mismatched" }).inbound;
assert.equal(quarantined.rolls[0].inventoryStatus, "待确认");
assert.equal(getReceivingStep(quarantined), 4);
const bulkBlocked = { code: "RAW_MATERIAL_ONE_CLICK_INBOUND_BLOCKED" };
for (const item of [ready, deferred, unknownPrinted, quarantined, issued, complete]) {
  assert.equal(evaluateOfficeInboundCompletion(item).allowed, false);
  assert.throws(() => action(item, "one_click_inbound"), bulkBlocked);
}
const corrected = { ...unknownPrinted, rolls: unknownPrinted.rolls.map(roll => ({ ...roll, widthCm: 80 })) };
assert.equal(evaluateOfficeInboundCompletion(corrected).allowed, true);
const bulk = action(corrected, "one_click_inbound").inbound;
assert.equal(bulk.labelVerificationSummary.oneClickInbound, true);
assert.equal(bulk.labelVerificationSummary.availableRollCount, 2);
assert.deepEqual(bulk.rolls.map(roll => roll.inventoryStatus), ["可用", "可用"]);
assert.equal(getReceivingStep(bulk), 5);
assert.throws(() => action(bulk, "one_click_inbound"), bulkBlocked);

const oldFrame = globalThis.requestAnimationFrame;
globalThis.requestAnimationFrame = () => 1;
let liveInbound = source;
let phoneState;
const commands = [];
function Phone() {
  const state = useInboundPageState({
    inbounds: [liveInbound], selectedId: liveInbound.id, setSelectedId() {}, authoritativeSelectedId: true,
    onAction(name, id, body) {
      assert.equal(id, liveInbound.id);
      commands.push(name);
      liveInbound = action(liveInbound, name, body).inbound;
      return liveInbound;
    },
  });
  phoneState = state;
  return createElement(RawMaterialMobileReceiving, {
    records: [liveInbound], selected: state.mobileSelected, mobileStage: state.mobileStage,
    reviewState: state.reviewState, onStageChange: state.handleMobileStageChange,
  });
}
const textOf = node => typeof node === "string" ? node : node.children.map(textOf).join("");
const click = async label => {
  const button = view.root.findAllByType("button").find(item => textOf(item).trim() === label);
  assert.ok(button, label);
  assert.equal(Boolean(button.props.disabled), false);
  await renderer.act(async () => button.props.onClick());
};
function checkPhoneStage(stage) {
  assert.equal(view.root.findByProps({ "aria-label": "原材料手机收货" }).props.className.includes(`is-stage-${stage}`), true);
  for (const button of view.root.findAllByType("button")) {
    assert.doesNotMatch(`${textOf(button)} ${button.props["aria-label"] || ""}`, /打印|补打|贴标|确认已贴|一键入库|不符|隔离|异常/);
  }
}
try {
  // Obsolete links must not resurrect the old phone printing or attachment flows.
  for (const [mobileStage, selected] of [
    ["print", ready], ["print-result", ready], ["print-success", printed], ["label-deferred", deferred],
    ["attach", issued], ["receive-partial", quarantined],
  ]) {
    await renderer.act(async () => {
      view = renderer.create(createElement(RawMaterialMobileReceiving, {
        records: [selected, source, complete, returned], selected, mobileStage, reviewState: {},
      }));
    });
    checkPhoneStage("home");
    const pending = view.root.findByProps({ "aria-label": "未完成的原材料收货单" });
    assert.equal(textOf(pending.findByType("button")), "核对全部卷材");
    assert.equal(textOf(pending.findByType("strong")), source.supplierName);
    assert.equal(view.root.findByProps({ "aria-label": "最近完成的原材料收货单" }).findAllByType("button").length, 2);
    await renderer.act(async () => view.unmount());
  }
  await renderer.act(async () => { view = renderer.create(createElement(Phone)); });
  await click("核对全部卷材");
  assert.equal(phoneState.mobileOcrReviewOpen, true);
  await renderer.act(async () => { await phoneState.handleOcrReviewConfirm(); });
  checkPhoneStage("review-saved");
  assert.equal(getReceivingStep(liveInbound), 3);
  assert.ok(liveInbound.rolls.every(roll => roll.inventoryStatus !== "可用"));
  const saved = view.root.findByProps({ "aria-label": "核对已保存" });
  assert.equal(textOf(saved.findByType("button")), "继续拍下一张");
  await click("继续拍下一张");
  checkPhoneStage("home");
  assert.equal(view.root.findAllByProps({ "aria-label": "未完成的原材料收货单" }).length, 0);
  await renderer.act(async () => view.unmount());
  for (const [record, stage] of [[complete, "receive-complete"], [returned, "return-complete"]]) {
    liveInbound = record;
    await renderer.act(async () => { view = renderer.create(createElement(Phone)); });
    const recent = view.root.findByProps({ "aria-label": "最近完成的原材料收货单" });
    await renderer.act(async () => recent.findByType("button").props.onClick());
    checkPhoneStage(stage);
    if (record === complete) {
      assert.match(textOf(view.root), /2 卷全部入库完成/);
      assert.match(textOf(view.root), /可用库存1 卷/);
    }
    await renderer.act(async () => view.unmount());
  }
  assert.deepEqual(commands, ["复核送货单"]);
} finally {
  await renderer.act(async () => view?.unmount());
  if (oldFrame) globalThis.requestAnimationFrame = oldFrame;
  else delete globalThis.requestAnimationFrame;
}
async function desktopSummary(inbound) {
  await renderer.act(async () => {
    view = renderer.create(createElement(compiled.exports.OfficeInboundFlow, { inbound }));
  });
  const summary = textOf(view.root.findByProps({ className: "office-roll-summary" }));
  if (inbound === unknownPrinted) {
    assert.match(textOf(view.root), /2 卷宽幅还没看清/);
    assert.equal(view.root.findAllByType("button").find(button => textOf(button).includes("一键入库")).props.disabled, true);
  }
  await renderer.act(async () => view.unmount());
  return summary;
}
assert.match(await desktopSummary(unknownPrinted), /2 卷 · 236 kg/);
const missingWeights = { ...printed, totalWeightKg: 0, unit: "件", materialCategory: "提手条",
  rolls: printed.rolls.map(roll => ({ ...roll, weightKg: 0 })) };
const missingSummary = await desktopSummary(missingWeights);
assert.match(missingSummary, /2 件 · 重量待补/);
assert.match(missingSummary, /原单总重 待确认/);
assert.doesNotMatch(missingSummary, /0 kg/);
assert.match(await desktopSummary({ ...printed, rolls: [printed.rolls[0], missingWeights.rolls[1]] }), /1 卷重量待补/);
assert.match(await desktopSummary({ ...printed, documentDirection: "supplier_return", totalWeightKg: -118,
  rolls: [{ ...printed.rolls[0], weightKg: -118 }] }), /1 件 · -118 kg原单总重 -118 kg/);
console.log("PASS M1–M6 supplier statement, receipt matching, mobile review handoff, office attachment, exception and queue checks.");
