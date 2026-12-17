import assert from 'node:assert/strict';
import { applyReviewConfirmation, applyStatementConfirmation } from '../server/rawMaterialSupplierStatementReviewRepository.mjs';
const draft = {
  supplierName: '测试厂', reviewId: 'AUDIT', reviewStatus: 'draft', status: '可确认', revision: 1,
  periodStart: '2026-09-01', periodEnd: '2026-09-30',
  summary: { totalAmount: 100 }, adjustments: [],
  rows: [{ id: 'DELIVERY-LINE-1', documentNo: 'D1', matchedInboundId: 'R1', documentDate: '2026-09-12', amount: 100, matchingStatus: 'matched' }],
};
for (const decision of [undefined, null, '', '不一致', '基本一致', '一致但有差异', true, {}]) {
  const workspace = { rawMaterialInbounds: [{ id: 'R1', supplierName: '测试厂', deliveryNoteNo: 'D1', status: '已入库' }], rawMaterialSupplierStatementReviews: [structuredClone(draft)] };
  const before = structuredClone(workspace);
  assert.throws(() => applyReviewConfirmation({ workspace, expectedRevision: 1, reviewId: 'AUDIT', decision }), { code: 'RAW_MATERIAL_SUPPLIER_REVIEW_DECISION_INVALID', statusCode: 422 });
  assert.deepEqual(workspace, before);
}
for (const decision of ['一致', '有差异']) {
  const workspace = { rawMaterialInbounds: [{ id: 'R1', supplierName: '测试厂', deliveryNoteNo: 'D1', status: '已入库' }], rawMaterialSupplierStatementReviews: [structuredClone(draft)] };
  const result = applyReviewConfirmation({ workspace, expectedRevision: 1, reviewId: 'AUDIT', decision });
  workspace.rawMaterialSupplierStatementReviews = result.reviews;
  if (decision === '一致') assert.equal(applyStatementConfirmation({ workspace, expectedRevision: 2, reviewId: 'AUDIT' }).review.reviewStatus, 'statement_confirmed');
  else assert.throws(() => applyStatementConfirmation({ workspace, expectedRevision: 2, reviewId: 'AUDIT' }), { statusCode: 409 });
}
const workspace = { rawMaterialInbounds: [{ id: 'R1', supplierName: '测试厂', deliveryNoteNo: 'D1', status: '已入库' }], rawMaterialSupplierStatementReviews: [{ ...draft, reviewStatus: 'reviewed', status: '已人工复核/不一致' }] };
assert.throws(() => applyStatementConfirmation({ workspace, expectedRevision: 1, reviewId: 'AUDIT' }), { statusCode: 409 });
console.log('Exact supplier review decisions and confirmation state guards passed; invalid decisions leave source unchanged.');
