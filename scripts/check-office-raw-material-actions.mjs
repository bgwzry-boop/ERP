import assert from "node:assert/strict";
import { applySupplierPaymentConfirmation, applySupplierStatementPeriod } from "../server/rawMaterialSupplierStatementReviewRepository.mjs";
import { createOfficeRawMaterialActions } from "../src/app/createOfficeRawMaterialActions.js";
import { createRawMaterialInboundAutoRefresh } from "../src/app/useRawMaterialInboundAutoRefresh.js";
import {
  applyRawMaterialInboundLocalAction,
  buildRawMaterialInboundToastText,
} from "../src/domain/rawMaterialInboundLocalActions.js";

const baseInbound = {
  id: "RMI-1",
  supplierName: "测试供应商",
  deliveryNoteNo: "",
  materialType: "无纺布",
  productName: "白色袋料",
  spec: "80g",
  factoryColor: "白色",
  unit: "kg",
  status: "已贴标入库/可用",
  rolls: [
    {
      id: "ROLL-1",
      supplierRollNo: "SUP-1",
      weightKg: 100,
      labelStatus: "已贴标入库/可用",
      inventoryStatus: "可用",
      location: "原料库-可用区",
    },
  ],
};

function createHarness({ allowLocalFallback, api = {}, guard = true } = {}) {
  let rawMaterialInbounds = [structuredClone(baseInbound)];
  let rawMaterialInboundMeta = { source: "api", error: "" };
  let supplierReviews = [{ reviewId: "RMSR-1", status: "待复核" }];
  let supplierReviewMeta = { source: "api", total: 1, error: "" };
  let selectedInboundId = "RMI-1";
  let toast = "";
  const rawMaterialInboundsRef = { current: rawMaterialInbounds };
  const rawMaterialSupplierStatementReviewsRef = { current: supplierReviews };
  const calls = [];

  const setRawMaterialInbounds = (value) => {
    rawMaterialInbounds = typeof value === "function" ? value(rawMaterialInbounds) : value;
    rawMaterialInboundsRef.current = rawMaterialInbounds;
  };
  const setRawMaterialSupplierStatementReviews = (value) => {
    supplierReviews = typeof value === "function" ? value(supplierReviews) : value;
    rawMaterialSupplierStatementReviewsRef.current = supplierReviews;
  };
  const actions = createOfficeRawMaterialActions({
    allowLocalFallback,
    api,
    authState: { session: { accessToken: "runtime-token" } },
    customers: [{ id: "C-1", name: "测试客户" }],
    currentUser: { displayName: "库房A" },
    currentUserId: "U-WAREHOUSE-A",
    guardUiAction: (surface, action) => {
      calls.push(["guard", surface, action]);
      return guard;
    },
    now: () => "2026-07-12T08:00:00.000Z",
    nowTimeLabel: () => "16:00",
    orderLines: [],
    rawMaterialInboundsRef,
    rawMaterialSupplierStatementReviewsRef,
    setRawMaterialInboundMeta: (value) => {
      rawMaterialInboundMeta = typeof value === "function" ? value(rawMaterialInboundMeta) : value;
    },
    setRawMaterialInbounds,
    setRawMaterialSupplierStatementReviewMeta: (value) => {
      supplierReviewMeta = typeof value === "function" ? value(supplierReviewMeta) : value;
    },
    setRawMaterialSupplierStatementReviews,
    setSelectedRawMaterialInboundId: (value) => { selectedInboundId = value; },
    setToast: (value) => { toast = value; },
  });

  return {
    actions,
    calls,
    get rawMaterialInboundMeta() { return rawMaterialInboundMeta; },
    get rawMaterialInbounds() { return rawMaterialInbounds; },
    get selectedInboundId() { return selectedInboundId; },
    get supplierReviewMeta() { return supplierReviewMeta; },
    get supplierReviews() { return supplierReviews; },
    get toast() { return toast; },
  };
}

assert.equal(
  buildRawMaterialInboundToastText("打印卷标", baseInbound),
  "已打印 RMI-1（供应商未提供单号） 的卷标；打印只是待贴标状态，不能直接作为可用库存。",
);

{
  const correctedReturn = applyRawMaterialInboundLocalAction([{
    ...baseInbound,
    status: "已识别待复核",
    documentDirection: "supplier_delivery",
    totalWeightKg: 58,
    amount: 585.8,
    ocrReviewFields: [{ key: "spec", required: true }, { key: "supplierName", required: true }],
    ocrLines: [{
      lineId: "OCR-RETURN-LOCAL",
      sourceText: "退带色布 1 -58 10.1 -585.8",
      values: {
        productName: "退带色布",
        materialType: "无纺布",
        supplierColor: "带色",
        spec: "",
        totalWeightKg: 58,
        amount: 585.8,
        rollWeightsKg: [58],
      },
    }],
  }], {
    action: "纠正为供应商退货",
    inboundId: "RMI-1",
  }).updatedItem;
  assert.equal(correctedReturn.documentDirection, "supplier_return");
  assert.equal(correctedReturn.totalWeightKg, -58);
  assert.equal(correctedReturn.ocrReviewFields.find((field) => field.key === "spec").required, false);
  assert.equal(correctedReturn.ocrLines[0].values.returnMaterialCategory, "彩布");
  assert.deepEqual(correctedReturn.rolls, []);
}

{
  assert.throws(() => applyRawMaterialInboundLocalAction([baseInbound], {
    action: "复核送货单",
    inboundId: "RMI-1",
    now: "2026-07-12T08:00:00.000Z",
    operatorName: "库房A",
  }), (error) => error.code === "RAW_MATERIAL_OCR_REVIEW_NOT_ALLOWED", "already available inventory must not return to draft review");
  assert.equal(baseInbound.rolls[0].inventoryStatus, "可用");
}

{
  assert.throws(() => applyRawMaterialInboundLocalAction([baseInbound], {
    action: "机边领料",
    inboundId: "RMI-1",
    now: "2026-07-12T08:00:00.000Z",
    operatorName: "车间A",
    options: {
      rollId: "ROLL-1",
      machineId: "1号机",
      productionTaskId: "PT-LOCAL-001",
      issuedWeightKg: 30,
      partialIssue: true,
    },
  }), (error) => error.code === "RAW_MATERIAL_PARTIAL_ISSUE_DISABLED", "partial issue must stay closed");
  assert.throws(() => applyRawMaterialInboundLocalAction([baseInbound], {
    action: "扫码出库",
    inboundId: "RMI-1",
    now: "2026-07-12T08:00:00.000Z",
    operatorName: "车间A",
    options: { rollId: "ROLL-1", machineId: "切袋机-01" },
  }), (error) => error.code === "RAW_MATERIAL_ISSUE_MACHINE_NOT_ALLOWED", "outbound machines are limited to bag-making and screen-printing machines");

  const issued = applyRawMaterialInboundLocalAction([baseInbound], {
    action: "机边领料",
    inboundId: "RMI-1",
    now: "2026-07-12T08:00:00.000Z",
    operatorName: "车间A",
    options: {
      rollId: "ROLL-1",
      machineId: "BAG-01",
      productionTaskId: "PT-LOCAL-001",
    },
  }).updatedItem;
  assert.equal(issued.rolls.length, 1, "whole-roll issue must not split the source roll");
  assert.equal(issued.rolls[0].id, "ROLL-1");
  assert.equal(issued.rolls[0].weightKg, 100);
  assert.equal(issued.rolls[0].inventoryStatus, "机边领用");
  assert.equal(issued.rolls[0].machineId, "1号机");
  assert.equal(issued.rawMaterialSplitRecords.length, 0);
  assert.equal(issued.rawMaterialIssueRecords[0].consumptionStatus, "待生产消耗确认");
  assert.equal(issued.qualifiedOutputQuantity, undefined, "machine issue must not create qualified output");

  const partiallyConsumed = applyRawMaterialInboundLocalAction([issued], {
    action: "确认消耗",
    inboundId: "RMI-1",
    now: "2026-07-12T09:00:00.000Z",
    operatorName: "车间A",
    options: { rollId: "ROLL-1", consumedWeightKg: 10, partialConsumption: true },
  }).updatedItem;
  assert.equal(partiallyConsumed.rolls[0].weightKg, 90);
  assert.equal(partiallyConsumed.rolls[0].inventoryStatus, "机边领用");
  assert.equal(partiallyConsumed.rawMaterialConsumptionRecords[0].remainingMachineSideWeightKg, 90);

  assert.throws(() => applyRawMaterialInboundLocalAction([partiallyConsumed], {
    action: "余料退回",
    inboundId: "RMI-1",
    now: "2026-07-12T10:00:00.000Z",
    operatorName: "车间A",
    options: { rollId: "ROLL-1", leftoverWeightKg: 90, returnLocation: "余料区" },
  }), (error) => error.code === "RAW_MATERIAL_LEFTOVER_RETURN_TO_AVAILABLE_DISABLED", "leftover return must not restore available stock");
  assert.throws(() => applyRawMaterialInboundLocalAction([partiallyConsumed], {
    action: "复核余料可用",
    inboundId: "RMI-1",
    now: "2026-07-12T11:00:00.000Z",
    operatorName: "库房A",
    options: { rollId: "ROLL-1", reviewedWeightKg: 90, reviewLocation: "原料库-余料可用区" },
  }), (error) => error.code === "RAW_MATERIAL_LEFTOVER_RETURN_TO_AVAILABLE_DISABLED", "leftover review must not restore available stock");
  assert.equal(partiallyConsumed.rolls[0].inventoryStatus, "机边领用");
}

{
  const before = structuredClone(baseInbound);
  const harness = createHarness({
    allowLocalFallback: false,
    api: {
      updateOfficeRawMaterialInboundAction: async () => ({
        source: "api_error",
        blocked: true,
        error: { code: "RAW_MATERIAL_API_UNAVAILABLE", message: "后端不可用" },
      }),
    },
  });
  const result = await harness.actions.updateRawMaterialInbound("打印卷标", "RMI-1");
  assert.equal(result, null);
  assert.deepEqual(harness.rawMaterialInbounds[0], before, "formal mode must not mutate the local projection after API failure");
  assert.equal(harness.rawMaterialInboundMeta.source, "api_error");
  assert.match(harness.toast, /生产\/正式后端模式禁止本地降级/);
}

{
  const harness = createHarness({
    allowLocalFallback: true,
    api: {
      updateOfficeRawMaterialInboundAction: async () => ({
        source: "api_error",
        blocked: true,
        error: { message: "演示 API 不可用" },
      }),
    },
  });
  const result = await harness.actions.updateRawMaterialInbound("打印卷标", "RMI-1");
  assert.equal(result.status, "已贴标入库/可用", "local fallback must not reprint or downgrade an already available roll");
  assert.equal(harness.rawMaterialInbounds[0].rolls[0].inventoryStatus, "可用");
  assert.equal(harness.rawMaterialInboundMeta.source, "local_fallback");
}

{
  const committedInbound = { ...baseInbound, status: "已复核待打印标签", reviewedBy: "API" };
  let receivedInput;
  const harness = createHarness({
    allowLocalFallback: false,
    api: {
      updateOfficeRawMaterialInboundAction: async (input) => {
        receivedInput = input;
        return { source: "api", blocked: false, inbound: committedInbound };
      },
    },
  });
  const result = await harness.actions.updateRawMaterialInbound("复核送货单", "RMI-1", {
    expectedRevision: 7,
    note: "已核对",
    lineReviews: [{ lineId: "OCR-1", values: { spec: "90g*1.6米" } }],
  });
  assert.equal(result, committedInbound);
  assert.equal(receivedInput.operatorId, "U-WAREHOUSE-A");
  assert.equal(receivedInput.operatorName, "库房A");
  assert.equal(receivedInput.expectedRevision, 7, "chained writes must use the revision returned by the prior action");
  assert.equal(receivedInput.note, "已核对");
  assert.deepEqual(receivedInput.lineReviews, [{ lineId: "OCR-1", values: { spec: "90g*1.6米" } }]);
  assert.equal(harness.rawMaterialInbounds[0], committedInbound);
  assert.equal(harness.rawMaterialInboundMeta.source, "api");
}

{
  const harness = createHarness({
    allowLocalFallback: true,
    api: {
      updateOfficeRawMaterialInboundAction: async () => ({
        source: "api_error",
        blocked: true,
        error: { status: 403, requiredPermission: "raw_material.label.print", message: "权限不足" },
      }),
    },
  });
  await harness.actions.updateRawMaterialInbound("打印卷标", "RMI-1");
  assert.equal(harness.rawMaterialInbounds[0].status, baseInbound.status, "permission denial must never use demo fallback");
  assert.match(harness.toast, /缺少权限 raw_material\.label\.print/);
}

const supplierActionCases = [
  ["confirmRawMaterialSupplierStatementReviewDraft", "confirmOfficeRawMaterialSupplierStatementReview", "复核送货单"],
  ["confirmRawMaterialSupplierStatement", "confirmOfficeRawMaterialSupplierStatement", "复核送货单"],
  ["generateRawMaterialSupplierPayableDraft", "generateOfficeRawMaterialSupplierPayableDraft", "生成应付"],
  ["setRawMaterialSupplierStatementPeriod", "setOfficeRawMaterialSupplierStatementPeriod", "复核送货单"],
];

const payableReview = {
  revision: 4,
  reviewId: "RMSR-1", supplierName: "测试供应商", status: "已生成应付/待付款确认", reviewStatus: "statement_confirmed",
  statementConfirmationId: "ST-1", supplierPayableId: "RMP-1", supplierPayableDraft: { supplierPayableId: "RMP-1", payableAmount: 100 },
};
const periodInput = { periodStart: "2026-10-01", periodEnd: "2026-10-31", expectedRevision: 1 };
for (const [actionName, apiName, guardAction] of supplierActionCases) {
  let callCount = 0;
  const review = {
    confirmRawMaterialSupplierStatementReviewDraft: { reviewId: "RMSR-1", status: "已人工复核/一致", reviewStatus: "reviewed" },
    confirmRawMaterialSupplierStatement: { reviewId: "RMSR-1", reviewStatus: "statement_confirmed", statementConfirmationId: "ST-1" },
    generateRawMaterialSupplierPayableDraft: payableReview,
    setRawMaterialSupplierStatementPeriod: applySupplierStatementPeriod({
      workspace: { rawMaterialSupplierStatementReviews: [{ reviewId: "RMSR-1", reviewStatus: "draft", revision: 1 }], rawMaterialInbounds: [] },
      reviewId: "RMSR-1", ...periodInput,
    }).review,
  }[actionName];
  const harness = createHarness({
    allowLocalFallback: false,
    api: {
      [apiName]: async (input) => {
        callCount += 1;
        assert.equal(input.idempotencyKey, "statement-action-key");
        if (actionName === "setRawMaterialSupplierStatementPeriod") {
          for (const [field, value] of Object.entries(periodInput)) assert.equal(input[field], value);
        }
        return { source: "api", blocked: false, review, operationLogId: "LOG-1" };
      },
    },
  });
  const result = await harness.actions[actionName]("RMSR-1", { ...periodInput, decision: "一致", idempotencyKey: "statement-action-key" });
  assert.equal(callCount, 1, `${actionName} must call ${apiName}`);
  assert.equal(result, review);
  assert.equal(harness.supplierReviews[0], review);
  assert.deepEqual(harness.calls[0], ["guard", "rawMaterial", guardAction]);
}

{
  let stored = payableReview;
  let called = 0;
  const payments = [];
  const harness = createHarness({ allowLocalFallback: false, api: {
    confirmOfficeRawMaterialSupplierPayment: async (input) => {
      called += 1;
      assert.equal(input.idempotencyKey, `payment-${called}`);
      const result = applySupplierPaymentConfirmation({
        ...input, supplierPaymentConfirmationId: `PAY-${called}`,
        workspace: { rawMaterialSupplierStatementReviews: [stored] },
      });
      assert.ok(result.operationLogId);
      stored = result.review;
      payments.push(result);
      return { ...result, source: "api" };
    },
  } });
  const send = (options) => harness.actions.confirmRawMaterialSupplierPayment("RMSR-1", {
    expectedRevision: stored.revision,
    paymentMethod: "银行转账", returnReceipt: true, ...options,
  });
  const first = await send({ paidAmount: 99.5, paymentReferenceNo: "BANK-1", idempotencyKey: "payment-1" });
  assert.equal(first.review.paymentStatus, "部分付款");
  assert.equal(first.review.supplierPayableRemaining, 0.5);
  assert.deepEqual(harness.calls[0], ["guard", "rawMaterial", "确认付款"]);
  const final = await send({ paidAmount: 0, roundingAmount: 0.5, idempotencyKey: "payment-2" });
  assert.equal(final.review.paymentStatus, "已确认付款");
  assert.equal(final.review.supplierPaymentRecords.length, 2);
  assert.equal(final.review.supplierPaidTotal, 99.5);
  assert.equal(final.review.supplierRoundingTotal, 0.5);
  assert.equal(final.review.supplierPayableDraft.payableAmount, 100);
  for (const bad of [{ operationLogId: "" }, { review: { ...first.review, paymentStatus: "已确认付款" } },
    { review: { ...first.review, supplierPaymentRecord: { ...first.review.supplierPaymentRecord, paymentReferenceNo: "OTHER" } } }]) {
    const broken = createHarness({ api: { confirmOfficeRawMaterialSupplierPayment: async () => ({ source: "api", ...payments[0], ...bad }) } });
    assert.equal(await broken.actions.confirmRawMaterialSupplierPayment("RMSR-1", {
      paidAmount: 99.5, paymentMethod: "银行转账", paymentReferenceNo: "BANK-1", returnReceipt: true,
    }), null);
    assert.equal(broken.supplierReviews[0].status, "待复核");
  }
  const denied = createHarness({ guard: false });
  assert.equal(await denied.actions.confirmRawMaterialSupplierPayment("RMSR-1", {}), null);
  assert.equal(await denied.actions.setRawMaterialSupplierStatementPeriod("RMSR-1", periodInput), null);
}

{
  const review = { reviewId: "RMSR-2", status: "待复核", reviewStatus: "draft" };
  const harness = createHarness({
    allowLocalFallback: false,
    api: {
      createOfficeRawMaterialSupplierStatementReviewDraft: async (input) => ({
        source: "api",
        blocked: false,
        operationLogId: "LOG-CREATE",
        review: { ...review, sourceFileName: input.fileName },
      }),
    },
  });
  const result = await harness.actions.saveRawMaterialSupplierStatementReviewDraft(
    { supplierName: "测试供应商" },
    { fileName: "statement.xlsx" },
  );
  assert.equal(result.reviewId, "RMSR-2");
  assert.equal(harness.supplierReviews[0].sourceFileName, "statement.xlsx");
  assert.equal(harness.supplierReviewMeta.source, "api");
  assert.match(harness.toast, /仍不写库存、不生成应付、不确认付款/);
}

{
  const windowListeners = new Map();
  const documentListeners = new Map();
  const clearedTimers = [];
  const inboundCalls = [];
  const supplierCalls = [];
  let intervalCallback = null;
  const windowRef = {
    addEventListener: (type, callback) => windowListeners.set(type, callback),
    clearInterval: (timerId) => clearedTimers.push(timerId),
    removeEventListener: (type, callback) => {
      if (windowListeners.get(type) === callback) windowListeners.delete(type);
    },
    setInterval: (callback, intervalMs) => {
      intervalCallback = callback;
      assert.equal(intervalMs, 12_000);
      return 17;
    },
  };
  const documentRef = {
    visibilityState: "visible",
    addEventListener: (type, callback) => documentListeners.set(type, callback),
    removeEventListener: (type, callback) => {
      if (documentListeners.get(type) === callback) documentListeners.delete(type);
    },
  };
  const dispose = createRawMaterialInboundAutoRefresh({
    activePage: "rawMaterials",
    documentRef,
    intervalMs: 12_000,
    refreshRawMaterialInbounds: async (options) => inboundCalls.push(options),
    refreshRawMaterialSupplierStatementReviews: async (options) => supplierCalls.push(options),
    windowRef,
  });
  assert.deepEqual(inboundCalls, [{ showToast: false }]);
  assert.deepEqual(supplierCalls, [{ showToast: false }]);
  assert.equal(typeof windowListeners.get("focus"), "function");
  assert.equal(typeof documentListeners.get("visibilitychange"), "function");
  assert.equal(typeof intervalCallback, "function");

  await Promise.resolve();
  windowListeners.get("focus")();
  await Promise.resolve();
  assert.equal(inboundCalls.length, 2);
  documentRef.visibilityState = "hidden";
  documentListeners.get("visibilitychange")();
  assert.equal(inboundCalls.length, 2);
  documentRef.visibilityState = "visible";
  documentListeners.get("visibilitychange")();
  await Promise.resolve();
  assert.equal(inboundCalls.length, 3);
  intervalCallback();
  await Promise.resolve();
  assert.equal(inboundCalls.length, 4);

  dispose();
  assert.deepEqual(clearedTimers, [17]);
  assert.equal(windowListeners.has("focus"), false);
  assert.equal(documentListeners.has("visibilitychange"), false);
}

{
  let refreshCount = 0;
  const dispose = createRawMaterialInboundAutoRefresh({
    activePage: "orders",
    refreshRawMaterialInbounds: async () => { refreshCount += 1; },
    refreshRawMaterialSupplierStatementReviews: async () => { refreshCount += 1; },
  });
  assert.equal(dispose, undefined);
  assert.equal(refreshCount, 0);
}

console.log("Office raw-material action checks passed: local traceability, permissions, formal-mode fail-closed behavior, and visible-page refresh scheduling are covered.");

{
  let revision = 3;
  const harness = createHarness({
    allowLocalFallback: false,
    api: {
      updateOfficeRawMaterialInboundAction: async () => ({ source: "api", inbound: { ...baseInbound, revision, status: revision === 3 ? "已贴标入库/可用" : "已打印待贴标" } }),
      recognizeOfficeRawMaterialDeliveryNote: async () => ({ source: "api", inbound: { ...baseInbound, revision: 1, status: "已识别待复核" } }),
    },
  });
  await harness.actions.updateRawMaterialInbound("确认贴标", "RMI-1", { rollId: "ROLL-1" });
  assert.equal(harness.rawMaterialInbounds[0].revision, 3);
  revision = 2;
  await harness.actions.updateRawMaterialInbound("打印卷标", "RMI-1");
  assert.equal(harness.rawMaterialInbounds[0].revision, 3, "An old action receipt cannot replace current UI state");
  await harness.actions.recognizeRawMaterialDeliveryNote({ fileName: "same-delivery-note.jpg" });
  assert.equal(harness.rawMaterialInbounds[0].revision, 3, "OCR deduplication returning an old receipt cannot roll back UI state");
}
