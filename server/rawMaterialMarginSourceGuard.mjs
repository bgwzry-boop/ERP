import { planMaterialMargin } from "../shared/rawMaterialMarginScope.js";
import { toRawMaterialInboundActionSlug } from "../shared/rawMaterialInboundActionSlugs.js";

const latestPrice = `SELECT snapshot.id, snapshot.final_amount FROM price_snapshots snapshot
  WHERE snapshot.order_line_id = line.id
  ORDER BY snapshot.created_at DESC, snapshot.version_no DESC, snapshot.id DESC LIMIT 1`;

// Other receipts and prices may have changed since this process started.
// Project costing evidence only, never the OCR images or entire receipt bodies.
export async function readMarginWorkspace(queryJson, { workspace, action, inboundId }) {
  const slug = toRawMaterialInboundActionSlug(action);
  if (!["generate-margin-snapshot", "review-margin-snapshot"].includes(slug)) return null;
  const target = workspace.rawMaterialInbounds.find(row => row.id === inboundId);
  const keys = ["rawMaterialIssueRecords", "rawMaterialConsumptionRecords", "rawMaterialCostAllocationDrafts",
    "rawMaterialCostAllocationConfirmations", "rawMaterialCostLossCalibrations", "rawMaterialOrderMarginSnapshots",
    "rawMaterialOrderMarginReports"];
  const peers = await queryJson(`SELECT COALESCE(json_agg(jsonb_build_object(
    'id', id, 'deliveryNoteNo', delivery_note_no, 'revision', revision, 'status', status,
    ${keys.map(key => "'" + key + "', payload_json->'" + key + "'").join(", ")}
  ) ORDER BY id), '[]'::json) AS result FROM raw_material_inbounds
    WHERE id <> $1 AND status <> '已作废'
    AND (${keys.map(key => "payload_json->'" + key + "' <> '[]'::jsonb").join(" OR ")})`, [inboundId]);
  const rawMaterialInbounds = [target, ...peers];
  const plan = planMaterialMargin(target, peers);
  const ids = [...new Set((plan.drafts ?? []).map(row => row.orderLineId))];
  const prices = ids.length ? await queryJson(`SELECT COALESCE(json_agg(jsonb_build_object(
    'orderLineId',line.id, 'revision',line.revision, 'customerId',line.customer_id, 'qty',line.original_qty,
    'amount',price.final_amount, 'priceId',price.id, 'productName',line.product_name
  )), '[]'::json) AS result FROM order_lines line
    LEFT JOIN LATERAL (${latestPrice}) price ON true
    WHERE line.id = ANY($1::text[]) AND line.line_status NOT IN ('已取消','已作废')`, [ids]) : [];
  const orderLines = prices.map(row => ({
    ...(workspace.orderLines ?? []).find(old => (old.orderLineId ?? old.id) === row.orderLineId),
    ...row, amount: Number(row.amount) || 0,
  }));
  return { ...workspace, rawMaterialInbounds, orderLines };
}

export function marginWriteConstraints(workspace, inbound) {
  if (!workspace) return null;
  const owner = workspace.rawMaterialInbounds.find(row => row.id === inbound.id);
  const posted = (inbound.rawMaterialOrderMarginReports?.length ?? 0) > (owner.rawMaterialOrderMarginReports?.length ?? 0);
  const record = posted ? inbound.rawMaterialOrderMarginReports.at(-1) : inbound.rawMaterialOrderMarginSnapshots.at(-1);
  const lineIds = new Set(record.orderLineIds);
  const sourceIds = new Set([inbound.id, ...(record.materialSources ?? []).map(row => row.inboundId)]);
  const sources = workspace.rawMaterialInbounds.filter(row => sourceIds.has(row.id)).map(({ id, revision }) => ({ id, revision }));
  const lines = workspace.orderLines.filter(row => lineIds.has(row.orderLineId))
    .map(({ orderLineId, revision, priceId, amount }) => ({ orderLineId, revision, priceId, amount }));
  if (!lineIds.size || lines.length !== lineIds.size || sources.length !== sourceIds.size
    || lines.some(line => !line.priceId || line.amount <= 0 || record.lineItems.find(row => row.orderLineId === line.orderLineId)?.salesAmount !== line.amount)) {
    throw Object.assign(new Error("订单收入或材料来源已变化，请刷新后重新生成快照。"),
      { code: "RAW_MATERIAL_MARGIN_SOURCE_CONFLICT", statusCode: 409 });
  }
  return { sources, lines };
}

// The idempotent executor first takes the same order and inbound locks as
// picking/consumption. Verify the full read set again after any wait.
export function marginSourceGuardSql(parameters, constraints) {
  if (!constraints) return "";
  const sources = parameters.json(constraints.sources);
  const lines = parameters.json(constraints.lines);
  return `margin_sources AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset(${sources}) AS source(id text, revision int)
  ), margin_lines AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset(${lines}) AS link("orderLineId" text, revision int, "priceId" text, amount numeric)
  ), margin_source_guard AS MATERIALIZED (
    SELECT erp_require(NOT EXISTS (
      SELECT 1 FROM margin_sources source LEFT JOIN raw_material_inbounds receipt ON receipt.id = source.id
      WHERE receipt.revision IS DISTINCT FROM source.revision OR receipt.status = '已作废'
    ) AND NOT EXISTS (
      SELECT 1 FROM margin_lines link LEFT JOIN order_lines line ON line.id = link."orderLineId"
      LEFT JOIN LATERAL (${latestPrice}) price ON true
      WHERE line.revision IS DISTINCT FROM link.revision OR price.id IS DISTINCT FROM link."priceId"
        OR price.final_amount IS DISTINCT FROM link.amount OR line.line_status IN ('已取消','已作废')
    ) AND NOT EXISTS (
      SELECT 1 FROM raw_material_inbounds receipt
      WHERE receipt.status <> '已作废' AND receipt.id NOT IN (SELECT id FROM margin_sources)
        AND (EXISTS (SELECT 1 FROM jsonb_array_elements(receipt.payload_json->'rawMaterialIssueRecords') row
          WHERE row->>'productionTaskOrderLineId' IN (SELECT "orderLineId" FROM margin_lines)
            AND row->>'consumptionStatus' IS DISTINCT FROM '已转挂')
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(receipt.payload_json->'rawMaterialCostAllocationDrafts') row
          WHERE row->>'orderLineId' IN (SELECT "orderLineId" FROM margin_lines)))
    ), 'ERP_RAW_MATERIAL_INBOUND_CONCURRENCY_CONFLICT') AS ok
  ),`;
}
