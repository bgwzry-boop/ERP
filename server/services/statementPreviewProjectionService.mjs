import { captureFulfillmentBillingSnapshot, selectFulfillmentPriceSnapshot } from "./fulfillmentBillingSnapshotService.mjs";
import {
  getLineColorSpecLabel,
  getLinePrintSide,
  getLineRemark,
} from "../../src/domain/officeRules.js";

export function createStatementPreviewProjectionService() {
  return {
    buildGoodsSpec,
    buildPreviewLines,
    toPreviewLine,
  };
}

function buildPreviewLines(workspace = {}, statement = {}, options = {}) {
  const statementId = text(statement.id ?? statement.statementId ?? statement.statement_id);
  const statementLines = Array.isArray(workspace.statementLines) ? workspace.statementLines : [];
  const orderLines = Array.isArray(workspace.orderLines) ? workspace.orderLines : [];
  const persistedLines = statementLines.filter(
    (item) => text(item.statementId ?? item.statement_id) === statementId,
  );

  if (persistedLines.length > 0) {
    return persistedLines.map((statementLine, index) => {
      const lineId = text(statementLine.orderLineId ?? statementLine.order_line_id);
      const line = orderLines.find((item) => text(item.id ?? item.orderLineId) === lineId);
      return toPreviewLine(workspace, statement, lineId, line, index, statementLine, options);
    });
  }

  if (options.persistedOnly) return [];
  const lineIds = array(statement.lineIds ?? statement.line_ids);
  return lineIds.map((rawLineId, index) => {
    const lineId = text(rawLineId);
    const line = orderLines.find((item) => text(item.id ?? item.orderLineId) === lineId);
    return toPreviewLine(workspace, statement, lineId, line, index);
  });
}

function toPreviewLine(workspace = {}, statement = {}, lineId, line, index, persistedLine = null, options = {}) {
  const statementId = text(statement.id ?? statement.statementId ?? statement.statement_id);
  const safeLineId = text(line?.id ?? line?.orderLineId ?? lineId);
  const number = options.persistedOnly ? optionalNumber : finiteNumber;
  const deliveredQty = number(
    persistedLine?.deliveredQty ?? persistedLine?.delivered_qty,
    finiteNumber(line?.qty ?? line?.quantity ?? line?.originalQty, 0),
  );
  const chargeableQty = number(
    persistedLine?.chargeableQty ?? persistedLine?.chargeable_qty ?? persistedLine?.billQty,
    deliveredQty,
  );
  const freeQty = number(
    persistedLine?.freeQty ?? persistedLine?.free_qty,
    Math.max(0, deliveredQty - chargeableQty),
  );
  const amount = number(
    persistedLine?.amount,
    finiteNumber(line?.amount ?? line?.priceSnapshot?.finalAmount ?? line?.price_snapshot?.final_amount, 0),
  );
  const adjustmentAmount = number(
    persistedLine?.adjustmentAmount ?? persistedLine?.adjustment_amount,
    0,
  );
  const finalAmount = number(
    persistedLine?.finalAmount ?? persistedLine?.final_amount,
    amount + adjustmentAmount,
  );
  const fulfillmentId = text(persistedLine?.fulfillmentId ?? persistedLine?.fulfillment_id);
  const fulfillment = persistedLine
    ? (workspace.fulfillments ?? []).find(item => text(item.id ?? item.fulfillmentId) === fulfillmentId
      && text(item.lineId ?? item.orderLineId ?? item.order_line_id) === (safeLineId || text(lineId)))
    : findFulfillment(workspace, safeLineId || text(lineId));
  const unit = statementUnitPrice(workspace, safeLineId, amount, chargeableQty, persistedLine);
  const safeIndex = Number.isInteger(index) && index >= 0 ? index : 0;

  return {
    statementLineId:
      text(persistedLine?.statementLineId ?? persistedLine?.statement_line_id ?? persistedLine?.id) ||
      (options.persistedOnly ? "" : `${statementId}-${String(safeIndex + 1).padStart(3, "0")}`),
    statementId,
    orderLineId: safeLineId || text(lineId),
    fulfillmentId:
      text(persistedLine?.fulfillmentId ?? persistedLine?.fulfillment_id) ||
      text(fulfillment?.id ?? fulfillment?.fulfillmentId),
    orderNo: text(line?.orderNo ?? line?.orderId ?? line?.order_id) || text(lineId),
    productName: text(line?.productName ?? line?.product) || "未找到明细",
    goodsSpec: buildGoodsSpec(workspace, line, persistedLine ? { fulfillment, quantity: deliveredQty } : null),
    remark: getLineRemark(line),
    deliveredQty,
    chargeableQty,
    freeQty,
    billQty: chargeableQty,
    ...unit,
    amount,
    adjustmentAmount,
    finalAmount,
  };
}

function buildGoodsSpec(workspace = {}, line, context = null) {
  if (!line) return "";
  const lineId = text(line.id ?? line.orderLineId);
  const fulfillment = context ? context.fulfillment : findFulfillment(workspace, lineId);
  const colorSpec = getLineColorSpecLabel(line);
  const printSide = isPrinted(line) ? mapPrintSide(getLinePrintSide(line)) : "";
  const remark = getLineRemark(line);
  const qty = context ? context.quantity : finiteNumber(line.qty ?? line.quantity ?? line.originalQty, 0);

  return [
    line.productName ?? line.product,
    line.size,
    colorSpec,
    printSide,
    qty === null ? "" : `${qty}个`,
    fulfillment?.packages ?? fulfillment?.packageLabel ?? "",
    remark,
  ]
    .map(text)
    .filter(Boolean)
    .join(" / ");
}

function findFulfillment(workspace, lineId) {
  const fulfillments = Array.isArray(workspace.fulfillments) ? workspace.fulfillments : [];
  return fulfillments.find(
    (item) => text(item.lineId ?? item.orderLineId ?? item.order_line_id) === lineId,
  );
}

function isPrinted(line) {
  const print = line?.print ?? line?.printFlag ?? line?.print_flag;
  return print === true || print === "是" || text(print).toLowerCase() === "true";
}

function mapPrintSide(value) {
  if (value === "single") return "单面";
  if (value === "double") return "双面";
  if (value === "double_different") return "双面不同";
  if (value === "单面" || value === "双面") return value;
  return value || "非印刷";
}

function finiteNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return finiteFallback(fallback);
  const number = Number(value);
  return Number.isFinite(number) ? number : finiteFallback(fallback);
}

function finiteFallback(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

// A rounded line total cannot recover a four-decimal rate on a small order.
// Use the frozen rate only when it reproduces this line down to the cent.
function statementUnitPrice(workspace, orderLineId, amount, quantity, persistedLine) {
  if (amount === null || quantity === null) return { unitPrice: null };
  if (quantity <= 0) return { unitPrice: 0 };
  if (!persistedLine) return { unitPrice: amount / quantity };
  const selected = selectFulfillmentPriceSnapshot(captureFulfillmentBillingSnapshot(workspace, orderLineId));
  const snapshot = selected?.id && (workspace.priceSnapshots ?? []).find(row =>
    text(row.id ?? row.priceSnapshotId) === selected.id);
  if (snapshot) {
    const bag = optionalNumber(snapshot.bagPrice ?? snapshot.bag_price);
    const print = optionalNumber(snapshot.printPrice ?? snapshot.print_price ?? 0);
    const rate = Math.round((bag + print) * 10000);
    if (bag !== null && print !== null && Number.isSafeInteger(rate * quantity)
      && Math.round(rate * quantity / 100) === Math.round(amount * 100)) return { unitPrice: rate / 10000 };
  }
  return { unitPrice: amount / quantity, unitPriceIsAverage: true };
}

function text(value) {
  return String(value ?? "").trim();
}

function array(value) {
  return Array.isArray(value) ? value : [];
}

function optionalNumber(value) {
  if (value === null || value === undefined || (typeof value === "string" && !value.trim()) || typeof value === "boolean" || typeof value === "object") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
