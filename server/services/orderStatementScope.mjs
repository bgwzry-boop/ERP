import { createHash } from "node:crypto";

// The generated ID preserves the original billing mode across edits to the
// customer record. Actual order ownership still comes from the linked lines.
export const orderBillIdPattern = /^ST-[0-9]{8}-.+-O[0-9a-f]{24}$/;

export function orderBillId(datePart, customerId, orderId) {
  const digest = createHash("sha256").update(orderId).digest("hex").slice(0, 24);
  return `ST-${datePart}-${customerId}-O${digest}`;
}

// 每单结清按原订单归属。订单号只从正式明细读取，不从明细编号或送货日期推断。
const orderOf = line => String(line?.orderId ?? line?.order_id ?? line?.orderNo ?? "").trim();
const lineIdOf = line => line.id ?? line.orderLineId;
const conflict = (code, message) => Object.assign(new Error(message), { statusCode: 409, code });
const ambiguous = () => conflict("FULFILLMENT_STATEMENT_PERIOD_AMBIGUOUS",
  "该订单关联多张账单或原账单含其他订单，请先核对归属，本次未自动入账。");

function findOrderBill(workspace, customerId, orderId) {
  const owners = new Map((workspace.orderLines ?? []).map(line =>
    [lineIdOf(line), line.customerId === customerId ? orderOf(line) : ""]));
  const links = new Map();
  for (const row of workspace.statementLines ?? []) {
    const id = row.statementId ?? row.statement_id;
    if (!links.has(id)) links.set(id, []);
    links.get(id).push(row.orderLineId ?? row.order_line_id);
  }
  let existing = null;
  for (const bill of workspace.statements ?? []) {
    if (bill.customerId !== customerId) continue;
    const orders = new Set([...(links.get(bill.id) ?? []), ...(bill.lineIds ?? [])].map(id => owners.get(id)));
    if (!orders.has(orderId)) continue;
    if (orders.size !== 1 || existing) throw ambiguous();
    existing = bill;
  }
  if (existing && (existing.sent || existing.lastSentAt || Number(existing.received ?? 0) !== 0 ||
      !["待生成", "待发送", "本期待对账"].includes(existing.status))) {
    throw conflict("FULFILLMENT_BILLING_PERIOD_CLOSED", "本订单账单已发送、收款或关闭，请财务核对后补记，本次未改账。");
  }
  return existing;
}

export function orderBillScope(workspace, customerId, orderLine) {
  const orderId = orderOf(orderLine);
  if (!orderId || orderLine.customerId !== customerId) {
    throw conflict("FULFILLMENT_BILLING_ORDER_REQUIRED", "每单结清需要核实原订单和客户归属，本次未自动入账。");
  }
  return { orderId, existing: findOrderBill(workspace, customerId, orderId) };
}

export function matchesOrderBill(workspace, { statement, statementLine, periodEvidence }) {
  const { customerId, orderId, priorRevision } = periodEvidence;
  const current = workspace.orderLines.find(line => lineIdOf(line) === statementLine.orderLineId);
  if (current?.customerId !== customerId || orderOf(current) !== orderId) return false;
  try {
    const bill = findOrderBill(workspace, customerId, orderId);
    if (priorRevision === null) return !bill && !workspace.statements.some(row => row.id === statement.id);
    return bill?.id === statement.id && Number(bill.revision ?? 1) === priorRevision;
  } catch (error) {
    if (error.statusCode === 409) return false;
    throw error;
  }
}

// Caller holds the customer's billing lock. Re-read line ownership and include
// closed bills for this order so a stale first shipment cannot open a second bill.
export function orderBillFilterSql(orderId, p) {
  return `EXISTS (SELECT 1 FROM statement_lines sl JOIN order_lines ol ON ol.id=sl.order_line_id
    WHERE sl.statement_id=statements.id AND ol.order_id=${p.text(orderId)})`;
}

export function orderBillGuardSql({ statement, statementLine, periodEvidence }, p) {
  const { customerId, orderId, priorRevision } = periodEvidence;
  const line = `EXISTS (SELECT 1 FROM order_lines WHERE id=${p.text(statementLine.orderLineId)}
    AND customer_id=${p.text(customerId)} AND order_id=${p.text(orderId)} FOR SHARE)`;
  const bills = `SELECT id,revision,status,last_sent_at,received_amount FROM statements
    WHERE customer_id=${p.text(customerId)} AND ${orderBillFilterSql(orderId, p)}
    ORDER BY id FOR UPDATE`;
  if (priorRevision === null) {
    return `${line} AND NOT EXISTS (${bills}) AND NOT EXISTS (SELECT 1 FROM statements WHERE id=${p.text(statement.id)})`;
  }
  return `${line} AND (SELECT count(*)=1 AND bool_and(b.id=${p.text(statement.id)} AND b.revision=${p.integer(priorRevision)}
    AND b.status IN ('待生成','待发送','本期待对账') AND b.last_sent_at IS NULL AND b.received_amount=0)
    FROM (${bills}) AS b)
    AND NOT EXISTS (SELECT 1 FROM statement_lines sl JOIN order_lines ol ON ol.id=sl.order_line_id
      WHERE sl.statement_id=${p.text(statement.id)} AND (ol.order_id<>${p.text(orderId)} OR ol.customer_id<>${p.text(customerId)}))`;
}
