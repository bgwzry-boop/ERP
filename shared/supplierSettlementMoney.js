// Settlement is booked in whole cents, including the last installment.
export function supplierAmountCents(value) {
  if (value === undefined || value === null || value === "" || typeof value === "boolean") return null;
  const match = String(value).trim().match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/u);
  if (!match) return null;
  const cents = Number(match[2]) * 100 + Number((match[3] || "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? (match[1] ? -cents : cents) : null;
}

export function sumSupplierAmountCents(records, field) {
  let cents = 0;
  for (const item of records) {
    const amount = supplierAmountCents(item[field]);
    if (amount === null || amount < 0 || !Number.isSafeInteger(cents + amount)) return null;
    cents += amount;
  }
  return cents;
}

export function hasSupplierPaymentReference(referenceNo, voucherNo) {
  return [referenceNo, voucherNo].some((value) => typeof value === "string" && /[^\s\p{Cf}]/u.test(value));
}

// Do not describe an unallocated credit as settled or as money to pay.
export function supplierPayableHold(record = {}) {
  if (!record.supplierPayableId && !record.supplierPayableDraft) return "";
  const cents = supplierAmountCents(record.supplierPayableDraft?.payableAmount ?? record.payableAmount);
  if (cents === null) return "应付金额待核对";
  if (cents < 0) return "负数应付待核对";
  return cents === 0 ? "无需付款" : "";
}
