import { useMemo, useState } from "react";
import { buildReassignCandidates, CLOSED_LINE, CLOSED_TASK, idOf, lineIdOf, resolveReassignTask } from "./rawMaterialReassignCandidates.js";

export function RawMaterialReassignPanel({ roll, productionTasks, orderLines, disabled, onReassign }) {
  const candidates = useMemo(() => buildReassignCandidates({ roll, productionTasks, orderLines }), [roll, productionTasks, orderLines]);
  const [productionTaskId, setProductionTaskId] = useState("");
  const [reason, setReason] = useState("");
  const currentRow = (productionTasks ?? []).find(row => idOf(row.productionTask ?? row) === roll?.productionTaskId);
  const current = currentRow && resolveReassignTask(currentRow, new Map((orderLines ?? []).map(line => [lineIdOf(line), line])));
  const currentClosed = Boolean(current && (CLOSED_TASK.has(current.task.taskStatus ?? current.task.status) || CLOSED_LINE.has(current.line.lineStatus ?? current.line.status)));
  const validTaskId = candidates.some(item => item.productionTaskId === productionTaskId) ? productionTaskId : "";
  const ready = validTaskId && reason.trim() && !disabled;
  return <section aria-labelledby="raw-reassign-title" className="raw-stock-reassign">
    <h3 id="raw-reassign-title">转挂到别的订单</h3>
    <p className="raw-stock-reassign-hint">剩余 {roll?.weightKg} kg 转挂后，后续用料和成本计入新订单。已用部分仍算原单。</p>
    {currentClosed ? <p className="raw-stock-reassign-warning" role="status">原订单或任务已结束，请转挂后再确认消耗。</p> : null}
    {candidates.length === 0 ? <p role="status">没有同颜色、已排产且未结束的任务可以转挂。</p> : <>
      <label>实际要做的订单<select disabled={disabled} onChange={(event) => setProductionTaskId(event.target.value)} value={validTaskId}>
        <option value="">请选择</option>
        {candidates.map((item) => <option key={item.productionTaskId} value={item.productionTaskId}>{item.label}</option>)}
      </select></label>
      <label>转挂原因<textarea disabled={disabled} onChange={(event) => setReason(event.target.value)} placeholder="例如：客户减量，剩下的布做别的单 / 领错单" value={reason} /></label>
      <div className="action-row"><button className="primary-action" disabled={!ready} onClick={async () => {
        if (!ready) return;
        const saved = await onReassign({ productionTaskId: validTaskId, reason: reason.trim() });
        if (saved) { setProductionTaskId(""); setReason(""); }
      }} type="button">转挂到这个订单</button></div>
    </>}
  </section>;
}
