import { hasConfirmedRawMaterialAttachment } from "./rawMaterialReceiptStage.js";

export const supplierReturnStagePermission = "raw_material.leftover.return";
export const supplierReturnShipPermission = "raw_material.leftover.review";
export const supplierReturnStaged = "供应商退货暂存";
export const supplierReturnShipped = "已退厂";

export function supplierReturnStageBlocker(roll, receiptStatus) {
  if (["已作废", "已拍照待识别", "已识别待复核", "待补充/待确认", "已复核待打印标签", "已入库待补打标签"].includes(receiptStatus)) {
    return "请先核对原收货单的入库状态。";
  }
  if (roll.inventoryStatus !== "可用" || !hasConfirmedRawMaterialAttachment(roll) || /作废|隔离|待重打/.test(roll.labelStatus)) {
    return "请先在收货录入核对这卷的标签和可用状态。";
  }
  const kg = Number(roll.weightKg);
  return Number.isFinite(kg) && kg > 0 ? "" : "这卷的重量有误，请先核对原收货单。";
}

export function getSupplierReturnAccess(permissionContext) {
  const permissions = permissionContext?.actionPermissions ?? [];
  const canReadStock = permissions.includes("raw_material.stock.read");
  return {
    canStage: canReadStock && permissions.includes(supplierReturnStagePermission),
    canShip: canReadStock && permissions.includes(supplierReturnShipPermission),
  };
}
