// 负责人 2026-11-08：订单跟踪右栏只放工序进度，像小程序的物流进度一样一步一行。
// 各种单子的工序不一样（负责人 2026-11-08）：
//   丝印定制：下单 → 备料 → 丝印 → 制袋 → 打包 → 入库 → 发货（定制单的入库只是记账，做好直接发）
//   纯色通货补库：补库下单 → 备料 → 制袋 → 打包 → 入库（之后客户要货按需出库）
//   丝印通货补库：补库下单 → 备料 → 丝印 → 制袋 → 打包 → 入库
//   来料加工：客户下单 → 收卷料 → 丝印 → 计数 → 送货 → 回款（按丝印工报的实际印好数量收费）
//   现货：下单 → 出库
import { isStockOrderType, normalizeOrderType, stockSupplyRoute } from "../../../../shared/orderRouting.js";

const text = (value) => String(value ?? "").trim();

const FLOWS = Object.freeze({
  custom: ["下单", "备料", "丝印", "制袋", "打包", "入库", "发货"],
  plainStock: ["补库下单", "备料", "制袋", "打包", "入库"],
  printedStock: ["补库下单", "备料", "丝印", "制袋", "打包", "入库"],
  external: ["下单", "收卷料", "丝印", "计数", "送货", "回款"],
  madeToOrder: ["下单", "备料", "制袋", "打包", "入库", "发货"],
  stock: ["下单", "出库"],
});

export function orderFlowKind(line = {}) {
  const type = text(line.orderType);
  const replenishment = /补库/u.test(`${text(line.fulfillment)} ${text(line.fulfillmentMethod)} ${type}`);
  const normalized = normalizeOrderType(type);
  if (normalized === "external_print" || /来料/u.test(type)) return "external";
  if (replenishment) return normalized === "stock_printed" || /印刷|丝印/u.test(type) ? "printedStock" : "plainStock";
  if (isStockOrderType(type)) {
    const route = stockSupplyRoute(line);
    if (route === "inventory") return "stock";
    if (normalized === "stock_printed") return "custom";
    if (route === "production" || /待排产|生产中|制袋|待打包/u.test(text(line.status))) return "madeToOrder";
  }
  if (normalized === "custom_special") return line.printFlag || line.print === "是" ? "custom" : "madeToOrder";
  if (/定制/u.test(type) || normalized === "custom_print") return "custom";
  if (/生产通货/u.test(type)) return "madeToOrder";
  return "stock";
}

const STOPPED = /^(?:已关闭|已作废|已取消|closed|voided|cancelled|canceled)$/iu;
const DONE = /^(?:已交付|已完成|已提货|已签收|已结算|已对账|已送达|已收款|已结清|已回款|待对账|待收款)$/u;

export function orderTrackTabMatches(tab, order) {
  const status = text(order.status);
  if (tab === "全部订单") return true;
  if (STOPPED.test(status) || DONE.test(status)) return false;
  if (tab === "缺货缺料") return /缺货|缺料|库存不足|原料不足|缺布|缺卷料|缺\s*\d/u.test(`${status} ${text(order.risk)} ${text(order.inventory)}`);
  if (tab === "待排产") return /^(?:待排产|待生产)$/u.test(status);
  if (tab === "丝印中") return /^(?:丝印中|印刷中)$/u.test(status);
  if (tab === "制袋中") return status === "制袋中";
  if (tab === "待发货") return /^(?:待出库|待送货|已备货|待发货|待自提|待提货|待发货\/待自提)$/u.test(status);
  return false;
}

function currentStep(kind, status) {
  const value = text(status);
  // Delivery alone does not settle a subcontract printing order.
  if (kind === "external" && /^(?:已交付|已提货|已送达|已签收|待对账|已对账|待收款|待回款)$/u.test(value)) return FLOWS.external.indexOf("回款");
  if (DONE.test(value)) return Infinity;
  const steps = FLOWS[kind];
  const at = (label) => steps.indexOf(label);
  if (kind === "stock") return at("出库");
  if (/已入库/u.test(value) && at("入库") >= 0) return at("发货") >= 0 ? at("发货") : Infinity;
  if (/配送|运输|已出库|待出库|待发货|已备货|待自提|待提货|待送货|送货中/u.test(value)) return kind === "external" ? at("送货") : at("发货") >= 0 ? at("发货") : at("入库");
  if (/打包|待贴标|待打印标签/u.test(value)) return kind === "external" ? at("计数") : at("打包");
  if (/制袋/u.test(value)) return kind === "external" ? at("丝印") : at("制袋");
  if (/丝印|印刷中/u.test(value)) return at("丝印") >= 0 ? at("丝印") : at("制袋");
  if (/生产中/u.test(value)) return at("丝印") >= 0 ? at("丝印") : at("制袋");
  if (/收卷|来料/u.test(value) && kind === "external") return at("收卷料");
  return 1; // 已下单，等备料 / 排产
}

/**
 * Timeline steps for one order line.
 * Each step: { label, state: "done" | "current" | "blocked" | "todo", note }.
 */
export function buildOrderTimeline(line = {}) {
  const kind = orderFlowKind(line);
  const steps = FLOWS[kind];
  if (STOPPED.test(text(line.status))) {
    return { kind, closed: true, total: 0, position: null, done: false, steps: [] };
  }
  const index = currentStep(kind, line.status);
  const risk = text(line.risk && line.risk !== "—" ? line.risk : "");
  const shortage = /缺货|缺料|库存不足/u.test(`${text(line.status)} ${risk}`);
  return {
    kind,
    total: steps.length,
    position: Number.isFinite(index) ? Math.min(index + 1, steps.length) : steps.length,
    done: !Number.isFinite(index),
    steps: steps.map((label, position) => {
      const state = !Number.isFinite(index) || position < index ? "done" : position === index ? (shortage || risk ? "blocked" : "current") : "todo";
      let note = "";
      if (position === 0) note = text(line.createdAtLabel || line.orderNo);
      if (state === "blocked") note = risk || text(line.status);
      else if (state === "current") note = text(line.status);
      if (position === steps.length - 1 && state !== "done" && text(line.latest) && text(line.latest) !== "待确认") note = note || `客户要 ${text(line.latest)}`;
      return { label, state, note };
    }),
  };
}
