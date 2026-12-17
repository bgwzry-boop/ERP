const clean = value => String(value ?? "").trim();

// A transferred roll remains in its original log. Only the unused portion
// moves to the next task. Consumed rolls still count after leaving stock.
export function summarizeRawMaterialTaskPicks(records) {
  const totals = new Map();
  const rolls = new Map();
  for (const record of records) {
    const id = clean(record.productionTaskId);
    const grams = Math.round(Number(record.issuedWeightKg) * 1000)
      - Math.round(Number(record.reassignedWeightKg || 0) * 1000);
    if (!id || !Number.isSafeInteger(grams) || grams <= 0) continue;
    if (!rolls.has(id)) rolls.set(id, new Set());
    const ids = rolls.get(id);
    ids.add(clean(record.rollId) || record);
    const previous = totals.get(id)?.weightKg ?? 0;
    totals.set(id, { rollCount: ids.size, weightKg: (Math.round(previous * 1000) + grams) / 1000 });
  }
  return totals;
}

export const RAW_MATERIAL_ISSUE_CLOSED_TASK = ["已取消", "已作废", "已完成", "已关闭", "cancelled", "canceled", "voided", "completed", "closed"];
export const RAW_MATERIAL_ISSUE_CLOSED_LINE = [...RAW_MATERIAL_ISSUE_CLOSED_TASK, "已交付", "已入库", "已出库"];

export function isPublishedRawMaterialIssueTask(task = {}, line = {}) {
  const scheduleId = clean(task.publishedScheduleId ?? task.published_schedule_id);
  const taskStatus = clean(task.taskStatus ?? task.task_status ?? task.status);
  const lineStatus = clean(line.lineStatus ?? line.line_status ?? line.status);
  return Boolean(scheduleId && taskStatus && !RAW_MATERIAL_ISSUE_CLOSED_TASK.includes(taskStatus)
    && !RAW_MATERIAL_ISSUE_CLOSED_LINE.includes(lineStatus));
}
