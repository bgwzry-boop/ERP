import { useEffect } from "react";
import { getVisiblePcNavGroups } from "./navigation.js";
import { ORDER_RELATIONS, batchPackageItems, orderRelations } from "./orderRelations.js";
import "./order-relations.css";

function recordFacts(key, row) {
  if (key === "productionTasks") {
    const report = row.latestReport;
    const verified = report?.reportId && report.productionTaskId === row.productionTaskId
      && (!report.orderLineId || report.orderLineId === row.orderLineId);
    return {
      id: row.productionTaskId,
      status: row.productionTask?.status,
      note: verified ? `最近报工 ${report.reportId} · 合格 ${report.qualifiedQty} 个` : "未查到本任务的报工记录",
    };
  }
  if (key === "packingTasks") {
    const packing = row.packingTask;
    return {
      id: row.packingTaskId,
      status: packing?.status,
      note: packing?.actualPackedQty > 0 ? `已打包 ${packing.actualPackedQty} 个` : "打包实数未登记",
    };
  }
  if (key === "fulfillments") {
    const note = row.physicalOutboundAt ? "已实物出库" : "未记录实物出库";
    return { id: row.fulfillmentId || row.id, status: row.status, note };
  }
  return { id: row.statementId, status: row.status };
}

export function OrderRelatedRecords({ formal, line, onNavigate }) {
  const visible = new Set(getVisiblePcNavGroups(formal.permissionContext || {}).flatMap(group => group.items.map(item => item.id)));
  const allowed = ORDER_RELATIONS.filter(group => visible.has(group.navId)).map(group => group.key).join(",");
  const { readCollection } = formal.actions;
  const { collections = {} } = formal.meta || {};
  const lastSync = collections.orderLines?.lastSyncedAt;
  const token = formal.authState?.session?.accessToken;
  useEffect(() => {
    if (!allowed || !token) return;
    for (const key of allowed.split(",")) void readCollection(key, undefined, { reusePending: true });
  }, [readCollection, allowed, token, lastSync]);

  const complete = {};
  for (const key of allowed.split(",")) {
    const state = collections[key];
    if (state?.hasLoaded && !state.stale && !state.error) complete[key] = formal.data[key];
  }
  const related = orderRelations(line, complete);
  return <div className="order-related">
    {ORDER_RELATIONS.map(({ key, navId, label }) => {
      const state = collections[key];
      const rows = related[key];
      return <section key={key} aria-label={label}>
        <h3>{label}{visible.has(navId) && state?.loading && state.hasLoaded ? " · 刷新中" : ""}</h3>
        {!visible.has(navId) ? <p>没有查看权限</p>
          : state?.error || state?.stale ? <p role="alert">读取失败。<button type="button" onClick={() => void readCollection(key)}>重新读取</button></p>
          : !complete[key] ? <p role="status">正在读取…</p>
          : !rows.length ? <p>未查到关联记录</p>
          : rows.map(row => {
            const { id, status, note } = recordFacts(key, row);
            const packages = key === "fulfillments" && visible.has("packing-labels") ? batchPackageItems(row) : [];
            return <div className="order-related-row" key={id}>
              <button type="button" className="order-source" data-return-trigger={`${navId}:${id}`} onClick={() => onNavigate(navId, {
                  recordId: id,
                  ...(key === "fulfillments" ? { orderLineId: line.id } : {}),
                  ...(key === "statements" ? { customerId: line.customerId } : {}),
                })}>
                <span>{id}</span><strong>{status || "状态未记录"}</strong>
              </button>
              {note && <p>{note}</p>}
              {key === "fulfillments" && visible.has("packing-labels") && (packages.length
                ? <details><summary>本批实包 · {packages.length} 包</summary>{packages.map(pkg => <p key={pkg.id}>{pkg.id} · 本行 {pkg.qty === null ? "数量待确认" : `${pkg.qty} 个`}</p>)}</details>
                : <p>未查到本批实包明细</p>)}
            </div>;
          })}
      </section>;
    })}
  </div>;
}
