// Only expose recorded identifiers under the target read permission. A legacy
// order link does not identify which of its shipments was billed.
export function statementWorkspaceLinks(workspace, permissions = []) {
  const canReadOrders = permissions.includes("order.read");
  const canReadBatches = permissions.includes("fulfillment.read");
  const links = new Map();
  const clean = value => String(value ?? "").trim();
  if (!canReadOrders && !canReadBatches) return () => ({});
  for (const line of workspace.statementLines ?? []) {
    const id = clean(line.statementId ?? line.statement_id);
    if (!id) continue;
    if (!links.has(id)) links.set(id, { orders: new Set(), batches: new Set() });
    const entry = links.get(id);
    const order = clean(line.orderLineId ?? line.order_line_id);
    const batch = clean(line.fulfillmentId ?? line.fulfillment_id);
    if (order) entry.orders.add(order);
    if (batch) entry.batches.add(batch);
  }
  return statement => {
    const entry = links.get(clean(statement.id));
    const legacy = statement.lineIds ?? statement.line_ids;
    const orders = entry?.orders ?? new Set(Array.isArray(legacy) ? legacy.map(clean).filter(Boolean) : []);
    return {
      ...(canReadOrders ? { orderLineIds: [...orders] } : {}),
      ...(canReadBatches ? { fulfillmentIds: [...(entry?.batches ?? [])] } : {}),
    };
  };
}
