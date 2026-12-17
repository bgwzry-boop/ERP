import { isDeepStrictEqual } from "node:util";

// Punch IDs are immutable. A day can be re-reviewed even with unchanged minutes,
// so compare the review count as well as the confirmed minutes and status.
export function payrollAttendanceBasis(workspace, month, employees) {
  const byEmployee = new Map(employees.map(id => [id, { punches: [], reviews: {} }]));
  for (const row of workspace.attendancePunches ?? []) {
    if (row.localWorkDate?.startsWith(month)) byEmployee.get(row.employeeId)?.punches.push(row.id);
  }
  for (const row of workspace.attendanceDayReviews ?? []) {
    const entry = byEmployee.get(row.employeeId);
    if (entry && row.workDate?.startsWith(month)) {
      entry.reviews[row.id] = [row.status, row.adjustedWorkMinutes ?? null, row.priorReviews?.length ?? 0];
    }
  }
  for (const entry of byEmployee.values()) entry.punches.sort();
  return byEmployee;
}

export function payrollAttendanceChanged(workspace, run) {
  if (!run || run.status === "paid") return false;
  const lines = (workspace.payrollLines ?? []).filter(line => line.payrollRunId === run.id);
  const current = payrollAttendanceBasis(workspace, run.payrollMonth, lines.map(line => line.employeeId));
  const legacy = new Set();
  for (const line of lines) {
    const saved = line.calculation?.attendanceBasis;
    if (!saved) legacy.add(line.employeeId);
    else if (!isDeepStrictEqual(saved, current.get(line.employeeId))) return true;
  }
  // Older runs predate the snapshot. Preserve them unchanged and reject later evidence.
  if (!legacy.size) return false;
  const generated = Date.parse(run.generatedAt);
  return (workspace.attendancePunches ?? []).some(row => legacy.has(row.employeeId)
    && row.localWorkDate?.startsWith(run.payrollMonth) && Date.parse(row.createdAt) > generated)
    || (workspace.attendanceDayReviews ?? []).some(row => legacy.has(row.employeeId)
      && row.workDate?.startsWith(run.payrollMonth) && (Date.parse(row.updatedAt || row.reviewedAt) > generated
        || row.adjustedWorkMinutes < 0 || row.adjustedWorkMinutes > 1440));
}
