import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { createApiServer } from "../server/apiServer.mjs";
import { hashRuntimeUserPassword } from "../server/authSeed.mjs";
import { createLocalRuntimeIdentityRepository } from "../server/runtimeIdentityRepository.mjs";
import { withLocalRepositoryFixture } from "./helpers/localRepositoryFixture.mjs";
import { closeTestServer, getTestServerBaseUrl, listenTestServer } from "./helpers/apiIntegrationTestHarness.mjs";

// Real code generation, signed sessions and role checks. The only SMS transport
// captures synthetic test messages in memory. No live phone service or account.
const output = ".erp-local-storage/e2e/formal-phone-identity";
const origin = "https://formal-phone.invalid";
await mkdir(output, { recursive: true });
const temp = await mkdtemp(join(output, "run-"));
const bundle = join(temp, "bundle");
const browser = await chromium.launch();
const button = (page, name) => page.getByRole("button", { name, exact: true });
const phone = "13800000001";
const shot = async (page, name) => {
  await page.screenshot({ path: join(output, name + ".png"), animations: "disabled" });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
};

try {
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", bundle, "--emptyOutDir"], {
    env: { ...process.env, VITE_ERP_RUNTIME_MODE: "strict", VITE_ERP_API_BASE_URL: "/api",
      VITE_RAW_MATERIAL_FIRST_RELEASE: "true", VITE_ERP_STAGING_AUTH_BYPASS: "false" },
  });
  await run("disabled");
  await run("desktop-approval");
  await run("phone-approval");
  console.log("PASS formal signed phone flow: disabled by default, wrong codes, pending access, reviewer limits, explicit role, live refresh and OTP re-login. No real SMS.");
} finally {
  await browser.close();
  await rm(temp, { recursive: true, force: true });
}

async function run(scenario) {
  const enabled = scenario !== "disabled";
  const office = scenario === "desktop-approval";
  const storageRoot = join(temp, scenario);
  const authSecret = randomBytes(32).toString("hex");
  const password = randomBytes(20).toString("hex") + "A1";
  const runtimeIdentityRepository = createLocalRuntimeIdentityRepository({ storageRoot });
  const userId = "TEST-AUTH-ADMIN";
  const users = [{
    id: userId, userId, loginName: "test.admin", displayName: "隔离管理员", roles: ["management", "finance"],
    defaultRole: "management", enabled: true, loginEnabled: true, passwordStatus: "active", sessionVersion: 1,
    passwordHash: hashRuntimeUserPassword(password, { userId, authSecret }),
    permissionAllowlist: office ? ["statement.variance.record_delegated", "statement.write_off.record_delegated"] : [],
  }];
  runtimeIdentityRepository.saveState({ workspace: { users, revokedSeedSessions: [] } });
  const messages = [];
  const employees = ["pending_admin_review", "departed", "merged_duplicate"].map((profileStatus, i) => ({
    id: "EMP-TEST-" + i, name: i ? "不可绑定" : "测试员工", roleName: "办公室", profileStatus,
    baseHourlyWage: 444, updatedAt: "2026-01-01T10:00:00.000Z",
  }));
  const server = createApiServer(withLocalRepositoryFixture({
    runtimeMode: "test", strictAuth: true, applyProductionEnvFile: false, corsAllowedOrigins: [origin],
    firstReleaseScope: "raw_material_only", authSecret, runtimeIdentityRepository, runtimeStorageRoot: storageRoot,
    rawMaterialInboundRepositoryOptions: { storageRoot },
    coreWorkspaceReadRepository: { kind: "local_memory", async loadState() { return { employees }; } },
    phoneRegistrationEnabled: enabled,
    phoneVerificationSender: enabled ? async (message) => {
      assert.equal(message.phoneE164, "+86" + phone);
      messages.push(message);
      return { deliveryReference: "isolated-" + messages.length };
    } : undefined,
  }));
  await listenTestServer(server);
  const api = getTestServerBaseUrl(server);
  const pages = [], failures = [], writes = [], responses = [];
  async function open(width) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, isMobile: width < 500, hasTouch: width < 500, serviceWorkers: "block" });
    pages.push(page);
    page.setDefaultTimeout(6500);
    page.on("pageerror", (error) => failures.push(error.message));
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) { failures.push("external origin"); return route.abort(); }
      if (url.pathname === "/" || url.pathname.startsWith("/assets/")) {
        return route.fulfill({ path: join(bundle, url.pathname === "/" ? "index.html" : url.pathname) });
      }
      if (!url.pathname.startsWith("/api/")) return route.abort();
      if (request.method() !== "GET") writes.push(url.pathname);
      const response = await route.fetch({ url: api + url.pathname + url.search, maxRedirects: 0 });
      if (/\/registration-reviews|\/auth\/phone-/.test(url.pathname)) {
        const json = await response.json();
        if (json.verificationCode || JSON.stringify(json).includes("baseHourlyWage")) failures.push("unsafe projection");
        responses.push({ path: url.pathname, status: response.status(), roles: json.permissions?.roles, assignment: json.registrationReview });
      }
      return route.fulfill({ response });
    });
    await page.goto(origin + "/?phoneRegistrationEnabled=1");
    await page.locator("[name=loginName]").waitFor();
    return page;
  }
  async function passwordLogin(page) {
    await page.locator("[name=loginName]").fill("test.admin");
    await page.locator("[name=password]").fill(password);
    await button(page, "登录").click();
    await expect(button(page, "退出登录")).toBeVisible();
  }
  try {
    const staff = await open(office ? 390 : 1440);
    if (!enabled) {
      await passwordLogin(staff);
      await expect(button(staff, "注册审核")).toHaveCount(0);
      await button(staff, "退出登录").click();
      await expect(button(staff, "登录")).toBeVisible();
      await expect(button(staff, "员工注册")).toHaveCount(0);
      await expect(button(staff, "验证码登录")).toHaveCount(0);
      assert.equal(messages.length, 0);
      return;
    }
    await button(staff, "员工注册").click();
    await staff.getByLabel("姓名", { exact: true }).fill("测试员工");
    await staff.getByLabel("手机号", { exact: true }).fill(phone);
    await expect(button(staff, "获取验证码")).toBeEnabled();
    await shot(staff, scenario + "-register");
    await button(staff, "获取验证码").click();
    await expect(staff.getByRole("status")).toContainText("注册短信");
    const code = messages[0].verificationCode;
    await staff.locator("[name=code]").fill(code === "000000" ? "000001" : "000000");
    await button(staff, "提交注册").click();
    await expect(staff.getByRole("alert")).toContainText("验证码无效");
    await staff.locator("[name=code]").fill(code);
    await button(staff, "提交注册").click();
    await expect(button(staff, "刷新审核结果")).toBeVisible();
    await staff.reload();
    await button(staff, "刷新审核结果").click();
    await expect(staff.getByRole("status")).toContainText("仍在等待");
    await shot(staff, scenario + "-pending");
    await expect(staff.locator(".app-shell")).toHaveCount(0);
    assert.deepEqual(responses.find((item) => item.status === 201)?.roles, []);
    const admin = await open(office ? 1440 : 390);
    await passwordLogin(admin);
    await button(admin, "注册审核").click();
    await admin.getByLabel("申请人", { exact: true }).selectOption({ index: 1 });
    const employee = admin.getByLabel("员工档案", { exact: true });
    await expect(employee.locator("option")).toHaveCount(2);
    await employee.selectOption("EMP-TEST-0");
    await expect(admin.getByRole("checkbox", { name: /车间报工/ })).toHaveCount(0);
    const officeRole = admin.getByRole("checkbox", { name: /^办公室/ });
    if (!office) {
      await expect(officeRole).toBeDisabled();
      await expect(admin.getByRole("dialog")).toContainText("对账差额代录权限");
    }
    await (office ? officeRole : admin.getByRole("checkbox", { name: /^库房/ })).check();
    const submit = button(admin, "确认绑定并授权");
    await expect(submit).toBeDisabled();
    await admin.getByRole("checkbox", { name: /已核对本人/ }).check();
    await expect(submit).toBeEnabled();
    await shot(admin, scenario + "-review");
    await submit.click();
    await expect(admin.getByRole("dialog")).toContainText("测试员工已绑定");
    assert.equal(writes.filter((path) => path.endsWith("/assign")).length, 1);
    const expected = [office ? "office" : "warehouse"];
    assert.deepEqual(responses.find((item) => item.assignment)?.assignment.roles, expected);
    await button(staff, "刷新审核结果").click();
    const activePage = office ? staff.locator(".raw-material-mobile-camera") : button(staff, "原料退厂");
    await expect(activePage).toBeVisible();
    await expect(button(staff, "注册审核")).toHaveCount(0);
    await shot(staff, scenario + "-active");
    await button(staff, "退出登录").click();
    await button(staff, "验证码登录").click();
    await staff.getByLabel("手机号", { exact: true }).fill(phone);
    await button(staff, "获取验证码").click();
    await expect(staff.getByRole("status")).toContainText("登录短信");
    assert.equal(messages.length, 2);
    await staff.locator("[name=code]").fill(messages[1].verificationCode);
    await button(staff, "登录").click();
    await expect(activePage).toBeVisible();
    assert.deepEqual(responses.find((item) => item.path.endsWith("/phone-login"))?.roles, expected);
    assert.deepEqual(failures, []);
    assert(writes.every((path) => path.startsWith("/api/auth/") || path.endsWith("/assign")));
  } catch (error) {
    console.error(scenario, failures, responses.map(({ path, status }) => [path, status]));
    for (const [index, page] of pages.entries()) {
      console.error((await page.locator("body").innerText()).slice(0, 380));
      await page.screenshot({ path: join(output, `error-${scenario}-${index}.png`) });
    }
    throw error;
  } finally {
    for (const page of pages) await page.close();
    await closeTestServer(server);
  }
}
