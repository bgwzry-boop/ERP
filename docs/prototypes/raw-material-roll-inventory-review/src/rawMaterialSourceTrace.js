import { normalizeRawMaterialSourceRowIndex as coordinate } from "../../../../shared/rawMaterialOcrSourcePosition.js";

const clean = value => String(value ?? "").trim();

// Only the durable inbound, roll and OCR line identifiers establish identity.
// A displayed row number or a suffix in a historical roll code cannot do that.
function unique(items = [], key, id) {
  const matches = id ? items.filter(item => item[key] === id) : [];
  return matches.length === 1 ? matches[0] : null;
}

export function statementSource(row) {
  const isReturn = Boolean(row.sourceReturnInboundId || row.lineType === "return" || row.adjustmentType === "return_adjustment");
  const inboundId = clean(isReturn ? row.sourceReturnInboundId : row.matchedInboundId);
  if (!inboundId) return null;
  return {
    inboundId,
    rollId: isReturn ? "" : clean(row.matchedRollId),
    isReturn,
    candidate: !isReturn && row.matchingStatus !== "matched",
  };
}

export function findMaterialSource(inbounds, { inboundId, rollId, isReturn = false }) {
  const inbound = unique(inbounds, "id", inboundId);
  if (!inbound || inbound.status === "已作废" || inbound.projectionScope === "stock_only"
    || (inbound.documentDirection === "supplier_return") !== isReturn) {
    return { error: "原单不存在、已作废或单据方向不符，请核对关联单号。" };
  }
  const roll = unique(inbound.rolls, "id", rollId);
  if (rollId && !roll) return { error: "原单中找不到唯一对应的卷码，请核对原单和实物标签。" };
  const line = unique(inbound.ocrLines, "lineId", clean(roll?.ocrLineId));
  return { inbound, roll, line, ...sourcePosition(line, roll) };
}

export function sourcePosition(line, roll) {
  const pageIndex = coordinate(line?.sourcePageIndex);
  const rowIndex = coordinate(line?.sourceRowIndex);
  const rollIndex = line ? coordinate(roll?.sourceLineRollIndex) : null;
  const parts = [
    pageIndex === null ? "页码未记录" : `第 ${pageIndex + 1} 页`,
    rowIndex === null ? "行号未记录" : `第 ${rowIndex + 1} 行`,
  ];
  if (roll) parts.push(rollIndex === null ? "行内卷序未记录" : `行内第 ${rollIndex + 1} 卷`);
  return { pageIndex, label: parts.join(" · ") };
}

// Physical returns are stamped on the original stock receipt, not the
// supplier's credit note. A credit note never creates inventory rolls.
export function physicalReturnRolls(inbounds, returnId) {
  if (!returnId) return [];
  return inbounds.flatMap(inbound => (inbound.rawMaterialSupplierReturnRecords ?? []).filter(record =>
    record.sourceReturnInboundId === returnId && record.stockInboundId === inbound.id && record.rollId
    && record.status !== "已取消").map(record => ({
      ...record, valid: Boolean(unique(inbound.rolls, "id", record.rollId)),
    })));
}

export function costStage(inbound) {
  return inbound.costAllocationReviewStatus || inbound.costAllocationStatus ||
    (inbound.rawMaterialConsumptionRecords?.length ? "未生成成本" : "暂无消耗确认");
}
