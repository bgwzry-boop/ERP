// P2-05 多做少做：生产出来的单子差 1% 以内自动处理（少了按实际，多了按下单、多出赠送）。
import assert from "node:assert/strict";
import { createApiSharedServiceRegistry } from "../server/apiSharedServiceRegistry.mjs";
import { createLocalProductionPackingTransactionRepository } from "../server/productionPackingTransactionRepository.mjs";
import { createLocalFulfillmentActionTransactionRepository } from "../server/fulfillmentActionTransactionRepository.mjs";
import { createLocalBusinessDecisionEvidenceRepository } from "../server/businessDecisionEvidenceRepository.mjs";
import { captureWarehouseInstruction } from "../server/services/warehouseInstructionQuantityService.mjs";
import { fulfillmentNoteReadiness } from "../shared/fulfillmentNoteReadiness.js";
import { autoQuantityDifference, autoQuantityToleranceFor, isProductionMadeOrderLine } from "../shared/quantityTolerance.js";
import { resolveFulfillmentBillingQuantity } from "../server/services/fulfillmentBillingQuantityService.mjs";
import { resolveFulfillmentPrintPricing } from "../server/services/fulfillmentPrintPricingService.mjs";
import { buildFulfillmentPrintTemplate } from "../src/domain/printTemplates.js";
import { createPackageGroupRepository } from "../server/packageGroupRepository.mjs";
import { getPackageGroupContext, replacePackageGroup } from "../server/services/packageGroupService.mjs";

const printed = { id: "OL-1", orderType: "custom_print", qtyBasis: "pieces", qty: 5000, amount: 1000 };
const stock = { id: "OL-2", orderType: "stock", qty: 5000, amount: 1000 };
const rolls = { id: "OL-3", orderType: "external_print", qtyBasis: "incoming_rolls", qty: 5000, amount: 1000 };

assert.equal(autoQuantityToleranceFor(5000), 50);
assert.equal(autoQuantityToleranceFor(99), 0, "below 100 there is no automatic room");
assert.equal(isProductionMadeOrderLine(printed), true);
assert.equal(isProductionMadeOrderLine({ orderType: "定制印刷" }), true, "Chinese aliases count");
assert.equal(isProductionMadeOrderLine({ orderType: "外加工印刷" }), true);
assert.equal(isProductionMadeOrderLine(stock), false, "stock orders are not produced");
assert.equal(isProductionMadeOrderLine(rolls), false, "customer rolls are not counted per piece");

const short = autoQuantityDifference({ orderLine: printed, expectedQty: 5000, actualQty: 4999 });
assert.deepEqual({ kind: short.kind, chargeableQty: short.chargeableQty, freeQty: short.freeQty }, { kind: "short", chargeableQty: 4999, freeQty: 0 });
const over = autoQuantityDifference({ orderLine: printed, expectedQty: 5000, actualQty: 5010 });
assert.deepEqual({ kind: over.kind, chargeableQty: over.chargeableQty, freeQty: over.freeQty }, { kind: "over", chargeableQty: 5000, freeQty: 10 });
assert.match(over.note, /多出 10 个赠送/);
assert.equal(autoQuantityDifference({ orderLine: printed, expectedQty: 5000, actualQty: 5050 })?.kind, "over", "exactly 1% is automatic");
assert.equal(autoQuantityDifference({ orderLine: printed, expectedQty: 5000, actualQty: 5051 }), null, "beyond 1% the office decides");
assert.equal(autoQuantityDifference({ orderLine: printed, expectedQty: 5000, actualQty: 4949 }), null);
assert.equal(autoQuantityDifference({ orderLine: printed, expectedQty: 5000, actualQty: 5000 }), null);
assert.equal(autoQuantityDifference({ orderLine: stock, expectedQty: 5000, actualQty: 5010 }), null);

const workspace = { orderLines: [printed, stock] };
const fulfillment = { id: "F-1", lineId: "OL-1", expectedQty: 5000 };
assert.deepEqual(resolveFulfillmentBillingQuantity({ workspace, fulfillment, actualQty: 5010 }), { deliveredQty: 5010, chargeableQty: 5000, freeQty: 10 });
assert.deepEqual(resolveFulfillmentBillingQuantity({ workspace, fulfillment, actualQty: 4999 }), { deliveredQty: 4999, chargeableQty: 4999, freeQty: 0 });
assert.deepEqual(resolveFulfillmentBillingQuantity({ workspace, fulfillment: { ...fulfillment, lineId: "OL-2" }, actualQty: 5010 }), { deliveredQty: 5010, chargeableQty: 5010, freeQty: 0 }, "stock keeps the old rule");
assert.deepEqual(resolveFulfillmentBillingQuantity({ workspace, fulfillment, actualQty: 5100 }), { deliveredQty: 5100, chargeableQty: 5100, freeQty: 0 }, "beyond 1% nothing is free without the office");

// An office decision still wins over the automatic rule.
const decided = { ...workspace, fulfillmentQuantityVarianceResolutions: [{ fulfillmentId: "F-1", resolutionResult: "按实际数量出库", expectedQty: 5000, actualQty: 5010, createdAt: "2026-11-04T01:00:00Z" }] };
assert.deepEqual(resolveFulfillmentBillingQuantity({ workspace: decided, fulfillment, actualQty: 5010 }), { deliveredQty: 5010, chargeableQty: 5010, freeQty: 0 });

// The paper note: 5010 delivered, priced as 5000, 10 free.
const { pricing } = resolveFulfillmentPrintPricing({ workspace, fulfillment: { ...fulfillment, actualQty: 5010 }, orderLine: printed });
assert.equal(pricing.deliveredQty, 5010);
assert.equal(pricing.chargeableQty, 5000);
assert.equal(pricing.freeQty, 10);
assert.equal(pricing.amount, 1000, "the whole order amount, nothing extra for the free 10");
const shortPricing = resolveFulfillmentPrintPricing({ workspace, fulfillment: { ...fulfillment, actualQty: 4999 }, orderLine: printed }).pricing;
assert.equal(shortPricing.chargeableQty, 4999);
assert.equal(shortPricing.amount, 999.8, "short is priced by the actual quantity");

const template = buildFulfillmentPrintTemplate({ fulfillment: { ...fulfillment, method: "送货", actualQty: 5010, packages: "5件" }, orderLine: printed, pricing, documentType: "delivery_note" });
assert.equal(template.fields.chargeableQuantityText, "5000个");
assert.equal(template.fields.freeQuantityText, "10个");
assert.match(template.fields.quantityNoteText, /多出 10 个赠送，不收费/);
assert.match(template.fields.lineItems[0].note, /多出 10 个赠送/);

// Packing 1010 of 1000 goes straight to label printing; 1020 waits for the office.
for (const [packedQty, expectAuto] of [[1010, true], [1020, false]]) {
  const ws = {
    customers: [{ id: "C1", name: "客户" }],
    orderLines: [{ id: "OL-P", orderId: "ORD-P", orderType: "custom_print", qtyBasis: "pieces", qty: 1000, status: "待打包", product: "印刷袋" }],
    fulfillments: [{ id: "F-P", lineId: "OL-P", customerId: "C1", method: "送货", expectedQty: 1000, status: "待打包", revision: 1 }],
    packingTasks: [{ id: "PK-P", orderLineId: "OL-P", status: "待打包" }],
    packages: [], todos: [], operationLogs: [], fulfillmentExceptions: [],
    productionPackingTransactionRepository: createPackageGroupRepository(),
  };
  const ctx = getPackageGroupContext(ws, { fulfillmentId: "F-P" });
  const receipt = await replacePackageGroup({ workspace: ws, fulfillmentId: "F-P", operatorId: "U-PACK", body: { fulfillmentIds: ["F-P"], snapshotToken: ctx.snapshotToken,
    physicalContentsConfirmed: true, reason: "逐包核对", idempotencyKey: `pack-${packedQty}`, packages: [{ confirmed: true, items: [{ fulfillmentId: "F-P", orderLineId: "OL-P", packedQty }] }] } });
  assert.equal(receipt.quantityDifferences.length, expectAuto ? 0 : 1, `${packedQty}`);
  assert.equal(Boolean(receipt.autoAcceptedDifferences?.length), expectAuto);
  assert.equal(ws.fulfillments[0].status, expectAuto ? "待打印标签" : "数量差异待处理", `${packedQty}`);
}

// A recount of a previously approved pack needs a fresh decision, even if
// the replacement is within tolerance or restores the ordered quantity.
const { fulfillmentActionCommandService: actions, packingCommandService: packing } = createApiSharedServiceRegistry();
for (const [prior, actual, chargeable, free] of [[601, 995, 995, 0], [601, 1005, 1000, 5], [1100, 1000, 1000, 0]]) {
  const ws = {
    productionPackingTransactionRepository: createLocalProductionPackingTransactionRepository(),
    fulfillmentActionTransactionRepository: createLocalFulfillmentActionTransactionRepository(),
    businessDecisionEvidenceRepository: createLocalBusinessDecisionEvidenceRepository(),
    users: [{ userId: "U", employeeId: "E" }], employees: [{ id: "E", name: "经手人", profileStatus: "active" }],
    businessDecisionAuthorizations: [{ id: "AUTH", employeeId: "E", decisionScope: "fulfillment_quantity_variance",
      activeFrom: "2020-01-01", status: "active" }],
    customers: [{ id: "C", name: "客户" }],
    orderLines: [{ id: "L", orderId: "O", customerId: "C", orderType: "custom_print", qty: 1000, amount: 400, status: "待打包" }],
    fulfillments: [{ id: "F", orderLineId: "L", customerId: "C", method: "自提", expectedQty: 1000, status: "待打包", revision: 1 }],
    packingTasks: [{ id: "P", orderLineId: "L", status: "待打包", revision: 1 }],
    productionTasks: [{ id: "T", taskType: "制袋", orderLineId: "L", status: "已完成" }],
    workshopReports: [{ productionTaskId: "T", orderLineId: "L", completedAt: "2026-01-01", processType: "制袋", qualifiedQty: 1000 }],
    operationLogs: [], packages: [], todos: [], fulfillmentExceptions: [],
  };
  const cmd = { workspace: ws, fulfillmentId: "F", operatorId: "U" };
  const approve = async (qty, key) => {
    const approved = await actions.resolveFulfillmentQuantityVariance({ ...cmd,
      actionPermissions: ["business_decision.act_directly", "fulfillment.quantity_variance.direct"],
      body: { expectedRevision: ws.fulfillments[0].revision, resolutionResult: qty > 1000 ? "赠送数量" : "按实际数量出库",
        directDecisionContent: "实物已核对 " + qty, idempotencyKey: key } });
    assert.equal(approved.response?.quantityVarianceResolution.actualQty, qty, JSON.stringify(approved));
  };
  const ready = () => fulfillmentNoteReadiness(ws, ws.fulfillments[0], ws.orderLines[0]).ready;
  const original = await packing.completePackingTask({ ...cmd, packingTaskId: "P", body: {
    fulfillmentId: "F", actualPackedQty: prior, packageCount: 1, packages: [{ packedQty: prior, confirmed: true }],
    remark: "逐包核对", idempotencyKey: "initial-pack" } });
  assert.equal(original.response?.actualPackedQty, prior, JSON.stringify(original));
  await approve(prior, "initial-approval");
  assert.equal(ready(), true);
  const correct = qty => replacePackageGroup({ ...cmd, body: {
    snapshotToken: getPackageGroupContext(ws, { fulfillmentId: "F" }).snapshotToken, fulfillmentIds: ["F"],
    physicalContentsConfirmed: true, reason: "清点更正", idempotencyKey: "recount-" + qty,
    packages: [{ confirmed: true, items: [{ fulfillmentId: "F", orderLineId: "L", packedQty: qty }] }] } });
  const changed = await correct(actual);
  assert.equal(changed.quantityDifferences.length, 1);
  assert.equal(changed.autoAcceptedDifferences, undefined);
  assert.equal(ws.fulfillments[0].status, "数量差异待处理");
  assert.equal(ws.fulfillmentExceptions.filter(e => e.status === "待办公室处理" && e.actualQty === actual).length, 1);
  assert.equal(ws.todos.filter(t => t.type === "数量差异待处理" && !t.handled).length, 1);
  assert.equal(ready(), false);
  assert.throws(() => resolveFulfillmentBillingQuantity({ workspace: ws, fulfillment: ws.fulfillments[0], actualQty: actual }),
    { code: "PACKING_QUANTITY_REVIEW_REQUIRED" });
  await approve(actual, "second-approval");
  assert.equal(ws.fulfillmentQuantityVarianceResolutions.length, 2);
  assert.equal(ready(), true);
  const latest = ws.fulfillments[0];
  assert.equal(captureWarehouseInstruction(ws, latest).instructionQty, actual);
  assert.deepEqual(resolveFulfillmentBillingQuantity({ workspace: ws, fulfillment: latest, actualQty: actual }),
    { deliveredQty: actual, chargeableQty: chargeable, freeQty: free });
  const { pricing } = resolveFulfillmentPrintPricing({ workspace: ws, orderLine: ws.orderLines[0], fulfillment: latest });
  assert.deepEqual([pricing.deliveredQty, pricing.chargeableQty, pricing.freeQty], [actual, chargeable, free]);
  const unchanged = await replacePackageGroup({ ...cmd, body: {
    snapshotToken: getPackageGroupContext(ws, { fulfillmentId: "F" }).snapshotToken, fulfillmentIds: ["F"],
    physicalContentsConfirmed: true, reason: "同数量更正分包", idempotencyKey: "same-quantity",
    packages: [500, actual - 500].map(packedQty => ({ confirmed: true, items: [{ fulfillmentId: "F", orderLineId: "L", packedQty }] })) } });
  assert.equal(unchanged.quantityDifferences.length, 0);
  assert.equal(ready(), true);
}

console.log("quantity tolerance ok");
