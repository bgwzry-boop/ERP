import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.setDefaultTimeout(6000);
const errors = [];
page.on("pageerror", error => errors.push(error.message));
const drawer = page.locator("dialog.finished-stock-drawer");
const button = name => drawer.getByRole("button", { name, exact: true });
const blockedDrawer = page.locator('dialog.finished-stock-drawer[data-inventory-write-blocked="true"]');
const item = { id: "INV-X", size: "30*38*10", category: "无纺布袋", color: "红色", zone: "A01", handle: "普通提", goodsType: "纯色通货", style: "空白袋", inStock: 5300, reserved: 120, locked: 80, pending: 100 };
const draft = { correctionDraftId: "D-1", inventoryItemId: item.id, status: "待确认生效", qtyBefore: { onHand: 5300 }, requestedQtyAfter: { onHand: 5290 }, attachmentIds: ["A-1"] };
const draftsPath = "/api/inventory/correction-drafts";
const calls = { create: [], confirm: [], upload: [], link: [], hold: [] };
const hold = { reservationId: "H-1", customerName: "隔离核对", reservedQty: 5, status: "生效", expiresAt: "2099-01-01T00:00:00Z", intent: { id: "I-1", revision: 1 } };
let login, renewals = 0;
const renewedToken = "isolated-stock-drawer-renewal";
let usedRenewedSession = false;
let release;
const waiting = new Promise(resolve => { release = resolve; });
const failure = status => ({ status, json: { code: "MOCK_" + status, message: "隔离测试拒绝" } });
async function checkBlocked() {
  await blockedDrawer.waitFor();
  for (const name of ["关闭", "收起流水与盘点", "留货与转单", "刷新记录", "下一页修正"]) assert.ok(await button(name).isDisabled(), name);
  await page.keyboard.press("Escape");
  assert.equal(await blockedDrawer.isVisible(), true, "Esc 关闭了待核对的抽屉");
  await page.mouse.click(12, 380);
  assert.equal(await blockedDrawer.isVisible(), true, "遮罩关闭了待核对的抽屉");
  await page.evaluate(() => { location.hash = "order-pool"; });
  await page.waitForFunction(() => location.hash === "#inventory-query");
  assert.equal(await blockedDrawer.isVisible(), true);
}
function checkRetry(requests) {
  assert.ok(requests[0].key, "缺少幂等键");
  assert.deepEqual(requests.slice(1), Array(requests.length - 1).fill(requests[0]), "重试须沿用原请求和幂等键");
}
try {
  await page.route("**/api/**", async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (path === "/api/auth/prototype-login") {
      if (!req.postDataJSON().previousAccessToken) {
        const response = await route.fetch();
        login = await response.json();
        return route.fulfill({ response });
      }
      renewals++;
      return route.fulfill({ json: { ...login, session: { ...login.session, accessToken: renewedToken, expiresAt: new Date(Date.now() + 3600000).toISOString() } } });
    }
    if (["GET", "HEAD", "OPTIONS"].includes(req.method())) {
      const paged = (items, total = items.length) => route.fulfill({ json: { items, page: Number(url.searchParams.get("page")), pageSize: Number(url.searchParams.get("pageSize")), total } });
      if (path === "/api/inventory/items") return paged(renewals && calls.hold.length < 3 ? [] : [item]);
      if (path === "/api/inventory/holds") return paged(calls.hold.length < 3 ? [hold] : []);
      if (path === "/api/inventory/intents") return paged([]);
      if (path === "/api/inventory/ledger-entries") return paged([{ ledgerId: "L-1", inventoryItemId: item.id, sourceType: "order_confirm", sourceId: "OL-1", qtyBefore: 12, qtyChange: 4, qtyAfter: 16 }]);
      if (path === draftsPath) return paged([draft, ...Array.from({ length: 4 }, (_, index) => ({
        ...draft, correctionDraftId: "HISTORY-" + index, status: "已确认生效", attachmentIds: [],
      }))], 6);
      return route.continue();
    }
    const operation = {
      "/api/inventory/holds/H-1/release": "hold", [draftsPath]: "create", [draftsPath + "/D-1/confirm"]: "confirm", "/api/attachments": "upload", [draftsPath + "/D-1/attachments"]: "link",
    }[path];
    if (req.method() !== "POST" || !operation) { errors.push("非预期写入 " + path); return route.abort(); }
    const body = req.postDataJSON(), key = req.headers()["idempotency-key"];
    const attempt = calls[operation].push({ key, body });
    if (operation === "hold") {
      if (attempt === 1) return route.fulfill(failure(503));
      if (attempt === 2) return route.fulfill({ status: 401, json: { code: "AUTH_TOKEN_EXPIRED" } });
      usedRenewedSession = req.headers().authorization === "Bearer " + renewedToken;
      return route.fulfill({ json: {
        operationLogId: "LOG-RELEASE-1", hold: { ...hold, reservedQty: 0, status: "已取消", sourceIntentId: "I-1" },
        intent: { id: "I-1", revision: 2, intentStatus: "已取消" },
      } });
    }
    if (operation === "create") {
      if (attempt === 1) return route.fulfill(failure(422));
      if (attempt === 2) { await waiting; return route.fulfill(failure(503)); }
      if (attempt === 3) return route.fulfill(failure(409));
      return route.fulfill({ json: { ...draft, correctionDraftId: "D-2" } });
    }
    if (operation === "upload") {
      if (attempt === 1) return route.abort();
      return route.fulfill({ json: { ...body, attachmentId: "A-2", hasContent: true } });
    }
    if (operation === "link") {
      if (attempt === 1) return route.fulfill({ json: { correctionDraftId: "WRONG", attachmentIds: ["A-2"], revision: 2 } });
      return route.fulfill({ json: { correctionDraftId: "D-1", attachmentIds: ["A-2"], revision: 2 } });
    }
    if (attempt === 1) return route.fulfill(failure(500));
    return route.fulfill({ json: { ...draft, qtyAfter: { onHand: 5290 }, operationLogId: "LOG-1", ledger: { ledgerId: "L-1", sourceId: "D-1", qtyBefore: 5300, qtyChange: -10, qtyAfter: 5290 } } });
  });
  await page.goto("http://127.0.0.1:4174/?erpViewport=desktop&inventoryGuard=" + Date.now() + "#inventory-query");
  await page.locator("button.finished-inventory-row").first().click();
  await button("库存流水与盘点").click();
  await button("确认库存修正").waitFor();
  assert.ok(await button("下一页修正").isEnabled());
  await button("发起库存修正").click();
  const form = drawer.getByRole("form", { name: "库存修正草稿" });
  await form.locator("input").fill("5280");
  await form.locator("select").selectOption({ index: 1 });
  await button("提交修正草稿").click();
  await drawer.getByText("隔离测试拒绝").waitFor();
  assert.ok(await button("关闭").isEnabled());
  await form.locator("input").fill("5290");
  await button("提交修正草稿").click();
  await checkBlocked();
  release();
  await button("按原内容重试").waitFor();
  await checkBlocked();
  assert.ok(await button("确认库存修正").isDisabled());
  await button("按原内容重试").click();
  await button("按原内容重试").waitFor();
  await checkBlocked();
  await button("按原内容重试").click();
  await drawer.getByText(/已建立修正草稿 D-2/).waitFor();
  assert.notEqual(calls.create[0].key, calls.create[1].key);
  checkRetry(calls.create.slice(1));
  assert.equal(calls.create.length, 4);
  await drawer.getByText("添加盘点凭证", { exact: true }).click();
  await drawer.locator('input[type="file"]').setInputFiles({ name: "盘点.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4") });
  await button("上传并关联凭证").click();
  await button("重试当前凭证").waitFor();
  await checkBlocked();
  await button("重试当前凭证").click();
  await drawer.getByText(/关联尚未确认/).waitFor();
  await checkBlocked();
  await button("重试当前凭证").click();
  await blockedDrawer.waitFor({ state: "detached" });
  assert.equal(calls.upload.length, 2);
  assert.equal(calls.link.length, 2);
  assert.notEqual(calls.upload[0].key, calls.link[0].key);
  checkRetry(calls.upload);
  checkRetry(calls.link);
  await button("确认库存修正").click();
  await drawer.getByLabel("确认依据").fill("已按实物核对");
  await button("确认生效").click();
  await button("按原内容重试确认").waitFor();
  await checkBlocked();
  assert.ok(await button("发起库存修正").isDisabled());
  await button("按原内容重试确认").click();
  await blockedDrawer.waitFor({ state: "detached" });
  assert.equal(calls.confirm.length, 2);
  checkRetry(calls.confirm);
  await button("留货与转单").click();
  await button("释放").click();
  await drawer.getByLabel("留货操作原因").fill("已核对取消留货");
  await button("核对释放留货").click();
  await button("确认操作").click();
  const retryHold = button("按原内容重试");
  await retryHold.waitFor();
  await blockedDrawer.waitFor();
  await retryHold.click();
  await page.locator("button.finished-inventory-row").waitFor({ state: "detached" });
  await retryHold.waitFor();
  assert.equal(renewals, 1);
  assert.equal(calls.hold.length, 2, "续签不得自动重发留货操作");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.mouse.click(12, 380);
  assert.ok(await retryHold.isVisible(), "续签后重新读取库存，不能丢失待核对的留货申请");
  await retryHold.click();
  await blockedDrawer.waitFor({ state: "detached" });
  await page.getByText(/原库存项已失效或不可见/).waitFor();
  assert.equal(calls.hold.length, 3);
  assert.ok(usedRenewedSession, "续签后需使用新凭证和原幂等键");
  checkRetry(calls.hold);
  await page.getByRole("button", {name: "关闭提示"}).click();
  await page.locator(".business-panel-heading button").filter({hasText: "刷新"}).click();
  await page.locator("button.finished-inventory-row").click();
  await button("关闭").waitFor();
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  console.log("库存修正抽屉通过：请求未明时拦截关闭、翻页与跳转，草稿/上传/关联/确认/留货保留各自幂等键，同账号续期后原记录消失仍可核对，明确回执后解锁。");
} catch (error) {
  console.error(errors, (await page.locator("body").innerText()).slice(-850));
  throw error;
} finally {
  release();
  await browser.close();
}
