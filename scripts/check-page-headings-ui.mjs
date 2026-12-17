// 每个桌面页面应当恰好一个 h1（页面标题）。工资核算标题已在负责人批准后改为 h1。
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { expect } from "@playwright/test";

const pages = [
  "shared-todos", "order-entry", "order-pool", "material-receiving", "roll-inventory",
  "production-tasks", "packing-labels", "print-devices", "mold-changes", "outbound-delivery",
  "inventory-query", "laminated-inventory", "customer-statements", "supplier-month-end",
  "raw-material-cost", "payroll-attendance", "customer-records", "general-prices",
  "people-machines", "today", "sales-prices",
];
const headingNames = { "packing-labels": "打包任务", "inventory-query": "无纺布袋库存", "laminated-inventory": "覆膜袋库存" };

const origin = process.env.ERP_RECEIVING_CLEANUP_UI_BASE_URL || "http://127.0.0.1:4174/";
const browser = await chromium.launch();
const blocked = [];
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && !path.endsWith("/auth/prototype-login")) {
      blocked.push(path);
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}?erpViewport=desktop&headings=${Date.now()}`, { waitUntil: "load" });
  await page.getByText("管理A", { exact: true }).first().waitFor({ timeout: 45000 });
  await page.locator(".pc-nav-group-button").first().waitFor({ state: "visible" });
  const headers = page.locator(".pc-nav-group-button");
  for (let i = 0; i < await headers.count(); i += 1) {
    const header = headers.nth(i);
    if ((await header.getAttribute("aria-expanded")) !== "true") await header.click();
  }
  for (const id of pages) {
    const nav = page.locator(`[data-nav-id="${id}"]`);
    await nav.first().waitFor({ state: "visible" });
    const title = headingNames[id] ?? (await nav.first().locator("span").first().innerText()).trim();
    await nav.first().click();
    await page.locator(`[data-nav-id="${id}"][aria-current="page"]`).waitFor({ state: "visible" });
    // Lazy routes can leave the previous page mounted while the next chunk loads.
    await expect(page.locator("main h1"), `${id} 应恰好一个与入口对应的 h1`)
      .toContainText([title], { timeout: 12000 });
    await expect(page.locator("main h1")).toHaveCount(1);
  }
  assert.deepEqual(blocked, [], `不得业务写入: ${JSON.stringify(blocked)}`);
  assert.deepEqual(errors, [], `不得页面错误: ${JSON.stringify(errors)}`);
  console.log(`Page heading checks passed: ${pages.length}/${pages.length} 页恰好一个 h1。`);
} finally {
  await browser.close();
}
