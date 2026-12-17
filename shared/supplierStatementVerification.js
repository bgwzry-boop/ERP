import { supplierAmountCents } from "./supplierSettlementMoney.js";

const cleanText = value => String(value ?? "").trim();

const supplierAliasGroups = [
  ["人意无纺布", "人意无纺布销售单", "振恒"],
  ["宁晋县达翔塑料制品", "达翔塑料", "北陈", "北陈辅料", "河北北陈无纺布"],
  ["宁晋县腾胜无纺布", "腾胜无纺布", "腾胜"],
  ["河北宏尚无纺布", "宏尚无纺布", "白候", "白侯"],
  ["新乐市鑫隆宏无纺布", "鑫隆宏无纺布", "鑫隆宏"],
];

export function suppliersAreEquivalent(left, right) {
  const leftKey = normalizeSupplierName(left);
  const rightKey = normalizeSupplierName(right);
  if (!leftKey || !rightKey) return false;
  if (leftKey === rightKey) return true;
  return supplierAliasGroups.some((group) => {
    const aliases = group.map(normalizeSupplierName);
    return aliases.includes(leftKey) && aliases.includes(rightKey);
  });
}

export function normalizedSupplierAliases(value) {
  const key = normalizeSupplierName(value);
  if (!key) return [];
  const group = supplierAliasGroups.find((names) => names.map(normalizeSupplierName).includes(key));
  return group ? [...new Set(group.map(normalizeSupplierName))] : [key];
}

export function normalizeSupplierName(value) {
  return cleanText(value)
    .replace(/[\s·,，。()（）\-_/]/g, "")
    .replace(/有限责任公司|股份有限公司|有限公司|销售单|销货单|送货单|退货单|无纺布/g, "");
}

const eligibleReceipts = new Set([
  "已复核待打印标签", "已入库待补打标签", "已打印待贴标", "部分贴标", "已贴标/可用库存", "已贴标入库/可用", "已入库",
  "已领料/机边", "部分领料/机边", "部分消耗确认", "已消耗确认", "供应商退货暂存", "部分供应商退货暂存", "部分已退厂", "已退厂",
  "余料待复核", "余料已复核", "部分余料待复核", "部分余料已复核",
]);

function batchKey(value) {
  const text = cleanText(value).replace(/^(?:批号|卷号)\s*[:：]?\s*/u, "");
  return /^(?:OCR)?待核对/iu.test(text) ? "" : text;
}

function sameWeight(actual, expected) {
  return Math.abs(actual - expected) <= Math.max(0.5, expected * 0.01);
}

function isRollGroup(row) {
  return !row.rollWeightKg && Number(row.quantity) > 1;
}

function possibleRollsByWeight(row, rolls) {
  const weight = Math.abs(Number(row.rollWeightKg || row.totalWeightKg));
  if (!(weight > 0) || isRollGroup(row)) return [];
  return rolls.filter(roll => {
    const original = Number(roll.originalWeightKg || roll.weightKg);
    return original > 0 && sameWeight(weight, original);
  });
}

// Recompute the match from the original receipt, never from today's remaining roll weight.
export function matchSupplierReceipt(row, inbounds = [], supplierName = row.supplierName) {
  const candidates = [];
  const documentNo = cleanText(row.documentNo);
  const batch = batchKey(row.batchNo);
  const weight = Math.abs(Number(row.rollWeightKg || row.totalWeightKg));
  const isReturn = row.lineType === "return";
  for (const source of inbounds ?? []) {
    if (!source?.id || !suppliersAreEquivalent(source.supplierName, supplierName)
      || (row.supplierName && !suppliersAreEquivalent(source.supplierName, row.supplierName))) continue;
    if (isReturn ? source.documentDirection !== "supplier_return" || source.status !== "退货单已复核"
      : source.documentDirection === "supplier_return" || !eligibleReceipts.has(source.status)) continue;
    const sourceNo = cleanText(source.deliveryNoteNo);
    if (documentNo && sourceNo && documentNo !== sourceNo) continue;
    const matchedDocument = Boolean(documentNo && documentNo === sourceNo);
    const rolls = source.rolls ?? [];
    const batchRolls = batch ? rolls.filter(roll => batch === batchKey(roll.supplierRollNo)) : [];
    if (!matchedDocument && !batchRolls.length && (documentNo || batch)) continue;
    const reasons = [];
    if (matchedDocument) reasons.push("供应商单号精确匹配");
    if (batchRolls.length) reasons.push("批号/卷号匹配");
    const rollWeights = (batchRolls.length ? batchRolls : rolls).map(roll => Number(roll.originalWeightKg || roll.weightKg)).filter(n => n > 0);
    const possibleRolls = !batchRolls.length && matchedDocument && !isReturn
      ? possibleRollsByWeight(row, rolls) : batchRolls;
    const total = Math.abs(Number(source.totalWeightKg));
    const nearWeight = weight > 0 && (rollWeights.some(value => sameWeight(weight, value))
      || (!batchRolls.length && total > 0 && sameWeight(weight, total)));
    // A group can match the receipt without matching any single roll. The
    // disjoint weight check below runs across ALL rows for this receipt.
    const grouped = !isReturn && matchedDocument && !batch && isRollGroup(row) && rollWeights.length > 1;
    if (nearWeight && !grouped) reasons.push("重量相符");
    const conflict = weight > 0 && !nearWeight && !grouped && (rollWeights.length || total > 0);
    const ambiguous = batchRolls.length > 1 || (batch && !batchRolls.length && rolls.some(roll => batchKey(roll.supplierRollNo)));
    if (conflict) reasons.push("原单重量不符");
    if (ambiguous) reasons.push("批号不唯一或不符");
    if (!matchedDocument && !batchRolls.length && !nearWeight) continue;
    candidates.push({
      inboundId: source.id, rollId: possibleRolls.length === 1 ? possibleRolls[0].id : "",
      score: !conflict && !ambiguous && (matchedDocument || batchRolls.length) ? 100 : 60, reasons,
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  const duplicate = candidates.length > 1 && best.score === candidates[1].score;
  return {
    matchingStatus: !best ? "unmatched" : best.score >= 90 && !duplicate ? "matched" : "candidate",
    matchedInboundId: duplicate ? "" : best?.inboundId || "",
    matchedRollId: duplicate ? "" : best?.rollId || "",
    matchScore: duplicate ? 60 : best?.score ?? 0,
    matchReasons: duplicate ? ["存在多个匹配单据"] : best?.reasons ?? [],
    matchCandidates: candidates.slice(0, 3),
  };
}

// Groups cannot spend rolls already billed separately or by another group.
// Only prove that a disjoint allocation exists; never persist guessed roll IDs.
function groupsFitReceipt(receipt, rows) {
  const rolls = receipt.rolls ?? [];
  if (!rolls.length && rows.length === 1) {
    // Legacy receipts can have a documented total but no individual rolls.
    return Number.isSafeInteger(Number(rows[0].quantity)) && Number(receipt.totalWeightKg) > 0
      && (!Number(receipt.rollCount) || Number(receipt.rollCount) === Number(rows[0].quantity))
      && sameWeight(Number(rows[0].totalWeightKg), Number(receipt.totalWeightKg));
  }
  const available = new Map(rolls.map(roll => [roll.id, Number(roll.originalWeightKg || roll.weightKg)]));
  const claims = [];
  let needed = 0;
  for (const row of rows) {
    const count = isRollGroup(row) ? Number(row.quantity) : 1;
    const weight = Math.abs(Number(row.rollWeightKg || row.totalWeightKg));
    const fixed = row.matchedRollId ? available.get(row.matchedRollId) : 0;
    if (row.matchedRollId && !available.delete(row.matchedRollId)) return false;
    if (row.matchedRollId && count === 1) continue;
    if (!Number.isSafeInteger(count) || !(weight > 0)) return false;
    const remaining = count - Number(Boolean(row.matchedRollId));
    claims.push({ count: remaining, weight, fixed });
    needed += remaining;
  }
  const weights = [...available.values()].filter(kg => kg > 0 && Number.isFinite(kg)).sort((a, b) => a - b);
  if (needed > weights.length) return false;
  if (weights[0] === weights.at(-1)) {
    return claims.every(claim => sameWeight(claim.weight, claim.fixed + claim.count * weights[0]));
  }
  if (claims.length === 1 && needed === weights.length) {
    return sameWeight(claims[0].weight, weights.reduce((sum, kg) => sum + kg, claims[0].fixed));
  }
  // Bound both recursion depth and work on ambiguous spreadsheets. Prefer
  // small groups first; equal free weights are interchangeable within a claim.
  if (needed > 128) return false;
  claims.sort((a, b) => a.count - b.count);
  const used = new Set();
  let budget = 20000;
  function fit(index, start, left, sum) {
    const target = claims[index].weight;
    if (!left) {
      if (!sameWeight(target, sum)) return false;
      const next = claims[index + 1];
      return !next || fit(index + 1, 0, next.count, next.fixed);
    }
    let previous;
    for (let i = start; i <= weights.length - left; i++) {
      if (--budget < 0) return false;
      if (used.has(i) || weights[i] === previous) continue;
      previous = weights[i];
      const subtotal = sum + weights[i];
      if (subtotal > target && !sameWeight(target, subtotal)) break;
      used.add(i);
      if (fit(index, i + 1, left - 1, subtotal)) return true;
      used.delete(i);
    }
    return false;
  }
  return fit(0, 0, claims[0].count, claims[0].fixed);
}

// One receipt may span several rows. For equal weights, only check whether
// enough distinct physical rolls exist. Never invent or persist a tie-break.
export function duplicateSupplierRollIssues(rows, inbounds = []) {
  const receipts = new Map(inbounds.filter(Boolean).map(item => [item.id, item]));
  const totals = new Map();
  const grouped = new Map(rows.filter(row => row.lineType !== "return" && row.matchingStatus === "matched" && isRollGroup(row))
    .map(row => [row.matchedInboundId, []]));
  const assigned = new Map();
  const issues = [];
  function assign(entry, visited) {
    // Prefer a free roll. Only rearrange earlier ambiguous matches if needed.
    const free = entry.keys.find(key => !assigned.has(key));
    if (free) { assigned.set(free, entry); return true; }
    for (const key of entry.keys) {
      if (visited.has(key)) continue;
      visited.add(key);
      const previous = assigned.get(key);
      if (assign(previous, visited)) {
        assigned.set(key, entry);
        return true;
      }
    }
    return false;
  }
  for (const row of rows) {
    if (row.lineType === "return" || row.matchingStatus !== "matched") continue;
    const receipt = receipts.get(row.matchedInboundId);
    const weight = Math.abs(Number(row.rollWeightKg || row.totalWeightKg));
    const total = Number(receipt?.totalWeightKg);
    const label = row.sourceRow ? `${row.sourceSheet || ""}第 ${row.sourceRow} 行` : row.id || row.matchedRollId;
    if (receipt) {
      const entry = totals.get(receipt.id) || { receipt, total, billed: 0, lines: 0, whole: false, unverified: "" };
      entry.lines++;
      if (weight > 0 && Number.isFinite(weight)) {
        entry.billed += weight;
        entry.whole ||= weight === total;
      } else if (!row.matchedRollId) {
        // A receipt number alone can justify one line, never a second claim.
        // Only a batch actually matched to a roll can replace missing weight.
        entry.unverified ||= label || "明细";
      }
      totals.set(receipt.id, entry);
    }
    // On a mixed receipt the bounded group check assigns single rolls too.
    if (grouped.has(row.matchedInboundId)) {
      grouped.get(row.matchedInboundId).push(row);
      continue;
    }
    const ids = row.matchedRollId ? [row.matchedRollId]
      : possibleRollsByWeight(row, receipt?.rolls ?? []).map(roll => roll.id).filter(Boolean);
    if (!ids?.length) continue;
    const keys = ids.map(id => JSON.stringify([row.matchedInboundId, id]));
    if (!assign({ keys, label }, new Set())) issues.push({
      id: `duplicate-roll-${row.id}`, severity: "error", severityLabel: "阻断",
      message: keys.length === 1 ? `${assigned.get(keys[0]).label}与${label}重复计算了同一卷（${row.batchNo || row.matchedRollId}），请核实后重新上传。`
        : `${label}的同重量明细超过原单实际卷数，请核实后重新上传。`,
    });
  }
  // A full note total and its individual rolls can each look valid alone.
  // Check positive receipt weights together, never offset by return credits.
  for (const { receipt, total, billed, lines, whole, unverified } of totals.values()) {
    if (lines < 2) continue;
    if (unverified) {
      issues.push({
        id: `missing-roll-evidence-${receipt.id}`, severity: "error", severityLabel: "阻断",
        message: `送货单 ${receipt.deliveryNoteNo || receipt.id} 有多行明细，${unverified}无法核实是否重复计费。请补填重量或可核对的批号后重新上传。`,
      });
      continue;
    }
    if (!(total > 0) || (!whole && (billed <= total || sameWeight(billed, total)))) continue;
    issues.push({
      id: `duplicate-receipt-${receipt.id}`, severity: "error", severityLabel: "阻断",
      message: billed === total
        ? `送货单 ${receipt.deliveryNoteNo || receipt.id} 已列整单重量，又列了其他明细，请核对是否重复计费。`
        : `送货单 ${receipt.deliveryNoteNo || receipt.id} 的明细合计 ${Number(billed.toFixed(3))} kg，超过原单 ${total} kg，请核对是否重复列入整单和逐卷明细。`,
    });
  }
  for (const [id, lines] of grouped) {
    const receipt = receipts.get(id);
    if (!receipt || !groupsFitReceipt(receipt, lines)) issues.push({
      id: `unverified-roll-group-${id}`, severity: "error", severityLabel: "阻断",
      message: `送货单 ${receipt?.deliveryNoteNo || id} 的合并明细无法核实每卷只计一次，请核对卷数、重量或按卷列明后重新上传。`,
    });
  }
  return issues;
}

export function isMixedTubeDeduction(item) {
  const label = cleanText(item.label).replace(/\s+/gu, "");
  return label.includes("退货") && (item.adjustmentType === "paper_tube_deduction"
    || (item.adjustmentType === "statement_control" && label.includes("纸管")));
}

export function needsTubeConfirmation(item) {
  if (!isMixedTubeDeduction(item) && (item.adjustmentType !== "paper_tube_deduction" || item.isCurrentPeriod === false)) return false;
  if (item.calculationStatus === "manual_confirmed" && item.confirmedAmountAt && item.note) return false;
  return isMixedTubeDeduction(item) || !(item.amount < 0) || supplierAmountCents(item.amount) !== supplierAmountCents(item.supplierReportedAmount)
    || item.calculationStatus === "different" || item.calculationStatus === "missing_amount";
}

export function supplierReturnOptions(rows, adjustments) {
  return [
    ...rows.filter(item => item.lineType === "return").map(item => ({
      key: "row:" + item.id, label: item.documentNo || item.sourceDocumentNo || item.id, amount: item.amount,
    })),
    ...adjustments.filter(item => item.adjustmentType === "return_adjustment" && item.isCurrentPeriod !== false)
      .map(item => ({ key: "adjustment:" + item.id, label: item.label || item.id, amount: item.amount })),
  ];
}

export function statementControlKind(label) {
  const text = cleanText(label).replace(/\s+/gu, "");
  if (/退货|纸管|扣|欠款|余额|历史|期初|上期/u.test(text)) return "";
  if (/应付.*(?:总计|合计|金额)|(?:总计|合计).*应付/u.test(text)) return "payable";
  if (/小计/u.test(text)) return "subtotal";
  return /合计|总计/u.test(text) ? "total" : "";
}

export function statementItemControlKind(item, rows, adjustments = []) {
  const label = cleanText(item.label).replace(/\s+/gu, "");
  const precedes = row => row !== item && row.sourceSheet === item.sourceSheet
    && (Number(row.sourceRow) || 1) < (Number(item.sourceRow) || Infinity);
  // A lone tube footer can be the supplier's only deduction. When there
  // are other tube entries on the sheet, the footer must reconcile them,
  // never add a second charge. An empty/ambiguous scope fails below.
  if (label.includes("纸管") && /合计|总计|小计/u.test(label) && !/欠款|余额|历史|期初|上期/u.test(label)
    && adjustments.some(row => {
      if (row === item) return false;
      const text = cleanText(row.label).replace(/\s+/gu, "");
      // A total on a separate sheet cannot safely be added on top of
      // explicit detail elsewhere, or silently matched across sheets.
      if (row.adjustmentType === "paper_tube_deduction") return row.sourceSheet === item.sourceSheet || !/合计|总计|小计/u.test(text);
      return row.sourceSheet === item.sourceSheet && row.adjustmentType === "statement_control" && text.includes("纸管");
    })) {
    return label.includes("小计") ? "tube_subtotal" : "tube_total";
  }
  // A standalone return amount has to be reconciled. A footer that repeats
  // the return detail on this sheet must not create a second deduction.
  if (!label.includes("纸管") && /退货(?:金额)?(?:合计|总计|小计)|(?:合计|总计|小计)退货/u.test(label)
    && !/欠款|余额|历史|期初|上期/u.test(label)
    && (rows.some(row => row.lineType === "return" && precedes(row))
      || adjustments.some(row => row.adjustmentType === "return_adjustment" && row.isCurrentPeriod !== false
        && row.returnMatchStatus !== "erp_return_adjustment" && precedes(row)))) {
    return label.includes("小计") ? "return_subtotal" : "return_total";
  }
  return statementControlKind(label);
}

// Check printed totals against lines on the same sheet. Subtotals restart
// after the last subtotal. Neither kind of total creates a payable line.
export function verifyStatementControls(rows, adjustments, { precheck = false } = {}) {
  const issues = [];
  const subtotals = new Map();
  const singleSheet = new Set(rows.map(row => row.sourceSheet)).size === 1;
  const controls = adjustments.filter(item => statementItemControlKind(item, rows, adjustments))
    .sort((a, b) => Number(a.sourceRow) - Number(b.sourceRow));
  for (const control of controls) {
    const kind = statementItemControlKind(control, rows, adjustments);
    const returnOnly = kind.startsWith("return_");
    const tubeOnly = kind.startsWith("tube_");
    const group = `${control.sourceSheet}:${kind}`;
    const through = Number(control.sourceRow) || Infinity;
    const from = subtotals.get(group) || 0;
    const inScope = row => (!control.sourceSheet || row.sourceSheet === control.sourceSheet)
      && (Number(row.sourceRow) || 1) > from && (Number(row.sourceRow) || 1) < through;
    const entries = tubeOnly ? adjustments.filter(item => !controls.includes(item) && inScope(item)
      && item.isCurrentPeriod !== false && item.adjustmentType === "paper_tube_deduction")
      : rows.filter(row => inScope(row) && (!returnOnly || row.lineType === "return"));
    if (kind.endsWith("subtotal")) subtotals.set(group, through);
    if (kind === "payable" || returnOnly) entries.push(...adjustments.filter(item =>
      !controls.includes(item) && item.isCurrentPeriod !== false && item.adjustmentType !== "reference_balance"
      && (!returnOnly || item.adjustmentType === "return_adjustment")
      && (inScope(item) || (kind === "payable" && singleSheet && item.returnMatchStatus === "erp_return_adjustment"))));
    // A paper-tube footer can include a return that is only linked after
    // selecting the period. Recheck the printed balance after manual splitting.
    if (tubeOnly && (control.adjustmentType !== "statement_control" || control.isCurrentPeriod !== false
      || !entries.length || !control.sourceSheet || !(Number(control.sourceRow) > 0)
      || entries.some(item => !(Number(item.sourceRow) > 0)) || supplierAmountCents(control.supplierReportedAmount) === null)) {
      issues.push({ id: `check-${control.id}`, severity: "error", severityLabel: "阻断",
        message: `${control.sourceSheet || ""} 第 ${control.sourceRow || "?"} 行纸管合计无法与明细核对，请分列纸管扣款后重新上传。` });
      continue;
    }
    if (precheck && kind === "payable" && (entries.some(needsTubeConfirmation)
      || controls.some(item => inScope(item) && needsTubeConfirmation(item)))) continue;
    if (precheck && tubeOnly && (needsTubeConfirmation(control) || entries.some(needsTubeConfirmation))) continue;
    const cents = entries.map(item => {
      const value = supplierAmountCents(item.amount);
      return value !== null && (item.adjustmentType === "return_adjustment" || item.lineType === "return") ? -Math.abs(value) : value;
    });
    const expected = cents.reduce((sum, n) => sum + n, 0);
    // For a combined footer the operator has already separated the return
    // and the server reconciles their sum with the immutable printed total.
    const reported = supplierAmountCents(tubeOnly && !isMixedTubeDeduction(control) ? control.supplierReportedAmount : control.amount);
    const printed = (returnOnly || tubeOnly) && reported !== null ? -Math.abs(reported) : reported;
    if (printed === null || !cents.length || cents.includes(null) || expected !== printed) {
      const detail = printed === null || !cents.length || cents.includes(null) ? "缺少可核对金额"
        : `票面 ${(printed / 100).toFixed(2)} 元，计算 ${(expected / 100).toFixed(2)} 元，差额 ${((printed - expected) / 100).toFixed(2)} 元`;
      issues.push({ id: `check-${control.id}`, severity: "error", severityLabel: "阻断",
        message: `${control.sourceSheet || ""} 第 ${control.sourceRow || "?"} 行合计核对失败，${detail}，请核实后重新上传。` });
    }
  }
  return issues;
}
