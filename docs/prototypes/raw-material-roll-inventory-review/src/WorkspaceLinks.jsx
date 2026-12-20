import { getVisiblePcNavGroups, hasEffectivePermission } from "./navigation.js";
import { optionalFinancialAmount } from "../../../../shared/financialAmount.js";
import { isVoidedStatement } from "../../../../shared/statementPaymentPolicy.js";

export function canVisit(formal, navId) {
  const context = formal.permissionContext || {};
  if (navId === "order-pool" && !hasEffectivePermission(context, "order.read")) return false;
  return getVisiblePcNavGroups(context).some(group => group.items.some(item => item.id === navId));
}

export function StatementRange({ rows, formatMoney }) {
  const active = rows.filter(row => !isVoidedStatement(row.bill));
  const sum = key => {
    const amounts = active.map(row => optionalFinancialAmount(row.bill[key]));
    if (!amounts.length) return "—";
    if (amounts.includes(null)) return "待核实";
    return formatMoney(amounts.reduce((total, value) => total + Math.round(value * 100), 0) / 100);
  };
  return <div className="statement-range" aria-label="筛选范围汇总">
    <strong>筛选内有效账单 {active.length} 张</strong>
    <span>本期应收 {sum("currentReceivable")}</span><span>已收 {sum("currentReceived")}</span>
    <span>本期未收 {sum("currentUnpaid")}</span>
  </div>;
}

export function StatementSources({ row, formal, onNavigate }) {
  if (!row?.bill || !canVisit(formal, "order-pool")) return null;
  const ids = row.bill.orderLineIds ?? [];
  return <div className="source-links">{ids.length ? ids.map(id =>
    <button key={id} className="source-link-button" type="button"
      onClick={() => onNavigate("order-pool", { recordId: id, customerId: row.bill.customerId })}>查看订单明细 {id}</button>)
    : <small>未记录关联订单明细</small>}</div>;
}

export function PrintSource({ row, formal, onNavigate }) {
  const target = { fulfillment: ["outbound-delivery", "查看发货批次"], order_line: ["order-pool", "查看订单明细"],
    statement: ["customer-statements", "查看对账单"], production_task: ["production-tasks", "查看生产任务"],
    raw_material_inbound: ["material-receiving", "查看收货原单"] }[row?.targetType];
  if (!row?.targetId || !Array.isArray(target) || !canVisit(formal, target[0])) return null;
  return <button type="button" className="source-link-button" onClick={() => onNavigate(target[0], { recordId: row.targetId })}>{target[1]}</button>;
}

export function OrderSource({ row, formal, onNavigate }) {
  const id = row?.sourceTask?.orderLineId || row?.orderLineId;
  if (!id || !canVisit(formal, "order-pool")) return null;
  return <button type="button" className="source-link-button" onClick={() => onNavigate("order-pool", { recordId: id })}>查看订单明细 {id}</button>;
}
