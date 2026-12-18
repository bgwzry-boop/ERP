import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createApiServer } from "../server/apiServer.mjs";
import { hashRuntimeUserPassword } from "../server/authSeed.mjs";
import { createLocalRuntimeIdentityRepository } from "../server/runtimeIdentityRepository.mjs";
import { createLocalRawMaterialInboundRepository } from "../server/rawMaterialInboundRepository.mjs";
import { buildRawMaterialInboundDraftFromOcr } from "../server/services/rawMaterialOcrParserService.mjs";
import { withLocalRepositoryFixture } from "./helpers/localRepositoryFixture.mjs";
import { closeTestServer, getTestServerBaseUrl, listenTestServer } from "./helpers/apiIntegrationTestHarness.mjs";

// Run the authenticated formal frontend with an isolated, first-release API.
// Capture only the document the application passes to the print dialog.
// The paper confirmations below are simulations, never physical QA.
const output = ".erp-local-storage/e2e/formal-material-label";
await mkdir(output, { recursive: true });
const temp = await mkdtemp(join(output, "test-"));
const bundle = join(temp, "formal-app");
const report = [];
const browser = await chromium.launch();
try {
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", bundle, "--emptyOutDir"], {
    env: { ...process.env, VITE_ERP_RUNTIME_MODE: "strict", VITE_ERP_API_BASE_URL: "/api",
      VITE_RAW_MATERIAL_FIRST_RELEASE: "true", VITE_ERP_STAGING_AUTH_BYPASS: "false" },
  });
  await exercise("exception");
  await exercise("normal");
  await writeFile(join(output, "result.json"), JSON.stringify(report, null, 2));
  console.log("PASS isolated formal receipt UI and API. All paper confirmations are simulated. No printer or live business system was contacted.");
} finally {
  await browser.close();
  await rm(temp, { recursive: true, force: true });
}

async function exercise(scenario) {
  const storageRoot = join(temp, scenario);
  process.env.ERP_LOCAL_STORAGE_DIR = storageRoot;
  const authSecret = randomBytes(32).toString("hex");
  const userId = "OFFICE-LABEL-TEST", loginName = "office.label", password = randomBytes(20).toString("hex");
  const runtimeIdentityRepository = createLocalRuntimeIdentityRepository({ storageRoot });
  runtimeIdentityRepository.saveState({ workspace: {
    users: [{ id: userId, userId, loginName, displayName: "隔离收货员", roles: ["office"], defaultRole: "office",
      enabled: true, loginEnabled: true, passwordHash: hashRuntimeUserPassword(password, { userId, authSecret }),
      passwordStatus: "active", mustChangePassword: false, sessionVersion: 1 }], revokedSeedSessions: [],
  } });
  const rows = [["隔离测试厂"], ["品名","颜色","规格","数量","重量","单价","金额"],
    ["无纺布","本白","78*090*1500","1","68","11.8","802.4"],
    ["无纺布","大红","78*070*1300","1","63.5","11.8","749.3"]];
  const draft = buildRawMaterialInboundDraftFromOcr({
    inboundId: "RMI-261217-901", supplierNameHint: "隔离测试厂", knownSupplierNames: ["隔离测试厂"],
    documentDirectionHint: "supplier_delivery", ocr: { tables: [{
      cells: rows.flatMap((row, y) => row.map((text, x) => ({ text, rowTl: y, rowBr: y, colTl: x, colBr: x, confidence: 96 }))),
    }] },
  });
  const repository = createLocalRawMaterialInboundRepository({ storageRoot });
  const returnRows = [["隔离测试厂原材料退货单"], rows[1], ["无纺布", "海兰", "78*090*1500", "1", "-20", "10", "-200"]];
  const returnDraft = buildRawMaterialInboundDraftFromOcr({
    inboundId: "RMI-261217-902", supplierNameHint: "隔离测试厂", knownSupplierNames: ["隔离测试厂"],
    documentDirectionHint: "supplier_delivery", ocr: { tables: [{
      cells: returnRows.flatMap((row, y) => row.map((text, x) => ({ text, rowTl: y, rowBr: y, colTl: x, colBr: x, confidence: 96 }))),
    }] },
  });
  assert.equal(returnDraft.documentDirection, "supplier_return");
  repository.loadState({ seedInbounds: scenario === "normal" ? [draft, returnDraft] : [draft] });
  const read = () => repository.loadState().rawMaterialInbounds.find(record => record.id === draft.id);
  const origin = "https://raw-material-office.invalid";
  const server = createApiServer(withLocalRepositoryFixture({
    runtimeMode: "test", strictAuth: true, corsAllowedOrigins: [origin], authSecret, runtimeIdentityRepository, runtimeStorageRoot: storageRoot,
    rawMaterialInboundRepositoryOptions: { storageRoot }, firstReleaseScope: "raw_material_only",
  }));
  await listenTestServer(server);
  const api = getTestServerBaseUrl(server);
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, serviceWorkers: "block" });
  page.setDefaultTimeout(8000);
  const errors = [], writes = [], pages = [];
  let authorization;
  const button = name => page.getByRole("button", { name, exact: true });
  const shot = file => page.screenshot({ path: join(output, file + ".png") });
  try {
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => {
      if (request.url().startsWith(origin + "/api/") && request.headers().authorization) {
        authorization = request.headers().authorization;
      }
    });
    page.on("response", response => {
      const path = new URL(response.url()).pathname;
      if (response.status() >= 400) errors.push([path, response.status()]);
      if (path.startsWith("/api/raw-material-inbounds/") && response.request().method() === "POST") writes.push([path, response.status()]);
    });
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) { errors.push("external " + url.origin); return route.abort(); }
      if (url.pathname === "/") return route.fulfill({ path: join(bundle, "index.html") });
      if (url.pathname.startsWith("/assets/")) return route.fulfill({ path: join(bundle, url.pathname) });
      if (url.pathname.startsWith("/api/")) return route.fulfill({ response: await route.fetch({ url: api + url.pathname + url.search, maxRedirects: 0 }) });
      return route.abort();
    });
    await page.addInitScript(() => {
      window.printSheets = [];
      window.print = () => { throw new Error("Do not print the desktop shell"); };
      const appendChild = Node.prototype.appendChild;
      Node.prototype.appendChild = function (node) {
        const result = appendChild.call(this, node);
        if (node instanceof HTMLIFrameElement && node.title === "卷料标签打印") {
          const win = node.contentWindow;
          win.print = () => {
            window.printSheets.push(win.document.documentElement.outerHTML);
            win.dispatchEvent(new Event("afterprint"));
          };
        }
        return result;
      };
    });
    async function reject(action, details, code) {
      const before = read();
      const response = await fetch(api + "/api/raw-material-inbounds/" + draft.id + "/" + action, {
        method: "POST", headers: { authorization, "content-type": "application/json", "idempotency-key": randomBytes(18).toString("hex") },
        body: JSON.stringify({ expectedRevision: before.revision, ...details }),
      });
      const body = await response.json();
      assert.equal(response.status, 409, JSON.stringify(body).slice(0, 280));
      assert.equal(body.code ?? body.error?.code, code);
      assert.deepEqual(read(), before);
      writes.push([action, 409, code]);
    }
    async function checkPdf(file, rolls) {
      const html = await page.evaluate(() => window.printSheets.at(-1));
      assert.ok(html, "the actual print frame must emit a document");
      const sheet = await browser.newPage();
      await sheet.route("**/*", route => route.abort());
      await sheet.setContent(html);
      const codes = await sheet.locator(".raw-material-qr").evaluateAll(nodes => nodes.map(n => n.getAttribute("aria-label")));
      assert.deepEqual(codes, rolls.map(roll => "卷码二维码 " + roll.id));
      const barcodes = await sheet.locator(".raw-material-code39").evaluateAll(nodes => nodes.map(n => n.getAttribute("aria-label")));
      assert.deepEqual(barcodes, rolls.map(roll => "卷码 " + roll.id));
      const pdf = await sheet.pdf({ path: join(output, file + ".pdf"), printBackground: true, preferCSSPageSize: true });
      await sheet.close();
      const document = await getDocument({ data: new Uint8Array(pdf) }).promise;
      try {
        assert.equal(document.numPages, rolls.length);
        for (const [i, roll] of rolls.entries()) {
          const label = await document.getPage(i + 1);
          const { width, height } = label.getViewport({ scale: 25.4 / 72 });
          const text = (await label.getTextContent()).items.map(item => item.str).join("").normalize("NFKC").replace(/\s+/g, "");
          assert.ok(Math.abs(width - 76) < 0.5 && Math.abs(height - 130) < 0.5, JSON.stringify({ width, height }));
          for (const value of ["隔离测试厂", "卷料标签", roll.id, "颜色" + roll.factoryColor, "重量kg" + roll.weightKg, "幅宽cm" + roll.widthCm]) {
            assert.ok(text.includes(String(value)), "missing " + value + ": " + text);
          }
          for (const other of read().rolls.filter(item => item.id !== roll.id)) assert.ok(!text.includes(other.id));
          pages.push({ file, index: i + 1, widthMm: width, heightMm: height, text });
        }
      } finally { await document.destroy(); }
    }
    await page.goto(origin + "/");
    await page.getByPlaceholder("请输入登录名").fill(loginName);
    await page.getByPlaceholder("请输入密码").fill(password);
    await button("登录").click();
    await button("收货录入").click();
    await expect(button("这批都对，去打印")).toBeEnabled();
    if (scenario === "exception") await shot("01-review");
    await button("这批都对，去打印").click();
    await expect(button("都已打印")).toBeVisible();
    if (scenario === "exception") {
      await shot("02-print-confirm");
      await button("取消").click();
      assert.equal(read().status, "已复核待打印标签");
      assert.ok(read().rolls.every(roll => roll.inventoryStatus !== "可用" && !roll.labelPrintedAt));
      await reject("one-click-inbound", {}, "RAW_MATERIAL_ONE_CLICK_INBOUND_BLOCKED");
      await button("打印 2 张 · 76×130").click();
      await expect(button("都已打印")).toBeVisible();
      assert.equal(await page.evaluate(() => window.printSheets.length === 2 && window.printSheets[0] === window.printSheets[1]), true);
      await checkPdf("labels", read().rolls);
    }
    await button("都已打印").click();
    const whole = button("本单已贴齐/一键入库");
    await expect(whole).toBeEnabled();
    const printed = read();
    assert.ok(printed.rolls.every(roll => roll.inventoryStatus !== "可用" && roll.labelVersion === 1));
    assert.equal(printed.rolls.length, 2);
    assert.equal(printed.labelPrintedByUserId, userId);
    if (scenario === "normal") {
      await whole.dblclick();
      await expect.poll(() => read().status).toBe("已贴标/可用库存");
      await expect(whole).toHaveCount(0);
      await reject("one-click-inbound", {}, "RAW_MATERIAL_ONE_CLICK_INBOUND_BLOCKED");
      await shot("07-normal-complete");
      // A return must not inherit labels or print state from another receipt.
      const beforeReturn = read();
      const readReturn = () => repository.loadState().rawMaterialInbounds.find(item => item.id === returnDraft.id);
      await page.getByRole("tab", { name: /退货记录/ }).click();
      const confirmReturn = button("确认退货，不入库");
      await expect(confirmReturn).toBeDisabled();
      await expect(page.locator(".office-inbound-block-locate")).toContainText("退货布料类别、单位");
      await button("定位第 1 件").click();
      await page.getByRole("combobox", { name: "退货布料类别", exact: true }).selectOption("彩布");
      await page.getByRole("textbox", { name: "原单单位", exact: true }).fill("kg");
      await button("保存这一件").click();
      await expect(confirmReturn).toBeEnabled();
      await confirmReturn.click();
      await expect.poll(() => readReturn().status).toBe("退货单已复核");
      assert.equal(readReturn().amount, -200);
      assert.deepEqual(readReturn().rolls, []);
      assert.deepEqual(read(), beforeReturn);
      assert.equal(await page.evaluate(() => window.printSheets.length), 1);
      await shot("08-return-no-label");
      assert.equal(writes.filter(([path, status]) => path.endsWith("one-click-inbound") && status === 200).length, 1);
    } else {
      await shot("03-await-attachment");
      const exception = page.locator(".office-roll-row").nth(1).getByRole("button", { name: "标记异常" });
      await exception.click();
      await page.keyboard.press("Escape");
      await expect(whole).toBeEnabled();
      assert.deepEqual(read(), printed);
      await exception.click();
      const form = page.locator(".raw-material-label-verification");
      const verify = async (roll, result = "matched") => {
        await expect(form).toContainText(roll.id);
        await form.locator("select").selectOption(result);
        await form.locator("textarea").fill(result === "matched" ? "隔离测试核对一致" : "第二卷错贴，隔离后重打");
        await button("确认本卷核对").click();
        await expect(form).toHaveCount(0);
      };
      await expect(form).toContainText(printed.rolls[1].id);
      await button("标签贴错").click();
      await shot("03-isolate");
      await button("只隔离这一卷").click();
      await expect(form).toHaveCount(0);
      assert.equal(read().rolls[1].labelVerification.note, "标签贴错");
      assert.notEqual(read().rolls[0].inventoryStatus, "可用");
      await expect(button("作废旧标签")).toBeVisible();
      await expect(whole).toHaveCount(0);
      await reject("one-click-inbound", {}, "RAW_MATERIAL_ONE_CLICK_INBOUND_BLOCKED");
      await shot("04-mismatch");
      const remaining = button("正常 1 卷已贴齐，确认入库");
      const held = read().rolls[1];
      await remaining.dblclick();
      await expect.poll(() => read().rolls[0].inventoryStatus).toBe("可用");
      await expect(remaining).toHaveCount(0);
      assert.deepEqual(read().rolls[1], held);
      await expect.poll(() => writes.filter(([path, status]) => path.endsWith("one-click-inbound") && status === 200).length).toBe(1);
      await expect(button("核对并确认")).toHaveCount(0);
      const attached = read().rolls[0];
      assert.equal(attached.inventoryStatus, "可用");
      assert.equal(read().rolls[1].inventoryStatus, "待确认");
      await button("作废旧标签").click();
      await button("重打本卷标签").click();
      await button("取消").click();
      assert.equal(read().rolls[1].labelStatus, "标签已作废/待重打");
      await button("重打本卷标签").click();
      await expect(button("已正常打印")).toBeVisible();
      await checkPdf("reprint", [printed.rolls[1]]);
      await button("已正常打印").click();
      await expect(button("核对并确认")).toBeEnabled();
      await expect(whole).toBeDisabled();
      await reject("one-click-inbound", {}, "RAW_MATERIAL_ONE_CLICK_INBOUND_BLOCKED");
      await shot("05-reprint");
      assert.deepEqual(read().rolls[0], attached);
      assert.equal(read().rolls[1].labelVersion, 2);
      assert.notEqual(read().rolls[1].inventoryStatus, "可用");
      await reject("attach-confirm", { rollId: printed.rolls[1].id, expectedLabelVersion: 1, matchResult: "matched" }, "RAW_MATERIAL_LABEL_VERSION_CONFLICT");
      await button("核对并确认").click();
      await verify(printed.rolls[1]);
      await reject("attach-confirm", { rollId: printed.rolls[1].id, expectedLabelVersion: 2, matchResult: "matched" }, "RAW_MATERIAL_ROLL_ALREADY_AVAILABLE");
      await shot("06-exception-resolved");
    }
    await expect(page.locator("iframe[title='卷料标签打印'], body > .raw-material-label-print-sheet")).toHaveCount(0);
    assert.equal(read().status, "已贴标/可用库存");
    assert.deepEqual(read().rolls.map(roll => roll.inventoryStatus), ["可用", "可用"]);
    assert.deepEqual(read().rolls.map(roll => roll.labelVerification.labelVersion), [1, scenario === "normal" ? 1 : 2]);
    report.push({
      scenario, writes, pages, status: read().status,
      rolls: read().rolls.map(({ id, weightKg, labelVersion, inventoryStatus }) => ({ id, weightKg, labelVersion, inventoryStatus })),
    });
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error({ writes, errors, text: (await page.locator("body").innerText()).slice(-1500) });
    await shot("failure-" + scenario);
    throw error;
  } finally {
    await page.close();
    await closeTestServer(server, { forceAfterMs: 1000 });
  }
}
