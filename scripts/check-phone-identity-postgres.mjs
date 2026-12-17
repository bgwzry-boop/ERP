import assert from "node:assert/strict";
import { startLivePostgres, stopLivePostgres } from "./postgres-live/runtime.mjs";
import { closeSharedPostgresPools } from "../server/postgresPoolClient.mjs";
import { createPostgresCoreWorkspaceReadRepository } from "../server/coreWorkspaceReadRepository.mjs";
import { createPostgresRuntimeIdentityRepository, mergeRuntimeIdentityStateIntoWorkspace } from "../server/runtimeIdentityRepository.mjs";
import { createPhoneIdentityCommandService } from "../server/services/phoneIdentityCommandService.mjs";
import { getRolePermissionSet } from "../shared/auth/roleCatalog.js";

// Always uses the disposable database created here. Every step re-reads from PostgreSQL.
const runtime = await startLivePostgres();
try {
  const authSecret = crypto.randomUUID();
  const phone = "13800000026";
  const sent = [];
  const employeeId = "EMP-TEST-77";
  const operatorId = "TEST-PERSONNEL-ADMIN";
  const roles = ["management", "finance"];
  const permissions = getRolePermissionSet(roles);
  const operatorPermissions = [...permissions.buttonPermissions, ...permissions.actionPermissions];
  const service = createPhoneIdentityCommandService({
    buildOperationLog: (_, input) => ({ id: "LOG-" + crypto.randomUUID(), occurredAt: new Date().toISOString(), ...input }),
  });
  runtime.runPsql("INSERT INTO employees(id,biz_no,name,role_name) VALUES ('EMP-TEST-77','EMP-TEST-77','测试员工','办公室')");
  const databaseUrl = runtime.resolveLiveDatabaseUrl();
  const core = createPostgresCoreWorkspaceReadRepository({ databaseUrl });
  async function read() {
    const runtimeIdentityRepository = createPostgresRuntimeIdentityRepository({ databaseUrl });
    const state = {
      employees: (await core.loadState()).employees,
      runtimeIdentityRepository,
      securityPolicy: { strictAuth: true, authSecret, phoneRegistrationEnabled: true, allowSeedUsers: false },
      // A provider can accept the request without returning a delivery reference.
      phoneVerificationSender: async (message) => { sent.push(message); },
    };
    mergeRuntimeIdentityStateIntoWorkspace(state, await runtimeIdentityRepository.loadState());
    return state;
  }
  const initial = await read();
  initial.users.push({
    id: operatorId, userId: operatorId, displayName: "测试管理员", loginName: "test.admin",
    source: "master_data_import_review", roles, defaultRole: "management", enabled: true, loginEnabled: true,
  });
  await initial.runtimeIdentityRepository.saveState({ workspace: initial });
  const request = await service.requestRegistrationCode({ workspace: await read(), body: { phone } });
  assert.equal(request.statusCode, 202);
  const registered = await service.completeRegistration({
    workspace: await read(), body: { phone, code: sent[0].verificationCode, displayName: "测试员工" },
  });
  assert.equal(registered.statusCode, 201);
  const userId = registered.response.user.userId;
  const findUser = (state) => state.users.find((user) => user.userId === userId);
  const reviewers = await Promise.all([read(), read()]);
  assert.equal(findUser(reviewers[0]).registrationStatus, "pending_assignment");
  assert.deepEqual(findUser(reviewers[0]).roles, []);
  const results = await Promise.allSettled(reviewers.map((workspace) => service.assignRegistration({
    workspace, userId, operatorId, operatorPermissions,
    body: { employeeId, roleKey: "warehouse", roleKeys: ["warehouse"], confirmed: true },
  })));
  assert.equal(results.filter((result) => result.value?.statusCode === 200).length, 1);
  assert.equal(results.filter((result) => result.reason?.code === "RUNTIME_IDENTITY_CONFLICT").length, 1);
  const active = await read();
  assert.equal(findUser(active).registrationStatus, "active");
  assert.deepEqual(findUser(active).roles, ["warehouse"]);
  assert.equal(findUser(active).employeeId, employeeId);
  assert.equal(active.employees.find((employee) => employee.id === employeeId)?.userId, userId);
  assert.equal(active.operationLogs.filter((log) => log.targetId === userId && log.action === "phone_registration_assigned_to_employee").length, 1);
  assert.equal((await service.requestLoginCode({ workspace: active, body: { phone } })).statusCode, 202);
  const login = await service.loginWithPhoneCode({ workspace: await read(), body: { phone, code: sent[1].verificationCode } });
  assert.equal(login.statusCode, 200);
  assert.deepEqual(login.response.permissions.roles, ["warehouse"]);
  console.log("PASS PostgreSQL phone registration: no delivery reference, pending isolation, two reviewers, one grant, one audit, fresh OTP login.");
} finally {
  await closeSharedPostgresPools();
  await stopLivePostgres(runtime);
}
