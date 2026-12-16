// Keep the exact recorded text for optimistic locking. Resolve aliases only for
// scheduling or when an operator explicitly supplies a new value.
export const settlementCycleHelp = "结算周期请填每单结清、月结、周结、日结或天数（如 10天一结）。";

export function parseCustomerSettlementCycle(input) {
  const value = String(input ?? "").trim();
  if (!value || value.length > 20 || /\d\s+\d/u.test(value)) return null;
  if (["每单结清", "月结", "未设置", "日结", "现结"].includes(value)) {
    return { label: value, days: null };
  }
  const compact = value.replace(/\s+/gu, "");
  const count = /^(?:每)?([1-9]\d{0,2})天(?:一结|结算|结一次|结算一次)?$/u.exec(compact)?.[1];
  const days = compact === "周结" || compact === "每周一结" ? 7 : Number(count);
  return days ? { label: `${days}天一结`, days } : null;
}
