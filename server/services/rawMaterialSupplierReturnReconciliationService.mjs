import { normalizeRawMaterialSourceRowIndex } from "../../shared/rawMaterialOcrSourcePosition.js";
import { supplierDayInPeriod, supplierStatementDay, supplierStatementPeriod } from "../../shared/supplierStatementPeriod.js";

import { suppliersAreEquivalent, normalizeSupplierName } from "../../shared/supplierStatementVerification.js";
export { suppliersAreEquivalent, normalizedSupplierAliases } from "../../shared/supplierStatementVerification.js";

export function mergeReviewedSupplierReturnsIntoStatement(statementResult = {}, rawMaterialInbounds = [], options = {}) {
  const rows = (Array.isArray(statementResult.rows) ? statementResult.rows : []).map(normalizeStatementReturnDirection);
  const adjustments = (Array.isArray(statementResult.adjustments) ? statementResult.adjustments : []).map((item) => ({ ...item }));
  const issues = (Array.isArray(statementResult.issues) ? statementResult.issues : []).map((item) => ({ ...item }));
  const supplierName = cleanText(options.supplierName || statementResult.supplierName);
  const statementMonths = inferStatementMonths(statementResult, options.fileName);
  const period = supplierStatementPeriod(options.periodStart ?? statementResult.periodStart, options.periodEnd ?? statementResult.periodEnd);
  const usedRowIds = new Set();
  const usedAdjustmentIds = new Set();
  const linkedSupplierReturnIds = [];
  const addedSupplierReturnIds = [];
  let supplierReturnPeriodRequired = false;

  const reviewedReturns = (Array.isArray(rawMaterialInbounds) ? rawMaterialInbounds : [])
    .filter(isReviewedSupplierReturn)
    .filter((item) => suppliersAreEquivalent(supplierName, item.supplierName))
    .sort((left, right) => returnDate(left).localeCompare(returnDate(right)) || cleanText(left.id).localeCompare(cleanText(right.id)));

  for (const supplierReturn of reviewedReturns) {
    // A same-weight/same-price return from another month cannot consume this
    // period's Excel row before the actual current-period return is matched.
    if (period ? !supplierDayInPeriod(returnDate(supplierReturn), period)
      : statementMonths.size && !returnBelongsToStatementMonth(supplierReturn, statementMonths)) continue;
    const evidence = buildSupplierReturnEvidence(supplierReturn);
    const matchingRow = findMatchingReturnRow(rows, supplierReturn, usedRowIds);
    if (matchingRow) {
      Object.assign(matchingRow, buildReturnTraceFields(supplierReturn, evidence, "matched_statement_row"));
      usedRowIds.add(cleanText(matchingRow.id));
      linkedSupplierReturnIds.push(cleanText(supplierReturn.id));
      continue;
    }

    const matchingAdjustment = findMatchingReturnAdjustment(adjustments, supplierReturn, usedAdjustmentIds);
    if (matchingAdjustment) {
      normalizeReturnAdjustmentSign(matchingAdjustment);
      Object.assign(matchingAdjustment, buildReturnTraceFields(supplierReturn, evidence, "matched_statement_adjustment"));
      usedAdjustmentIds.add(cleanText(matchingAdjustment.id));
      linkedSupplierReturnIds.push(cleanText(supplierReturn.id));
      continue;
    }

    if (!period) {
      supplierReturnPeriodRequired = true;
      continue;
    }
    adjustments.push(buildErpReturnAdjustment(supplierReturn, evidence));
    addedSupplierReturnIds.push(cleanText(supplierReturn.id));
    if (!hasReturnAmount(supplierReturn)) {
      issues.push({
        id: `issue-return-amount-${cleanText(supplierReturn.id)}`,
        severity: "warning",
        severityLabel: "需确认",
        message: `退货单 ${cleanText(supplierReturn.deliveryNoteNo) || cleanText(supplierReturn.id)} 已关联原单，但退货金额为 0；财务必须补齐实际抵扣金额后再确认对账。`,
        row: cleanText(supplierReturn.deliveryNoteNo) || cleanText(supplierReturn.id),
      });
    }
  }

  for (const item of adjustments) {
    if (item.adjustmentType !== "return_adjustment") continue;
    if (!item.sourceReturnInboundId) {
      item.calculationStatus = "return_unconfirmed";
      item.requiresManualReview = true;
    } else if (item.calculationStatus === "return_unconfirmed") {
      item.calculationStatus = "matched";
      item.requiresManualReview = false;
    }
  }
  const summary = rebuildStatementSummary(statementResult.summary, rows, adjustments, {
    linkedSupplierReturnCount: linkedSupplierReturnIds.length,
    erpReturnAdjustmentCount: addedSupplierReturnIds.length,
  });
  return {
    ...statementResult,
    supplierName: supplierName || cleanText(statementResult.supplierName),
    rows,
    adjustments,
    issues,
    summary,
    linkedSupplierReturnIds: Array.from(new Set(linkedSupplierReturnIds)),
    addedSupplierReturnIds: Array.from(new Set(addedSupplierReturnIds)),
    supplierReturnPeriodRequired,
  };
}

export function hasUnaccountedSupplierReturn(review, inbounds, returnIds) {
  const period = supplierStatementPeriod(review.periodStart, review.periodEnd);
  const months = period ? null : inferStatementMonths(review);
  const included = new Set(returnIds);
  return inbounds.some(item => isReviewedSupplierReturn(item) && !included.has(cleanText(item.id))
    && suppliersAreEquivalent(review.supplierName, item.supplierName)
    && (period ? supplierDayInPeriod(returnDate(item), period)
      : !months.size || returnBelongsToStatementMonth(item, months)));
}

function isReviewedSupplierReturn(item = {}) {
  return cleanText(item.documentDirection) === "supplier_return"
    && cleanText(item.status) === "退货单已复核"
    && Boolean(cleanText(item.id));
}

function normalizeStatementReturnDirection(row = {}) {
  const next = { ...row };
  if (cleanText(next.lineType) !== "return") return next;
  for (const key of ["quantity", "rollWeightKg", "totalWeightKg", "amount", "originalRowAmount", "originalRowWeightKg"]) {
    const value = nullableNumber(next[key]);
    if (Number.isFinite(value) && value !== 0) next[key] = -Math.abs(value);
  }
  return next;
}

function normalizeReturnAdjustmentSign(adjustment = {}) {
  for (const key of ["amount", "supplierReportedAmount", "calculatedAmount"]) {
    const value = nullableNumber(adjustment[key]);
    if (Number.isFinite(value) && value !== 0) adjustment[key] = -Math.abs(value);
  }
  adjustment.adjustmentType = "return_adjustment";
  adjustment.typeLabel = cleanText(adjustment.typeLabel) || "退货调整";
  adjustment.isCurrentPeriod = true;
}

function findMatchingReturnRow(rows, supplierReturn, usedRowIds) {
  const candidates = rows
    .filter((row) => cleanText(row.lineType) === "return" && !usedRowIds.has(cleanText(row.id)))
    .map((row) => ({ row, score: scoreReturnMatch(row, supplierReturn) }))
    .filter((candidate) => candidate.score >= 80)
    .sort((left, right) => right.score - left.score);
  return candidates[0]?.row ?? null;
}

function findMatchingReturnAdjustment(adjustments, supplierReturn, usedAdjustmentIds) {
  const candidates = adjustments
    .filter((item) => cleanText(item.adjustmentType) === "return_adjustment" && !usedAdjustmentIds.has(cleanText(item.id)))
    .map((adjustment) => ({ adjustment, score: scoreReturnMatch(adjustment, supplierReturn) }))
    .filter((candidate) => candidate.score >= 70)
    .sort((left, right) => right.score - left.score);
  return candidates[0]?.adjustment ?? null;
}

function scoreReturnMatch(candidate = {}, supplierReturn = {}) {
  let score = 0;
  const inboundId = cleanText(supplierReturn.id);
  const documentNo = cleanText(supplierReturn.deliveryNoteNo);
  const existingSourceId = cleanText(candidate.sourceReturnInboundId);
  if (existingSourceId && existingSourceId !== inboundId) return -Infinity;
  const candidateSupplier = cleanText(candidate.supplierName);
  if (candidateSupplier && !suppliersAreEquivalent(candidateSupplier, supplierReturn.supplierName)) return -Infinity;
  const exactSource = Boolean(inboundId && [cleanText(candidate.matchedInboundId), existingSourceId].includes(inboundId));
  const exactDocument = documentNo && cleanText(candidate.documentNo || candidate.sourceDocumentNo) === documentNo;
  if (documentNo && cleanText(candidate.documentNo || candidate.sourceDocumentNo) && !exactDocument) return -Infinity;
  const candidateDate = supplierStatementDay(candidate.documentDate || candidate.sourceDocumentDate);
  const supplierReturnDate = supplierStatementDay(returnDate(supplierReturn));
  // Explicit identity remains authoritative. Fuzzy amounts/weights cannot
  // override two known, contradictory document dates.
  if (!exactSource && !exactDocument && candidateDate && supplierReturnDate && candidateDate !== supplierReturnDate) return -Infinity;
  if (exactSource) score += 120;
  if (documentNo && cleanText(candidate.documentNo || candidate.sourceDocumentNo) === documentNo) score += 110;
  if (documentNo && cleanText(candidate.label).includes(documentNo)) score += 100;

  const candidateAmount = nullableNumber(candidate.amount ?? candidate.supplierReportedAmount);
  const returnAmount = effectiveReturnAmount(supplierReturn);
  if (Number.isFinite(candidateAmount) && Number.isFinite(returnAmount) && Math.abs(Math.abs(candidateAmount) - Math.abs(returnAmount)) <= 0.01) {
    score += 55;
  }
  const candidateWeight = nullableNumber(candidate.totalWeightKg ?? candidate.rollWeightKg);
  const returnWeight = nullableNumber(supplierReturn.totalWeightKg);
  if (candidateWeight && returnWeight && Math.abs(Math.abs(candidateWeight) - Math.abs(returnWeight)) > 0.1) return -Infinity;
  if (Number.isFinite(candidateWeight) && Number.isFinite(returnWeight) && Math.abs(Math.abs(candidateWeight) - Math.abs(returnWeight)) <= 0.1) {
    score += 25;
  }
  if (candidateDate && supplierReturnDate && candidateDate === supplierReturnDate) score += 20;
  if (suppliersAreEquivalent(candidate.supplierName, supplierReturn.supplierName)) score += 20;
  if (textIntersects(candidate.spec || candidate.productName, [supplierReturn.spec, supplierReturn.productName, supplierReturn.materialType])) score += 10;
  if (textIntersects(candidate.color, [supplierReturn.supplierColor, supplierReturn.factoryColor])) score += 10;
  return score;
}

function buildErpReturnAdjustment(supplierReturn, evidence) {
  const amount = signedReturnAmount(effectiveReturnAmount(supplierReturn));
  return {
    id: `erp-return-${cleanText(supplierReturn.id)}`,
    label: `${cleanText(supplierReturn.deliveryNoteNo) || cleanText(supplierReturn.id)} 供应商退货`,
    adjustmentType: "return_adjustment",
    typeLabel: "退货调整",
    isCurrentPeriod: true,
    amount,
    supplierReportedAmount: signedReturnAmount(supplierReturn.ocrDeclaredAmount || supplierReturn.amount),
    calculatedAmount: signedReturnAmount(supplierReturn.ocrCalculatedLineAmount || supplierReturn.amount),
    calculationStatus: hasReturnAmount(supplierReturn) ? "reviewed_erp_return" : "missing_amount",
    calculationBasis: null,
    configuredRule: null,
    requiresManualReview: true,
    note: supplierReturn.documentPriceReferenceOnly === true && !hasReturnAmount(supplierReturn)
      ? "ERP 已复核退货原单只保留票面价格证据；实际退货抵扣金额待厂家月结或财务确认，不生成入库标签、不增加库存。"
      : "ERP 已复核退货单形成的本期负数对账调整；不生成入库标签、不增加库存。厂家月结若包含同一退货，只匹配此记录，不重复扣减。",
    ...buildReturnTraceFields(supplierReturn, evidence, "erp_return_adjustment"),
  };
}

function buildReturnTraceFields(supplierReturn, sourceEvidence, returnMatchStatus) {
  return {
    sourceReturnInboundId: cleanText(supplierReturn.id),
    sourceAttachmentId: cleanText(supplierReturn.sourceAttachmentId),
    sourceFileName: cleanText(supplierReturn.sourceFileName),
    sourceMimeType: cleanText(supplierReturn.sourceMimeType),
    sourceDocumentNo: cleanText(supplierReturn.deliveryNoteNo),
    sourceDocumentDate: returnDate(supplierReturn),
    sourceDocumentDirection: "supplier_return",
    returnDedupeKey: buildReturnDedupeKey(supplierReturn),
    returnMatchStatus,
    sourceEvidence,
  };
}

function buildSupplierReturnEvidence(supplierReturn = {}) {
  return {
    inboundId: cleanText(supplierReturn.id),
    attachmentId: cleanText(supplierReturn.sourceAttachmentId),
    fileName: cleanText(supplierReturn.sourceFileName),
    mimeType: cleanText(supplierReturn.sourceMimeType),
    documentNo: cleanText(supplierReturn.deliveryNoteNo),
    documentDate: returnDate(supplierReturn),
    documentDirection: "supplier_return",
    documentTypeLabel: cleanText(supplierReturn.documentTypeLabel) || "退货单",
    supplierName: cleanText(supplierReturn.supplierName),
    status: cleanText(supplierReturn.status),
    reviewedAt: cleanText(supplierReturn.reviewedAt),
    reviewedBy: cleanText(supplierReturn.reviewedBy),
    ocrRawText: cleanText(supplierReturn.ocrRawText),
    lineEvidence: (Array.isArray(supplierReturn.ocrLines) ? supplierReturn.ocrLines : []).map((line) => ({
      lineId: cleanText(line.lineId),
      sourceRowIndex: normalizeRawMaterialSourceRowIndex(line.sourceRowIndex),
      sourceText: cleanText(line.sourceText),
      sourceBounds: line.sourceBounds && typeof line.sourceBounds === "object" ? { ...line.sourceBounds } : null,
      recognizedValues: line.recognizedValues && typeof line.recognizedValues === "object" ? { ...line.recognizedValues } : {},
      reviewedValues: line.values && typeof line.values === "object" ? { ...line.values } : {},
      reviewStatus: cleanText(line.reviewStatus),
      reviewedAt: cleanText(line.reviewedAt),
    })),
  };
}

function rebuildStatementSummary(summary = {}, rows = [], adjustments = [], counts = {}) {
  const returnRows = rows.filter((row) => cleanText(row.lineType) === "return");
  const totalWeightKg = round2(rows.reduce((sum, row) => sum + (nullableNumber(row.totalWeightKg) || 0), 0));
  const totalAmount = round2(rows.reduce((sum, row) => sum + (nullableNumber(row.amount) || 0), 0));
  const status = cleanText(summary.status) === "blocked"
    ? "blocked"
    : adjustments.length || returnRows.length || Number(summary.candidateRowCount) || Number(summary.unmatchedRowCount)
      ? "review"
      : cleanText(summary.status);
  return {
    ...summary,
    status,
    statusLabel: status === "blocked" ? cleanText(summary.statusLabel) || "无法识别" : status === "review" ? "需人工复核" : cleanText(summary.statusLabel),
    rowCount: rows.length,
    shipmentRowCount: rows.length - returnRows.length,
    returnRowCount: returnRows.length,
    adjustmentCount: adjustments.length,
    linkedSupplierReturnCount: Number(counts.linkedSupplierReturnCount) || 0,
    erpReturnAdjustmentCount: Number(counts.erpReturnAdjustmentCount) || 0,
    totalWeightKg,
    totalAmount,
  };
}

export function inferStatementMonths(statementResult = {}, fileName = "") {
  const months = new Set();
  for (const row of Array.isArray(statementResult.rows) ? statementResult.rows : []) {
    const month = extractMonth(row.documentDate);
    if (month) months.add(month);
  }
  if (!months.size) {
    const fileMonth = extractMonth(fileName || statementResult.fileName);
    if (fileMonth) months.add(fileMonth);
  }
  return months;
}

function returnBelongsToStatementMonth(supplierReturn, statementMonths) {
  if (!statementMonths.size) return false;
  const month = extractMonth(returnDate(supplierReturn));
  return Boolean(month && statementMonths.has(month));
}

function extractMonth(value) {
  const text = cleanText(value);
  const match = text.match(/(20\d{2})[-/.年]?([01]?\d)(?:[-/.月]?\d{1,2})?/);
  if (!match) return "";
  const month = Number(match[2]);
  if (month < 1 || month > 12) return "";
  return `${match[1]}-${String(month).padStart(2, "0")}`;
}

function buildReturnDedupeKey(supplierReturn = {}) {
  return [
    normalizeSupplierName(supplierReturn.supplierName),
    cleanText(supplierReturn.deliveryNoteNo) || cleanText(supplierReturn.id),
    returnDate(supplierReturn),
    Math.abs(nullableNumber(supplierReturn.totalWeightKg) || 0).toFixed(2),
    Math.abs(nullableNumber(supplierReturn.amount) || 0).toFixed(2),
  ].join("|");
}

function returnDate(supplierReturn = {}) {
  return cleanText(supplierReturn.receivedAt || supplierReturn.reviewedAt || supplierReturn.ocrRecognizedAt).slice(0, 10);
}

function hasReturnAmount(supplierReturn = {}) {
  return Math.abs(effectiveReturnAmount(supplierReturn) || 0) > 0.001;
}

function effectiveReturnAmount(supplierReturn = {}) {
  const confirmedAmount = nullableNumber(
    supplierReturn.confirmedSettlementAmount
      ?? supplierReturn.reconciliationAmount
      ?? supplierReturn.actualSettlementAmount,
  );
  if (Number.isFinite(confirmedAmount)) return confirmedAmount;
  if (supplierReturn.documentPriceReferenceOnly === true) return null;
  return nullableNumber(supplierReturn.amount);
}

function signedReturnAmount(value) {
  const number = nullableNumber(value);
  return Number.isFinite(number) && number !== 0 ? -Math.abs(number) : 0;
}

function textIntersects(value, candidates = []) {
  const source = cleanText(value);
  return Boolean(source) && candidates.map(cleanText).filter(Boolean).some((candidate) => source.includes(candidate) || candidate.includes(source));
}

function nullableNumber(value) {
  if (value === "" || value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round2(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round((number + Number.EPSILON) * 100) / 100 : 0;
}

function cleanText(value) {
  return String(value ?? "").trim();
}
