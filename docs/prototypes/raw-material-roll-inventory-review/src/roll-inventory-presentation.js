import { resolveRollSpecification as resolveStockSpec } from "../../../../shared/rawMaterialRollInventory.js";

export {
  buildInventoryWidthOptions,
  compactRollCode,
  compactSupplierName,
  compareInventoryRollsByWidth,
  resolveInventoryRollStatus,
  resolveInventoryRollWeight,
  sortInventoryRollsByWidth,
} from "../../../../shared/rawMaterialRollInventory.js";

// Keep the office's short display name. The roll ledger owns the physical facts.
export function resolveRollSpecification(inbound, roll) {
  const spec = resolveStockSpec(inbound, roll);
  return spec.isHandleStrip ? { ...spec, widthLabel: spec.widthLabel.replace("提手条", "把条") } : spec;
}

export function resolveRollWidth(inbound, roll) {
  const { widthCm, widthLabel } = resolveRollSpecification(inbound, roll);
  return { widthCm, label: widthLabel };
}
