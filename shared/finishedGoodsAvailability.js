import { normalizeFactoryStandardColor } from "./factoryStandardColors.js";

const clean = value => String(value ?? "").trim();
const bagColor = row => clean(row?.color || row?.bagColor || row?.bag_color || row?.colorName);
export const finishedBagColor = row => normalizeFactoryStandardColor(bagColor(row)) || bagColor(row);

// 空串沿用原单色库位，异色提使用厂内标准名。无法核实的显式色不能退化成同色。
export function finishedHandleKey(row) {
  const raw = clean(row?.handleColor ?? row?.handle_color);
  if (!raw || ["同色", "同色提", "袋身同色", "同袋色"].includes(raw)) return "";
  const color = normalizeFactoryStandardColor(raw);
  if (!color) return null;
  return color === finishedBagColor(row) ? "" : color;
}

export function matchesFinishedColors(item, line) {
  const key = finishedHandleKey(line);
  return key !== null && finishedHandleKey(item) === key && finishedBagColor(item) === finishedBagColor(line);
}

export function finishedColorLabel(row) {
  const color = bagColor(row);
  if (row?.handleColorReviewRequired || row?.handle_color_review_required) return `${color}（提手待核实）`;
  const key = finishedHandleKey(row);
  return key === "" ? color : `${color}袋${key || clean(row?.handleColor ?? row?.handle_color)}提`;
}

export function matchesFinishedGoods(item, line) {
  return clean(item.size) === clean(line.size) && matchesFinishedColors(item, line)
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
  return item.handleColorReviewRequired === true || item.handle_color_review_required === true
    || finishedHandleKey(item) === null || item.estimated === true || unverifiedStock.test(clean(item.state || item.inventoryState))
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
