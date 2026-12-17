// Task-driven raw-material picking (owner decision 2026-10-29).
//
// Each bag-making workshop (1/2/3号车间, three machines each) has its own 杂工.
// The 杂工 sees the next tasks for that workshop and the material each one
// needs, picks the roll in the warehouse and scans it; the roll is bound to the
// task and its order. 丝印 tasks share one pool (丝印车间). Rolls picked for a
// 丝印 task flow on to bag-making for the same order line without a second scan.

import { calculateRawMaterialOrderRequirement } from "../../shared/rawMaterialInventorySupport.js";
import { rawMaterialRollWidthCm, resolveRawMaterialWholeRollMachine } from "./rawMaterialWholeRollPolicy.js";
import { isPublishedRawMaterialIssueTask, summarizeRawMaterialTaskPicks } from "../../shared/rawMaterialProductionTask.js";
import { normalizeFactoryStandardColor } from "../../shared/factoryStandardColors.js";
import { rawMaterialLabelColor } from "../../shared/rawMaterialLabelVerification.js";
import { rawMaterialRollSpecHeader } from "../../shared/rawMaterialSpec.js";

export const PRINT_WORKSHOP = "丝印车间";
export const RAW_MATERIAL_PICK_WORKSHOPS = Object.freeze(["1号车间", "2号车间", "3号车间", PRINT_WORKSHOP]);

const clean = (value) => String(value ?? "").trim();
export const rawMaterialPickColorKey = (value) => normalizeFactoryStandardColor(value) || clean(value).normalize("NFKC").replace(/\s+/gu, "");

export function resolvePickWorkshop(task = {}) {
  if (/丝印|印刷/u.test(clean(task.taskType))) return PRINT_WORKSHOP;
  const machine = clean(task.machineId).toUpperCase();
  const bag = machine.match(/^BAG-0?([1-9])$/) || clean(task.machineLabel || task.machineId).match(/^([1-9])号(?:制袋)?机$/);
  if (bag) return `${Math.ceil(Number(bag[1]) / 3)}号车间`;
  return "";
}

export function resolvePickTarget(task = {}) {
  // The queue can infer a machine for display. Only the assigned machine
  // identifies where this particular roll must be sent.
  const assignedMachine = clean(task.assignedMachineId ?? task.machineId);
  if (assignedMachine) return resolveRawMaterialWholeRollMachine(assignedMachine);
  return resolvePickWorkshop(task) === PRINT_WORKSHOP ? PRINT_WORKSHOP : "";
}

export function buildRawMaterialPickList({ queueItems = [], inbounds = [], workshop = "" } = {}) {
  const items = (Array.isArray(queueItems) ? queueItems : []).filter((item) => clean(item?.productionTaskId));
  const picked = items.some(item => !item.materialPick)
    ? summarizeRawMaterialTaskPicks((inbounds ?? []).flatMap(item => item.rawMaterialIssueRecords ?? []))
    : new Map();
  for (const item of items) {
    if (item.materialPick) picked.set(clean(item.productionTaskId), item.materialPick);
  }
  const printedLines = new Set(items
    .filter((item) => resolvePickWorkshop(item) === PRINT_WORKSHOP && picked.get(clean(item.productionTaskId))?.weightKg > 0)
    .map((item) => clean(item.orderLineId))
    .filter(Boolean));
  return items
    .filter((item) => isPublishedRawMaterialIssueTask(item) && resolvePickTarget(item))
    // Printed material moves on to bag-making for the same order line; no second scan.
    .filter((item) => !(resolvePickWorkshop(item) !== PRINT_WORKSHOP && printedLines.has(clean(item.orderLineId))))
    .filter((item) => !workshop || resolvePickWorkshop(item) === workshop)
    .sort((a, b) => (Number(a.queueSeq) || 0) - (Number(b.queueSeq) || 0))
    .map((item) => {
      const requirement = calculateRawMaterialOrderRequirement({ size: item.size, plannedQty: item.plannedQty });
      const done = picked.get(clean(item.productionTaskId)) || { rollCount: 0, weightKg: 0 };
      const requiredWeightKg = requirement.status === "已计算" ? requirement.requiredWeightKg : 0;
      return {
        productionTaskId: clean(item.productionTaskId),
        orderLineId: clean(item.orderLineId),
        workshop: resolvePickWorkshop(item),
        target: resolvePickTarget(item),
        taskType: clean(item.taskType) || "制袋",
        customerName: clean(item.customerName),
        size: clean(item.size),
        plannedQty: Number(item.plannedQty) || 0,
        requiredColor: clean(item.bagColor),
        requiredWidthCm: requirement.status === "已计算" ? requirement.requiredWidthCm : 0,
        requiredWeightKg,
        pickedRollCount: done.rollCount,
        pickedWeightKg: done.weightKg,
        remainingWeightKg: requiredWeightKg ? Math.max(0, Math.round((requiredWeightKg - done.weightKg) * 1000) / 1000) : 0,
      };
    })
    // A task leaves the list once enough material has been picked. Without a
    // computable weight it stays (showing rolls picked so far) until the task closes.
    .filter((task) => !(task.requiredWeightKg && task.pickedWeightKg >= task.requiredWeightKg));
}

// Compares the scanned roll with what the task needs. Any mismatch blocks the
// outbound and is shown to the 杂工 as a pop-up.
export function checkRollAgainstPickTask(task = {}, roll = {}, inbound = {}) {
  const problems = [];
  const rollWidth = rawMaterialRollWidthCm(roll, inbound);
  if (task.requiredWidthCm && !rollWidth) problems.push("本卷宽幅待核对，不能按任务领料");
  if (task.requiredWidthCm && rollWidth && rollWidth !== task.requiredWidthCm) {
    problems.push(`宽幅不对：任务要 ${task.requiredWidthCm}cm，这卷是 ${rollWidth}cm`);
  }
  const rollColor = rawMaterialLabelColor(roll, rawMaterialRollSpecHeader(roll, inbound));
  if (task.requiredColor && !rollColor) problems.push("本卷颜色待核对，不能按任务领料");
  if (task.requiredColor && rollColor && rawMaterialPickColorKey(task.requiredColor) !== rawMaterialPickColorKey(rollColor)) {
    problems.push(`颜色不对：任务要「${task.requiredColor}」，这卷是「${rollColor}」`);
  }
  return { ok: problems.length === 0, problems };
}
