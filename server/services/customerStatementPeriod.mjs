const iso = date => date.toISOString().slice(0, 10);
function shift(date, days) {
  const value = new Date(date + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + days);
  return iso(value);
}

function range(statement) {
  const [from, to] = String(statement.period ?? "").split(" 至 ");
  return [statement.periodStart ?? statement.period_start ?? from, statement.periodEnd ?? statement.period_end ?? to];
}

export function customerCycle(workspace, id) {
  const customer = (workspace.customers ?? []).find(item => (item.id ?? item.customerId) === id);
  return customer ? String(customer.settlementCycle || customer.cycle || "未设置").trim() || "未设置" : null;
}

export function deliveryPeriodEvidence(workspace, customerId, date, existing) {
  if (existing) {
    const [start, end] = range(existing);
    return { customerId, start, end, priorRevision: Number(existing.revision ?? 1) };
  }
  const cycle = customerCycle(workspace, customerId);
  let start = date, end = date;
  if (cycle === "月结") {
    start = date.slice(0, 8) + "01";
    const last = new Date(start + "T00:00:00Z");
    last.setUTCMonth(last.getUTCMonth() + 1, 0);
    end = iso(last);
  } else {
    // With no pre-created period, an N-day cycle starts on the first delivery.
    const days = /^(?:每)?([1-9]\d{0,2})天(?:一结|结算)?$/u.exec(cycle)?.[1];
    if (days) end = shift(date, Number(days) - 1);
  }
  // Respect manually created periods, previously sent bills and old daily rows.
  // Only the free interval containing the actual delivery may be opened.
  for (const row of workspace.statements ?? []) {
    if (row.customerId !== customerId) continue;
    const [from, to] = range(row);
    if (![from, to].every(value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)))) continue;
    if (to < date && to >= start) start = shift(to, 1);
    if (from > date && from <= end) end = shift(from, -1);
    if (from <= date && to >= date) start = end = date;
  }
  return { customerId, start, end, cycle, priorRevision: null };
}

export function matchesDeliveryPeriod(workspace, { statement, periodEvidence }) {
  const { customerId, start, end, priorRevision, cycle } = periodEvidence;
  const matching = (workspace.statements ?? []).filter(row => {
    const [from, to] = range(row);
    return row.customerId === customerId && from <= end && to >= start
      && !row.sent && !row.lastSentAt && ["待生成", "待发送", "本期待对账"].includes(row.status);
  });
  if (priorRevision === null) return !matching.length && customerCycle(workspace, customerId) === cycle
    && !(workspace.statements ?? []).some(row => row.id === statement.id);
  return matching.length === 1 && matching[0].id === statement.id && Number(matching[0].revision ?? 1) === priorRevision;
}

export function deliveryPeriodGuardSql({ statement, periodEvidence }, p) {
  const { customerId, start, end, priorRevision, cycle } = periodEvidence;
  const bills = `SELECT id,revision FROM statements WHERE customer_id=${p.text(customerId)}
    AND period_start <= ${p.text(end)}::date AND period_end >= ${p.text(start)}::date
    AND status IN ('待生成','待发送','本期待对账') AND last_sent_at IS NULL ORDER BY id FOR UPDATE`;
  if (priorRevision === null) {
    const currentCycle = cycle === null ? "TRUE" : `EXISTS (SELECT 1 FROM customers WHERE id=${p.text(customerId)}
      AND COALESCE(NULLIF(btrim(settlement_cycle),''),'未设置')=${p.text(cycle)} FOR SHARE)`;
    return `${currentCycle} AND NOT EXISTS (${bills}) AND NOT EXISTS (SELECT 1 FROM statements WHERE id=${p.text(statement.id)})`;
  }
  return `(SELECT count(*)=1 AND bool_and(b.id=${p.text(statement.id)} AND b.revision=${p.integer(priorRevision)})
    FROM (${bills}) AS b)`;
}
