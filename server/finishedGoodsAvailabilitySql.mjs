import { unverifiedStockPattern } from "../shared/finishedGoodsAvailability.js";

// Check the locked database row, not the earlier workspace snapshot.
export function eligibleFinishedGoodsSql(alias) {
  if (!/^[a-z_][a-z_0-9]*$/i.test(alias)) throw new Error("Invalid inventory alias");
  return `(NOT ${alias}.handle_color_review_required AND COALESCE(${alias}.inventory_state, '') !~* '待处理|报废|${unverifiedStockPattern}'
    AND COALESCE(${alias}.trust_level, '') !~* '${unverifiedStockPattern}')`;
}
