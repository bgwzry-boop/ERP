import { isActivePackage, packageContents, packageIdOf } from "../../../../shared/packageContents.js";

export const ORDER_RELATIONS = [
  { key: "productionTasks", navId: "production-tasks", label: "生产任务与报工" },
  { key: "packingTasks", navId: "packing-labels", label: "打包任务" },
  { key: "fulfillments", navId: "outbound-delivery", label: "发货批次" },
  { key: "statements", navId: "customer-statements", label: "对账记录" },
];

export function selectOrder(rows, selectedId) {
  // A referenced or previously selected row may disappear during refresh.
  // A different order must never inherit its actions.
  return selectedId ? rows.find(order => order.id === selectedId) : rows[0];
}

// Use only the exact order/batch content of mixed packages. A package's
// total quantity also includes items for other lines in the same group.
export function batchPackageItems(batch) {
  const id = batch.fulfillmentId || batch.id;
  const orderLineId = batch.orderLineId || batch.lineId;
  if (!id || !orderLineId) return [];
  return (batch.packageLabelRows || []).filter(isActivePackage).flatMap(pkg => {
    const items = packageContents(pkg).filter(item => item.orderLineId === orderLineId && item.fulfillmentId === id);
    if (!items.length) return [];
    return [{
      id: packageIdOf(pkg),
      qty: items.every(item => Number.isSafeInteger(item.packedQty) && item.packedQty > 0)
        ? items.reduce((sum, item) => sum + item.packedQty, 0) : null,
    }];
  });
}

export function orderRelations(line, data) {
  const sameLine = row => (row.orderLineId || row.lineId) === line.id
    && (!row.orderLineId || !row.lineId || row.orderLineId === row.lineId);
  const batches = (data.fulfillments || []).filter(row => sameLine(row)
    && (row.fulfillmentId || row.id) && (!line.customerId || !row.customerId || line.customerId === row.customerId));
  const batchIds = new Set(batches.map(row => row.fulfillmentId || row.id));
  return {
    productionTasks: (data.productionTasks || []).filter(row => row.productionTaskId && sameLine(row)
      && (!row.productionTask?.orderLineId || row.productionTask.orderLineId === line.id)),
    packingTasks: (data.packingTasks || []).filter(row => row.packingTaskId && sameLine(row)
      && (!row.packingTask?.orderLineId || row.packingTask.orderLineId === line.id)),
    fulfillments: batches,
    statements: (data.statements || []).filter(row => row.statementId
      && (!line.customerId || !row.customerId || row.customerId === line.customerId)
      && ((Array.isArray(row.orderLineIds) && row.orderLineIds.includes(line.id))
        || (Array.isArray(row.fulfillmentIds) && row.fulfillmentIds.some(id => batchIds.has(id))))),
  };
}
