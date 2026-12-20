// Signed local preview and synthetic business records. Never submit a business write.
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 920 } });
const errors = [];
const blocked = [];
page.on("pageerror", error => errors.push(error.message));
const order = { customerId: "C-SYN", customerName: "订单核验客户", orderType: "stock", size: "30*37*10", qty: 800, bagColor: "牛仔蓝" };
const orders = [
  { ...order, orderLineId: "OL-RED", status: "已备货", inventory: "可用" },
  { ...order, orderLineId: "OL-BLUE", status: "待排产", inventory: "缺货", hasProductionTask: true },
  { ...order, orderLineId: "OL-CLOSED", status: "已关闭", inventory: "缺货" },
  { ...order, orderLineId: "OL-PACK", status: "待打包", hasProductionTask: true },
  { ...order, orderLineId: "OL-SEW", status: "制袋中", hasProductionTask: true },
];
const draft = {
  id: "DRAFT-SYN", sourceChannel: "manual", sourceText: "六行开单核验", revision: 1,
  lines: Array.from({ length: 6 }, (_, index) => ({
    id: "LINE-" + index, orderType: "custom_print", color: "牛仔蓝", size: "30*37*10", handle: "普通提",
    print: "是", printColor: index < 3 ? "白色" : "", printSide: index < 2 ? "双面" : "",
    product: "空白袋", printContent: index < 4 ? "核验" : "", qty: 3000,
    fulfillment: index % 2 ? "送货" : "自提", artworkStatus: "待上传",
  })),
};
const production = ["PROD-1", "PROD-2", "OTHER-PROD"].map((productionTaskId, index) => {
  const orderLineId = index === 2 ? "OL-RED" : "OL-BLUE";
  return { productionTaskId, orderLineId, productionTask: { productionTaskId, orderLineId, status: "生产中" },
    latestReport: { productionTaskId, orderLineId, reportId: "REPORT-" + index, qualifiedQty: 20 } };
});
const batches = ["BATCH-1", "BATCH-2", "OTHER-BATCH"].map((fulfillmentId, index) => ({
  fulfillmentId, orderLineId: index === 2 ? "OL-RED" : "OL-BLUE", customerId: order.customerId,
  status: "待出库", packageLabelRows: [{
    packageId: "BOX-" + index,
    contents: [{ orderLineId: "OL-BLUE", fulfillmentId, packedQty: 50 }, { orderLineId: "OL-RED", fulfillmentId: "OTHER-BATCH", packedQty: 200 }],
  }],
}));
let removeSelected = false;
await page.route("**/api/**", async route => {
  const req = route.request(), url = new URL(req.url()), path = url.pathname;
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method()) && !path.endsWith("/auth/prototype-login")) {
    blocked.push(path);
    return route.abort();
  }
  const data = {
    "/api/order-lines": removeSelected ? [orders[0]] : orders,
    "/api/order-drafts": [draft],
    "/api/production-tasks": production,
    "/api/packing-tasks": [],
    "/api/fulfillments": batches,
    "/api/statements/customers": [
      { statementId: "BILL-1", customerId: order.customerId, orderLineIds: ["OL-BLUE"], fulfillmentIds: ["BATCH-2"] },
      { statementId: "OTHER-BILL", customerId: order.customerId, orderLineIds: ["OL-RED"] },
    ],
  };
  if (!(path in data)) return route.continue();
  return route.fulfill({ json: { items: data[path], total: data[path].length, page: 1, pageSize: Number(url.searchParams.get("pageSize") || 200) } });
});

const openPage = nav => page.goto(`http://127.0.0.1:4174/?erpViewport=desktop&orderLinks=${Date.now()}#${nav}`);
try {
  await openPage("order-pool");
  const search = page.getByLabel("订单池搜索");
  const detail = page.locator(".track-detail");
  await search.fill("OL-CLOSED");
  await expect(detail).toContainText("流程已终止");
  await expect(detail.locator(".track-step")).toHaveCount(0);
  await expect(detail.getByRole("button", { name: "修改数量 / 作废" })).toBeDisabled();
  await expect(detail.getByRole("button", { name: "查关联记录" })).toBeEnabled();
  await search.clear();
  await page.getByRole("tab", { name: /制袋中/ }).click();
  await expect(page.locator("button.track-row")).toHaveCount(1);
  await expect(detail).toContainText("OL-SEW");
  await page.getByRole("tab", { name: /全部订单/ }).click();
  await page.locator("button.track-row").nth(1).click({ timeout: 12000 });
  await expect(detail).toContainText("OL-BLUE");
  await expect(detail).toContainText("制袋");
  await search.fill("没有这张订单");
  await expect(page.locator(".track-ledger")).toContainText("没有符合条件的订单");
  await expect(detail).not.toContainText(/OL-RED|OL-BLUE|修改数量|作废/);
  await search.fill("OL-BLUE");
  await detail.getByText("查关联记录").click();
  for (const id of ["PROD-1", "PROD-2", "BATCH-1", "BATCH-2", "BILL-1", "REPORT-0"]) await expect(detail).toContainText(id);
  await expect(detail).not.toContainText(/OTHER-PROD|OTHER-BATCH|OTHER-BILL/);
  await detail.getByText("本批实包", { exact: false }).first().click();
  await expect(detail).toContainText("BOX-0 · 本行 50 个");
  await expect(detail).not.toContainText("200 个");
  if (process.env.ERP_ORDER_TEST_SHOTS) await page.screenshot({ path: `${process.env.ERP_ORDER_TEST_SHOTS}/order-related.png` });
  await detail.getByRole("button", { name: /BATCH-2/ }).click();
  await expect(page.locator(".fulfillment-workbench .linked-scope").first()).toContainText("OL-BLUE");
  await expect(page.locator(".fulfillment-workbench .ship-row")).toHaveCount(2);
  await page.locator(".workspace-back").click();
  await expect(search).toHaveValue("OL-BLUE");
  await expect(detail.getByRole("button", { name: /BATCH-2/ })).toBeFocused();
  await expect(detail).not.toContainText(/OTHER-PROD|OTHER-BATCH|OTHER-BILL/);
  await detail.getByRole("button", { name: "返回工序进度" }).click();
  await expect(detail).toContainText("计划工序");
  await search.clear();
  await page.locator("button.track-row").nth(1).click();
  removeSelected = true;
  await page.getByLabel("刷新当前工作台").click();
  await expect(detail).toContainText("未找到订单明细 OL-BLUE");
  await expect(detail).not.toContainText(/OL-RED|修改数量|作废/);

  await openPage("order-entry");
  const rows = page.locator("fieldset.pricing-line-row");
  await expect(rows).toHaveCount(6, { timeout: 10000 });
  for (const width of [1280, 1400, 1600, 1920, 1150, 1024]) {
    await page.setViewportSize({ width, height: 880 });
    const sizes = await page.evaluate(() => {
      const metrics = selector => [...document.querySelectorAll(selector)].map(el => ({
        width: el.clientWidth, overflow: el.scrollWidth - el.clientWidth, height: el.getBoundingClientRect().height,
      }));
      return { columns: metrics(".pricing-editor,.pricing-review,.pricing-precheck li"), rows: metrics(".pricing-line-main"), tags: metrics(".pricing-line-tags .pricing-tag") };
    });
    if (process.env.ERP_ORDER_TEST_SHOTS) await page.screenshot({ path: `${process.env.ERP_ORDER_TEST_SHOTS}/order-entry-${width}.png` });
    console.log(width, sizes.columns.slice(0, 2), sizes.rows[0], sizes.tags[0]);
    assert.ok(sizes.columns.every(item => item.overflow <= 1), "quote or editor overflow at " + width);
    assert.ok(sizes.rows.every(item => item.overflow <= 1 && item.height < (width >= 1280 ? 120 : 205)), "row overflow at " + width);
    assert.ok(sizes.tags.every(item => item.height <= 35), "vertical status at " + width);
  }
  await page.getByRole("button", { name: "定位第6行印刷颜色" }).click();
  await expect(page.getByLabel("第6行印色", { exact: true })).toBeFocused();
  await page.getByRole("button", { name: /定位第6行稿件/ }).click();
  const input = page.getByLabel("第6行稿件状态", { exact: true });
  await expect(input).toBeFocused();
  assert.ok((await input.boundingBox()).y < (await page.locator(".pricing-actions").boundingBox()).y);
  await page.getByRole("button", { name: "收起报价核对" }).click();
  await expect(page.locator(".pricing-review")).toBeHidden();
  await page.getByRole("button", { name: "展开报价核对" }).click();
  await expect(rows).toHaveCount(6);
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
  console.log("PASS order tracking, exact linked rows, missing-field focus and six-line responsive pricing.");
} finally {
  await browser.close();
}
