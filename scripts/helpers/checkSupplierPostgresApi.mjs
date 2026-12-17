import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildXlsxWorkbookFromWorksheets } from "../../src/domain/xlsxWorkbook.js";
import { precheckRawMaterialSupplierStatementWorkbook } from "../../src/domain/rawMaterialSupplierStatementImport.js";
import { createApiServer } from "../../server/apiServer.mjs";
import { hashRuntimeUserPassword } from "../../server/authSeed.mjs";
import { createPostgresRawMaterialInboundRepository } from "../../server/rawMaterialInboundRepository.mjs";
import { createPostgresRawMaterialSupplierStatementReviewRepository } from "../../server/rawMaterialSupplierStatementReviewRepository.mjs";
import { withLocalRepositoryFixture } from "./localRepositoryFixture.mjs";
import { closeTestServer, getTestServerBaseUrl, listenTestServer, requestJson } from "./apiIntegrationTestHarness.mjs";

// Called only inside the disposable PostgreSQL test. Real HTTP handlers, signed
// runtime accounts, and financial writes. No external banking/provider calls.
export async function checkSupplierPostgresApi({ pool, postgresClient, seedSources }) {
  const authSecret = randomBytes(32).toString("hex");
  const password = randomBytes(24).toString("hex");
  const users = ["office", "finance", "warehouse"].map(role => {
    const userId = "ISOLATED-SUPPLIER-" + role;
    return { userId, loginName: "fixture." + role, displayName: "测试" + role,
      defaultRole: role, department: role, roles: [role], enabled: true, loginEnabled: true,
      passwordHash: hashRuntimeUserPassword(password, { userId, authSecret }), sessionVersion: 1 };
  });
  for (const user of users) await pool.query("INSERT INTO users(id,login_name,display_name,department) VALUES ($1,$2,$3,$4)",
    [user.userId, user.loginName, user.displayName, user.department]);
  const supplierName = "月结隔离供应商";
  const period = { periodStart: "2026-09-01", periodEnd: "2026-09-15" };
  const delivery = { id: "ISO-REC", deliveryNoteNo: "ISO-REC-01", supplierName, status: "已入库", receivedAt: "2026-09-03", totalWeightKg: 10,
    rolls: [{ id: "ISO-ROLL", supplierRollNo: "ISO-01", weightKg: 10, originalWeightKg: 10 }] };
  const row = { id: "ISO-1", documentNo: delivery.deliveryNoteNo, batchNo: "ISO-01", rollWeightKg: 10, amount: 100, documentDate: "2026-09-03" };
  const credit = { id: "ISO-RETURN", deliveryNoteNo: "ISO-RET-01", documentDirection: "supplier_return",
    supplierName, status: "退货单已复核", receivedAt: "2026-09-15", totalWeightKg: -2, amount: -25 };
  await seedSources([delivery, { ...credit, id: "ISO-OUTSIDE", deliveryNoteNo: "ISO-OUTSIDE", receivedAt: "2026-09-16" }]);
  const grouped = { ...delivery, id: "ISO-GROUP", supplierName: "合并明细测试厂", deliveryNoteNo: "GROUP-01",
    totalWeightKg: 100, amount: 1000, rolls: [20, 30, 50].map((weightKg, i) => ({ id: "GROUP-" + i, weightKg, originalWeightKg: weightKg })) };
  const older = { ...delivery, id: "ISO-OLD", supplierName: "待补账期测试厂", deliveryNoteNo: "OLD-01",
    rolls: [{ ...delivery.rolls[0], id: "OLD-ROLL" }] };
  const amountOnly = { ...delivery, id: "ISO-AMOUNT", supplierName: "无重量金额行测试厂", deliveryNoteNo: "AMOUNT-01",
    totalWeightKg: 20, amount: 200, rolls: [{ id: "AMOUNT-ROLL", weightKg: 20, originalWeightKg: 20 }] };
  await seedSources([grouped, older, amountOnly, { ...credit, supplierName: older.supplierName, id: "OLD-AUG",
    deliveryNoteNo: "OLD-AUG", receivedAt: "2026-08-31" }]);
  if (process.argv.includes("--supplier-browser")) {
    await seedSources([
      { ...delivery, id: "UI-RECEIPT", deliveryNoteNo: "UI-01", supplierName: "北陈",
        totalWeightKg: 100, rolls: [
          { id: "UI-ROLL-1", supplierRollNo: "OCR待核对1", supplierColor: "海兰", weightKg: 20, originalWeightKg: 20 },
          { id: "UI-ROLL-2", supplierRollNo: "OCR待核对2", supplierColor: "米黄", weightKg: 80, originalWeightKg: 80 },
        ] },
      { ...credit, id: "UI-RETURN", deliveryNoteNo: "UI-02", supplierName: "北陈", amount: -20 },
    ]);
  }
  const dir = await mkdtemp(join(tmpdir(), "erp-supplier-api-"));
  const headers = {};
  let server, origin;
  const request = async (actor, route, data, expectedStatus = 200, key = randomUUID()) => {
    const result = await requestJson(origin, route, { method: data ? "POST" : "GET", expectedStatus,
      headers: { "content-type": "application/json", ...(headers[actor] ?? {}), ...(data ? { "idempotency-key": key } : {}) },
      body: data ? JSON.stringify(data) : undefined });
    return result.body;
  };
  const start = async () => {
    server = createApiServer(withLocalRepositoryFixture({
      runtimeMode: "test", firstReleaseScope: "raw_material", seedSource: "synthetic",
      runtimeStorageRoot: dir, applyProductionEnvFile: false, strictAuth: true, authSecret,
      corsAllowedOrigins: ["https://supplier-first-release.invalid"],
      allowDefaultSeedUser: false, allowLegacyIdentityHeaders: false, allowActionPermissionOverride: false,
      runtimeIdentityRepository: { kind: "test_memory", loadState: async () => ({ users, revokedSeedSessions: [] }),
        saveState: async () => ({ savedUserCount: users.length, revokedSessionCount: 0 }) },
      rawMaterialInboundRepository: createPostgresRawMaterialInboundRepository({ postgresClient }),
      rawMaterialSupplierStatementReviewRepository: createPostgresRawMaterialSupplierStatementReviewRepository({ postgresClient }),
    }));
    await server.ready;
    await listenTestServer(server);
    origin = getTestServerBaseUrl(server);
    assert.equal(new URL(origin).hostname, "127.0.0.1");
    assert.equal(["4174", "8787"].includes(new URL(origin).port), false);
    const health = await request("", "/api/health");
    assert.equal(health.firstReleaseScope.scope, "raw_material_only");
    for (const user of users) {
      const login = await request("", "/api/auth/login", { loginName: user.loginName, password });
      assert.equal(login.session.sessionType, "runtime");
      headers[user.defaultRole] = { authorization: "Bearer " + login.session.accessToken };
    }
  };
  const path = "/api/raw-material-supplier-statement-reviews";
  try {
    await start();
    await request("", path, null, 401);
    await request("warehouse", path, null, 403);
    const amountLine = ["2026-09-03", amountOnly.deliveryNoteNo, "布料", 1, 200];
    const amountFile = { fileName: "amount-only.xlsx", supplierName: amountOnly.supplierName, ...period };
    const amountBytes = buildXlsxWorkbookFromWorksheets({ title: "月结", worksheets: [{ name: "月结",
      rows: [["日期", "单号", "商品名称", "数量", "金额"], amountLine, amountLine] }] });
    const { rows: amountRows } = await precheckRawMaterialSupplierStatementWorkbook({
      ...amountFile, bytes: amountBytes, existingInbounds: [amountOnly],
    });
    assert.deepEqual(amountRows.map(r => [r.quantity, r.amount, r.batchNo, r.rollWeightKg, r.totalWeightKg]),
      [[1, 200, "", null, null], [1, 200, "", null, null]]);
    // Strip all client issues and summary: the server must detect the duplicate itself.
    const rejectedAmount = await request("office", path, { ...amountFile, statementResult: { rows: amountRows } }, 422);
    assert.equal(rejectedAmount.code, "RAW_MATERIAL_SUPPLIER_DUPLICATE_ROLL");
    assert.equal((await pool.query("SELECT id FROM raw_material_supplier_statement_reviews WHERE supplier_name = $1",
      [amountOnly.supplierName])).rowCount, 0);
    const single = (await request("office", path, { ...amountFile, statementResult: { rows: amountRows.slice(0, 1) } })).review;
    assert.equal(single.summary.totalAmount, 200);
    // Seed only this disposable database, before the existing cold restart. Older
    // versions saved neither quantity nor a roll ID for document-only matches.
    const oldAmounts = ["draft", "reviewed"].map(reviewStatus => {
      const id = "ISO-AMOUNT-" + reviewStatus;
      return { ...single, id, reviewId: id, reviewStatus, status: reviewStatus === "draft" ? "待人工复核" : "已人工复核/一致",
        rows: amountRows.map(r => ({ ...r, quantity: undefined, matchedRollId: "", matchedInboundId: amountOnly.id, matchingStatus: "matched" })),
        summary: { ...single.summary, rowCount: 2, matchedRowCount: 2, shipmentRowCount: 2, totalAmount: 400 } };
    });
    for (const saved of oldAmounts) {
      await pool.query(`INSERT INTO raw_material_supplier_statement_reviews
        (id, supplier_name, file_name, status, review_status, payload_json) VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [saved.id, saved.supplierName, saved.fileName, saved.status, saved.reviewStatus, JSON.stringify(saved)]);
    }
    // Two rolls (20 + 30 kg) billed together weigh as much as the third roll.
    // The server must retain the count through saving, reload and confirmation.
    const uploadGrouped = async (billed, expectedStatus) => {
      const rows = [["日期", "单号", "商品名称", "颜色", "数量", "总重", "单价", "金额"],
        ...billed.map(([qty, kg]) => ["2026-09-03", grouped.deliveryNoteNo, "布料", "红色", qty, kg, 10, kg * 10])];
      const bytes = buildXlsxWorkbookFromWorksheets({ title: "月结", worksheets: [{ name: "月结", rows }] });
      const input = { fileName: "mixed.xlsx", supplierName: grouped.supplierName };
      const statementResult = await precheckRawMaterialSupplierStatementWorkbook({ ...input, bytes, existingInbounds: [grouped] });
      if (expectedStatus === 200) assert.notEqual(statementResult.summary.status, "blocked");
      return request("office", path, { ...input, ...period, statementResult }, expectedStatus);
    };
    const mixed = (await uploadGrouped([[2, 50], [1, 50]], 200)).review;
    assert.deepEqual(mixed.rows.map(row => [row.quantity, row.matchedRollId]), [[2, ""], [1, "GROUP-2"]]);
    for (const invalid of [[[1, 50], [1, 50]], [[2, 50], [2, 50]], [[2, 20], [1, 20]]]) {
      assert.equal((await uploadGrouped(invalid, 422)).code, "RAW_MATERIAL_SUPPLIER_DUPLICATE_ROLL");
    }
    await closeTestServer(server);
    await start();
    for (const saved of oldAmounts) {
      const draftState = saved.reviewStatus === "draft";
      const failure = await request("office", path + "/" + saved.id + (draftState ? "/confirm-review" : "/confirm-statement"),
        { expectedRevision: saved.revision, decision: draftState ? "一致" : undefined }, 422);
      assert.equal(failure.code, "RAW_MATERIAL_SUPPLIER_DUPLICATE_ROLL");
      const persisted = await pool.query("SELECT payload_json FROM raw_material_supplier_statement_reviews WHERE id = $1", [saved.id]);
      assert.deepEqual(persisted.rows[0].payload_json, JSON.parse(JSON.stringify(saved)));
    }
    const singlePath = path + "/" + single.reviewId;
    await request("office", singlePath + "/confirm-review", { expectedRevision: 1, decision: "一致" });
    await request("office", singlePath + "/confirm-statement", { expectedRevision: 2 });
    assert.equal((await request("finance", singlePath + "/generate-payable", { expectedRevision: 3 })).review.supplierPayableDraft.payableAmount, 200);
    const groupedPath = path + "/" + mixed.reviewId;
    await request("office", groupedPath + "/confirm-review", { expectedRevision: 1, decision: "一致" });
    await request("office", groupedPath + "/confirm-statement", { expectedRevision: 2 });
    const groupedPayable = await request("finance", groupedPath + "/generate-payable", { expectedRevision: 3 });
    assert.equal(groupedPayable.review.supplierPayableDraft.payableAmount, 1000);
    // A saved draft can predate the return. Cover both a stale API process
    // (transaction guard) and a restarted one (in-memory check).
    const legacyFile = { fileName: "old.xlsx", supplierName: older.supplierName,
      statementResult: { rows: [{ ...row, documentNo: older.deliveryNoteNo }] } };
    const pending = (await request("office", path, legacyFile)).review;
    const legacy = (await request("office", path, { ...legacyFile, fileName: "old-b.xlsx" })).review;
    const oldPath = path + "/" + legacy.reviewId;
    const checked = (await request("office", oldPath + "/confirm-review", { expectedRevision: 1, decision: "一致" })).review;
    await seedSources([{ ...credit, id: "OLD-SEP", deliveryNoteNo: "OLD-SEP", supplierName: older.supplierName }]);
    const checkMissingPeriod = async () => {
      const blocked = await request("office", path + "/" + pending.reviewId + "/confirm-review", { expectedRevision: 1, decision: "一致" }, 422);
      assert.equal(blocked.code, "RAW_MATERIAL_SUPPLIER_STATEMENT_PERIOD_REQUIRED");
      assert.equal((await request("office", oldPath + "/confirm-statement", { expectedRevision: 2 }, 422)).code, blocked.code);
    };
    await checkMissingPeriod();
    await closeTestServer(server);
    await start();
    await checkMissingPeriod();
    const fixed = await request("office", oldPath + "/set-period", { ...period, expectedRevision: checked.revision });
    assert.deepEqual(fixed.review.addedSupplierReturnIds, ["OLD-SEP"]);
    await request("office", oldPath + "/confirm-review", { expectedRevision: 3, decision: "一致" });
    await request("office", oldPath + "/confirm-statement", { expectedRevision: 4 });
    assert.equal((await request("finance", oldPath + "/generate-payable", { expectedRevision: 5 })).review.supplierPayableDraft.payableAmount, 75);
    const file = { ...period, fileName: "synthetic.xlsx", supplierName, statementResult: { rows: [row] } };
    const duplicate = await request("office", path, { ...file, statementResult: { rows: [row, { ...row, id: "ISO-2" }] } }, 422);
    assert.equal(duplicate.code, "RAW_MATERIAL_SUPPLIER_DUPLICATE_ROLL");
    const whole = { id: "ALL", documentNo: delivery.deliveryNoteNo, totalWeightKg: 10, amount: 100 };
    for (const rows of [[whole, row], [whole, { ...whole, id: "ALL-2" }]]) {
      assert.equal((await request("office", path, { ...file, statementResult: { rows } }, 422)).code,
        "RAW_MATERIAL_SUPPLIER_DUPLICATE_ROLL");
    }
    const draft = await request("office", path, file);
    const reviewId = draft.review.reviewId;
    const route = path + "/" + reviewId;
    assert.deepEqual(draft.review.addedSupplierReturnIds, []);
    const reviewed = await request("office", route + "/confirm-review", { expectedRevision: 1, decision: "一致" });
    // The API process does not yet know that another workstation reviewed a return.
    await seedSources([credit]);
    const changed = await request("office", route + "/confirm-statement", { expectedRevision: 2 }, 409);
    assert.equal(changed.code, "RAW_MATERIAL_SUPPLIER_RETURNS_CHANGED");
    await closeTestServer(server);
    await start();
    const refreshed = await request("office", route + "/confirm-statement", { expectedRevision: 2 }, 409);
    assert.equal(refreshed.code, "RAW_MATERIAL_SUPPLIER_RETURNS_CHANGED");
    const corrected = await request("office", route + "/set-period", { ...period, expectedRevision: reviewed.review.revision });
    assert.deepEqual(corrected.review.addedSupplierReturnIds, [credit.id]);
    const conflict = "RAW_MATERIAL_SUPPLIER_REVIEW_CONFLICT";
    for (const stale of [undefined, draft.review.revision, "3"]) {
      assert.equal((await request("office", route + "/confirm-review", { expectedRevision: stale, decision: "一致" }, 409)).code, conflict);
    }
    assert.equal((await request("office", path)).items.find(item => item.reviewId === reviewId).revision, corrected.review.revision);
    await request("office", route + "/confirm-review", { expectedRevision: 3, decision: "一致" });
    assert.equal((await request("office", route + "/confirm-statement", { expectedRevision: 2 }, 409)).code, conflict);
    await request("office", route + "/confirm-statement", { expectedRevision: 4 });
    assert.equal((await request("finance", route + "/generate-payable", { expectedRevision: 4 }, 409)).code, conflict);
    await request("office", route + "/generate-payable", { expectedRevision: 5 }, 403);
    const payable = await request("finance", route + "/generate-payable", { expectedRevision: 5 });
    assert.equal(payable.review.supplierPayableDraft.payableAmount, 75);
    const pay = route + "/confirm-payment";
    const partial = { expectedRevision: payable.review.revision, paidAmount: 30, paymentReferenceNo: "ISO-REF-001", paymentMethod: "银行转账" };
    await request("office", pay, partial, 403);
    await request("finance", pay, { expectedRevision: payable.review.revision, paidAmount: 30 }, 422);
    const premature = await request("finance", pay, { ...partial, roundingAmount: 1 }, 409);
    assert.equal(premature.code, "RAW_MATERIAL_SUPPLIER_PAYMENT_ROUNDING_NOT_FINAL");
    assert.match(premature.message, /付清.*75[.]00 元/);
    const firstKey = randomUUID();
    const first = await request("finance", pay, partial, 200, firstKey);
    assert.equal(first.review.supplierPayableRemaining, 45);
    const replay = await request("finance", pay, partial, 200, firstKey);
    assert.equal(replay.operationLogId, first.operationLogId);
    assert.equal((await request("finance", pay, { ...partial, paymentReferenceNo: "OLD-PAGE" }, 409)).code, conflict);
    assert.equal((await request("finance", pay, { ...partial, expectedRevision: first.review.revision }, 409)).code, "RAW_MATERIAL_SUPPLIER_PAYMENT_REFERENCE_USED");
    const overpaid = await request("finance", pay, { expectedRevision: first.review.revision, paidAmount: 45.01, paymentVoucherNo: "ISO-REF-002" }, 409);
    assert.equal(overpaid.code, "RAW_MATERIAL_SUPPLIER_PAYMENT_EXCEEDS_REMAINING");
    assert.match(overpaid.message, /超过剩余应付 45[.]00 元/);
    const final = await request("finance", pay, { expectedRevision: first.review.revision, paidAmount: 44.5, roundingAmount: 0.5, paymentVoucherNo: "ISO-REF-002" });
    assert.equal(final.review.paymentStatus, "已确认付款");
    const closed = await request("finance", pay, { ...partial, expectedRevision: final.review.revision }, 409);
    assert.equal(closed.code, "RAW_MATERIAL_SUPPLIER_PAYMENT_ALREADY_CONFIRMED");
    assert.match(closed.message, /已付清/);
    const after = (await request("finance", path)).items.find(item => item.reviewId === reviewId);
    assert.equal(after.supplierPaidTotal, 74.5);
    assert.equal(after.supplierRoundingTotal, 0.5);
    assert.equal(after.supplierPayableRemaining, 0);
    assert.equal(after.supplierPaymentRecords.length, 2);
    assert.equal(after.supplierPaymentRecords[1].paymentVoucherNo, "ISO-REF-002");
    assert.equal(after.inventoryEffect, "none");
    const audit = await pool.query("SELECT id,operator_id FROM operation_logs WHERE target_id = $1 AND action='confirm_raw_material_supplier_payment'", [reviewId]);
    assert.deepEqual(audit.rows.map(item => item.id).sort(), [first.operationLogId, final.operationLogId].sort());
    assert.ok(audit.rows.every(item => item.operator_id === "ISOLATED-SUPPLIER-finance"));
    if (process.argv.includes("--supplier-browser")) {
      const unnumbered = [{ id: "R1", documentNo: "UI-01", color: "海兰", totalWeightKg: 20, amount: 20 },
        { id: "R2", documentNo: "UI-01", color: "米黄", totalWeightKg: 80, amount: 80 }];
      const total = { id: "ALL", documentNo: "UI-01", totalWeightKg: 100, amount: 100 };
      for (const rows of [[...unnumbered, { ...unnumbered[0], id: "R3" }], [total, ...unnumbered], [total, { ...total, id: "ALL-2" }]]) {
        const repeated = await request("office", path, { ...period, supplierName: "北陈", fileName: "duplicate.xlsx",
          statementResult: { rows } }, 422);
        assert.equal(repeated.code, "RAW_MATERIAL_SUPPLIER_DUPLICATE_ROLL");
      }
      const { checkSupplierFirstReleaseBrowser } = await import("./checkSupplierFirstReleaseBrowser.mjs");
      await checkSupplierFirstReleaseBrowser({ origin, password, dir });
      const browserReview = (await request("finance", path)).items.find(item => item.supplierName === "北陈");
      assert.deepEqual(browserReview.rows.map(item => item.matchedRollId), ["UI-ROLL-1", "UI-ROLL-2"]);
      assert.equal(browserReview.supplierPaidTotal, 79);
      assert.equal(browserReview.supplierRoundingTotal, 1);
    }
    console.log("PASS first-release signed HTTP + PostgreSQL: 100 - 25 = 75, paid 30 + 44.50 + rounding 0.50, two payment audit entries.");
  } finally {
    await closeTestServer(server);
    await rm(dir, { force: true, recursive: true });
  }
}
