import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { FACTORY_SALES_PRICE_LIST_20261028 as list } from "../shared/pricing/factorySalesPriceList.js";

const origin = process.env.ERP_RECEIVING_CLEANUP_UI_BASE_URL || "http://127.0.0.1:4174/";
const output = ".erp-local-storage/ci/finished-goods-links";
await mkdir(output, { recursive: true });
const base = { size: "30*38*10", category: "无纺布袋", color: "红色", zone: "A01", handle: "普通提", goodsType: "印刷通货", pattern: "福字袋", inStock: 5300, reserved: 120, locked: 80, pending: 100 };
const stock = [
  { ...base, id: "FU-A" }, { ...base, id: "FU-B", zone: "A02" },
  { ...base, id: "XI", pattern: "喜字袋" }, { ...base, id: "PLAIN", goodsType: "纯色通货", pattern: "—", style: "空白袋" },
  { ...base, id: "OTHER", size: "25×30×10" }, { ...base, id: "FILM", category: "覆膜无纺布袋" },
];
stock.push(
  { ...base, id: "FILM-37", category: "覆膜无纺布袋", goodsType: "纯色通货", pattern: "—", size: "30*37*10cm" },
  { ...base, id: "FILM-27", category: "覆膜无纺布袋", goodsType: "纯色通货", pattern: "—", size: "30*27*10" },
);
let priceItems = list.items;
const browser = await chromium.launch();
const errors = [];
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.setDefaultTimeout(12000);
page.on("pageerror", error => errors.push(error.message));
const button = name => page.getByRole("button", { name, exact: true });
const catalog = page.getByRole("table", { name: "成品资料列表" });
const stockRows = page.locator("button.finished-inventory-row");
const prices = page.getByRole("region", { name: "销售价格" });
const ledgerReads = [];
try {
  await page.route("**/api/**", async route => {
    const request = route.request(), url = new URL(request.url());
    const path = url.pathname;
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && path !== "/api/auth/prototype-login") {
      errors.push(`非预期写入 ${path}`);
      return route.abort();
    }
    const paged = items => route.fulfill({ json: { items, page: Number(url.searchParams.get("page")), pageSize: Number(url.searchParams.get("pageSize")), total: items.length } });
    if (path === "/api/inventory/items") return paged(stock);
    if (path === "/api/inventory/ledger-entries") {
      const id = url.searchParams.get("inventoryItemId");
      ledgerReads.push(id);
      return paged([{ ledgerId: "CHANGE-" + id, inventoryItemId: id, sourceType: "order_confirm", sourceId: "LINE-" + id, qtyBefore: 12, qtyChange: 4, qtyAfter: 16 }]);
    }
    if (path === "/api/inventory/correction-drafts") return paged([]);
    if (path === "/api/sales-prices") return route.fulfill({ json: { salesPrices: { current: { ...list, items: priceItems, versionNo: 1 }, history: [] } } });
    return route.continue();
  });
  await page.goto(`${origin}?erpViewport=desktop&catalog=${Date.now()}#general-prices`);
  await catalog.getByRole("row").filter({ hasText: "福字袋" }).first().waitFor();
  await page.screenshot({ path: `${output}/catalog-1280.png` });
  const query = page.getByLabel("成品资料搜索");
  await query.fill("未收录的图案");
  await catalog.getByText("没有匹配的成品规格").waitFor();
  assert.equal(await button("查看对应库存").count(), 0);
  await query.fill("福字袋");
  const selected = catalog.getByRole("row").filter({ hasText: "30×37×10" });
  await selected.click();
  await button("查看对应库存").click();
  await stockRows.first().waitFor();
  assert.equal(await stockRows.count(), 2, "按系列和规范尺寸筛选，不混入相同尺寸的喜字袋、纯色袋和覆膜袋");
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await page.locator(".finished-goods-table-scroll").evaluate(el => el.scrollWidth - el.clientWidth), 0);
  await page.screenshot({ path: `${output}/inventory-1280.png` });
  const stockSearch = page.getByLabel("无纺布袋库存搜索");
  await stockSearch.fill("红色");
  for (const [index, id] of ["FU-A", "FU-B"].entries()) {
    await stockRows.nth(index).click();
    const drawer = page.locator("dialog.finished-stock-drawer");
    await drawer.getByText(id, { exact: true }).waitFor();
    await button("库存流水与盘点").click();
    await drawer.getByText("LINE-" + id, { exact: true }).waitFor();
    await drawer.getByText("查看来源订单").waitFor();
    if (index === 0) await page.screenshot({ path: `${output}/stock-drawer.png` });
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });
    assert.equal(await stockRows.nth(index).evaluate(el => document.activeElement === el), true);
    assert.equal(await stockSearch.inputValue(), "红色");
  }
  // React StrictMode may replay the initial GET. Both requests must still refer to the same item.
  assert.deepEqual(ledgerReads.filter((id, index) => id !== ledgerReads[index - 1]), ["FU-A", "FU-B"]);
  await button("返回成品资料").click();
  await selected.waitFor();
  assert.equal(await selected.getAttribute("aria-pressed"), "true");
  assert.equal(await query.inputValue(), "福字袋");
  await button("查看销售价格").click();
  const gift = prices.getByRole("table", { name: "礼品袋（丝印金色）价格" });
  await gift.waitFor();
  assert.equal(await gift.getByRole("row").count(), 2);
  assert.equal(await gift.getByRole("columnheader", { name: "喜", exact: true }).count(), 0);
  assert.equal(await gift.getByRole("columnheader", { name: "福", exact: true }).count(), 1);
  await page.screenshot({ path: `${output}/price-filter.png` });
  await button("查看全部价格").click();
  await page.getByLabel("销售价格搜索").fill("40x30x10");
  assert.equal(await prices.locator(".sales-price-row:not(.head)").count(), 2);
  await button("返回成品资料").click();
  await query.fill("30*27*10");
  await catalog.getByRole("row").filter({ hasText: "小狗袋" }).waitFor();
  const film = catalog.getByRole("row").filter({ hasText: "覆膜无纺布袋" });
  assert.equal(await film.count(), 0, "小狗袋尺寸不得混入覆膜目录");
  await query.fill("30*37*10cm");
  await film.click();
  await button("查看对应库存").click();
  await stockRows.first().waitFor();
  assert.equal(await stockRows.count(), 1);
  await stockRows.first().click();
  await page.getByRole("dialog").getByText("FILM-37", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await button("返回成品资料").click();
  assert.equal(await film.getAttribute("aria-pressed"), "true");
  await button("查看销售价格").click();
  const filmTable = prices.getByRole("table", { name: "覆膜款价格" });
  await filmTable.waitFor();
  assert.equal(await filmTable.getByRole("row").count(), 2);
  assert.deepEqual(await filmTable.getByRole("cell").allTextContents(), ["覆膜-竖中号", "30×37×10", "0.63", "0.66"]);
  await page.screenshot({ path: `${output}/laminated-303710.png` });
  await button("返回成品资料").click();
  // Remove only the two prices for this size. A similar product must never fill the gap.
  priceItems = list.items.filter(item => item.category !== "laminated" || item.sizeKey !== "30*37*10");
  await button("查看销售价格").click();
  await prices.getByText("当前价目表未收录此规格。").waitFor();
  assert.equal(await prices.getByRole("table").count(), 0, "不能用相似规格替补");
  assert.deepEqual(errors, []);
  console.log("成品资料、库存抽屉与销售价格联动通过，核对了同尺寸多系列、两个库存项的流水、权限入口、返回选中、覆膜竖中号的普通和金银两档价格及缺价。");
} catch (error) {
  await page.screenshot({ path: `${output}/error.png` });
  console.error(errors, (await page.locator("body").innerText()).slice(-500));
  throw error;
} finally {
  await browser.close();
}
