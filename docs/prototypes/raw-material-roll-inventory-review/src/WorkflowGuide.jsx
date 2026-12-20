import { useState } from "react";
import { RightOutlined } from "@ant-design/icons";
import { getSupplierReturnAccess } from "../../../../shared/rawMaterialSupplierReturnStock.js";
import { getVisiblePcNavGroups } from "./navigation.js";
import "./workspace-links.css";

const flows = [
  ["原料收货", ["material-receiving", "roll-inventory", "supplier-month-end"]],
  ["供应商退货", [["roll-inventory", "实物退厂"], ["material-receiving", "退货单核对"], "supplier-month-end"]],
  ["订单交付", ["order-entry", "order-pool", "outbound-delivery", "customer-statements"]],
  ["车间生产", ["production-tasks", "packing-labels", "print-devices"]],
];

export function WorkflowGuide({ permissionContext, onNavigate }) {
  const key = "erp.pc.workflowGuide." + (permissionContext?.user?.userId || "local");
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(key) === "open"; } catch { return false; }
  });
  const items = getVisiblePcNavGroups(permissionContext).flatMap(group => group.items);
  const labels = new Map(items.map(item => [item.id, item.label]));
  const access = getSupplierReturnAccess(permissionContext);
  const visible = flows.map(([group, steps]) => [group, steps.map(step => Array.isArray(step) ? step : [step, labels.get(step)])
    .filter(([id, label]) => labels.has(id) && (label !== "实物退厂" || access.canStage || access.canShip))]).filter(([, steps]) => steps.length);
  if (!visible.length) return null;
  return <section className="workflow-guide" aria-label="业务流程">
    <button type="button" aria-expanded={open} onClick={() => {
      setOpen(!open);
      try { localStorage.setItem(key, open ? "closed" : "open"); } catch { /* Optional preference. */ }
    }}><RightOutlined aria-hidden rotate={open ? 90 : 0} />业务流程</button>
    {open ? <div className="workflow-paths">{visible.map(([group, steps]) =>
      <div className="workflow-path" key={group}><strong>{group}</strong>{steps.map(([id, label], index) =>
        <span key={id}>{index ? <RightOutlined aria-hidden /> : null}<button type="button" data-return-trigger={group+id}
          onClick={() => onNavigate(id, { related: true, openReturn: label === "实物退厂", returnReceipts: label === "退货单核对" })}>{label}</button></span>)}</div>)}</div> : null}
  </section>;
}
