import { isIncomingRollsLine, isValidIncomingRollsLine } from "./externalPrintQuantity.js";

// A silk-screen worker's own claim also publishes a schedule. Neither a client-supplied
// machine nor yesterday's progress can substitute for the task's current assignment.
export function hasProductionAssignment(task, hasRecordedProgress = false) {
  const status = String(task?.taskStatus ?? task?.status ?? "");
  if (!String(task?.machineId ?? "").trim() || /待排产|待排定|未排定|已取消|已作废/.test(status)) return false;
  // Imported work may predate schedule IDs. Only a recorded, already-started
  // task can continue without one; a new daily report cannot create this proof.
  return Boolean(String(task?.publishedScheduleId ?? "").trim())
    || (hasRecordedProgress && ["跨日继续", "待完工确认", "丝印中", "制袋中"].includes(status));
}

export function isProductionPlanQuantityValid(line, plannedQty) {
  if (!Number.isSafeInteger(plannedQty)) return false;
  if (isIncomingRollsLine(line)) {
    return isValidIncomingRollsLine(line) && Number(line.originalQty ?? 0) === 0 && plannedQty === 0;
  }
  return plannedQty > 0 && Number(line?.originalQty ?? line?.qty ?? plannedQty) > 0;
}
