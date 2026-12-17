// Read the amounts frozen on this payroll line. A later policy must not
// recalculate a historical payslip, and a recorded payable of zero is valid.
export function payrollDisbursement(line, run) {
  const withholding = line.calculation?.withholding;
  const payableNow = withholding ? withholding.payableNow : line.netWage;
  const status = run?.status;
  const paymentStatus = payableNow == null ? "金额待核对"
    : status === "draft" ? "草稿，未发放"
    : Number(payableNow) === 0 ? "本次无需发放"
    : status === "paid" ? "已发放"
    : status === "locked" ? "已锁定，待发放"
    : status === "reviewed" ? "已复核，待发放" : "发放状态待核对";
  return {
    insuranceDepositWithheld: withholding?.insuranceDepositWithheld ?? 0,
    heldWage: withholding?.heldWage ?? 0,
    payableNow,
    paymentStatus,
  };
}
