import { isValidIncomingRollsLine } from "../../shared/externalPrintQuantity.js";
import { orderTypeAliasesFor } from "../../shared/orderRouting.js";

// A roll count is not a piece count. Only the priced final workshop report establishes output.
export function verifiedRollOutput(workspace, line) {
  if (!isValidIncomingRollsLine(line) || Number(line.originalQty ?? line.qty) !== 0) return null;
  const lineId = line.orderLineId ?? line.id;
  const prices = (workspace.priceSnapshots ?? []).filter(row => row.orderLineId === lineId
    && row.snapshotType === "actual_print_quantity");
  if (!lineId || prices.length !== 1) return null;
  const [price] = prices;
  const qty = Number(price.chargeableQty);
  if (!Number.isSafeInteger(qty) || qty < 1 || !price.sourceEvidence?.workshopReportId) return null;
  const report = (workspace.workshopReports ?? []).find(row => row.orderLineId === lineId
    && (row.reportId ?? row.id) === price.sourceEvidence.workshopReportId && row.completedAt
    && row.processType === "丝印" && row.evidence?.reportKind !== "daily_progress" && Number(row.qualifiedQty) === qty);
  if (!report || !(workspace.productionTasks ?? []).some(task => (task.productionTaskId ?? task.id) === report.productionTaskId
    && (task.orderLineId ?? task.lineId) === lineId && task.taskType === "丝印"
    && (task.taskStatus ?? task.status) === "已完成")) return null;
  return qty;
}

export function verifiedRollBatch(workspace, line, fulfillment) {
  const qty = Number(fulfillment.actualQty);
  const output = verifiedRollOutput(workspace, line);
  if (!output || !Number.isSafeInteger(qty) || qty < 1 || qty > output) return false;
  const lineId = line.orderLineId ?? line.id;
  const packed = (workspace.packingTasks ?? []).filter(task => (task.orderLineId ?? task.lineId) === lineId
    && task.status === "已完成").reduce((sum, task) => sum + Number(task.actualPackedQty), 0);
  let issued = 0;
  for (const row of workspace.fulfillments ?? []) {
    if ((row.orderLineId ?? row.lineId) !== lineId || !row.physicalOutboundAt
      || (row.id ?? row.fulfillmentId) === (fulfillment.id ?? fulfillment.fulfillmentId)) continue;
    if (!Number.isSafeInteger(Number(row.actualQty)) || Number(row.actualQty) < 1) return false;
    issued += Number(row.actualQty);
  }
  return issued + qty <= Math.min(output, packed);
}

// Used by both paper creation and warehouse execution under the existing fulfillment lock.
// f = locked_fulfillment, l = the linked order line. Never use a zero plan as a tolerance.
export function verifiedRollBatchSql(parameters) {
  return `(l.order_type=ANY(${parameters.textArray(orderTypeAliasesFor("external_print"))})
    AND l.qty_basis='incoming_rolls' AND l.original_qty=0 AND l.incoming_roll_count BETWEEN 1 AND 9999
    AND f.expected_qty=0 AND f.actual_qty>0
    AND (SELECT count(*) FROM price_snapshots WHERE order_line_id=l.id AND snapshot_type='actual_print_quantity')=1
    AND EXISTS (
      SELECT 1 FROM price_snapshots ps
      JOIN workshop_reports wr ON wr.id=ps.source_evidence_json->>'workshopReportId' AND wr.order_line_id=ps.order_line_id
      JOIN production_tasks pt ON pt.id=wr.production_task_id AND pt.order_line_id=wr.order_line_id
      CROSS JOIN LATERAL (
        SELECT CASE WHEN count(*) FILTER (WHERE prior.actual_qty IS NULL OR prior.actual_qty<=0)=0
          THEN f.actual_qty + coalesce(sum(prior.actual_qty),0) END AS needed
        FROM fulfillment_records prior WHERE prior.order_line_id=l.id AND prior.id<>f.id AND prior.physical_outbound_at IS NOT NULL
      ) counted
      WHERE ps.order_line_id=l.id AND ps.snapshot_type='actual_print_quantity'
        AND wr.process_type='丝印' AND wr.completed_at IS NOT NULL AND wr.evidence_json->>'reportKind' IS DISTINCT FROM 'daily_progress'
        AND pt.task_type='丝印' AND pt.task_status='已完成' AND wr.qualified_qty=ps.chargeable_qty
        AND counted.needed<=ps.chargeable_qty AND counted.needed<=(
          SELECT sum(pack.actual_packed_qty) FROM packing_tasks pack WHERE pack.order_line_id=l.id AND pack.status='已完成')
      FOR SHARE OF ps,wr,pt
    ))`;
}
