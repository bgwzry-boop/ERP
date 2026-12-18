import { hasConfirmedRawMaterialAttachment } from "../../shared/rawMaterialReceiptStage.js";
import {
  canPrintRawMaterialLabels,
  canReviewRawMaterialInbound,
} from "./rawMaterialInboundListState.js";
import { projectRawMaterialOcrPhysicalRollReviewRows } from "../../shared/rawMaterialOcrLineReview.js";
import { isRawMaterialSupplierReturnFabric, hasStrongRawMaterialSupplierReturnEvidence, hasAmbiguousRawMaterialSupplierReturnEvidence, RAW_MATERIAL_MIXED_DIRECTION_MESSAGE } from "../../shared/rawMaterialSupplierReturn.js";
import {
  RAW_MATERIAL_HANDLE_WIDTH_CM,
  RAW_MATERIAL_STANDARD_HANDLE_GSM,
  RAW_MATERIAL_STANDARD_FABRIC_GSM,
  formatRawMaterialMobileSpec,
  parseRawMaterialSpec,
} from "../../shared/rawMaterialSpec.js";
import { evaluateRawMaterialNormalRollBatch, evaluateRawMaterialOneClickInbound, isPendingStickConfirmRoll, rawMaterialRollWidthCm } from "./rawMaterialWholeRollPolicy.js";

export const OFFICE_LABEL_PAPER = Object.freeze({
  widthMm: 76,
  heightMm: 130,
  name: "76×130 面单",
});

export const OFFICE_INBOUND_STEPS = Object.freeze([
  { key: "scan", label: "扫描送货单" },
  { key: "review", label: "核对卷料" },
  { key: "print", label: "打印卷标" },
  { key: "complete", label: "回办公室入库" },
]);

export { resolveRawMaterialReceiptStage as receivingReceiptTab } from "../../shared/rawMaterialReceiptStage.js";

export function officeReviewFieldsForSubmit(inbound = {}, documentDraft = {}) {
  const fields = { ...(documentDraft || {}) };
  if (!clean(fields.supplierName) && clean(inbound.supplierName)) fields.supplierName = clean(inbound.supplierName);
  return fields;
}

export function officeReviewSubmitBlocker(inbound = {}, documentDraft = {}) {
  if (hasAmbiguousRawMaterialSupplierReturnEvidence(inbound)) return RAW_MATERIAL_MIXED_DIRECTION_MESSAGE;
  if (inbound?.documentDirection === "supplier_return") return "";
  if (hasStrongRawMaterialSupplierReturnEvidence(inbound)) return "原单含退货明细，请先改为退货单核对，不能按收货入库。";
  if (!clean(officeReviewFieldsForSubmit(inbound, documentDraft).supplierName)) {
    return "供应商还没确认。请补上供应商后再点「这批都对，去打印」。";
  }
  return "";
}

export function shouldOpenLabelPrintAfterReview(reviewed, { printDisabled = false } = {}) {
  if (!reviewed?.id || printDisabled) return false;
  if (reviewed.documentDirection === "supplier_return") return false;
  return canPrintRawMaterialLabels(reviewed);
}

export function resolveOfficeInboundStep(inbound = {}) {
  if (!inbound?.id) return "scan";
  if (inbound.documentDirection === "supplier_return") {
    return canReviewRawMaterialInbound(inbound) ? "review" : "done";
  }
  if (canReviewRawMaterialInbound(inbound)) return "review";
  if (inbound.status === "已复核待打印标签" || canPrintRawMaterialLabels(inbound)) return "print";
  if (
    listOfficePendingAttachRolls(inbound).length
    || inbound.rolls?.some(roll => roll.labelStatus === "标签或实物不符/待确认" || roll.labelStatus === "标签已作废/待重打")
    || officeHasMismatch(inbound)
    || String(inbound.status || "").includes("部分入库")
    || String(inbound.status || "").includes("不符")
  ) return "complete";
  if (inbound.rolls?.length && inbound.rolls.every(hasConfirmedRawMaterialAttachment)) return "done";
  return "scan";
}

export function listOfficePendingAttachRolls(inbound = {}) {
  return (inbound.rolls ?? []).filter((roll) => roll.labelStatus === "已打印待贴标" && roll.inventoryStatus !== "可用");
}

export function listOfficePrintableRolls(inbound = {}) {
  return (inbound.rolls ?? []).filter((roll) => roll.inventoryStatus !== "可用");
}

export function officeInboundUsesCountGate(inbound = {}) {
  const rollCount = officePhysicalRollCount(inbound);
  const pending = listOfficePendingAttachRolls(inbound);
  return rollCount > 0 && pending.length === rollCount && !officeHasMismatch(inbound);
}

export function officePhysicalRollCount(inbound = {}) {
  const declared = Number(inbound.rollCount);
  const actual = (inbound.rolls ?? []).length;
  return Number.isInteger(declared) && declared > 0 ? declared : actual;
}

export function evaluateOfficeInboundCompletion(inbound = {}) {
  const gate = evaluateRawMaterialOneClickInbound(inbound);
  const pending = (inbound.rolls ?? []).filter(isPendingStickConfirmRoll);
  return {
    allowed: gate.allowed,
    pending,
    rollCount: gate.rollCount,
    reason: gate.blocker,
  };
}

export function evaluateOfficeNormalRollCompletion(inbound = {}) {
  const batch = evaluateRawMaterialNormalRollBatch(inbound);
  const payload = batch.allowed ? {
    confirmedNormalRolls: batch.pending.map(roll => ({ rollId: roll.id, expectedLabelVersion: roll.labelVersion })),
    location: "原料库-可用区",
    verificationNote: "办公室确认本次正常卷已贴好，异常卷保留隔离。",
    reason: `正常入库 ${batch.pending.length} 卷，保留隔离 ${batch.exceptions.length} 卷。`,
  } : null;
  return { ...batch, payload };
}

export function buildOfficeMatchedAttachPayload(inbound = {}, roll = {}) {
  const facts = describeOfficeRollFacts(roll, inbound);
  return {
    rollId: roll.id,
    expectedLabelVersion: Math.max(1, Number(roll.labelVersion) || 1),
    matchResult: "matched",
    checkedWeightKg: roll.weightKg,
    checkedColor: facts.color,
    checkedSpec: roll.spec || inbound.spec || facts.specLabel,
    location: "原料库-可用区",
    verificationNote: "办公室确认本卷标签与实物一致。",
  };
}

export function buildOfficeReviewRows(inbound = {}, lineDrafts = {}) {
  const lines = Array.isArray(inbound.ocrLines) ? inbound.ocrLines : [];
  if (lines.length) {
    return projectRawMaterialOcrPhysicalRollReviewRows({
      lines,
      lineDrafts,
      documentDirection: inbound.documentDirection || "supplier_delivery",
    }).map((row) => toOfficeReviewRow(row, inbound));
  }
  return (inbound.rolls ?? []).map((roll, index) => toOfficeReviewRow({
    reviewId: roll.id || `roll-${index + 1}`,
    physicalRollIndex: index + 1,
    line: null,
    lineId: roll.ocrLineId || "",
    lineDraft: {},
    lineRollIndex: Number(roll.sourceLineRollIndex) || 0,
    lineRollCount: 1,
    supplierColor: roll.supplierColor || "",
    factoryColor: roll.factoryColor || "",
    spec: roll.spec || "",
    widthCm: rawMaterialRollWidthCm(roll, inbound),
    weightKg: roll.weightKg,
  }, inbound));
}

export function officeRollBlocker(facts = {}, inbound = {}) {
  if (inbound.documentDirection === "supplier_return") {
    if (!facts.lineDraft) return "";
    const missing = [];
    if (isRawMaterialSupplierReturnFabric(facts.lineDraft) && !clean(facts.lineDraft.returnMaterialCategory)) missing.push("退货布料类别");
    if (!clean(facts.lineDraft.unit)) missing.push("单位");
    return missing.length ? `请补${missing.join("、")}` : "";
  }
  if (!clean(facts.color) && !clean(facts.supplierColor)) return "厂家颜色未识别，请对照原图确认";
  if (!(Number(facts.widthCm) > 0)) return "宽幅还没看清";
  if (!(Number(facts.weightKg) > 0)) return "公斤还没看清";
  return "";
}

export function applyOfficeRollCorrection({ lineDrafts = {}, documentDraft = {}, row = {}, correction = {} } = {}) {
  const lineId = clean(row.lineId);
  if (!lineId) return { lineDrafts, documentDraft };
  const count = positiveCount(row.lineRollCount);
  const stored = lineDrafts[lineId];
  const current = { ...(stored && Object.keys(stored).length ? stored : draftFromLineValues(row.line?.values)) };
  if (correction.unit != null) current.unit = clean(correction.unit);
  if (correction.returnMaterialCategory != null) current.returnMaterialCategory = clean(correction.returnMaterialCategory);
  const supplierColorChanged = correction.supplierColor != null && clean(correction.supplierColor) !== clean(current.supplierColor);
  if (correction.supplierColor != null) current.supplierColor = clean(correction.supplierColor);
  // A corrected ticket name is not evidence for reusing its former factory mapping.
  if (supplierColorChanged) current.factoryColor = "";
  else if (correction.color != null) current.factoryColor = clean(correction.color);
  const originalSpec = current.spec || row.spec;
  if (clean(correction.widthCm) && (Number(correction.widthCm) !== Number(row.widthCm) || clean(correction.gramWeightGsm))) {
    current.spec = replaceWidthInSpec(originalSpec, correction.widthCm, correction.gramWeightGsm);
  }
  if (correction.weightKg != null && clean(correction.weightKg)) {
    const weights = readWeightDraft(current.rollWeightsKg, count);
    weights[Math.max(0, Number(row.lineRollIndex) || 0)] = clean(correction.weightKg);
    current.rollWeightsKg = weights.join(", ");
    const lineTotal = roundWeight(weights.reduce((total, weight) => total + (Number(weight) || 0), 0));
    current.totalWeightKg = count === 1 ? weights[0] : lineTotal;
  }
  const nextLineDrafts = { ...lineDrafts, [lineId]: current };
  const nextDocument = { ...documentDraft };
  if (row.sourceLineIndex === 0 && current.spec !== originalSpec) nextDocument.spec = current.spec;
  if (correction.weightKg != null) nextDocument.totalWeightKg = sumDraftWeight(nextLineDrafts);
  return { lineDrafts: nextLineDrafts, documentDraft: nextDocument };
}

export function officeSpecGramWeight(spec) {
  const parsed = parseRawMaterialSpec(spec);
  const explicit = clean(spec).match(/(?:^|[*×xX/])\s*(\d+(?:\.\d+)?)\s*(?:克|gsm|g)(?:$|[*×xX/])/iu);
  if (explicit) return Number(explicit[1]);
  if (parsed.gramWeightGsm) return parsed.gramWeightGsm;
  const pair = clean(spec).split(/[*×xX]/u);
  return pair.length === 2 && pair.some(part => Number(part) === RAW_MATERIAL_STANDARD_FABRIC_GSM)
    ? RAW_MATERIAL_STANDARD_FABRIC_GSM : 0;
}

export function replaceWidthInSpec(spec, widthCm, gramWeightGsm) {
  const width = Number(widthCm);
  const original = String(spec ?? "");
  if (!Number.isFinite(width) || width <= 0) return original;
  const parsed = parseRawMaterialSpec(original);
  const gram = Number(gramWeightGsm) || officeSpecGramWeight(original)
    || (width === RAW_MATERIAL_HANDLE_WIDTH_CM ? RAW_MATERIAL_STANDARD_HANDLE_GSM : 0);
  if (!Number.isFinite(gram) || gram < 20 || gram > 300) return original;
  // A two-part note such as 90g*1.6米 does not prove the length of a roll.
  const parts = original.split(/[*×xX]/u);
  const length = parsed.lengthM || (parts.length === 3 ? Number(parts[2].trim().replace(/(?:米|m)$/iu, "")) : 0);
  const lengthM = Number.isFinite(length) && length > 0 ? length : 0;
  if (width === RAW_MATERIAL_HANDLE_WIDTH_CM || (gram === RAW_MATERIAL_STANDARD_FABRIC_GSM && lengthM)) {
    return [gram, width, ...(lengthM ? [lengthM] : [])].map(formatPlainNumber).join("*");
  }
  const confirmed = [gram + "克", width + "cm"];
  if (lengthM) confirmed.push(lengthM + "米");
  return confirmed.join("*");
}

function toOfficeReviewRow(row, inbound) {
  const widthCm = rawMaterialRollWidthCm(row.line ? row.lineDraft : row, inbound);
  // A missing per-line colour must not inherit the first line's document colour.
  const color = row.line
    ? clean(row.lineDraft?.factoryColor ?? row.line.values?.factoryColor)
    : clean(row.factoryColor);
  const supplierColor = clean(row.lineDraft?.supplierColor ?? row.supplierColor ?? row.line?.values?.supplierColor);
  const facts = { color, supplierColor, widthCm, weightKg: row.weightKg, specLabel: formatRawMaterialMobileSpec(row.spec) || clean(row.spec) };
  return {
    ...row,
    ...facts,
    blocker: officeRollBlocker({ ...facts, lineDraft: row.line ? row.lineDraft : null }, inbound),
  };
}

function draftFromLineValues(values = {}) {
  return {
    productName: values.productName ?? "",
    materialType: values.materialType ?? "",
    supplierColor: values.supplierColor ?? "",
    factoryColor: values.factoryColor ?? "",
    returnMaterialCategory: values.returnMaterialCategory ?? "",
    spec: values.spec ?? "",
    rollCount: values.rollCount ?? "",
    totalWeightKg: values.totalWeightKg ?? "",
    unit: values.unit ?? "",
    unitPrice: values.unitPrice ?? "",
    amount: values.amount ?? "",
    supplierRollNo: values.supplierRollNo ?? "",
    rollWeightsKg: Array.isArray(values.rollWeightsKg) ? values.rollWeightsKg.join(", ") : values.rollWeightsKg ?? "",
  };
}

function describeOfficeRollFacts(roll = {}, inbound = {}) {
  return {
    color: clean(roll.factoryColor) || clean(roll.supplierColor) || clean(inbound.factoryColor) || clean(inbound.supplierColor),
    specLabel: formatRawMaterialMobileSpec(roll.spec || inbound.spec),
    widthCm: rawMaterialRollWidthCm(roll, inbound),
  };
}

function officeHasMismatch(inbound = {}) {
  return (inbound.rolls ?? []).some((roll) => String(roll.labelStatus || "").includes("不符") || roll.inventoryStatus === "待确认");
}

function readWeightDraft(value, count) {
  const entries = Array.isArray(value)
    ? value
    : clean(value)
      ? clean(value).split(/[,，\s]+/u)
      : [];
  return Array.from({ length: count }, (_, index) => entries[index] ?? "");
}

function sumDraftWeight(lineDrafts) {
  return roundWeight(Object.values(lineDrafts).reduce((total, draft) => {
    const direct = Number(draft?.totalWeightKg);
    return total + (Number.isFinite(direct) ? direct : 0);
  }, 0));
}

function positiveCount(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : 1;
}

function roundWeight(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}

function formatPlainNumber(value) {
  return Number.isInteger(Number(value)) ? String(Number(value)) : String(Number(value));
}

function clean(value) {
  return String(value ?? "").trim();
}
