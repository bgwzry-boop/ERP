import { useEffect, useState } from "react";
import { MaterialSourceDrawer } from "./MaterialSourceDrawer.jsx";

function amount(weight, quantity) {
  if (Number.isFinite(weight) && weight > 0) return `${weight} kg`;
  return Number.isFinite(quantity) && quantity > 0 ? `${quantity} 件` : "用量未记录";
}

// A machine-side roll can be transferred to another job after partial use.
// Bind consumption to this receipt's issue record, never just the roll code.
function taskIssues(inbounds, taskId, orderLineId) {
  const rows = [];
  let incomplete = false;
  for (const inbound of inbounds) {
    if (!inbound.id || inbound.status === "已作废" || inbound.documentDirection === "supplier_return"
      || inbound.projectionScope === "stock_only") continue;
    const sameSource = record => (!record.inboundId || record.inboundId === inbound.id)
      && (!orderLineId || !record.productionTaskOrderLineId || record.productionTaskOrderLineId === orderLineId);
    const issues = new Map();
    const issueCounts = new Map();
    for (const { issueRecordId } of inbound.rawMaterialIssueRecords ?? []) {
      issueCounts.set(issueRecordId, (issueCounts.get(issueRecordId) || 0) + 1);
    }
    for (const issue of inbound.rawMaterialIssueRecords ?? []) {
      if (issue.productionTaskId !== taskId) continue;
      if (!sameSource(issue) || !issue.rollId || !issue.issueRecordId || issueCounts.get(issue.issueRecordId) !== 1) {
        incomplete = true;
        continue;
      }
      issues.set(issue.issueRecordId, { inbound, issue, usage: [] });
    }
    for (const entry of inbound.rawMaterialConsumptionRecords ?? []) {
      const row = issues.get(entry.issueRecordId);
      if (entry.productionTaskId && entry.productionTaskId !== taskId) continue;
      if (!row || entry.rollId !== row.issue.rollId || !sameSource(entry) || !entry.consumptionRecordId) {
        if (entry.productionTaskId === taskId || row) incomplete = true;
        continue;
      }
      row.usage.push(entry);
    }
    for (const row of issues.values()) rows.push(row);
  }
  return { rows, incomplete };
}

export function ProductionMaterials({ formal, selected }) {
  const taskId = selected?.sourceTask?.productionTaskId;
  if (!taskId || taskId !== selected.id) return null;
  const permissions = formal.permissionContext?.actionPermissions || [];
  const allowed = permissions.includes("production.read") && permissions.includes("raw_material.inbound.read");
  const orderLineId = selected.sourceTask.orderLineId;
  return <TaskMaterials key={JSON.stringify([taskId, orderLineId, formal.authState?.session?.accessToken, allowed])}
    taskId={taskId} orderLineId={orderLineId} allowed={allowed} formal={formal} />;
}

function TaskMaterials({ formal, taskId, orderLineId, allowed }) {
  const [open, setOpen] = useState(false);
  return <details className="material-source-lines business-detail-section" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>用料与消耗记录</summary>
    {open && (allowed ? <TaskIssues formal={formal} taskId={taskId} orderLineId={orderLineId} />
      : <p>无权查看任务用料明细。</p>)}
  </details>;
}

function TaskIssues({ formal, taskId, orderLineId }) {
  const [result, setResult] = useState(null);
  const [retry, setRetry] = useState(0);
  const [source, setSource] = useState(null);
  const { readCollection } = formal.actions;
  const refreshed = formal.meta.collections?.productionTasks?.lastSyncedAt;
  useEffect(() => {
    let current = true;
    setResult(null);
    Promise.resolve().then(() => readCollection("rawMaterialInbounds", undefined, { reusePending: true }))
      .then(response => {
        if (!current) return;
        if (response?.source !== "api" || response.blocked || !response.complete || !Array.isArray(response.items)) {
          setResult({ error: true });
          return;
        }
        setResult(taskIssues(response.items, taskId, orderLineId));
      })
      .catch(() => { if (current) setResult({ error: true }); });
    return () => { current = false; };
  }, [taskId, orderLineId, retry, readCollection, refreshed]);
  if (!result) return <p role="status">正在读取用料记录…</p>;
  if (result.error) return <p role="alert">未能完整读取用料记录。
    <button className="material-source-link" type="button" onClick={() => setRetry(count => count + 1)}>重新读取</button></p>;
  return <>
    {result.incomplete ? <p role="status">部分记录缺少唯一的任务或卷料关联，需核对原单。</p> : null}
    {!result.rows.length && !result.incomplete ? <p>未查到本任务的领料记录。</p> : null}
    {result.rows.map(({ inbound, issue, usage }) => <p key={JSON.stringify([inbound.id, issue.issueRecordId])}>
      <strong>{issue.rollId}</strong> · 领用 {amount(issue.issuedWeightKg, issue.issuedQuantity)}
      <br />{[issue.issueRecordId, issue.machineId, issue.consumptionStatus, issue.productionTaskMatchStatus === "需复核" ? "用料需复核" : ""].filter(Boolean).join(" · ")}
      {usage.length ? usage.map(entry => <span key={entry.consumptionRecordId}><br />
        消耗 {amount(entry.consumedWeightKg, entry.consumedQuantity)} · {entry.consumptionRecordId}
        {entry.confirmedAt ? ` · ${entry.confirmedAt.slice(0, 10)}` : ""}
      </span>) : <><br />未查到本次领料的消耗确认。</>}
      <br /><button type="button" className="material-source-link"
        onClick={() => setSource({ inboundId: inbound.id, rollId: issue.rollId, usage })}>查卷料原单</button>
    </p>)}
    {source ? <MaterialSourceDrawer source={source} onClose={() => setSource(null)}
      formal={{ ...formal, data: { ...formal.data, rawMaterialInbounds: formal.data.rawMaterialInbounds
        .filter(item => item.id === source.inboundId).map(item => ({ ...item, rawMaterialConsumptionRecords: source.usage })) } }} /> : null}
  </>;
}
