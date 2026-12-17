import assert from "node:assert/strict";
import test from "node:test";
import { buildReassignCandidates } from "../src/rawMaterialReassignCandidates.js";

test("卷料库存直接进入，用生产任务接口自带的关联明细转挂，排除过期或错配记录", () => {
  const roll = { factoryColor: "红色", productionTaskId: "PT-OLD" };
  const item = {
    productionTaskId: "PT-NEW", orderLineId: "OL-2",
    productionTask: { productionTaskId: "PT-NEW", orderLineId: "OL-2", machineId: "BAG-02",
      taskStatus: "制袋已排产", taskType: "制袋", publishedScheduleId: "SCH-2" },
    orderLine: { orderLineId: "OL-2", orderId: "ORD-2", lineStatus: "制袋已排产", bagColor: "红色", originalQty: 500 },
  };
  const candidates = buildReassignCandidates({ roll, productionTasks: [item] });
  assert.deepEqual(candidates.map(candidate => candidate.productionTaskId), ["PT-NEW"]);
  assert.match(candidates[0].label, /ORD-2/);
  for (const invalid of [
    { ...item, orderLineId: "OL-3" },
    { ...item, productionTaskId: "PT-3" },
    { ...item, orderLine: { ...item.orderLine, orderLineId: "OL-3" } },
    { ...item, orderLine: { ...item.orderLine, lineStatus: "已出库" } },
    { ...item, productionTask: { ...item.productionTask, publishedScheduleId: "" } },
    { ...item, productionTask: { ...item.productionTask, taskStatus: "已完成" } },
  ]) assert.deepEqual(buildReassignCandidates({ roll, productionTasks: [invalid] }), []);
});
