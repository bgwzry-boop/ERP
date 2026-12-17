import assert from "node:assert/strict";
import { buildRawMaterialInboundDraftFromOcr } from "../server/services/rawMaterialOcrParserService.mjs";
import { applyRawMaterialOcrReview } from "../server/rawMaterialInboundOcrSupport.mjs";
import { applyRawMaterialInboundAction } from "../server/services/rawMaterialInboundCommandService.mjs";
import { RAW_MATERIAL_OCR_LINE_REVIEW_KEYS } from "../shared/rawMaterialOcrLineReview.js";
import { buildSupplierReturnStockResponse } from "../server/services/rawMaterialSupplierReturnReadService.mjs";
import { normalizeRawMaterialInbound } from "../server/rawMaterialInboundRecordService.mjs";
import { normalizeRawMaterialInbound as normalizeClient } from "../src/services/officeRawMaterialInboundNormalizer.js";
import { officeReviewSubmitBlocker } from "../src/domain/officeRawMaterialInboundFlow.js";
import { hasStrongRawMaterialSupplierReturnEvidence, hasAmbiguousRawMaterialSupplierReturnEvidence } from "../shared/rawMaterialSupplierReturn.js";

const header = ["品名", "颜色", "规格", "数量", "重量", "单价", "金额"];
const received = ["无纺布", "红色", "78*90*1500", "1", "100", "10", "1000"];
const returned = ["无纺布", "宝蓝", "78*90*1500", "1", "-20", "10", "-200"];
assert.equal(hasStrongRawMaterialSupplierReturnEvidence({ documentDirection: "supplier_delivery", ocrRawText: "原材料退货单", ocrLines: [{ values: { totalWeightKg: 68 } }] }), true, "legacy text title remains usable when line source text is missing");
function build(rows, direction = "supplier_delivery") {
  const source = { inboundId: "RMI-RETURN-EVIDENCE", supplierNameHint: "人意无纺布", knownSupplierNames: ["人意无纺布"], documentDirectionHint: direction,
    ocr: { tables: [{ cells: rows.flatMap((row, y) => row.map((text, x) => ({ text, rowTl: y, rowBr: y, colTl: x, colBr: x }))) }] } };
  const snapshot = structuredClone(source);
  const draft = buildRawMaterialInboundDraftFromOcr(source);
  assert.deepEqual(source, snapshot, "raw source must not be modified");
  return draft;
}
for (const extra of [["备注", "退货请填写退货单编号"], ["上期布料欠款", "-200"], ["布料折扣", "-50"]]) {
  const draft = build([header, received, extra]);
  assert.equal(draft.documentDirection, "supplier_delivery");
  assert.equal(draft.totalWeightKg, 100);
  assert.equal(hasStrongRawMaterialSupplierReturnEvidence(draft), false);
  assert.equal(officeReviewSubmitBlocker(draft), "");
}
for (const direction of ["supplier_delivery", "supplier_return"]) {
  const draft = build([header, received, returned], direction);
  assert.equal(draft.documentDirection, direction, "mixed material evidence cannot silently choose a direction");
  for (const normalized of [draft, normalizeRawMaterialInbound(draft), normalizeClient(draft)]) {
    assert.equal(hasAmbiguousRawMaterialSupplierReturnEvidence(normalized), true);
    assert.match(officeReviewSubmitBlocker(normalized), /同时包含送货和退货/);
    const snapshot = structuredClone(normalized);
    assert.throws(() => applyRawMaterialOcrReview({ before: normalized }), e => e.code === "RAW_MATERIAL_DOCUMENT_DIRECTION_AMBIGUOUS");
    assert.deepEqual(normalized, snapshot, "blocked review must not mutate a draft");
  }
}
const automaticReturn = build([["人意原材料退货单"], header, received]);
assert.equal(automaticReturn.documentDirection, "supplier_return");
assert.equal(automaticReturn.documentCaptureDirection, "supplier_delivery");
assert.equal(automaticReturn.status, "已识别待复核");
assert.equal(automaticReturn.rolls.length, 0);
assert.equal(automaticReturn.totalWeightKg, -100);
assert.equal(automaticReturn.amount, -1000);
const stock = { id: "STOCK-RETURN", revision: 1, supplierName: automaticReturn.supplierName, status: "已贴标/可用库存",
  rolls: [100, 30].map((weightKg, i) => ({ id: "RM-RETURN-" + i, weightKg, inventoryStatus: "可用", labelStatus: "已贴标/可用库存" })) };
const draft = { ...automaticReturn, sourceAttachmentId: "SYNTHETIC-PAPER" };
const action = (inbounds, inboundId, action, expectedRevision, body) => applyRawMaterialInboundAction({
  inbounds, inboundId, action, operatorId: "TEST-RETURN", body: { expectedRevision, ...body },
});
const rollId = stock.rolls[0].id;
const stage = (items) => action(items, stock.id, "stage-supplier-return", 1, { rollId, sourceReturnInboundId: draft.id });
const ship = (items) => action(items, stock.id, "confirm-supplier-return-shipment", 2, { rollId, physicalReturnConfirmed: true });
const scan = (items) => buildSupplierReturnStockResponse(items, new URLSearchParams({ rollCode: rollId }), { canStage: true });
assert.throws(() => stage([stock, draft]), e => e.code === "RAW_MATERIAL_SUPPLIER_RETURN_SOURCE_NOT_REVIEWED");
const reviewed = action([stock, draft], draft.id, "review", 1, {
  lineReviews: draft.ocrLines.map(({ lineId, values }) => ({ lineId, values: {
    ...Object.fromEntries(Object.entries(values).filter(([key]) => RAW_MATERIAL_OCR_LINE_REVIEW_KEYS.includes(key))),
    returnMaterialCategory: "彩布",
  } })),
});
assert.equal(reviewed.inbound.status, "退货单已复核");
assert.equal(reviewed.inbound.amount, -1000);
assert.deepEqual(reviewed.inbound.rolls, []);
assert.equal(reviewed.inbound.sourceAttachmentId, draft.sourceAttachmentId);
const balances = (items) => {
  const rolls = items.find(item => item.id === stock.id).rolls;
  const sum = (states) => rolls.filter(r => states.includes(r.inventoryStatus)).reduce((total, r) => total + r.weightKg, 0);
  return [sum(["可用"]), sum(["可用", "供应商退货暂存"])];
};
assert.deepEqual(balances(reviewed.inbounds), [130, 130], "the paper credit does not move a physical roll");
for (const labelStatus of ["已贴标", "已贴标入库/可用", ""]) {
  const items = structuredClone(reviewed.inbounds);
  items.find(item => item.id === stock.id).rolls[0].labelStatus = labelStatus;
  assert.deepEqual(scan(items).returnNotes.map(row => row.id), [draft.id]);
  assert.deepEqual(balances(stage(items).inbounds), [30, 130], "accepted historic labels still qualify for a physical return");
}
const duplicated = structuredClone(reviewed.inbounds);
duplicated.find(item => item.id === stock.id).rolls[1].id = rollId;
assert.equal(scan(duplicated).ambiguous, true);
assert.throws(() => stage(duplicated), e => e.code === "RAW_MATERIAL_SUPPLIER_RETURN_AMBIGUOUS_ROLL");
for (const change of [{ labelStatus: "已打印待贴标" }, { labelStatus: "标签已作废/待重打" }, { weightKg: 0 }, { weightKg: -100 }]) {
  const items = structuredClone(reviewed.inbounds);
  Object.assign(items.find(item => item.id === stock.id).rolls[0], change);
  assert.throws(() => stage(items), e => e.code === "RAW_MATERIAL_SUPPLIER_RETURN_REQUIRES_AVAILABLE_ROLL", JSON.stringify(change));
  assert.deepEqual(scan(items).returnNotes, [], "do not offer a note against non-available stock");
}
const staged = stage(reviewed.inbounds);
assert.deepEqual(balances(staged.inbounds), [30, 130], "holding only isolates the roll");
for (const change of [{ rollId: "OTHER" }, { sourceReturnInboundId: "OTHER" }, { stockInboundId: "OTHER" }, { weightKg: 30 }]) {
  const items = structuredClone(staged.inbounds);
  Object.assign(items.find(item => item.id === stock.id).rawMaterialSupplierReturnRecords[0], change);
  assert.equal(scan(items).matchedRoll.returnRecord, null, "mismatched evidence must not enable shipping");
  assert.throws(() => ship(items), e => e.code === "RAW_MATERIAL_SUPPLIER_RETURN_RECORD_NOT_PENDING", JSON.stringify(change));
}
const shipped = ship(staged.inbounds);
assert.deepEqual(balances(shipped.inbounds), [30, 30], "one confirmed handoff reduces physical stock once");
assert.equal(shipped.inbound.rawMaterialSupplierReturnRecords[0].sourceAttachmentId, draft.sourceAttachmentId);
assert.deepEqual(shipped.inbounds.find(item => item.id === draft.id), reviewed.inbound);
assert.throws(() => action(shipped.inbounds, stock.id, "confirm-supplier-return-shipment", 3,
  { rollId, physicalReturnConfirmed: true }), e => e.code === "RAW_MATERIAL_SUPPLIER_RETURN_REQUIRES_STAGED_ROLL");
console.log("PASS simulated supplier paper and handoff: available/on-site kg 130/130 → 30/130 → 30/30; invalid labels, weights and mismatched evidence refused.");
console.log("PASS actual parser/review/client evidence: notes and balances remain deliveries; mixed physical directions block review on both directions; clear return titles preserve capture and pending status.");
