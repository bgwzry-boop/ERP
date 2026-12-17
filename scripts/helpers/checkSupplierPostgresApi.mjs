import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const reviewed = await request("office", route + "/confirm-review", { decision: "一致" });
    // The API process does not yet know that another workstation reviewed a return.
    await seedSources([credit]);
    const changed = await request("office", route + "/confirm-statement", {}, 409);
    assert.equal(changed.code, "RAW_MATERIAL_SUPPLIER_RETURNS_CHANGED");
    await closeTestServer(server);
    await start();
    const refreshed = await request("office", route + "/confirm-statement", {}, 409);
    assert.equal(refreshed.code, "RAW_MATERIAL_SUPPLIER_RETURNS_CHANGED");
    const corrected = await request("office", route + "/set-period", { ...period, expectedRevision: reviewed.review.revision });
    assert.deepEqual(corrected.review.addedSupplierReturnIds, [credit.id]);
    await request("office", route + "/confirm-review", { decision: "一致" });
    await request("office", route + "/confirm-statement", {});
    await request("office", route + "/generate-payable", {}, 403);
    const payable = await request("finance", route + "/generate-payable", {});
    assert.equal(payable.review.supplierPayableDraft.payableAmount, 75);
    const pay = route + "/confirm-payment";
    const partial = { paidAmount: 30, paymentReferenceNo: "ISO-REF-001", paymentMethod: "银行转账" };
    await request("office", pay, partial, 403);
    await request("finance", pay, { paidAmount: 30 }, 422);
    const premature = await request("finance", pay, { ...partial, roundingAmount: 1 }, 409);
    assert.equal(premature.code, "RAW_MATERIAL_SUPPLIER_PAYMENT_ROUNDING_NOT_FINAL");
    assert.match(premature.message, /付清.*75[.]00 元/);
    const firstKey = randomUUID();
    const first = await request("finance", pay, partial, 200, firstKey);
    assert.equal(first.review.supplierPayableRemaining, 45);
    const replay = await request("finance", pay, partial, 200, firstKey);
    assert.equal(replay.operationLogId, first.operationLogId);
    assert.equal((await request("finance", pay, partial, 409)).code, "RAW_MATERIAL_SUPPLIER_PAYMENT_REFERENCE_USED");
    const overpaid = await request("finance", pay, { paidAmount: 45.01, paymentVoucherNo: "ISO-REF-002" }, 409);
    assert.equal(overpaid.code, "RAW_MATERIAL_SUPPLIER_PAYMENT_EXCEEDS_REMAINING");
    assert.match(overpaid.message, /超过剩余应付 45[.]00 元/);
    const final = await request("finance", pay, { paidAmount: 44.5, roundingAmount: 0.5, paymentVoucherNo: "ISO-REF-002" });
    assert.equal(final.review.paymentStatus, "已确认付款");
    const closed = await request("finance", pay, partial, 409);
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
