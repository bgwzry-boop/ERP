import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { buildXlsxWorkbookFromWorksheets } from "../src/domain/xlsxWorkbook.js";
import { precheckRawMaterialSupplierStatementWorkbook as parse } from "../src/domain/rawMaterialSupplierStatementImport.js";
import {
  createReviewDraftPayload, applySupplierStatementPeriod, applyReviewConfirmation, applyStatementConfirmation, applyPayableDraftGeneration,
  applySupplierPaymentConfirmation,
} from "../server/rawMaterialSupplierStatementReviewRepository.mjs";
import { applyRawMaterialInboundAction } from "../server/services/rawMaterialInboundCommandService.mjs";
import { buildRawMaterialInboundListResponse } from "../server/services/rawMaterialInboundReadProjectionService.mjs";
import { buildRawMaterialOcrReviewedRolls } from "../shared/rawMaterialOcrLineReview.js";
import { toRawMaterialInboundActionSlug } from "../shared/rawMaterialInboundActionSlugs.js";
import { resolveOfficeInboundStep } from "../src/domain/officeRawMaterialInboundFlow.js";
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
    ["日期", "单号", "品名", "批号", "重量", "金额", "备注"], ...rows,
  ] }] });
  return parse({ bytes, existingInbounds, fileName: "十一月.xlsx" });
}
function draft(statementResult, rawMaterialInbounds = [receipt], periodEnd = "2026-11-30") {
  const workspace = { rawMaterialInbounds };
  const args = { workspace, statementResult, reviewId: "AUDIT-M", operatorId: "OFFICE",
    periodStart: "2026-11-01", periodEnd, decision: "一致" };
  workspace.rawMaterialSupplierStatementReviews = [createReviewDraftPayload(args).review];
  args.expectedRevision = workspace.rawMaterialSupplierStatementReviews[0].revision;
  return args;
}
function confirm(args) {
  args.workspace.rawMaterialSupplierStatementReviews = applyReviewConfirmation(args).reviews;
  args.expectedRevision = args.workspace.rawMaterialSupplierStatementReviews[0].revision;
  args.workspace.rawMaterialSupplierStatementReviews = applyStatementConfirmation(args).reviews;
  args.expectedRevision = args.workspace.rawMaterialSupplierStatementReviews[0].revision;
}
function payable(args) {
  confirm(args);
  return applyPayableDraftGeneration(args).payableDraft.payableAmount;
}
const unresolved = { code: "RAW_MATERIAL_SUPPLIER_REVIEW_UNRESOLVED" };

{
  const lineRemark = "不涉及上期欠款", tubeRemark = "本期已核，历史欠款另列，无退货";
  const args = draft(await workbook([[...line, lineRemark], [...footer("纸管扣项", 60), tubeRemark]]));
  const first = args.workspace.rawMaterialSupplierStatementReviews[0];
  assert.equal(first.rows[0].sourceRemark, lineRemark);
  assert.equal(first.adjustments[0].sourceRemark, tubeRemark);
  assert.equal(first.adjustments[0].adjustmentType, "paper_tube_deduction");
  args.adjustments = [{ id: first.adjustments[0].id, confirmed: true, amount: 60, note: "核对原票，无上期欠款" }];
  assert.equal(payable(args), 940);
}

// Amounts may be blank even when Excel supplies a weight. An explicit review
// must not lose a current deduction merely because the note mentions last month.
for (const printed of [null, 60]) {
  const parsed = await workbook([line, footer("纸管扣项", printed), footer("应付总计", 940)]);
  const item = parsed.adjustments[0];
  assert.equal(item.supplierReportedAmount, printed);
  assert.equal(item.amount, printed);
  const args = draft(parsed);
  const needsCheck = { code: "RAW_MATERIAL_SUPPLIER_TUBE_CONFIRMATION_REQUIRED" };
  assert.throws(() => applyReviewConfirmation(args), needsCheck);
  args.adjustments = [{ id: item.id, amount: 60, confirmed: true, note: "" }];
  assert.throws(() => applyReviewConfirmation(args), needsCheck);
  args.adjustments[0].note = "已核实本期纸管扣60元，与上期余额无关";
  assert.throws(() => applyReviewConfirmation({ ...args, adjustments: [{ ...args.adjustments[0], amount: 61 }] }),
    { code: "RAW_MATERIAL_STATEMENT_TOTAL_DIFFERENT" });
  assert.equal(payable(args), 940);
  const saved = args.workspace.rawMaterialSupplierStatementReviews[0].adjustments[0];
  assert.equal(saved.supplierReportedAmount, printed);
  assert.equal(saved.amount, -60);
}
// A printed tube total is evidence, never another deduction. This must
// work without a final payable total, including on data from an old page.
for (const printed of [60, -60]) {
  const parsed = await workbook([line, footer("纸管扣项", -60), footer("纸管合计", printed)]);
  assert.equal(parsed.adjustments[1].adjustmentType, "statement_control");
  assert.equal(parsed.adjustments[1].isCurrentPeriod, false);
  const args = draft(parsed);
  args.adjustments = [{ id: parsed.adjustments[1].id, confirmed: true, amount: 200, note: "合计不得覆盖" }];
  assert.equal(payable(args), 940);
  assert.equal(args.workspace.rawMaterialSupplierStatementReviews[0].adjustments[1].supplierReportedAmount, printed);
  const old = structuredClone(parsed);
  Object.assign(old.adjustments[1], { adjustmentType: "paper_tube_deduction", isCurrentPeriod: true });
  assert.equal(payable(draft(old)), 940, "Old upload clients also go through server classification");
  const legacy = draft(parsed);
  legacy.workspace.rawMaterialSupplierStatementReviews[0].adjustments = old.adjustments;
  legacy.adjustments = [{ id: old.adjustments[1].id, confirmed: true, amount: 60, note: "人工确认也不能再次扣款" }];
  assert.throws(() => applyReviewConfirmation(legacy), { code: "RAW_MATERIAL_STATEMENT_TOTAL_DIFFERENT" });
}
{
  const parsed = await workbook([line, footer("纸管扣项", -35), footer("纸管小计", -35),
    footer("纸管扣项", -25), footer("纸管小计", -25), footer("纸管总计", 60), footer("应付总计", 940)]);
  assert.equal(payable(draft(parsed)), 940);
  assert.equal(payable(draft(await workbook([line, footer("纸 管 扣项", -60), footer("纸 管 合 计", 60)]))), 940);
  const crossSheet = await workbook([line, footer("纸管扣项", -60), footer("纸管合计", -60)]);
  crossSheet.adjustments[1].sourceSheet = "另一页汇总";
  assert.throws(() => draft(crossSheet), { code: "RAW_MATERIAL_STATEMENT_TOTAL_DIFFERENT" });
  for (const rows of [
    [footer("纸管扣项", -60), footer("纸管合计", -65)],
    [footer("纸管合计", -60), footer("纸管扣项", -60)],
    [footer("纸管合计", -60), footer("纸管合计", -60)],
    [footer("纸管扣项", -60), footer("纸管合计", null)],
  ]) {
    const invalid = await workbook([line, ...rows]);
    assert.equal(invalid.summary.status, "blocked");
    assert.throws(() => draft(invalid), { code: "RAW_MATERIAL_STATEMENT_TOTAL_DIFFERENT" });
  }
}
for (const footerAmount of [-160, 160]) {
  const parsed = await workbook([line, footer("纸管扣项", -60), footer("减退货减纸管合计", footerAmount),
    ...(footerAmount < 0 ? [] : [footer("应付总计", 840)])]);
  assert.equal(parsed.adjustments[1].requiresManualReview, true);
  const args = draft(parsed, [receipt, returned]);
  const [, mixed] = args.workspace.rawMaterialSupplierStatementReviews[0].adjustments;
  const credit = args.workspace.rawMaterialSupplierStatementReviews[0].adjustments.at(-1);
  assert.equal(mixed.isCurrentPeriod, false);
  assert.equal(mixed.calculationStatus, "split_required");
  assert.throws(() => applyReviewConfirmation(args), { code: "RAW_MATERIAL_SUPPLIER_TUBE_CONFIRMATION_REQUIRED" });
  const item = { id: mixed.id, amount: 60, confirmed: true, note: "原表纸管60，另列退货100" };
  assert.throws(() => applyReviewConfirmation({ ...args, adjustments: [item] }), { code: "RAW_MATERIAL_SUPPLIER_MIXED_DEDUCTION_INVALID" });
  args.adjustments = [{ ...item, includedReturnKeys: ["adjustment:" + credit.id] }];
  assert.equal(payable(args), 840);
  const saved = args.workspace.rawMaterialSupplierStatementReviews[0].adjustments[1];
  assert.deepEqual(saved.includedReturnKeys, args.adjustments[0].includedReturnKeys);
  assert.equal(saved.supplierReportedAmount, footerAmount);
  const mismatch = draft(await workbook([line, footer("纸管扣项", -62), footer("减退货减纸管合计", footerAmount)]), [receipt, returned]);
  assert.throws(() => applyReviewConfirmation({ ...mismatch, adjustments: args.adjustments }), { code: "RAW_MATERIAL_STATEMENT_TOTAL_DIFFERENT" });
}
for (const printed of [160, -160]) {
  const parsed = await workbook([line, footer("减退货减纸管合计", printed), footer("应付总计", 840)]);
  const args = draft(parsed, [receipt, returned]);
  const [mixed, , credit] = args.workspace.rawMaterialSupplierStatementReviews[0].adjustments;
  assert.equal(credit.sourceReturnInboundId, returned.id);
  assert.throws(() => applyReviewConfirmation(args), { code: "RAW_MATERIAL_SUPPLIER_TUBE_CONFIRMATION_REQUIRED" });
  const item = { id: mixed.id, confirmed: true, note: "核实退货100元，纸管60元" };
  const key = "adjustment:" + credit.id;
  for (const invalid of [{ amount: 160 }, { amount: 160, noReturnIncluded: true },
    { amount: 160, includedReturnKeys: [key] }, { amount: 60, includedReturnKeys: [key, key] },
    { amount: 60, includedReturnKeys: ["adjustment:unknown"] }]) {
    assert.throws(() => applyReviewConfirmation({ ...args, adjustments: [{ ...item, ...invalid }] }),
      { code: "RAW_MATERIAL_SUPPLIER_MIXED_DEDUCTION_INVALID" });
  }
  args.adjustments = [{ ...item, amount: 60, includedReturnKeys: [key] }];
  assert.equal(payable(args), 840);
  const saved = args.workspace.rawMaterialSupplierStatementReviews[0].adjustments[0];
  assert.equal(saved.supplierReportedAmount, printed);
  assert.deepEqual(saved.includedReturnKeys, [key]);
}

// The first period has no returns. Extending it introduces a 100 yuan credit,
// so the previously accepted all-tube answer must be split again.
{
  const parsed = await workbook([line, footer("减退货减纸管合计", -160), footer("应付总计", 840)]);
  const args = draft(parsed, [receipt, returned], "2026-11-02");
  const item = { id: parsed.adjustments[0].id, amount: 160, confirmed: true, noReturnIncluded: true, note: "本期已核无退货" };
  const first = applyReviewConfirmation({ ...args, adjustments: [item] });
  args.workspace.rawMaterialSupplierStatementReviews = first.reviews;
  const next = applySupplierStatementPeriod({ ...args, expectedRevision: first.review.revision, periodEnd: "2026-11-30" });
  args.workspace.rawMaterialSupplierStatementReviews = next.reviews;
  args.expectedRevision = next.review.revision;
  const [mixed, , credit] = next.review.adjustments;
  assert.equal(mixed.supplierReportedAmount, -160);
  assert.equal(mixed.note, item.note);
  assert.throws(() => applyReviewConfirmation(args), { code: "RAW_MATERIAL_SUPPLIER_TUBE_CONFIRMATION_REQUIRED" });
  args.adjustments = [{ ...item, amount: 60, noReturnIncluded: false, includedReturnKeys: ["adjustment:" + credit.id], note: "补核退货100，纸管60" }];
  assert.equal(payable(args), 840);
}

// The credit stays visible and cannot be used to record a fictitious payment.
{
  const args = draft(await workbook([line, footer("纸管扣项", 1100), footer("应付总计", -100)]));
  args.adjustments = [{ id: args.statementResult.adjustments[0].id, confirmed: true, amount: 1100, note: "厂家已确认实扣" }];
  confirm(args);
  const result = applyPayableDraftGeneration(args);
  assert.equal(result.payableDraft.payableAmount, -100);
  assert.equal(result.review.paymentEffect, "none");
  args.workspace.rawMaterialSupplierStatementReviews = result.reviews;
  assert.throws(() => applySupplierPaymentConfirmation({ ...args, expectedRevision: result.review.revision, paidAmount: 1, paymentReferenceNo: "NO-PAY" }),
    { code: "RAW_MATERIAL_SUPPLIER_PAYMENT_BALANCE_INVALID" });
}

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
  linked.expectedRevision = resaved.review.revision;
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

// M4. Mount the real phone view. Only its transport is replaced by the in-memory command.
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
let mobile = printed;
let view;
const colors = [];
await renderer.act(async () => {
  view = renderer.create(createElement(compiled.exports.RawMaterialMobileReceiving, {
    attachState: {}, mobileStage: "attach", selected: printed,
    onAttach(body) {
      colors.push(body.checkedColor);
      mobile = action(mobile, "attach_confirm", body).inbound;
      return mobile;
    },
  }));
});
const buttons = view.root.findAllByType("button").filter(button => button.children.includes("确认已贴"));
assert.equal(buttons.length, 2);
for (const button of buttons) await renderer.act(async () => button.props.onClick());
assert.deepEqual(colors, ["海兰", "米色"]);
assert(mobile.rolls.every(roll => roll.factoryColor === "" && roll.factoryColorMappingStatus === "supplier_provisional"));
await renderer.act(async () => view.unmount());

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
assert.throws(() => action(mobile, "exception"), { statusCode: 409 });

// M6. A roll may leave the warehouse before its sibling's attachment.
function queue(item, receiptStage, expected) {
  const result = buildRawMaterialInboundListResponse([item, returned], { receiptStage });
  assert.equal(result.receiptStageCounts[receiptStage], expected);
  assert.equal(result.total, expected);
}
queue(action(ready, "defer_labels").inbound, "待打印", 1);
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
assert.equal(getReceivingStep(issued), 4);
assert.equal(getReceivingStep(complete), 5);
for (const status of ["机边领用", "已消耗", "已退厂"]) {
  const moved = { ...complete, rolls: complete.rolls.map(roll => ({ ...roll, inventoryStatus: status })) };
  assert.equal(getReceivingStep(moved), 5);
  assert.equal(resolveOfficeInboundStep(moved), "done");
}
const oldFrame = globalThis.requestAnimationFrame;
globalThis.requestAnimationFrame = () => 1;
let liveInbound = issued;
function Phone() {
  const state = useInboundPageState({
    inbounds: [liveInbound], selectedId: liveInbound.id, setSelectedId() {},
    onAction(name, id, body) {
      assert.equal(id, liveInbound.id);
      liveInbound = action(liveInbound, name, body).inbound;
      return liveInbound;
    },
  });
  return createElement(RawMaterialMobileReceiving, {
    records: [liveInbound], selected: state.mobileSelected, mobileStage: state.mobileStage,
    reviewState: state.reviewState, attachState: state.attachState, onStageChange: state.handleMobileStageChange,
    onAttach: state.handleMobileAttach, onOneClickInbound: state.handleMobileOneClickInbound,
  });
}
const textOf = node => typeof node === "string" ? node : node.children.map(textOf).join("");
const click = async label => {
  const button = view.root.findAllByType("button").find(item => textOf(item).trim() === label);
  assert.ok(button, label);
  assert.equal(Boolean(button.props.disabled), false);
  await renderer.act(async () => button.props.onClick());
};
try {
  await renderer.act(async () => { view = renderer.create(createElement(Phone)); });
  await click("继续贴标");
  assert.match(textOf(view.root), /1\/2/);
  assert.equal(view.root.findAllByType("button").filter(button => textOf(button).trim() === "确认已贴").length, 1);
  await click("确认已贴");
  assert.match(textOf(view.root), /2 卷全部入库完成/);
  assert.match(textOf(view.root), /可用库存1 卷/);
  assert.equal(liveInbound.rolls[0].inventoryStatus, "机边领用");
  await renderer.act(async () => view.unmount());
  await renderer.act(async () => { view = renderer.create(createElement(Phone)); });
  const recent = view.root.findByProps({ "aria-label": "最近完成的原材料收货单" });
  assert.match(textOf(recent), /收货 2 卷/);
  await renderer.act(async () => recent.findByType("button").props.onClick());
  assert.match(textOf(view.root), /2 卷全部入库完成/);
  await renderer.act(async () => view.unmount());
  // A two-part, unlabeled OCR spec alone does not confirm a width.
  liveInbound = unknownPrinted;
  await renderer.act(async () => { view = renderer.create(createElement(Phone)); });
  await click("继续贴标");
  assert.match(textOf(view.root), /2 卷宽幅还没看清/);
  assert.equal(view.root.findByProps({ className: "raw-material-mobile-attach-all" }).props.disabled, true);
  assert.equal(view.root.findAllByType("button").filter(button => textOf(button).includes("确认已贴") && button.props.disabled).length, 2);
  assert.throws(() => action(unknownPrinted, "attach_confirm", attach(0)), { code: "RAW_MATERIAL_ATTACH_WIDTH_REQUIRED" });
  assert.equal(action(unknownPrinted, "attach_confirm", { ...attach(0), matchResult: "mismatched" }).inbound.rolls[0].inventoryStatus, "待确认");
  await renderer.act(async () => view.unmount());
  liveInbound = { ...unknownPrinted, rolls: unknownPrinted.rolls.map(roll => ({ ...roll, widthCm: 80 })) };
  await renderer.act(async () => { view = renderer.create(createElement(Phone)); });
  await click("继续贴标");
  await click("本单已贴齐/一键入库");
  assert.match(textOf(view.root), /2 卷全部入库完成/);
  assert.match(textOf(view.root), /可用库存2 卷/);
} finally {
  await renderer.act(async () => view.unmount());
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
console.log("PASS M1–M6 supplier statement, receipt matching, mobile attachment, exception and queue checks.");
