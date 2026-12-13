// 占用记录以订单明细为单位，不能把同款的其他订单或同一明细的其他批次一并释放。
import { isReleasableInventoryReservation } from "./inventoryReservationPolicyService.mjs";

const lineIdOf = item => String(item.orderLineId ?? item.lineId ?? "").trim();
const idOf = item => item.fulfillmentId ?? item.id;

export function cancellationReservations(workspace, fulfillment, releasable = isReleasableInventoryReservation) {
  const line = lineIdOf(fulfillment);
  const holds = (workspace.inventoryReservations ?? []).filter(row => line && lineIdOf(row) === line && releasable(row));
  if (!holds.length) return { holds };
  const otherBatch = (workspace.fulfillments ?? []).some(row => lineIdOf(row) === line
    && idOf(row) !== idOf(fulfillment) && !["已取消", "已作废"].includes(row.status));
  if (otherBatch || holds.some(row => row.reservationType === "临时留货")) {
    return { error: true, statusCode: 409, code: "FULFILLMENT_RESERVATION_AMBIGUOUS",
      message: "同一明细还有其他发货批次或临时留货，无法确定本批占用。请先核对占用归属，再取消。" };
  }
  const available = new Map();
  const release = [];
  for (const row of holds) {
    const itemId = row.inventoryItemId;
    const item = (workspace.inventories ?? []).find(stock => stock.id === itemId);
    const before = available.get(itemId) ?? Number(item?.reserved ?? item?.reservedQty);
    const qty = Number(row.reservedQty ?? row.qty);
    const reservationId = row.reservationId ?? row.id;
    if (!item || !reservationId || !Number.isSafeInteger(qty) || qty <= 0 || !Number.isSafeInteger(before) || before < qty) {
      return { error: true, statusCode: 409, code: "INVENTORY_RESERVED_QUANTITY_CONFLICT",
        message: "库存总占用与本笔占用不一致，请核对后再取消。" };
    }
    available.set(itemId, before - qty);
    release.push({ row, reservationId, itemId, qty, before, after: before - qty });
  }
  return { holds: release };
}
