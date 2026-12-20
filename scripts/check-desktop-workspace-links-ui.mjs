// Exercise the complete mounted shell with anonymous records. Only the test
// identity exchange may write, even if a regression clicks a different action.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createFulfillmentReadProjectionService } from "../server/services/fulfillmentReadProjectionService.mjs";

const origin = process.env.ERP_RECEIVING_CLEANUP_UI_BASE_URL || "http://127.0.0.1:4174/";
const customers = Array.from({ length: 40 }, (_, i) => ({
  customerId: "C-" + i, name: "同名门店", enabled: true, settlementCycle: "月结",
}));
const bills = [
  ["S-1", "C-1", "L-A", "F-A", 100], ["S-2", "C-29", "L-B", "F-B", 200],
  ["S-3", "C-29", "L-B", "F-C", 300], ["S-4", "C-29", "L-B", "F-X", 400, "voided"],
].map(([statementId, customerId, line, batch, amount, status]) => ({
  statementId, customerId, customerName: "同名门店", orderLineIds: [line], fulfillmentIds: [batch], currentReceivable: amount,
  currentReceived: 25, currentUnpaid: amount - 25, historicalDebt: 9000, status: status || "current_period",
}));
const orderLines = ["L-A","L-B"].map((id, index) => ({ id, orderLineId: id, customerId: index ? "C-29" : "C-1",
  customerName: "同名门店", productName: index ? "关联袋" : "其他袋", orderType: "stock", qty: 500, size: "30*37*10", color: "红色" }));
const fulfillments = ["F-A","F-B","F-C","F-OTHER"].map((id, index) => ({ id, orderLineId: index ? "L-B" : "L-A",
  customerId: index ? "C-29" : "C-1", qty: 250, method: "送货", status: "待出库", revision: 1 }));
const shipments = createFulfillmentReadProjectionService().listFulfillments({ workspace: { orderLines, fulfillments, customers: customers.map(row => ({ ...row, id: row.customerId })) } }).items;
const employees = ["E-1", "E-2"].map(employeeId => ({ employeeId, name: "同名员工", roleName: "库房", status: "在职" }));
const collections = new Map([
  ["/api/master-data/customer-records", customers], ["/api/statements/customers", bills],
  ["/api/fulfillments", shipments], ["/api/master-data/employee-account-reviews", employees],
]);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10000);
  const errors = [], reads = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && path !== "/api/auth/prototype-login") {
      errors.push("意外写入 " + path);
      return route.abort();
    }
    reads.push(path + url.search);
    const items = path === "/api/order-lines" ? (url.searchParams.get("includeHistory") === "true" ? orderLines : orderLines.slice(0, 1)) : collections.get(path);
    if (items) return route.fulfill({ json: { items, total: items.length, page: 1, pageSize: Number(url.searchParams.get("pageSize") || 50) } });
    if (path.endsWith("/profile")) return route.fulfill({ json: { profile: customers.find(row => row.customerId === path.split("/").at(-2)) } });
    if (path.endsWith("/delivery-addresses")) return route.fulfill({ json: { addresses: [] } });
    if (path === "/api/payroll/workbench") return route.fulfill({ json: {
      employees: url.searchParams.get("month") === "2025-07" ? employees.slice(0, 1) : employees,
      payrollRuns: [], summary: {}, sourceStatus: { configured: false },
    } });
    if (path.startsWith("/api/attendance/employees/")) return route.fulfill({ json: { days: [] } });
    if (path.includes("/payroll/") && path.includes("history")) return route.fulfill({ json: { items: [] } });
    return route.continue();
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const nav = id => page.locator('[data-nav-id="' + id + '"]').click();
  const list = page.locator("main .business-table-body");
  await page.goto(origin + "?erpViewport=desktop#today");
  await button("业务流程").click();
  await page.locator(".workflow-path").filter({ hasText: "订单交付" }).getByText("对账收款").click();
  await button("返回今天").click();
  await page.locator(".workflow-path").first().waitFor();
  await nav("customer-records");
  const search = page.getByLabel("客户档案搜索");
  await search.fill("同名");
  const customer = list.getByRole("row").filter({ hasText: "C-29" });
  await customer.click();
  const scroll = () => page.locator(".business-table-scroll, .business-table-body").evaluateAll(rows => rows.map(row => row.scrollTop));
  const positions = await scroll();
  assert.ok(positions.some(top => top > 0));
  await button("查往来账").click();
  await page.getByText("客户编号 · C-29").waitFor();
  assert.equal(await list.getByRole("row").count(), 3);
  assert.match(await page.locator(".statement-range").innerText(), /有效账单 2 张[\s\S]*¥500[\s\S]*¥50[\s\S]*¥450/);
  await page.getByLabel("对账收款搜索").fill("S-3");
  await button("查看订单明细 L-B").click();
  await page.locator("main .order-pool-workbench").waitFor();
  await page.locator("main .track-detail header").getByText(/L-B/).waitFor();
  assert.equal(await page.locator("button.track-row").count(), 1);
  assert.doesNotMatch(await page.locator("main").innerText(), /其他袋/);
  await button("返回对账收款").click();
  assert.equal(await page.getByLabel("对账收款搜索").inputValue(), "S-3");
  await button("返回客户档案").click();
  assert.equal(await search.inputValue(), "同名");
  assert.equal(await customer.getAttribute("aria-pressed"), "true");
  assert.deepEqual(await scroll(), positions);
  await button("查该客户订单").click();
  await page.locator("main .track-detail header").getByText(/L-B/).waitFor();
  assert.equal(await page.locator("button.track-row").count(), 1);
  await nav("outbound-delivery");
  const delivery = page.getByLabel("出库交付搜索");
  await page.locator(".ship-group").nth(1).waitFor();
  assert.equal(await page.locator(".ship-group").count(), 2);
  await delivery.fill("F-C");
  await button("打开对账收款").click();
  await page.getByText(/仅显示发货批次 F-C/).waitFor();
  assert.equal(await list.getByRole("row").count(), 1);
  assert.match(await page.locator("main aside").innerText(), /S-3/);
  await button("返回发货安排").click();
  assert.equal(await delivery.inputValue(), "F-C");
  await delivery.fill("F-OTHER");
  await button("打开对账收款").click();
  await page.getByText(/未查到与本批次直接关联的账单/).waitFor();
  assert.ok(await button("查看对账明细与收款").isDisabled());
  await nav("people-machines");
  await list.getByRole("row").nth(1).click();
  await button("查看考勤与工资").click();
  await page.getByText(/月 · E-2/).waitFor();
  assert.equal(await page.locator("button.payroll-review-row").nth(1).getAttribute("aria-pressed"), "true");
  await page.getByLabel("工资月份").fill("2025-07");
  await page.getByText(/本月未找到员工 E-2/).waitFor();
  assert.equal(await page.locator('.payroll-review-row[aria-pressed="true"]').count(), 0);
  await button("返回员工机台").click();
  await button("查看考勤与工资").click();
  assert.equal(await page.getByLabel("工资月份").inputValue(), "2025-07");
  assert.ok(!reads.some(path => path.includes("/attendance/employees/E-1")));
  assert.deepEqual(errors, []);
  console.log("通过：流程导航、同名客户与历史订单、逐批对账、筛选汇总、两级原位返回、员工编号与缺席月份，无业务写入。");
} finally { await browser.close(); }
