import assert from "node:assert/strict";
import { buildXlsxWorkbookFromWorksheets } from "../src/domain/xlsxWorkbook.js";
import {
  precheckRawMaterialSupplierStatementWorkbook,
  normalizeRawMaterialSupplierStatementWorkbook,
} from "../src/domain/rawMaterialSupplierStatementImport.js";
import { initialRawMaterialInbounds } from "../src/data/fixtures.js";

await checkBaihouStatementImport();
await checkBeichenStatementImport();
checkUnnumberedRolls();
checkGroupedRolls();
checkAmountOnlyReceipts();
checkMissingSupplierDocumentNumberCandidateMatching();
checkHistoricalBalanceAdjustmentReference();

console.log("raw-material supplier statement import check passed");

async function checkBaihouStatementImport() {
  const workbook = buildXlsxWorkbookFromWorksheets({
    title: "白侯 7 月对账单",
    worksheets: [
      {
        name: "对账单",
        columns: [90, 110, 110, 130, 80, 60, 70, 70, 70, 70, 70, 80, 70, 80],
        rows: [
          ["制单日期", "单号", "客户名称", "商品名称", "颜色", "数量", "重1", "重2", "重3", "重4", "重5", "总重", "单价", "金额"],
          ["2026-07-04", "BH-240704-015", "虎门工厂", "白色无纺布", "本白", 3, 106.2, 105.8, 106.8, "", "", 318.8, 8.6, 2741.68],
          ["减退货减纸管合计", "", "", "", "", 3, "", "", "", "", "", -10.5, "", -90.3],
        ],
      },
    ],
  });
  const result = await precheckRawMaterialSupplierStatementWorkbook({
    bytes: workbook,
    fileName: "baihou-2026-07.xlsx",
    supplierName: "白侯无纺布",
    existingInbounds: initialRawMaterialInbounds,
    importedAt: "2026-07-04T06:00:00.000Z",
  });

  assert.equal(result.version, "p0-raw-material-supplier-statement-import-v1");
  assert.equal(result.adapter.key, "baihou", "Baihou workbook should use Baihou adapter");
  assert.equal(result.summary.rowCount, 3, "重1-重3 should become three roll-level rows");
  assert.equal(result.summary.matchedRowCount, 3, "Baihou rows should match the ERP inbound by supplier document no");
  assert.equal(result.summary.adjustmentCount, 1, "Baihou footer should become a review adjustment");
  assert.equal(result.summary.totalWeightKg, 318.8, "Baihou roll weights should sum to original total");
  assert.equal(result.rows.every((row) => row.matchedInboundId === "RMI-0704-002"), true);
  assert.equal(result.rows[0].rollLabel, "重1");
  assert.equal(result.rows[0].amount, 913.32, "Baihou amount should be allocated by roll weight");
  assert.match(result.adjustments[0].label, /纸管|减退货/, "Baihou footer should preserve tube deduction context");
  assert.equal(result.adjustments[0].adjustmentType, "paper_tube_deduction", "Baihou tube footer should be classified");
  assert.equal(result.adjustments[0].amount, -10.5, "Baihou tube deduction should use configured 3.5 yuan per piece");
  assert.equal(result.adjustments[0].supplierReportedAmount, -90.3, "supplier footer total should remain visible for review");
  assert.equal(result.adjustments[0].calculatedAmount, -10.5, "configured tube deduction calculation should be preserved");
  assert.equal(result.adjustments[0].calculationBasis.quantity, 3, "tube deduction should read piece count from quantity column");
  assert.equal(result.adjustments[0].calculationBasis.unitRate, 3.5, "tube deduction should use supplier rule unit rate");
  assert.equal(result.adjustments[0].calculationStatus, "different", "mixed footer should flag supplier total mismatch");
  assert(
    result.issues.some((issue) => issue.message.includes("纸管扣项") && issue.message.includes("供应商 footer 金额 -90.3")),
    "mixed tube/return footer should add a manual split warning",
  );
}

async function checkBeichenStatementImport() {
  const workbook = buildXlsxWorkbookFromWorksheets({
    title: "北陈 7 月每日发货明细",
    worksheets: [
      {
        name: "每日发货明细",
        columns: [90, 110, 110, 130, 110, 70, 60, 110, 80, 70, 80],
        rows: [
          ["日期", "单号", "客户名称", "商品名称", "规格", "颜色", "数量", "批号", "总重", "单价", "金额"],
          ["2026-07-04", "BC-240704-029", "虎门工厂", "黑色加长提手", "5cm*加长提", "黑", 4, "批号BC029-1", 0, 0.18, 720],
          ["退货明细"],
          ["日期", "单号", "客户名称", "商品名称", "规格", "颜色", "数量", "批号", "总重", "单价", "金额"],
          ["2026-07-05", "BC-240704-RET", "虎门工厂", "黑色加长提手", "5cm*加长提", "黑", 1, "批号BC029-4", 0, 0.18, 180],
        ],
      },
      {
        name: "每日发货统计",
        rows: [
          ["日期", "发货件数", "发货金额"],
          ["2026-07-04", 4, 720],
        ],
      },
    ],
  });
  const result = await precheckRawMaterialSupplierStatementWorkbook({
    bytes: workbook,
    fileName: "beichen-2026-07.xlsx",
    supplierName: "北陈辅料",
    existingInbounds: [
      { ...initialRawMaterialInbounds.find(row => row.id === "RMI-0704-003"), status: "已贴标/可用库存" },
      { id: "RETURN-BC", supplierName: "北陈", documentDirection: "supplier_return", status: "退货单已复核", deliveryNoteNo: "BC-240704-RET", amount: -180 },
    ],
    importedAt: "2026-07-04T06:00:00.000Z",
  });

  assert.equal(result.adapter.key, "beichen", "Beichen workbook should use Beichen adapter");
  assert.equal(result.summary.rowCount, 2, "Beichen detail and return segment should become two normalized rows");
  assert.equal(result.summary.returnRowCount, 1, "Beichen shifted return segment should be recognized");
  assert.equal(result.summary.matchedRowCount, 2, "Beichen rows should match by document no or batch no");
  assert.equal(result.rows[0].productName, "黑色加长提手", "supplier wording should remain intact as reconciliation evidence");
  assert.equal(result.rows[0].matchedRollId, "RM-240704-003-01", "Beichen batch no should match roll label");
  assert.equal(result.rows[1].lineType, "return", "Beichen return row should keep return type");
  assert.equal(result.rows[1].amount, -180, "positive printed return magnitude should normalize to negative direction");
  assert.equal(result.summary.totalAmount, 540, "Shipment and return amount should net in summary");
}

function checkUnnumberedRolls() {
  const supplierName = "人意";
  const normalize = (weights, billed) => normalizeRawMaterialSupplierStatementWorkbook({
    sheets: [{ name: "月结", rows: [
      { rowNumber: 1, cells: ["日期", "单号", "商品名称", "颜色", "数量", "总重", "单价", "金额"] },
      ...billed.map((weight, index) => ({ rowNumber: index + 2, cells: ["2026-09-03", "D1", "布料",
        weight === 20 ? "海兰" : "米黄", 1, weight, 1, weight] })),
    ] }],
  }, { supplierName, existingInbounds: [{ id: "IN", supplierName, deliveryNoteNo: "D1", status: "已入库",
    totalWeightKg: weights.reduce((sum, value) => sum + value, 0),
    rolls: weights.map((weight, index) => ({ id: "R" + index, originalWeightKg: weight, weightKg: 1, supplierRollNo: "OCR待核对" + index })) }] });
  const regular = normalize([20, 80], [20, 80]);
  assert.deepEqual(regular.rows.map(row => row.matchedRollId), ["R0", "R1"]);
  assert.notEqual(regular.summary.status, "blocked");
  for (const extra of [20, 80]) assert.equal(normalize([20, 80], [20, 80, extra]).summary.status, "blocked");
  assert.notEqual(normalize([20, 80], [100]).summary.status, "blocked", "one full receipt row is valid");
  for (const billed of [[100, 20, 80], [100, 100], [80, 20, 100]]) {
    const repeated = normalize([20, 80], billed);
    assert.equal(repeated.summary.status, "blocked");
    assert.ok(repeated.issues.some(issue => /合计 200 kg，超过原单 100 kg/.test(issue.message)));
  }
  const equal = normalize([20, 20], [20, 20]);
  assert.notEqual(equal.summary.status, "blocked", "two different rolls can legitimately weigh the same");
  assert.deepEqual(equal.rows.map(row => row.matchedRollId), ["", ""], "ambiguous matches must not invent roll numbers");
  assert.equal(normalize([20, 20], [20, 20, 20]).summary.status, "blocked");
}

function checkGroupedRolls() {
  const supplierName = "合计行测试厂";
  const normalize = (weights, billed) => normalizeRawMaterialSupplierStatementWorkbook({
    sheets: [{ name: "月结", rows: [
      { rowNumber: 1, cells: ["日期", "单号", "商品名称", "数量", "总重", "单价", "金额"] },
      ...billed.map(([count, kg], index) => ({ rowNumber: index + 2,
        cells: ["2026-09-03", kg < 0 ? "RET" : "D1", "布料", count, kg, 10, kg * 10] })),
    ] }],
  }, { supplierName, existingInbounds: [
    { id: "IN", supplierName, deliveryNoteNo: "D1", status: "已入库",
      totalWeightKg: weights.reduce((sum, kg) => sum + kg, 0),
      rolls: weights.map((originalWeightKg, index) => ({ id: "R" + index, originalWeightKg, weightKg: 1 })) },
    { id: "RET", supplierName, deliveryNoteNo: "RET", documentDirection: "supplier_return",
      status: "退货单已复核", totalWeightKg: -10, amount: -100 },
  ] });
  const mixed = normalize([20, 30, 50], [[2, 50], [1, 50], [-1, -10]]);
  assert.notEqual(mixed.summary.status, "blocked");
  assert.equal(mixed.summary.totalAmount, 900);
  assert.deepEqual(mixed.rows.map(row => row.matchedRollId), ["", "R2", ""]);
  for (const [weights, billed] of [
    [[20, 30, 50], [[2, 50], [2, 50]]],
    [[20, 30, 50, 100], [[2, 50], [2, 50], [-1, -10]]], // enough rolls and kg, but only one valid pair
    [[20, 30, 50], [[2, 20], [1, 20]]],
    [[20, 30, 50], [[2, 50], [1, 20]]], // the individual roll is already in the subtotal
    [[20, 30, 50], [[1.5, 50], [1, 50]]],
  ]) assert.equal(normalize(weights, billed).summary.status, "blocked", JSON.stringify({ weights, billed }));
  assert.equal(normalize([20, 30, 70], [[2, 50], [1, 70]]).summary.status, "passed");
  assert.equal(normalize([10, 20, 30, 40], [[2, 50], [2, 50]]).summary.status, "passed");
  assert.equal(normalize([20, 20, 20, 20], [[2, 40], [2, 40]]).summary.status, "passed");
  assert.equal(normalize(Array(200).fill(20), [[200, 4000]]).summary.status, "passed");
  assert.equal(normalize(Array(200).fill(20), [[100, 2000], [100, 2000]]).summary.status, "passed");
  const ambiguous = Array.from({ length: 200 }, (_, index) => index + 1);
  assert.equal(normalize(ambiguous, [[100, 5050], [100, 15050]]).summary.status, "blocked",
    "large ambiguous invoices require roll detail instead of unbounded subset searches");
}

function checkAmountOnlyReceipts() {
  const supplierName = "金额明细测试厂";
  const make = (id, batches) => ({
    id, supplierName, deliveryNoteNo: id, status: "已入库", totalWeightKg: 20 * batches.length, amount: 200 * batches.length,
    rolls: batches.map((supplierRollNo, index) => ({ id: id + "-" + index, supplierRollNo, originalWeightKg: 20 })),
  });
  const existingInbounds = [make("A", [""]), make("B", ["B1", "B2"]), make("C", [""])];
  const check = (...lines) => normalizeRawMaterialSupplierStatementWorkbook({
    sheets: lines.map(([no, kg, batch, amount = 200], index) => ({
      name: "月结" + index, rows: [
        { rowNumber: 1, cells: ["日期", "单号", "商品名称", "数量", "金额", "总重", "批号"] },
        { rowNumber: 2, cells: ["2026-09-03", no, "布料", 1, amount, kg ?? "", batch ?? ""] },
      ],
    })),
  }, { supplierName, existingInbounds });
  const twice = check(["A"], ["A"]);
  assert.equal(twice.summary.status, "blocked");
  assert.ok(twice.issues.some(item => item.message.includes("月结0第 2 行") && item.message.includes("批号")));
  for (const other of [["A", 20], ["A", 0, "OCR待核对1", 100], ["A", "", "未核实"]]) {
    assert.equal(check(["A"], other).summary.status, "blocked");
    assert.equal(check(other, ["A"]).summary.status, "blocked");
  }
  assert.equal(check(["A"]).summary.status, "passed");
  assert.equal(check(["A"], ["C"]).summary.status, "passed");
  assert.equal(check(["B", 0, "B1"], ["B", 0, "B2"]).summary.status, "passed");
  assert.equal(check(["B", 0, "B1"], ["B", 0, "B1"]).summary.status, "blocked");
  assert.equal(check(["B", 0, "B1"], ["B"]).summary.status, "blocked");
  assert.equal(check(["B", 40], ["B", 0, "B1"]).summary.status, "blocked");
  assert.equal(check(["B", 20], ["B", 0, "B2"]).summary.status, "passed");
}

function checkMissingSupplierDocumentNumberCandidateMatching() {
  const workbook = {
    sheets: [
      {
        name: "宏尚月结",
        rows: [
          { rowNumber: 1, cells: ["日期", "客户名称", "商品名称", "规格", "颜色", "数量", "总重", "单价", "金额"] },
          { rowNumber: 2, cells: ["2026-07-04", "虎门工厂", "无纺布卷料", "78*90g*1500m", "大红", "2", "212.4", "9", "1911.6"] },
        ],
      },
    ],
  };
  const result = normalizeRawMaterialSupplierStatementWorkbook(workbook, {
    fileName: "hongshang-no-doc.xlsx",
    supplierName: "宏尚布业",
    existingInbounds: initialRawMaterialInbounds.map(row => row.id === "RMI-0704-001"
      ? { ...row, status: "已复核待打印标签" } : row),
    importedAt: "2026-07-04T06:00:00.000Z",
  });

  assert.equal(result.adapter.key, "generic", "missing supplier document number sample should use generic adapter");
  assert.equal(result.summary.rowCount, 1);
  assert.notEqual(result.summary.status, "blocked", "missing supplier document number must not block import precheck");
  assert.equal(result.rows[0].documentNo, "", "supplier document number may be blank");
  assert.equal(result.rows[0].matchingStatus, "candidate", "ERP should still produce candidate matching without supplier document no");
  assert.equal(result.rows[0].matchedInboundId, "RMI-0704-001", "candidate should use supplier/spec/color/weight evidence");
}

function checkHistoricalBalanceAdjustmentReference() {
  const workbook = {
    sheets: [
      {
        name: "宏尚月结",
        rows: [
          { rowNumber: 1, cells: ["日期", "客户名称", "商品名称", "规格", "颜色", "数量", "总重", "单价", "金额"] },
          { rowNumber: 2, cells: ["2026-07-04", "虎门工厂", "无纺布卷料", "78*90g*1500m", "大红", "2", "212.4", "9", "1911.6"] },
          { rowNumber: 3, cells: ["历史欠款余额", "", "", "", "", "", "", "", "300"] },
        ],
      },
    ],
  };
  const result = normalizeRawMaterialSupplierStatementWorkbook(workbook, {
    fileName: "hongshang-balance.xlsx",
    supplierName: "宏尚布业",
    existingInbounds: initialRawMaterialInbounds,
    importedAt: "2026-07-04T06:00:00.000Z",
  });

  assert.equal(result.adjustments.length, 1, "history balance row should become one adjustment reference");
  assert.equal(result.adjustments[0].adjustmentType, "reference_balance");
  assert.equal(result.adjustments[0].isCurrentPeriod, false, "history balance must not enter current payable draft");
  assert.equal(result.adjustments[0].amount, 300);
  assert.match(result.adjustments[0].note, /仅作参考/, "history balance note should explain payable exclusion");
}
