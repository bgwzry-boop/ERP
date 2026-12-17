import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { createApiServer } from "../../server/apiServer.mjs";
import { hashRuntimeUserPassword } from "../../server/authSeed.mjs";
import { createLocalRuntimeIdentityRepository } from "../../server/runtimeIdentityRepository.mjs";
import { createLocalRawMaterialInboundRepository } from "../../server/rawMaterialInboundRepository.mjs";
import { withLocalRepositoryFixture } from "./localRepositoryFixture.mjs";
import { listenTestServer, getTestServerBaseUrl, closeTestServer } from "./apiIntegrationTestHarness.mjs";

// Use the registered production page, real runtime login and signed HTTP commands.
// No browser-side stock mutation or injected permission list can make this test pass.
async function mountInventory(page, base) {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "jsx", contents: `
      import { useState, useRef, useEffect } from "react";
      import { createRoot } from "react-dom/client";
      import { OfficeWorkspacePages } from "./src/app/OfficeWorkspacePages.jsx";
      import { createOfficeRoleToolReadActions } from "./src/app/useOfficeRoleToolReads.js";
      import { loginRuntimeUser } from "./src/services/officeAuthService.js";
      const root = createRoot(document.getElementById("app"));
      function Inventory({ authState }) {
        const [inbounds, setInbounds] = useState([]);
        const [selectedId, select] = useState("");
        const [meta, setMeta] = useState({});
        const rawMaterialInboundsRef = useRef(inbounds);
        const selectedRawMaterialInboundIdRef = useRef(selectedId);
        rawMaterialInboundsRef.current = inbounds;
        selectedRawMaterialInboundIdRef.current = selectedId;
        const currentUser = authState.permissions?.user ?? {};
        const { refreshRawMaterialInbounds } = createOfficeRoleToolReadActions({
          activePage: "rawMaterials", authState, currentUserId: currentUser.userId,
          rawMaterialInboundsRef, selectedRawMaterialInboundIdRef, setRawMaterialInbounds: setInbounds,
          setSelectedRawMaterialInboundId: select, setRawMaterialInboundMeta: setMeta,
        });
        useEffect(() => { if (authState.authenticated) void refreshRawMaterialInbounds(); }, []);
        return <OfficeWorkspacePages renderedPage="rawMaterials" runtime={{
          authState, currentUser, firstReleaseMode: true, inventoryLedgerState: { items: [] },
          productionPacking: { productionTasks: [] }, rawMaterialInbounds: inbounds,
          rawMaterialInboundMeta: meta, selectedRawMaterialInboundId: selectedId,
          setSelectedRawMaterialInboundId: select, refreshRawMaterialInbounds,
        }} />;
      }
      window.login = async (credentials) => {
        const authState = await loginRuntimeUser(credentials);
        root.render(<Inventory key={credentials.loginName + authState.authenticated} authState={authState} />);
        return { ok: authState.authenticated, reason: authState.reason };
      };
    ` },
    bundle: true, write: false, jsx: "automatic", outfile: "stock.js", logLevel: "error",
    loader: { ".css": "css", ".svg": "dataurl", ".png": "dataurl", ".jpg": "dataurl" },
    define: { "import.meta.env": JSON.stringify({ VITE_ERP_API_BASE_URL: "/api", VITE_ERP_RUNTIME_MODE: "production", PROD: true }) },
  });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.href === base + "/return-stock") return route.fulfill({ contentType: "text/html", body: '<div id="app"></div>' });
    return url.origin === base ? route.continue() : route.abort();
  });
  await page.goto(base + "/return-stock");
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
    if (file.path.endsWith(".js")) await page.addScriptTag({ content: file.text });
  }
}

export async function checkRootSupplierReturn(browser) {
  const storageRoot = mkdtempSync(join(tmpdir(), "erp-root-return-"));
  const authSecret = randomUUID();
  const password = "Aa9-" + randomUUID();
  const runtimeIdentityRepository = createLocalRuntimeIdentityRepository({ storageRoot });
  const users = ["management", "office"].map((role) => {
    const userId = "RETURN-" + role;
    return { userId, loginName: "return." + role, displayName: role, defaultRole: role, roles: [role],
      enabled: true, loginEnabled: true, passwordStatus: "active", mustChangePassword: false, sessionVersion: 1,
      passwordHash: hashRuntimeUserPassword(password, { userId, authSecret }),
      passwordExpiresAt: new Date(Date.now() + 30 * 86400000).toISOString() };
  });
  runtimeIdentityRepository.saveState({ workspace: { users, revokedSeedSessions: [] } });
  const stock = { id: "RETURN-HTTP-STOCK", supplierName: "测试无纺布", status: "已贴标/可用库存", revision: 1,
    materialType: "无纺布", unit: "kg", rollCount: 2, totalWeightKg: 50,
    rolls: [20, 30].map((weightKg, i) => ({ id: "RM-HTTP-0" + (i + 1), weightKg, inventoryStatus: "可用",
      labelStatus: "已贴标", spec: "78*80*1500", factoryColor: "大红", unit: "kg" })) };
  const note = { id: "RETURN-HTTP-NOTE", supplierName: stock.supplierName, documentDirection: "supplier_return",
    status: "退货单已复核", revision: 1, deliveryNoteNo: "HTTP-PAPER", sourceAttachmentId: "PRIVATE-PHOTO",
    rollCount: -1, totalWeightKg: -20, amount: -200, rolls: [] };
  const readStock = () => createLocalRawMaterialInboundRepository({ storageRoot })
    .loadState({ seedInbounds: [stock, note] }).rawMaterialInbounds.find((item) => item.id === stock.id);
  readStock();
  const probe = await listenTestServer(createServer());
  const port = probe.address().port;
  const browserOrigin = getTestServerBaseUrl(probe);
  await closeTestServer(probe);
  const server = createApiServer(withLocalRepositoryFixture({
    runtimeMode: "test", strictAuth: true, authSecret, corsAllowedOrigins: [browserOrigin], firstReleaseScope: "raw_material_only",
    runtimeIdentityRepository, runtimeStorageRoot: storageRoot, rawMaterialInboundRepositoryOptions: { storageRoot },
  }));
  const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  const other = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  page.setDefaultTimeout(7000);
  other.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  other.on("pageerror", (error) => errors.push(error.message));
  try {
    await server.ready;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    await mountInventory(page, getTestServerBaseUrl(server));
    const login = (role, code = password) => page.evaluate((credentials) => window.login(credentials),
      { loginName: "return." + role, password: code });
    const entry = page.getByRole("button", { name: "原料退厂", exact: true });
    const available = (count) => page.waitForFunction((n) =>
      document.querySelector(".raw-material-roll-status-cards .available strong")?.textContent === String(n), count);
    assert.equal((await login("management", "wrong")).ok, false);
    await page.locator(".raw-material-roll-dock").waitFor();
    assert.equal(await entry.count(), 0);
    const office = await login("office");
    assert.equal(office.ok, true, office.reason);
    await available(2);
    assert.equal(await entry.count(), 0, "stock read alone must not grant a return");
    const manager = await login("management");
    assert.equal(manager.ok, true, manager.reason);
    await entry.waitFor();
    await available(2);
    await entry.click();
    const dialog = page.getByRole("dialog", { name: "原料退厂" });
    const scan = async () => {
      const input = dialog.getByLabel("实物卷码");
      await input.fill("RAW-MATERIAL:rm-http-01");
      await input.press("Enter");
    };
    await scan();
    await dialog.getByLabel("已复核的供应商退货单").selectOption(note.id);
    await dialog.getByLabel("实物已核对并移到供应商退货暂存区").check();
    // Both windows have checked the holding step. Only the first save may succeed.
    await mountInventory(other, getTestServerBaseUrl(server));
    assert.equal((await other.evaluate((credentials) => window.login(credentials),
      { loginName: "return.management", password })).ok, true);
    await other.getByRole("button", { name: "原料退厂", exact: true }).click();
    const stale = other.getByRole("dialog", { name: "原料退厂" });
    await stale.getByLabel("实物卷码").fill("RM-HTTP-01");
    await stale.getByLabel("实物卷码").press("Enter");
    await stale.getByLabel("已复核的供应商退货单").selectOption(note.id);
    await stale.getByLabel("实物已核对并移到供应商退货暂存区").check();
    const refresh = () => page.waitForResponse((r) => r.request().method() === "GET"
      && new URL(r.url()).pathname === "/api/raw-material-inbounds" && r.ok());
    await Promise.all([refresh(), dialog.getByRole("button", { name: "确认暂存" }).click()]);
    await dialog.getByText(/已移入退货暂存区/).waitFor();
    await available(1);
    assert.deepEqual(readStock().rolls.map((r) => r.inventoryStatus), ["供应商退货暂存", "可用"]);
    await stale.getByRole("button", { name: "确认暂存" }).click();
    await stale.getByRole("alert").waitFor();
    assert.equal(await stale.getByRole("button", { name: "确认退厂" }).count(), 0,
      "a stale holding checkbox is not a fresh physical scan or proof of handoff");
    assert.equal(await stale.getByLabel("实物卷码").inputValue(), "");
    await stale.getByLabel("实物卷码").fill("RM-HTTP-01");
    await stale.getByLabel("实物卷码").press("Enter");
    await stale.getByLabel("已将该卷实物交还供应商").waitFor();
    assert.equal(await stale.getByLabel("已将该卷实物交还供应商").isChecked(), false);
    assert.equal(await stale.getByRole("button", { name: "确认退厂" }).isDisabled(), true);
    await stale.getByLabel("已将该卷实物交还供应商").check();
    await stale.getByRole("button", { name: "刷新", exact: true }).click();
    await stale.getByRole("button", { name: "确认退厂" }).waitFor({ state: "detached" });
    assert.equal(await stale.getByLabel("实物卷码").inputValue(), "");
    await scan();
    const confirm = dialog.getByRole("button", { name: "确认退厂" });
    await confirm.waitFor();
    assert.equal(await confirm.isDisabled(), true);
    await dialog.getByLabel("已将该卷实物交还供应商").check();
    await Promise.all([refresh(), confirm.click()]);
    await dialog.getByText(/已确认退厂/).waitFor();
    await scan();
    await dialog.getByText("这卷已经退厂。").waitFor();
    assert.equal(await confirm.count(), 0);
    await available(1);
    const saved = readStock();
    assert.equal(saved.revision, 3);
    assert.deepEqual(saved.rolls.map((r) => [r.inventoryStatus, r.weightKg]), [["已退厂", 20], ["可用", 30]]);
    assert.equal(saved.rawMaterialSupplierReturnRecords.length, 1);
    assert.equal(saved.rawMaterialSupplierReturnRecords[0].stagedByUserId, "RETURN-management");
    assert.equal(saved.rawMaterialSupplierReturnRecords[0].shippedByUserId, "RETURN-management");
    assert.deepEqual(errors, []);
    console.log("PASS registered office inventory: signed login, role boundary, concurrent windows require a fresh scan and handoff, immediate stock refresh, no duplicate return.");
  } catch (error) {
    console.error(errors, (await page.locator("body").innerText()).slice(0, 650));
    throw error;
  } finally {
    await other.close();
    await page.close();
    await closeTestServer(server);
    rmSync(storageRoot, { recursive: true, force: true });
  }
}
