import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { buildXlsxWorkbookFromWorksheets } from "../../src/domain/xlsxWorkbook.js";

// node scripts/check-legacy-supplier-credit-postgres-r2.mjs --supplier-browser
// Serve only local build assets through Playwright. Login, reads and writes go
// through the isolated HTTP service and its actual PostgreSQL repositories.
export async function checkSupplierFirstReleaseBrowser({ origin, password, dir }) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const bundle = join(dir, "web");
  const site = "https://supplier-first-release.invalid";
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", bundle, "--emptyOutDir"], {
    env: { ...process.env, VITE_ERP_RUNTIME_MODE: "strict", VITE_ERP_API_BASE_URL: "/api",
      VITE_RAW_MATERIAL_FIRST_RELEASE: "true", VITE_ERP_STAGING_AUTH_BYPASS: "false" },
  });
  const browser = await chromium.launch();
  const errors = [], payments = [];
  let page;
  const button = name => page.getByRole("button", { name, exact: true });
  const open = async role => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    page = await context.newPage();
    page.setDefaultTimeout(6500);
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => {
      if (response.url().endsWith("/confirm-payment")) payments.push(response.status());
      if (response.status() >= 400) errors.push(response.status() + " " + new URL(response.url()).pathname);
    });
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== site) { errors.push(url.origin); return route.abort(); }
      if (url.pathname === "/") return route.fulfill({ path: join(bundle, "index.html") });
      if (url.pathname.startsWith("/assets/")) return route.fulfill({ path: join(bundle, url.pathname) });
      if (url.pathname.startsWith("/api/")) {
        const response = await route.fetch({ url: origin + url.pathname + url.search, maxRedirects: 0 });
        return route.fulfill({ response });
      }
      return route.abort();
    });
    await page.goto(site + "/");
    await page.getByPlaceholder("请输入登录名").fill("fixture." + role);
    await page.getByPlaceholder("请输入密码").fill(password);
    await button("登录").click();
    await button("收货录入").click();
    await page.getByRole("tab", { name: /月结对账/ }).click();
    await expect(page.getByRole("heading", { name: "供应商月结" })).toBeVisible();
  };
  const confirm = async name => {
    await button(name).click();
    await button("确认").click();
  };
  try {
    await open("office");
    const columns = ["日期", "单号", "客户名称", "商品名称", "规格", "颜色", "数量", "批号", "总重", "单价", "金额"];
    const row = ["2026-09-03", "UI-01", "测试工厂", "测试原材料", "70cm", "海兰", 1, "", 20, 1, 20];
    const other = ["2026-09-03", "UI-01", "测试工厂", "测试原材料", "70cm", "米黄", 1, "", 80, 1, 80];
    const upload = async rows => {
      const xlsx = buildXlsxWorkbookFromWorksheets({ title: "北陈发货明细", worksheets: [{ name: "每日发货明细", rows: [columns, ...rows] }] });
      await page.getByLabel("上传供应商月结 Excel").setInputFiles({
        name: "北陈2026年9月.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: Buffer.from(xlsx),
      });
    };
    await page.getByPlaceholder("表名未注明时填写").fill("北陈");
    await upload([row, other, row]);
    await expect(page.getByText(/重复计算了同一卷/)).toBeVisible();
    await expect(button("保存，开始核对")).toBeDisabled();
    const total = ["2026-09-03", "UI-01", "测试工厂", "测试原材料", "70cm", "", 2, "", 100, 1, 100];
    for (const items of [[total, row, other], [total, total]]) {
      await upload(items);
      await expect(page.getByText(/合计 200 kg，超过原单 100 kg/)).toBeVisible();
      await expect(button("保存，开始核对")).toBeDisabled();
    }
    await upload([row, other]);
    const dates = page.locator(".supplier-upload-preview input[type=date]");
    await dates.nth(0).fill("2026-09-01");
    await dates.nth(1).fill("2026-09-15");
    await button("保存，开始核对").click();
    await confirm("核对一致");
    await confirm("确认对账");
    await expect(button("生成应付")).toBeDisabled();
    await open("finance");
    await page.getByRole("button", { name: /北陈.*xlsx/ }).click();
    await confirm("生成应付");
    const amount = page.getByLabel("本次实付");
    const reference = page.getByLabel("流水号或财务凭证号");
    await expect(amount).toHaveValue("80");
    await amount.fill("81");
    await expect(button("登记付款")).toBeDisabled();
    await amount.fill("30");
    await expect(button("登记付款")).toBeDisabled();
    await reference.fill("UI-PAY-01");
    await button("登记付款").click();
    await button("取消").click();
    assert.deepEqual(payments, []);
    await confirm("登记付款");
    await expect(amount).toHaveValue("50");
    await amount.fill("49");
    await page.getByLabel("抹零", { exact: true }).fill("1");
    await reference.fill("UI-PAY-02");
    await confirm("登记付款");
    await expect(page.getByText("该月结已付清，无需操作。")).toBeVisible();
    assert.deepEqual(payments, [200, 200]);
    assert.deepEqual(errors, []);
    console.log("PASS first-release Chromium + signed API + PostgreSQL: Excel, duplicate roll block, 100 - 20 = 80, office to finance, cancel, 30 + 49 + rounding 1.");
  } catch (error) {
    console.error("First-release fixture diagnostics", errors, (await page?.locator("body").innerText())?.slice(-700));
    throw error;
  } finally {
    await browser.close();
  }
}
