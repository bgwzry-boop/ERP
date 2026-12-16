import { isPublishedRawMaterialIssueTask, RAW_MATERIAL_ISSUE_CLOSED_LINE, RAW_MATERIAL_ISSUE_CLOSED_TASK } from "../../../../shared/rawMaterialProductionTask.js";
import { normalizeRawMaterialColorKey } from "../../../../src/features/raw-materials/rawMaterialInboundWorkflow.js";

// 负责人 2026-11-08：布照样整卷领；订单改了 / 领错单时，机边这卷剩下的料转挂到实际做的订单，
// 之后的消耗和成本算新订单。已经确认用掉的部分仍算原来那单。
export const CLOSED_TASK = new Set(RAW_MATERIAL_ISSUE_CLOSED_TASK);
export const CLOSED_LINE = new Set(RAW_MATERIAL_ISSUE_CLOSED_LINE);
export const idOf = (row) => row?.productionTaskId ?? row?.id ?? "";
export const lineIdOf = (row) => row?.orderLineId ?? row?.order_line_id ?? row?.lineId ?? row?.id ?? "";

// The task list API already carries the authorized order line. A direct visit to
// roll inventory must work before anyone has opened the order pool.
export function resolveReassignTask(row, lines) {
  const task = row.productionTask ?? row;
  const lineId = task.orderLineId ?? task.order_line_id ?? row.orderLineId;
  const line = row.orderLine ?? lines.get(lineId);
  if (!idOf(task) || !lineId || lineIdOf(line) !== lineId
    || (row.productionTaskId && row.productionTaskId !== idOf(task))
    || (row.orderLineId && row.orderLineId !== lineId)) return null;
  return { task, line };
}

export function buildReassignCandidates({ roll, productionTasks = [], orderLines = [] }) {
  const colorKey = normalizeRawMaterialColorKey(roll?.factoryColor || roll?.supplierColor);
  const lines = new Map(orderLines.map((line) => [lineIdOf(line), line]));
  return productionTasks
    .map(row => resolveReassignTask(row, lines))
    .filter(item => item && idOf(item.task) !== roll?.productionTaskId)
    .filter(({ task, line }) => isPublishedRawMaterialIssueTask(task, line)
      && (String(task.machineId ?? task.machine_id ?? "").trim() || /丝印|印刷/u.test(task.taskType ?? task.task_type ?? "")))
    .filter(({ line }) => !colorKey || normalizeRawMaterialColorKey(line.bagColor ?? line.color) === colorKey)
    .map(({ task, line }) => ({
      productionTaskId: idOf(task),
      label: [line.orderId || lineIdOf(line), line.customerName || line.customer || line.customerId, line.size, line.bagColor ?? line.color, `${line.qty ?? line.originalQty ?? ""}个`, task.taskType, task.taskStatus ?? task.status].filter(Boolean).join(" "),
    }));
}
