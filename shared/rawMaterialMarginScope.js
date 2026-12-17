export const materialMarginScope = "材料毛利 / 未含任务人工分摊";

export function missingMarginRevenue(snapshot) {
  return (snapshot.lineItems ?? []).some(line => !(Number(line.salesAmount) > 0) || line.marginStatus === "需补订单收入")
    || (snapshot.warnings ?? []).some(text => String(text).includes("缺少订单销售金额"));
}

// A successor points back to the unreviewed snapshot it corrected. Never
// change the old snapshot, or reopen a calibration already in a report.
function replacedBy(inbounds) {
  return new Set(inbounds.filter(item => item.status !== "已作废")
    .flatMap(item => (item.rawMaterialOrderMarginSnapshots ?? []).flatMap(row => row.supersedesMarginSnapshotIds ?? [])));
}

export function rawMaterialMarginScope(inbound = {}, inbounds = []) {
  return scopeFor(inbound, replacedBy([inbound, ...inbounds.filter(row => row.id !== inbound.id)]));
}

function scopeFor(inbound, replaced) {
  const snapshots = inbound.rawMaterialOrderMarginSnapshots ?? [];
  const reports = inbound.rawMaterialOrderMarginReports ?? [];
  const reported = new Set(reports.flatMap(report => report.marginSnapshotIds ?? []));
  const pending = snapshots.filter(row => !reported.has(row.marginSnapshotId) && !replaced.has(row.marginSnapshotId)
    && !row.marginReportId && row.marginEffect !== "reviewed_margin_report_snapshot" && row.reviewStatus !== "已财务复核/报表可用");
  const missing = pending.filter(missingMarginRevenue);
  const locked = new Set([...reports, ...snapshots.filter(row => !missing.includes(row))]
    .flatMap(row => row.lossCalibrationIds ?? []));
  const retry = new Set(missing.flatMap(row => row.lossCalibrationIds ?? []));
  const calibrations = (inbound.rawMaterialCostLossCalibrations ?? []).filter(row =>
    !locked.has(row.lossCalibrationId) && !row.marginReportId && (retry.has(row.lossCalibrationId)
      || (row.marginEffect !== "margin_snapshot_pending_review" && row.marginEffect !== "reviewed_margin_report_snapshot")));
  const eligible = new Set(calibrations.map(row => row.lossCalibrationId));
  // A legacy gap must still have all of its original source records.
  if (missing.some(row => !row.lossCalibrationIds?.length || !row.lossCalibrationIds.every(id => eligible.has(id)))) {
    return { pending, missing, calibrations: [] };
  }
  return { pending, missing, calibrations };
}

function orderLineIds(record) {
  return [...(record.orderLineIds ?? []), ...(record.lineItems ?? []).map(line => line.orderLineId)];
}

const unique = rows => [...new Set(rows.filter(Boolean))];
const draftsOf = item => item.rawMaterialCostAllocationDrafts ?? [];
const calibrationsOf = item => item.rawMaterialCostLossCalibrations ?? [];
const reportsOf = item => item.rawMaterialOrderMarginReports ?? [];
const snapshotsOf = item => item.rawMaterialOrderMarginSnapshots ?? [];
const blocked = message => ({ message, calibrations: [], sources: [] });

// An order line has one sales amount. Trace all connected cost groups even
// when a calibration includes multiple order lines, or a line spans receipts.
export function planMaterialMargin(inbound, inbounds = [], orderLines = []) {
  const peers = inbounds.filter(row => row.id !== inbound.id && row.status !== "已作废");
  const all = [inbound, ...peers];
  const replaced = replacedBy(all);
  const scopes = new Map(all.map(item => [item.id, scopeFor(item, replaced)]));
  const scope = scopes.get(inbound.id);
  const owners = peers.flatMap(peer => [...reportsOf(peer), ...scopes.get(peer.id).pending]
    .map(row => ({ id: peer.id, row })));
  const consumedBy = owners.filter(({ row }) => row.materialSources?.some(source => source.inboundId === inbound.id));
  const claimed = new Set(consumedBy.flatMap(({ row }) => row.lossCalibrationIds ?? []));
  const start = [...scope.calibrations, ...scope.pending].filter(row =>
    row.lossCalibrationId ? !claimed.has(row.lossCalibrationId) : !row.lossCalibrationIds?.every(id => claimed.has(id)));
  if (!start.length && consumedBy.length) return blocked("本单材料成本已纳入入库单 " + consumedBy[0].id + "，请在该单查看合并毛利。");
  const ids = new Set(start.flatMap(orderLineIds).filter(Boolean));
  const hits = row => orderLineIds(row).some(id => ids.has(id));
  const groups = all.flatMap(item => calibrationsOf(item).map(row => {
    const costs = new Set(row.costAllocationDraftIds ?? []);
    return { ...row, orderLineIds: unique([...orderLineIds(row), ...draftsOf(item).filter(draft => costs.has(draft.costAllocationDraftId)).map(draft => draft.orderLineId)]) };
  }));
  const pending = all.flatMap(item => scopes.get(item.id).pending);
  let size;
  do {
    size = ids.size;
    for (const row of [...groups, ...pending]) if (hits(row)) for (const id of orderLineIds(row)) if (id) ids.add(id);
  } while (ids.size !== size);

  for (const item of all) {
    if (reportsOf(item).some(hits) || snapshotsOf(item).some(row => hits(row) && (row.marginReportId
      || row.marginEffect === "reviewed_margin_report_snapshot" || row.reviewStatus === "已财务复核/报表可用"))) {
      return blocked("订单明细已有复核报表，请在入库单 " + item.id + " 核对原报表及新增成本，不能再次计入收入。");
    }
  }
  const active = pending.filter(hits);
  const owner = active.find(row => row.materialSources?.length > 1)?.inboundId
    || unique(active.map(row => row.inboundId)).sort()[0];
  if (owner && owner !== inbound.id) return blocked("已有待复核快照，请在入库单 " + owner + " 合并核对。");

  const sources = [], calibrations = [], drafts = [], confirmations = [];
  for (const item of all) {
    const local = draftsOf(item).filter(row => ids.has(row.orderLineId));
    const issues = (item.rawMaterialIssueRecords ?? []).filter(row => ids.has(row.productionTaskOrderLineId));
    const issueIds = new Set(issues.map(row => row.issueRecordId));
    const costs = new Set(local.map(row => row.costAllocationDraftId));
    const selected = calibrationsOf(item).filter(row => hits(row) || row.costAllocationDraftIds?.some(id => costs.has(id)));
    const covered = new Set(selected.flatMap(row => row.costAllocationDraftIds ?? []));
    if (selected.some(row => (row.inboundId && row.inboundId !== item.id) || row.costAllocationDraftIds?.some(id => !costs.has(id)))
      || local.some(row => row.inboundId && row.inboundId !== item.id)) {
      return blocked("入库单 " + item.id + " 的损耗校准与原成本单据不一致，请核对来源。");
    }
    const missingCost = (item.rawMaterialConsumptionRecords ?? []).some(row => issueIds.has(row.issueRecordId)
      && !local.some(draft => draft.consumptionRecordId === row.consumptionRecordId));
    // A roll may have a measured consumption and a remainder for another job.
    // Require coverage of the measured consumption, never cost the remainder.
    const unconsumed = issues.some(row => row.consumptionStatus !== "已转挂"
      && !local.some(draft => draft.issueRecordId === row.issueRecordId));
    if (missingCost || unconsumed || local.some(row => !covered.has(row.costAllocationDraftId))) {
      return blocked("请先完成入库单 " + item.id + " 对应的消耗、成本核对和损耗校准，再合并生成材料毛利。");
    }
    if (!selected.length) continue;
    if (selected.some(row => row.marginReportId || row.marginEffect === "reviewed_margin_report_snapshot")) {
      return blocked("入库单 " + item.id + " 的原料成本已有报表，请核对原记录。");
    }
    sources.push({ inboundId: item.id, revision: Number(item.revision) || 1,
      deliveryNoteNo: item.deliveryNoteNo || "", lossCalibrationIds: selected.map(row => row.lossCalibrationId),
      costAllocationDraftIds: [...costs], materialCostAmount: selected.reduce((sum, row) => sum + Math.round(row.confirmedCostAmount * 100), 0) / 100 });
    calibrations.push(...selected);
    drafts.push(...local);
    confirmations.push(...(item.rawMaterialCostAllocationConfirmations ?? []));
  }
  const covered = new Set(calibrations.map(row => row.lossCalibrationId));
  const consumed = drafts.map(row => row.consumptionRecordId).filter(Boolean);
  if (covered.size !== calibrations.length || new Set(consumed).size !== consumed.length) {
    return blocked("损耗校准或原料消耗重复，请先核对原单。");
  }
  if (active.some(row => !row.lossCalibrationIds?.length || !row.lossCalibrationIds.every(id => covered.has(id)))) {
    return blocked("原始损耗校准记录不完整，不能替换历史快照。请核对材料成本来源。");
  }
  const prior = new Set(scope.pending.flatMap(row => row.lossCalibrationIds ?? []));
  const priorSources = scope.pending.flatMap(row => row.materialSources ?? []);
  const priceChanged = scope.pending.some(row => row.lineItems?.some(line => {
    const order = orderLines.find(order => (order.orderLineId ?? order.order_line_id ?? order.id) === line.orderLineId);
    return order && (Number(order.amount ?? order.finalAmount ?? order.totalAmount ?? order.priceSnapshot?.finalAmount ?? order.priceSnapshot?.amount) !== Number(line.salesAmount)
      || Number(order.qty ?? order.quantity ?? order.originalQty ?? 0) !== Number(line.quantity ?? 0)
      || String(order.customerId ?? order.customer_id ?? "") !== String(line.customerId ?? ""));
  }));
  const changed = scope.missing.length || priceChanged || calibrations.some(row => !prior.has(row.lossCalibrationId))
    || sources.some(source => source.inboundId !== inbound.id && !priorSources.some(old =>
      old.inboundId === source.inboundId && old.revision === source.revision));
  return { sources, calibrations: changed ? calibrations : [], drafts, confirmations,
    supersedes: active.map(row => row.marginSnapshotId), message: "" };
}
