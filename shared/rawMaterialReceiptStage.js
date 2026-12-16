export const RAW_MATERIAL_RECEIPT_STAGES = Object.freeze(["待核对", "退货单", "待打印", "待贴标", "异常"]);

// A supplier's generic 件 unit alone does not reclassify an ordinary fabric roll.
export function rawMaterialReceiptCountUnit(row = {}) {
  const isHandlePiece = [row.materialType, row.materialCategory].some(value => String(value ?? "").includes("提手"))
    && String(row.unit ?? "").trim() === "件";
  return row.documentDirection === "supplier_return" || isHandlePiece ? "件" : "卷";
}

// Receiving is a historical event. Issuing or consuming a roll changes its
// stock state, but leaves the successful attachment of its label intact.
export function hasConfirmedRawMaterialAttachment(roll = {}) {
  if (roll.inventoryStatus === "待确认") return false;
  const label = String(roll.labelStatus || "").trim();
  if (label.startsWith("已贴标")) return true;
  // Older stock records can lack the separate label field.
  return roll.inventoryStatus === "可用" && (!label || label === "待生成标签");
}

export function resolveRawMaterialReceiptStage(row = {}) {
  const status = String(row.status || "");
  if (status === "已作废") return "";
  if (row.documentDirection === "supplier_return") return "退货单";
  const rolls = row.rolls ?? [];
  if (row.duplicate || status.includes("异常") || rolls.some(roll => roll.inventoryStatus === "待确认")) return "异常";
  if (["已拍照待识别", "已识别待复核", "待补充/待确认"].includes(status)) return "待核对";
  if (["已复核待打印标签", "已入库待补打标签"].includes(status)) return "待打印";
  if (rolls.some(roll => roll.labelStatus === "已打印待贴标" &&
      ["", "不可用", "待贴标"].includes(roll.inventoryStatus || ""))) return "待贴标";
  if (!rolls.length && ["已打印待贴标", "部分贴标"].includes(status)) return "待贴标";
  return "";
}

// Legacy exceptions have no previous status. Only a demonstrably unposted
// draft can be reopened. Never reopen a historical receipt or a paper return.
export function canReopenReceiptException(row = {}) {
  return row.status === "入库异常/待确认" && row.documentDirection !== "supplier_return"
    && (row.exceptionPreviousStatus === "已识别待复核" ||
      (!row.exceptionPreviousStatus && row.exceptionAt && (row.ocrProvider || row.ocrLines?.length)))
    && !row.reviewedAt && !row.confirmedAt && !row.voidedAt && !row.labelPrintedAt
    && !(row.rolls ?? []).some(roll => roll.labelVersion || roll.labelPrintedAt || roll.labelVerifiedAt
      || !["", "不可用"].includes(roll.inventoryStatus || "")
      || !["", "待生成标签", "待人工复核", "待打印标签"].includes(roll.labelStatus || ""));
}
