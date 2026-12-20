import assert from "node:assert/strict";
import test from "node:test";
import { readCompleteCollection } from "../src/read-complete-collection.js";
import { orderRelations, selectOrder, batchPackageItems } from "../src/orderRelations.js";
import { buildOrderTimeline } from "../src/orderTimeline.js";

test("filtered and missing selections cannot inherit actions from another order", () => {
  const first = { id: "A" };
  assert.equal(selectOrder([first], ""), first);
  assert.equal(selectOrder([first], "B"), undefined);
  assert.equal(selectOrder([], "B"), undefined);
});

test("production and packing IDs, not the common order line, identify each task across pages", async () => {
  for (const key of ["productionTaskId", "packingTaskId", "fulfillmentId"]) {
    const read = same => readCompleteCollection(async ({ page }) => ({
      source: "api", page, total: 2, items: [{ orderLineId: "OL1", [key]: same ? "same" : "record-" + page }],
    }), { pageSize: 1 });
    assert.equal((await read(false)).items.length, 2);
    assert.equal((await read(true)).blocked, true);
  }
});

test("same customer or product is insufficient, and mixed batches only count this line's contents", () => {
  const line = { id: "OL1", customerId: "C1" };
  const batches = [
    { id: "F1", orderLineId: "OL1", packageLabelRows: [
      { packageId: "P1", contents: [
        { orderLineId: "OL1", fulfillmentId: "F1", packedQty: 55 },
        { orderLineId: "OL1", fulfillmentId: "F2", packedQty: 21 },
        { orderLineId: "OL2", fulfillmentId: "F1", packedQty: 47 },
      ] },
      { packageId: "P2", status: "已作废", orderLineId: "OL1", fulfillmentId: "F1", packedQty: 90 },
    ] },
    { id: "F2", orderLineId: "OL1" },
    { id: "F3", orderLineId: "OL2" },
  ];
  const links = orderRelations(line, {
    fulfillments: batches,
    statements: [
      { statementId: "S1", orderLineIds: ["OL1"] },
      { statementId: "S2", fulfillmentIds: ["F2"] },
      { statementId: "S3", customerId: "C1", fulfillmentIds: ["F3"] },
      { statementId: "S4", customerId: "C2", orderLineIds: ["OL1"] },
    ],
  });
  assert.deepEqual(links.fulfillments.map(row => row.id), ["F1", "F2"]);
  assert.deepEqual(links.statements.map(row => row.statementId), ["S1", "S2"]);
  assert.deepEqual(batchPackageItems(batches[0]), [{ id: "P1", qty: 55 }]);
});

test("a production shortage is neither a stock pickup nor an internal replenishment", () => {
  const labels = line => buildOrderTimeline(line).steps.map(step => step.label);
  assert.deepEqual(labels({ orderType: "现货缺货", status: "待排产" }), ["下单", "备料", "制袋", "打包", "入库", "发货"]);
  assert.deepEqual(labels({ orderType: "印刷通货", inventory: "可用" }), ["下单", "出库"]);
  assert.equal(labels({ orderType: "印刷通货", hasProductionTask: true }).includes("丝印"), true);
  assert.equal(labels({ orderType: "stock", fulfillment: "补库入库" }).at(-1), "入库");
});
