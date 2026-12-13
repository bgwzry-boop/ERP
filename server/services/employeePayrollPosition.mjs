// Mirror the employee update trigger for the working copy and the local store.
// Intervals are inclusive on the left and exclusive on the right.
export function previousPayrollPositions(previous, nextKey, effectiveFrom) {
  const history = previous.payrollPositionHistory ?? [];
  if (previous.payrollPositionKey === nextKey) {
    if (history.length && (effectiveFrom || "") !== (previous.wageEffectiveFrom || "")) {
      const error = new Error("该生效日已关联历史工资岗位，不能直接清空或修改。请保留原日期。");
      error.code = "MASTER_DATA_EMPLOYEE_POSITION_DATE_LOCKED";
      error.statusCode = 409;
      throw error;
    }
    return history;
  }
  if (!previous.payrollPositionKey && !history.length) return history;
  const start = previous.wageEffectiveFrom || previous.hireDate || "";
  if (!effectiveFrom || effectiveFrom < start) {
    const error = new Error("变更工资岗位时须填写生效日期，不能早于上一岗位的生效日。");
    error.code = "MASTER_DATA_EMPLOYEE_POSITION_DATE_REQUIRED";
    error.statusCode = 400;
    throw error;
  }
  if (!previous.payrollPositionKey) return history;
  return [...history, { payrollPositionKey: previous.payrollPositionKey, effectiveFrom: start, effectiveUntil: effectiveFrom }];
}

export function payrollPositionOn(employee, workDate) {
  if (!employee.wageEffectiveFrom || employee.wageEffectiveFrom <= workDate) return employee.payrollPositionKey;
  return (employee.payrollPositionHistory ?? []).findLast((entry) =>
    (!entry.effectiveFrom || entry.effectiveFrom <= workDate) && workDate < entry.effectiveUntil,
  )?.payrollPositionKey ?? "";
}
