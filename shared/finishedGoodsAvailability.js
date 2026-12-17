const clean = value => String(value ?? "").trim();

export function matchesFinishedGoods(item, line) {
  return clean(item.size) === clean(line.size) && clean(item.color) === clean(line.color)
    && clean(item.handle ?? item.handleType) === clean(line.handle ?? line.handleType)
    && clean(item.style) === clean(line.style);
}

export function availableFinishedGoodsQty(item) {
  return Math.max(0, Number(item.inStock ?? item.onHandQty ?? item.onHand ?? 0)
    - Number(item.reserved ?? item.reservedQty ?? 0)
    - Number(item.locked ?? item.waitingPickupLockedQty ?? item.waitingPickupLocked ?? 0)
    - Number(item.pending ?? item.pendingHandlingQty ?? item.pendingHandling ?? 0));
}

// 旧表格保留中文可信度，接口也可能返回英文代码。数据库加锁复查复用相同模式。
export const unverifiedStockPattern = "估算|待复核|estimated|pending_review";
const unverifiedStock = new RegExp(unverifiedStockPattern, "i");

export function isUnverifiedStock(item) {
  return item.estimated === true || unverifiedStock.test(clean(item.state || item.inventoryState))
    || unverifiedStock.test(clean(item.trustLevel ?? item.trust_level ?? item.trust));
}

export function isEligibleFinishedGoods(item) {
  return !/待处理|报废/.test(clean(item.state || item.inventoryState)) && !isUnverifiedStock(item);
}

// 保留在库和各项占用供盘点核对，只把可向客户承诺的数量显示为“可用”。
export function usableFinishedGoodsQty(item) {
  return isEligibleFinishedGoods(item) ? availableFinishedGoodsQty(item) : 0;
}

export function hasUnverifiedFinishedGoods(item) {
  const state = clean(item.state || item.inventoryState);
  return !isEligibleFinishedGoods(item) && !/待处理|报废/.test(state) && availableFinishedGoodsQty(item) > 0;
}
