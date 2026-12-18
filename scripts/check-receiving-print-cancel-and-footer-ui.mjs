import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { buildRawMaterialInboundDraftFromOcr } from "../server/services/rawMaterialOcrParserService.mjs";
import { applyRawMaterialInboundAction } from "../server/services/rawMaterialInboundCommandService.mjs";
import { fulfillReceiptRead, selectReceiptRow } from "./receipt-ui-read-fixtures.mjs";

const origin = process.env.ERP_RECEIVING_CLEANUP_UI_BASE_URL || "http://127.0.0.1:4174/";
const output = process.env.ERP_RECEIVING_FOOTER_UI_OUTPUT || ".erp-local-storage/ux/receiving-print-footer";
await mkdir(output, { recursive: true });

const cells = (rows) => rows.flatMap((row, y) => row.map((text, x) => ({ text, rowTl: y, rowBr: y, colTl: x, colBr: x, confidence: 98 })));
const table = (name, color, weight) => ({ sourcePageIndex: 0, cells: cells([
  [name], ["品名", "颜色", "规格", "数量", "重量", "单价", "金额"],
  ["无纺布", color, "78*70*1500", "1", String(weight), "11.8", String(weight * 11.8)],
]) });
const base = buildRawMaterialInboundDraftFromOcr({
  inboundId: "RMI-FOOTER-BASE",
  supplierNameHint: "河北宏尚无纺布有限公司",
  knownSupplierNames: ["河北宏尚无纺布有限公司"],
  documentDirectionHint: "supplier_delivery",
  recognizedAt: "2026-11-01T02:00:00.000Z",
  ocr: { tables: [table("河北宏尚无纺布有限公司送货单", "豆沙绿", 82)], pageCount: 1 },
});
Object.assign(base, { receivedAt: "2026-11-01T02:00:00.000Z", deliveryNoteNo: "202611015788", supplierName: "河北宏尚无纺布有限公司" });

function withRolls(id, status, rollState) {
  const record = structuredClone(base);
  record.id = id;
  record.status = status;
  record.ocrLines = [];
  record.rolls = Array.from({ length: 12 }, (_, index) => ({
    id: `${id}-${String(index + 1).padStart(2, "0")}`,
    factoryColor: "海蓝",
    supplierColor: "海兰",
    spec: "78*70*1500",
    weightKg: 70 + index,
    inventoryStatus: rollState.inventoryStatus,
    labelStatus: rollState.labelStatus,
  }));
  record.rollCount = record.rolls.length;
  record.totalWeightKg = record.rolls.reduce((sum, roll) => sum + roll.weightKg, 0);
  return record;
}

const duplicate = structuredClone(base);
duplicate.id = "RMI-FOOTER-DUP";
duplicate.rolls = (duplicate.rolls || []).map((roll) => ({ ...roll, id: `${duplicate.id}-1` }));
// 从 OCR 到打印成功，卷料始终不可用，只有贴标确认才能转入可用库存。
const review = withRolls("RMI-FOOTER-REVIEW", "已识别待复核", { inventoryStatus: "不可用", labelStatus: "待人工复核" });
review.deliveryNoteNo = "REVIEW-12";
const printable = withRolls("RMI-FOOTER-PRINT", "已复核待打印标签", { inventoryStatus: "不可用", labelStatus: "待打印标签" });
printable.deliveryNoteNo = "PRINT-12";
const attaching = applyRawMaterialInboundAction({
  inbounds: [{ ...withRolls("RMI-FOOTER-STICK", "已复核待打印标签", { inventoryStatus: "不可用", labelStatus: "待打印标签" }), revision: 1 }],
  inboundId: "RMI-FOOTER-STICK", action: "print_labels", operatorId: "TEST-OFFICE", body: { expectedRevision: 1 },
}).inbound;
attaching.deliveryNoteNo = "STICK-12";
const records = [base, duplicate, review, printable, attaching];

const browser = await chromium.launch();
const dialogs = [];

async function openPage(width, height) {
  const local = structuredClone(records);
  pageCommands.length = 0;
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(15000);
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.pageErrors = pageErrors;
  await page.addInitScript(() => {
    const originalAdd = Window.prototype.addEventListener;
    Window.prototype.addEventListener = function addEventListener(type, callback, options) {
      if (type === "beforeprint" || type === "afterprint") {
        const lists = this.__printListeners || (this.__printListeners = {});
        (lists[type] || (lists[type] = new Set())).add(callback);
      }
      return originalAdd.call(this, type, callback, options);
    };
    const assignPrint = (win) => {
      if (!win) return;
      win.print = function print() {
        window.top.__labelPrintCalled = (window.top.__labelPrintCalled || 0) + 1;
        for (const callback of this.__printListeners?.afterprint || []) callback();
      };
      if (!win.__labelPrintStubbed) {
        win.__labelPrintStubbed = true;
        window.top.__labelPrintStubbed = (window.top.__labelPrintStubbed || 0) + 1;
      }
    };
    const stubWindow = (win) => {
      const frame = win?.frameElement;
      if (!win || frame?.title !== "卷料标签打印") return;
      if (!frame.__labelWindow) frame.__labelWindow = win;
      assignPrint(win);
      assignPrint(frame.__labelWindow);
    };
    const restubFrames = () => {
      for (const frame of document.querySelectorAll('iframe[title="卷料标签打印"]')) {
        assignPrint(frame.__labelWindow);
        assignPrint(frame.contentWindow);
      }
    };
    const originalAppend = Node.prototype.appendChild;
    Node.prototype.appendChild = function appendChild(node) {
      const inserted = originalAppend.call(this, node);
      if (node?.tagName === "IFRAME") stubWindow(node.contentWindow);
      return inserted;
    };
    const originalClose = Document.prototype.close;
    Document.prototype.close = function close() {
      const result = originalClose.call(this);
      window.top.__labelPrintClosed = (window.top.__labelPrintClosed || 0) + 1;
      restubFrames();
      stubWindow(this.defaultView);
      return result;
    };
  });
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const action = /^\/api\/raw-material-inbounds\/RMI-FOOTER-STICK\/(attach-confirm|one-click-inbound)$/u.exec(path)?.[1];
    if (request.method() === "POST" && action) {
      const index = local.findIndex(item => item.id === attaching.id);
      const body = request.postDataJSON();
      const { inbound } = applyRawMaterialInboundAction({
        inbounds: [local[index]], inboundId: attaching.id, operatorId: "TEST-OFFICE", action, body,
      });
      local[index] = inbound;
      pageCommands.push({ action, body, inbound });
      return route.fulfill({ json: { inbound, operationLogId: "TEST-" + pageCommands.length } });
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && new URL(request.url()).pathname !== "/api/auth/prototype-login") {
      return route.abort();
    }
    if (await fulfillReceiptRead(route, local)) return;
    return route.continue();
  });
  const url = new URL(origin);
  url.searchParams.set("receivingFooterReview", `${width}x${height}-${Date.now()}`);
  url.searchParams.set("erpViewport", "desktop");
  url.hash = "material-receiving";
  await page.goto(url.href);
  assert.equal(await page.locator('meta[name="erp-app-id"]').getAttribute("content"), "bagwin-complete-review-4174");
  return page;
}

async function rollFooterGeometry(page) {
  return page.locator(".raw-material-detail-pane").evaluate((pane) => {
    const scroll = pane.querySelector(".raw-material-detail-scroll");
    const dock = pane.querySelector(".formal-receiving-action-dock");
    const rows = [...pane.querySelectorAll(".office-roll-row")];
    const actions = dock?.querySelector(".office-inbound-actions");
    scroll.scrollTop = scroll.scrollHeight;
    const last = rows.at(-1).getBoundingClientRect();
    const dockBox = dock.getBoundingClientRect();
    const scrollBox = scroll.getBoundingClientRect();
    const hidden = [];
    for (const row of rows) {
      row.scrollIntoView({ block: "nearest", inline: "nearest" });
      const box = row.getBoundingClientRect();
      const port = scroll.getBoundingClientRect();
      const footer = dock.getBoundingClientRect();
      if (box.bottom > footer.top + 1 || box.bottom > port.bottom + 1 || box.top < port.top - 1) {
        hidden.push({ text: row.querySelector("strong")?.textContent || "", top: Math.round(box.top), bottom: Math.round(box.bottom), portTop: Math.round(port.top), portBottom: Math.round(port.bottom), footerTop: Math.round(footer.top) });
      }
    }
    return {
      rowCount: rows.length,
      overflowY: getComputedStyle(scroll).overflowY,
      paneOverflow: getComputedStyle(pane).overflowY,
      actionsPosition: actions ? getComputedStyle(actions).position : "",
      clientHeight: scroll.clientHeight,
      scrollHeight: scroll.scrollHeight,
      lastBottom: Math.round(last.bottom),
      dockTop: Math.round(dockBox.top),
      scrollBottom: Math.round(scrollBox.bottom),
      dockOverlapsScroll: dockBox.top < scrollBox.bottom - 1,
      hidden,
    };
  });
}

const pageCommands = [];
try {
  for (const [width, height] of [[1440, 900], [1366, 768]]) {
    dialogs.length = 0;
    const page = await openPage(width, height);
    try {
      await selectReceiptRow(page, base.id);
      const duplicateHint = page.locator(".formal-receiving-duplicate");
      await duplicateHint.waitFor();
      assert.equal(await duplicateHint.innerText(), "单号相同，另有 1 张");
      assert.equal(await page.locator(".receipt-queue-item.selected .receipt-queue-warning").innerText(), "单号相同，另有 1 张");
      if (width === 1366) await page.screenshot({ path: `${output}/duplicate-hint-${width}x${height}.png` });

      await selectReceiptRow(page, review.id);
      await page.getByRole("button", { name: "这批都对，去打印", exact: true }).waitFor();
      const reviewLayout = await rollFooterGeometry(page);
      assert.equal(reviewLayout.rowCount, 12, JSON.stringify(reviewLayout));
      assert.deepEqual(reviewLayout.hidden, [], JSON.stringify(reviewLayout));
      assert.equal(reviewLayout.dockOverlapsScroll, false, JSON.stringify(reviewLayout));
      assert.equal(reviewLayout.actionsPosition, "static");
      await page.screenshot({ path: `${output}/review-footer-${width}x${height}.png` });

      await selectReceiptRow(page, attaching.id);
      await page.locator(".office-roll-row").last().getByRole("button", { name: "标记异常" }).waitFor();
      const attachButton = page.getByRole("button", { name: "本单已贴齐/一键入库", exact: true });
      await attachButton.waitFor();
      assert.equal(await attachButton.isEnabled(), true, "整单 12 卷均已打印待贴标，应允许经手人确认入库");
      const stickLayout = await rollFooterGeometry(page);
      assert.equal(stickLayout.rowCount, 12, JSON.stringify(stickLayout));
      assert.deepEqual(stickLayout.hidden, [], JSON.stringify(stickLayout));
      assert.equal(stickLayout.dockOverlapsScroll, false, JSON.stringify(stickLayout));
      await page.screenshot({ path: `${output}/stick-footer-${width}x${height}.png` });
      const fourth = page.locator(".office-roll-row").nth(3);
      await fourth.getByRole("button", { name: "标记异常" }).click();
      const dialog = page.getByRole("dialog", { name: "标记异常" });
      await dialog.getByRole("button", { name: "重量不符" }).click();
      await dialog.getByLabel("实物重量 kg").fill("72.6");
      await page.screenshot({ path: `${output}/isolate-${width}x${height}.png` });
      await dialog.getByRole("button", { name: "只隔离这一卷" }).click();
      await dialog.waitFor({ state: "hidden" });
      const confirmNormal = page.getByRole("button", { name: "正常 11 卷已贴齐，确认入库" });
      await confirmNormal.waitFor();
      await page.locator(".raw-material-detail-scroll").evaluate(element => { element.scrollTop = 0; });
      assert.equal(await fourth.locator(".office-roll-held").innerText(), "已隔离");
      await page.screenshot({ path: `${output}/normal-batch-${width}x${height}.png` });
      await confirmNormal.dblclick();
      await page.locator(".office-roll-verified").first().waitFor();
      assert.deepEqual(pageCommands.map(item => item.action), ["attach-confirm", "one-click-inbound"]);
      const [isolated, batch] = pageCommands;
      assert.equal(isolated.inbound.rolls[3].labelVerification.checked.weightKg, 72.6);
      assert.equal(batch.body.confirmedNormalRolls.length, 11);
      assert.equal(batch.inbound.rolls.filter(roll => roll.inventoryStatus === "可用").length, 11);
      assert.deepEqual(batch.inbound.rolls[3], isolated.inbound.rolls[3]);
      await page.getByRole("button", { name: "查看异常卷" }).waitFor();
      await page.locator(".raw-material-detail-scroll").evaluate(element => { element.scrollTop = 0; });
      await page.screenshot({ path: `${output}/after-batch-${width}x${height}.png` });
      await page.getByRole("button", { name: "查看异常卷" }).click();
      assert.ok(await page.getByRole("button", { name: "作废旧标签" }).evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));

      await selectReceiptRow(page, printable.id);
      const printButton = page.getByRole("button", { name: "打印 12 张 · 76×130", exact: true });
      await printButton.waitFor();
      // 电脑端挂了应用内确认框（2026-11-05）：「确认打印结果」显示在屏幕正中间，不再是浏览器自带的小弹窗。
      await printButton.click();
      const confirmDialog = page.getByRole("alertdialog").filter({ hasText: "请看打印机" });
      await confirmDialog.waitFor({ timeout: 4000 }).catch(() => {});
      const printDebug = await page.evaluate(() => ({
        stubbed: window.__labelPrintStubbed || 0,
        closed: window.__labelPrintClosed || 0,
        called: window.__labelPrintCalled || 0,
        frames: [...document.querySelectorAll("iframe")].map((frame) => frame.title),
        banner: document.body.innerText.includes("打印窗口没有打开"),
      }));
      assert.equal(await confirmDialog.count(), 1, `cancelling print preview must reach the printed-or-not confirmation, not fail closed ${JSON.stringify(printDebug)} nativeDialogs=${JSON.stringify(dialogs)}`);
      const box = await confirmDialog.boundingBox();
      assert.ok(box && Math.abs(box.y + box.height / 2 - height / 2) < height * 0.2, `the print confirmation is centred on screen ${JSON.stringify(box)}`);
      assert.deepEqual(dialogs, [], "no native browser confirm");
      await page.screenshot({ path: `${output}/print-confirm-${width}x${height}.png` });
      await confirmDialog.getByRole("button", { name: "取消", exact: true }).click();
      await confirmDialog.waitFor({ state: "detached" });
      assert.equal(await page.getByText("打印窗口没有打开。请再点一次打印。").count(), 0);
      assert.deepEqual(page.pageErrors, []);
      const printLayout = await rollFooterGeometry(page);
      assert.deepEqual(printLayout.hidden, [], JSON.stringify(printLayout));
      await page.screenshot({ path: `${output}/print-cancel-${width}x${height}.png` });
    } finally {
      await page.close();
    }
  }
  console.log("PASS receiving print cancel and footer: 12 rolls at 1440x900 and 1366x768, 1 isolated and 11 admitted once on double click. Duplicate ticket hint is on the detail. In-memory fixtures only.");
} finally {
  await browser.close();
}
