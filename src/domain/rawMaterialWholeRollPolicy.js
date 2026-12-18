import { rawMaterialRollWidthCm } from "../../shared/rawMaterialSpec.js";
import { hasConfirmedRawMaterialAttachment, rawMaterialReceiptCountUnit } from "../../shared/rawMaterialReceiptStage.js";

export { rawMaterialRollWidthCm };

export const RAW_MATERIAL_WHOLE_ROLL_MACHINE_LABELS = Object.freeze(
  ["1号机", "2号机", "3号机", "4号机", "5号机", "6号机", "7号机", "8号机", "9号机"],
);

export const RAW_MATERIAL_ONE_CLICK_INBOUND_ACTION = "本单已贴齐/一键入库";

export const DEFAULT_RAW_MATERIAL_ROLL_INVENTORY_STATUS = "可用";

// 2026-10-29 owner decision: the printing workshop also picks whole rolls for
// its own tasks (print first, then bag-making), so screen-printing machines
// are valid outbound targets too.
export const RAW_MATERIAL_WHOLE_ROLL_PRINT_MACHINE_LABELS = Object.freeze(
  ["1号丝印机", "2号丝印机", "3号丝印机", "4号丝印机"],
);

export function resolveRawMaterialWholeRollMachine(machineId) {
  const text = String(machineId ?? "").trim();
  if (!text) return "";
  // 丝印 has no machine queue: its tasks sit in one pool, so the workshop itself is a valid target.
  if (text === "丝印车间") return "丝印车间";
  const print = text.toUpperCase().match(/^(?:PRINT-0([1-9])|([1-9])号丝印机|丝印(?:机)?-0([1-9]))$/);
  if (print) {
    const label = `${print.slice(1).find(Boolean)}号丝印机`;
    return RAW_MATERIAL_WHOLE_ROLL_PRINT_MACHINE_LABELS.includes(label) ? label : "";
  }
  const direct = text.match(/^([1-9])号机$/);
  if (direct) return RAW_MATERIAL_WHOLE_ROLL_MACHINE_LABELS.includes(text) ? text : "";
  const upper = text.toUpperCase();
  const bag = upper.match(/^BAG-0([1-9])$/);
  if (bag) {
    const label = `${Number(bag[1])}号机`;
    return RAW_MATERIAL_WHOLE_ROLL_MACHINE_LABELS.includes(label) ? label : "";
  }
  const legacy = text.match(/^制袋(?:机)?-0([1-9])$/);
  if (legacy) {
    const label = `${Number(legacy[1])}号机`;
    return RAW_MATERIAL_WHOLE_ROLL_MACHINE_LABELS.includes(label) ? label : "";
  }
  if (text === "1号制袋机") return "1号机";
  return "";
}

export function isPendingStickConfirmRoll(roll = {}) {
  return String(roll.labelStatus || "") === "已打印待贴标" && ["不可用", "待贴标"].includes(String(roll.inventoryStatus || ""));
}

export function isPrintedRawMaterialLabel(roll = {}) {
  const status = String(roll.labelStatus || "");
  return status === "已打印待贴标" || status.includes("已贴标");
}

export function isRawMaterialExceptionRoll(roll = {}) {
  const label = String(roll.labelStatus || "");
  const inventory = String(roll.inventoryStatus || "");
  return label.includes("不符") || label.includes("作废") || inventory === "待确认";
}

export function evaluateRawMaterialOneClickInbound(inbound = {}) {
  const rolls = Array.isArray(inbound?.rolls) ? inbound.rolls : [];
  const rollCount = rolls.length;
  const printedLabelCount = rolls.filter(isPrintedRawMaterialLabel).length;
  const pendingStickConfirmCount = rolls.filter(isPendingStickConfirmRoll).length;
  const exceptionCount = rolls.filter(isRawMaterialExceptionRoll).length;
  const missingWidthCount = rolls.filter(roll => !rawMaterialRollWidthCm(roll, inbound)).length;
  const allowed = rollCount > 0
    && printedLabelCount === rollCount
    && pendingStickConfirmCount === rollCount
    && exceptionCount === 0
    && missingWidthCount === 0;
  return {
    allowed,
    blocker: allowed ? "" : describeRawMaterialOneClickInboundBlocker({
      rollCount,
      printedLabelCount,
      pendingStickConfirmCount,
      exceptionCount,
      missingWidthCount,
      unit: rawMaterialReceiptCountUnit(inbound),
    }),
    rollCount,
    printedLabelCount,
    pendingStickConfirmCount,
    exceptionCount,
    missingWidthCount,
  };
}

export function rawMaterialMismatchStatus(rolls, count) {
  const status = rolls.some(hasConfirmedRawMaterialAttachment) ? "部分入库"
    : rolls.some(isPendingStickConfirmRoll) ? "待贴标" : "未入库";
  return `${status}，${count}卷异常`;
}

// The operator may confirm the remaining rolls only after every exception has
// its own saved mismatch on the current label. Never infer an exception from
// a roll omitted by the caller.
export function evaluateRawMaterialNormalRollBatch(inbound = {}) {
  const rolls = Array.isArray(inbound.rolls) ? inbound.rolls : [];
  const pending = rolls.filter(isPendingStickConfirmRoll);
  const exceptions = rolls.filter(roll => roll.labelStatus === "标签或实物不符/待确认"
    && roll.inventoryStatus === "待确认" && roll.labelVerification?.resultCode === "mismatched"
    && roll.labelVerification.labelVersion === roll.labelVersion);
  const available = rolls.filter(roll => roll.labelStatus === "已贴标/可用库存" && roll.inventoryStatus === "可用"
    && roll.labelVerification?.resultCode === "matched" && roll.labelVerification.labelVersion === roll.labelVersion);
  const allowed = pending.length > 0 && exceptions.length > 0
    && inbound.documentDirection !== "supplier_return" && !inbound.duplicate
    // Historical receipts used 部分入库 even when no roll had been admitted yet.
    && [rawMaterialMismatchStatus(rolls, exceptions.length), `部分入库，${exceptions.length}卷异常`].includes(inbound.status)
    && (inbound.rollCount == null || Number(inbound.rollCount) === rolls.length)
    && pending.length + exceptions.length + available.length === rolls.length
    && new Set(rolls.map(roll => roll.id)).size === rolls.length
    && rolls.every(roll => typeof roll.id === "string" && roll.id.trim()
      && Number.isSafeInteger(roll.labelVersion) && roll.labelVersion > 0
      && Number.isFinite(Number(roll.weightKg)) && Number(roll.weightKg) > 0 && rawMaterialRollWidthCm(roll, inbound));
  return { allowed, pending, exceptions };
}

export function evaluateRawMaterialOneClickRequest(inbound, { confirmedNormalRolls, expectedRevision } = {}) {
  const gate = evaluateRawMaterialOneClickInbound(inbound);
  if (confirmedNormalRolls === undefined) return gate;
  const batch = evaluateRawMaterialNormalRollBatch(inbound);
  const versions = new Map(batch.pending.map(roll => [roll.id, roll.labelVersion]));
  const allowed = batch.allowed && Number(expectedRevision) === Number(inbound.revision)
    && Array.isArray(confirmedNormalRolls) && confirmedNormalRolls.length === versions.size
    && new Set(confirmedNormalRolls.map(entry => entry?.rollId)).size === versions.size
    && confirmedNormalRolls.every(entry => versions.has(entry?.rollId)
      && versions.get(entry.rollId) === entry.expectedLabelVersion);
  return { ...gate, allowed, blocker: allowed ? "" : "待入库卷或异常记录有变化，请刷新后重新核对卷号和标签版本。" };
}

export function assertWholeRollIssue({ machineId, requestedWeightKg, fullWeightKg }) {
  if (!String(machineId ?? "").trim()) {
    return {
      ok: false,
      statusCode: 422,
      code: "RAW_MATERIAL_ISSUE_MACHINE_REQUIRED",
      message: "扫码出库必须选择 1号机 到 9号机。",
    };
  }
  const machineLabel = resolveRawMaterialWholeRollMachine(machineId);
  if (!machineLabel) {
    return {
      ok: false,
      statusCode: 422,
      code: "RAW_MATERIAL_ISSUE_MACHINE_NOT_ALLOWED",
      message: "出库只能选择 1号机 到 9号机或丝印机。出库后整卷转为机边，不计入可用库存。",
    };
  }
  const requested = Number(requestedWeightKg);
  const full = Number(fullWeightKg) || 0;
  if (full > 0 && Number.isFinite(requested) && requested > 0 && Math.abs(full - requested) > 0.001) {
    return {
      ok: false,
      statusCode: 409,
      code: "RAW_MATERIAL_PARTIAL_ISSUE_DISABLED",
      message: "原材料只支持整卷出库，不能拆卷或部分领料。",
    };
  }
  return { ok: true, machineLabel };
}

function describeRawMaterialOneClickInboundBlocker({
  rollCount,
  printedLabelCount,
  pendingStickConfirmCount,
  exceptionCount,
  missingWidthCount,
  unit,
}) {
  if (!rollCount) return "本单还没有卷料，不能一键入库。";
  if (exceptionCount > 0) {
    return `有 ${exceptionCount} ${unit}异常未处理。请先核实异常标签和实物，再一键入库。`;
  }
  if (printedLabelCount !== rollCount) {
    return `已打印标签 ${printedLabelCount} 张，本单 ${rollCount} ${unit}，数量不一致，不能一键入库。`;
  }
  if (pendingStickConfirmCount === rollCount && missingWidthCount) {
    return `有 ${missingWidthCount} ${unit}宽幅还没看清，请核对并补齐宽幅后再一键入库。`;
  }
  return `待贴标确认 ${pendingStickConfirmCount} ${unit}，本单 ${rollCount} ${unit}，必须整单贴齐后才能一键入库。`;
}
