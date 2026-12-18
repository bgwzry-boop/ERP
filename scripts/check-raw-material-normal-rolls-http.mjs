import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiServer } from "../server/apiServer.mjs";
import { createRuntimeSession } from "../server/authSeed.mjs";
import { createLocalRawMaterialInboundRepository } from "../server/rawMaterialInboundRepository.mjs";
import { createLocalRuntimeIdentityRepository } from "../server/runtimeIdentityRepository.mjs";
import { createOfficeRawMaterialActions } from "../src/app/createOfficeRawMaterialActions.js";
import { evaluateOfficeNormalRollCompletion, receivingReceiptTab } from "../src/domain/officeRawMaterialInboundFlow.js";
import { submitInboundAction } from "../src/features/raw-materials/submitInbound.js";
import { updateOfficeRawMaterialInboundAction } from "../src/services/officeRawMaterialApiClient.js";
import { closeTestServer, getTestServerBaseUrl, listenTestServer } from "./helpers/apiIntegrationTestHarness.mjs";
import { withLocalRepositoryFixture } from "./helpers/localRepositoryFixture.mjs";

const storageRoot = mkdtempSync(join(tmpdir(), "erp-normal-rolls-"));
const authSecret = "isolated-normal-rolls-http-test";
const users = ["office", "driver"].map(role => ({
  userId: "VERIFY-" + role, displayName: role, roles: [role], defaultRole: role, loginName: "verify." + role,
  enabled: true, loginEnabled: true, passwordHash: "fixture", passwordStatus: "active", sessionVersion: 1,
}));
const receipt = {
  id: "RMI-BATCH", revision: 1, documentDirection: "supplier_delivery", status: "已复核待打印标签",
  supplierName: "测试原料厂", factoryColor: "黑色", spec: "78*90*1500", rollCount: 12,
  rolls: Array.from({ length: 12 }, (_, i) => ({ id: "RM-BATCH-" + (i + 1), weightKg: 80 + i,
    labelStatus: "待打印标签", inventoryStatus: "不可用", widthCm: 90 })),
};
const runtimeIdentityRepository = createLocalRuntimeIdentityRepository({ storageRoot });
runtimeIdentityRepository.saveState({ workspace: { users, revokedSeedSessions: [] } });
createLocalRawMaterialInboundRepository({ storageRoot }).loadState({ seedInbounds: [receipt] });
const server = createApiServer(withLocalRepositoryFixture({
  runtimeMode: "test", strictAuth: true, authSecret, runtimeIdentityRepository, runtimeStorageRoot: storageRoot,
  rawMaterialInboundRepositoryOptions: { storageRoot },
}));
try {
  await listenTestServer(server);
  const options = { apiBaseUrl: getTestServerBaseUrl(server) + "/api", serverRequired: true };
  const credentials = user => ({ session: createRuntimeSession(user.userId, { authSecret, sessionVersion: 1 }) });
  const rawMaterialInboundsRef = { current: [receipt] };
  let toast = "";
  const { updateRawMaterialInbound } = createOfficeRawMaterialActions({
    allowLocalFallback: false, guardUiAction: () => true, rawMaterialInboundsRef,
    currentUser: users[0], currentUserId: users[0].userId, authState: credentials(users[0]),
    api: { updateOfficeRawMaterialInboundAction: request => updateOfficeRawMaterialInboundAction(request, options) },
    setRawMaterialInbounds: update => { rawMaterialInboundsRef.current = update(rawMaterialInboundsRef.current); },
    setToast: value => { toast = value; }, setRawMaterialInboundMeta() {}, setSelectedRawMaterialInboundId() {},
  });
  const printed = await submitInboundAction(updateRawMaterialInbound, receipt, "打印卷标");
  assert.equal(printed?.status, "已打印待贴标", toast);
  const isolated = await submitInboundAction(updateRawMaterialInbound, printed, "确认贴标入库", {
    rollId: printed.rolls[3].id, expectedLabelVersion: 1, matchResult: "mismatched", verificationNote: "重量不符",
  });
  assert.equal(isolated?.status, "待贴标，1卷异常", toast);
  assert.equal(receivingReceiptTab(isolated), "异常");
  const { payload } = evaluateOfficeNormalRollCompletion(isolated);
  const action = "本单已贴齐/一键入库";
  const send = (user, body) => updateOfficeRawMaterialInboundAction({ authState: credentials(user),
    action, inboundId: receipt.id, expectedRevision: isolated.revision, ...body }, options);
  assert.equal((await send(users[1], payload)).error?.status, 403);
  assert.equal((await send(users[0], {})).error?.status, 409);
  assert.equal((await send(users[0], { confirmedNormalRolls: payload.confirmedNormalRolls.slice(1) })).error?.status, 409);
  const request = { ...payload, idempotencyKey: "normal-rolls-signed-test" };
  const result = await submitInboundAction(updateRawMaterialInbound, isolated, action, request);
  assert.equal(result?.revision, isolated.revision + 1, toast);
  assert.doesNotMatch(toast, /整单贴齐/u);
  assert.equal(result.rolls.filter(roll => roll.inventoryStatus === "可用").length, 11);
  assert.deepEqual(result.rolls[3], isolated.rolls[3]);
  assert.equal(receivingReceiptTab(result), "异常");
  const retry = await submitInboundAction(updateRawMaterialInbound, isolated, action, request);
  assert.equal(retry?.revision, result.revision, toast);
  assert.equal((await send(users[0], payload)).error?.status, 409);
  const stored = createLocalRawMaterialInboundRepository({ storageRoot }).loadState().rawMaterialInbounds[0];
  assert.equal(stored.revision, result.revision);
  assert.equal(stored.rolls[3].inventoryStatus, "待确认");
  assert.equal(stored.rolls[3].labelVerification.note, "重量不符");
  assert.equal(stored.rolls.filter(roll => roll.inventoryStatus === "可用").length, 11);
  console.log("PASS signed HTTP: 12 printed rolls, one isolated, 11 admitted once, protected by permission, revision and exact label list.");
} finally {
  await closeTestServer(server);
  rmSync(storageRoot, { recursive: true, force: true });
}
