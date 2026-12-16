import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { getSeedPermissionContext } from "../src/auth/seedPermissions.js";
import { buildRawMaterialInboundDraftFromOcr } from "../server/services/rawMaterialOcrParserService.mjs";
import { fulfillReceiptRead } from "./receipt-ui-read-fixtures.mjs";

// Exercise the real signed-in root build, not the passwordless review wrapper.
// All transport, document-camera frames and OCR responses are isolated fixtures.
const bundle = await mkdtemp(join(tmpdir(), "erp-formal-material-"));
const output = ".erp-local-storage/e2e/formal-material-entry";
const origin = "https://first-batch.invalid";
const browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
try {
  await mkdir(output, { recursive: true });
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", bundle, "--emptyOutDir"], {
    env: { ...process.env, VITE_ERP_RUNTIME_MODE: "strict", VITE_ERP_API_BASE_URL: "/api",
      VITE_RAW_MATERIAL_FIRST_RELEASE: "true", VITE_ERP_STAGING_AUTH_BYPASS: "false" },
  });
  for (const [width, role] of [[1440, "OFFICE"], [390, "OFFICE"], [390, "WAREHOUSE"], [390, "WORKSHOP"], [1440, "FINANCE"]]) {
    const context = await browser.newContext({ permissions: ["camera"], viewport: { width, height: 900 },
      isMobile: width < 500, hasTouch: width < 500, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(8500);
    const permissions = getSeedPermissionContext("U-" + role + "-A");
    const session = { userId: permissions.user.userId, sessionType: "runtime", accessToken: "formal-session-fixture",
      expiresAt: new Date(Date.now() + 3600000).toISOString() };
    const unexpected = [], errors = [], current = [], uploads = [], jobs = [];
    let attempts = 0;
    page.on("pageerror", error => errors.push(error.message));
    await context.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url()), path = url.pathname;
      const json = body => route.fulfill({ json: body });
      if (url.origin !== origin) { unexpected.push(url.origin); return route.abort(); }
      if (path === "/") return route.fulfill({ path: join(bundle, "index.html") });
      if (path.startsWith("/assets/")) return route.fulfill({ path: join(bundle, path) });
      if (path === "/api/auth/login") return json({ authenticated: true, session, permissions });
      if (path === "/api/health") return json({ status: "ok", firstReleaseScope: "raw_material_only" });
      if (request.headers().authorization !== "Bearer " + session.accessToken) unexpected.push("unsigned " + path);
      if (await fulfillReceiptRead(route, current)) return;
      if (request.method() === "GET") {
        if (path === "/api/raw-material-rolls/supplier-returns") return json({ items: [], returnNotes: [], page: 1, pageSize: 50, total: 0 });
        if (path === "/api/attachments/ATT-FIRST-BATCH/content") return route.fulfill({ contentType: "image/jpeg", body: uploads[0] });
        if (path === "/api/auth/me") return json({ authenticated: true, session, permissions });
        return json({ items: [], total: 0 });
      }
      if (path === "/api/attachments/binary") {
        uploads.push(request.postDataBuffer());
        return json({ attachmentId: "ATT-FIRST-BATCH", hasContent: true, status: "uploaded" });
      }
      if (path === "/api/raw-material-inbounds/ocr-jobs") {
        jobs.push(request.postDataJSON());
        return json({ job: { jobId: "JOB-FIRST" } });
      }
      if (path === "/api/raw-material-inbounds/ocr-jobs/JOB-FIRST/retry") {
        attempts++;
        return json({ job: { jobId: "JOB-FIRST", status: "queued" } });
      }
      if (path === "/api/raw-material-inbounds/ocr-jobs/JOB-FIRST/status") {
        if (!attempts) return json({ job: { jobId: "JOB-FIRST", status: "failed", pageCount: 1,
          error: { code: "RAW_MATERIAL_DELIVERY_NOTE_PAGE_OCR_FAILED", message: "第 1 页识别失败" } } });
        const rows = [["测试原料厂"], ["品名","颜色","规格","数量","重量","单价","金额"], ["无纺布","本白","78*090*1500","1","68","11.8","802.4"]];
        const inbound = buildRawMaterialInboundDraftFromOcr({ inboundId: "RMI-FIRST-BATCH", supplierNameHint: "测试原料厂",
          documentDirectionHint: "supplier_delivery", knownSupplierNames: ["测试原料厂"], ocr: { tables: [{
            cells: rows.flatMap((row, y) => row.map((text, x) => ({ text, rowTl: y, rowBr: y, colTl: x, colBr: x, confidence: 96 }))),
          }] } });
        inbound.sourceAttachmentId = "ATT-FIRST-BATCH";
        inbound.sourceAttachmentIds = [inbound.sourceAttachmentId];
        current.push(inbound);
        return json({ job: { status: "completed", pageCount: 1, result: { inbound, operationLogId: "AUDIT-FIRST" } } });
      }
      unexpected.push(path);
      return route.abort();
    });
    try {
      await page.goto(origin + "/#rawMaterialScanner");
      await page.getByPlaceholder("请输入登录名").fill("office.fixture");
      await page.getByPlaceholder("请输入密码").fill("isolated-fixture");
      const button = name => page.getByRole("button", { name, exact: true });
      await button("登录").click();
      await expect(page.getByRole("heading", { name: "账号登录" })).toHaveCount(0);
      if (role === "WAREHOUSE") {
        await button("原料退厂").click();
        await expect(page.getByRole("textbox", { name: "实物卷码" })).toBeVisible();
        await expect(page.getByText("暂存区没有待退厂的卷料。")).toBeVisible();
      } else if (role === "WORKSHOP") {
        await expect(page.getByText("当前岗位暂未开放", { exact: true })).toBeVisible();
        await expect(button("原料退厂")).toHaveCount(0);
      } else if (role === "FINANCE") {
        await button("收货录入").click();
        await page.getByRole("tab", { name: /月结对账/ }).click();
        await expect(page.getByRole("heading", { name: "供应商月结" })).toBeVisible();
      } else if (width === 390) {
        await expect(page.locator(".raw-material-mobile-camera")).toBeVisible();
        await expect(button("录入送货/退货单")).toHaveCount(0);
      } else {
        await button("收货录入").click();
        await expect(button("录入送货/退货单")).toHaveCount(1);
        await button("录入送货/退货单").click();
        await expect(button("上传照片 / PDF")).toBeVisible();
        await button("摄像头 / 高拍仪").click();
        await button("拍照").click();
        await button("拍好了，核对页面").click();
        await button("开始识别").click();
        await button("重试失败页").click();
        await expect(page.locator(".raw-material-receive-dialog")).toHaveCount(0);
        await expect(page.getByRole("region", { name: "办公室收货" })).toContainText("90cm");
        await expect(page.getByRole("region", { name: "办公室收货" })).toContainText("68kg");
        await expect(page.getByRole("button", { name: "这批都对，去打印" })).toBeEnabled();
        assert.equal(uploads.length, 1);
        assert.ok(uploads[0].length > 1024);
        assert.equal(jobs.length, 1);
        assert.equal(attempts, 1);
        assert.equal(current.length, 1);
        assert.equal(current[0].status, "已识别待复核");
        await button("查看原单（1页）").click();
        await expect(page.getByAltText("原单照片，第 1 页")).toBeVisible();
        await expect.poll(() => page.getByAltText("原单照片，第 1 页").evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
        await page.getByRole("dialog", { name: "原单照片" }).getByRole("button", { name: "关闭" }).click();
      }
      await expect(page.getByRole("tab", { name: /扫码出库|机边领料/ })).toHaveCount(0);
      await expect(page.getByRole("button", { name: /我的考勤|确认扫码出库|按任务领料|报工完成|现场流程测试|新建订单/ })).toHaveCount(0);
      await page.screenshot({ path: join(output, role + "-" + width + ".png") });
      assert.deepEqual(unexpected, []);
      assert.deepEqual(errors, []);
    } catch (error) {
      console.error({ width, role, errors, unexpected, text: (await page.locator("body").innerText()).slice(0, 800) });
      await page.screenshot({ path: join(output, "failure.png") });
      throw error;
    } finally { await context.close(); }
  }
  console.log("PASS strict raw-material App: signed-in desktop camera, original uploaded once, failed-page retry, draft only, photo read-back, phone capture, supplier returns, finance access and workshop restriction. Synthetic transport, no physical device.");
} finally {
  await browser.close();
  await rm(bundle, { recursive: true, force: true });
}
