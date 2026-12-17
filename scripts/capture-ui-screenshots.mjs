// 给线上同款界面（完整评审稿，npm run review:dev，端口 4174）的主要页面截图，用于界面改动前后对比。
// CI 的 ui-screenshots 工作流会对 PR 分支和目标分支各跑一次。
// 用法：node scripts/capture-ui-screenshots.mjs <输出目录> [前端地址，默认 http://127.0.0.1:4174/]

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, devices } from "playwright";
import { navViewMap } from "../docs/prototypes/raw-material-roll-inventory-review/src/navigation.js";
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";

const expectedCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

const outDir = process.argv[2] ?? "screenshots/ui-compare";
const baseUrl = (process.argv[3] ?? "http://127.0.0.1:4174/").replace(/\/?$/, "/");

const pages = [
  ["today", "今天"],
  ["shared-todos", "公共待办"],
  ["order-entry", "开单"],
  ["order-pool", "订单跟踪"],
  ["material-receiving", "收货录入"],
  ["roll-inventory", "卷料库存"],
  ["production-tasks", "生产任务"],
  ["packing-labels", "打包标签"],
  ["outbound-delivery", "发货安排"],
  ["inventory-query", "无纺布袋"],
  ["customer-statements", "对账收款"],
  ["supplier-month-end", "供应商月结"],
  ["customer-records", "客户档案"],
];
const viewports = [
  { name: "1440", width: 1440, height: 900, viewport: "desktop" },
  { name: "1280", width: 1280, height: 800, viewport: "desktop" },
  // P2-06: narrow office laptops / half-screen windows must not scroll sideways.
  { name: "1100", width: 1100, height: 800, viewport: "desktop" },
  { name: "800", width: 800, height: 900, viewport: "desktop" },
  { name: "720", width: 720, height: 900, viewport: "desktop" },
];
const mobilePages = [["material-receiving", "收货录入-手机"]];

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch();
const report = [];

// Vite 开发服务器首次加载会预构建依赖并整页刷新，期间加载的页面可能拿到过期的模块而白屏。
// 先预热一次，并在 #root 为空时重试。
async function warmUp() {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  for (const [hash] of pages) {
    await page.goto(`${baseUrl}?erpViewport=desktop&uiShot=warmup#${hash}`, { waitUntil: "load" }).catch(() => {});
    await page.waitForTimeout(1200);
  }
  await page.waitForTimeout(4000);
  await page.close();
}

async function rootIsEmpty(page) {
  return page.evaluate(() => (document.getElementById("root")?.childElementCount ?? 0) === 0);
}

async function capture({ width, height, viewport, name }, hash, label, fullPage) {
  const handset = viewport === "mobile" ? devices["iPhone 13"] : {};
  const page = await browser.newPage({ ...handset, viewport: { width, height }, deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error?.message ?? error)));
  page.on("console", (message) => { if (message.type() === "error") errors.push(`console: ${message.text()}`.slice(0, 300)); });
  const file = `${name}-${label}.png`;
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await page.goto(`${baseUrl}?erpViewport=${viewport}&uiShot=${attempt}#${hash}`, { waitUntil: "load" });
      await page.waitForTimeout(1500);
      if (!(await rootIsEmpty(page))) break;
      await page.waitForTimeout(3000);
    }
    // 应用会在后台轮询，不等 networkidle；等加载提示消失再截。
    await page.getByText("正在读取", { exact: false }).first().waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(500);
    // Under 760px the desktop sidebar is a closed drawer. Check the actual
    // business page, not the visibility of its menu.
    const readySelector = viewport === "mobile" ? ".raw-material-mobile-capture-card"
      : `.app-shell[data-active-view="${navViewMap[hash]}"]`;
    await page.locator(readySelector)
      .first().waitFor({ state: "visible", timeout: 10_000 });
    const identity = await page.locator("html").evaluate(el => ({ ...el.dataset }));
    assert.equal(identity.erpAppId, "bagwin-complete-review-4174");
    assert.equal(identity.erpRuntimeFamily, viewport);
    assert.equal(identity.erpPreviewBaseCommit, expectedCommit);
    await page.screenshot({ path: join(outDir, file), fullPage });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    // Name the widest elements that stick out, so an overflow can be traced to its cause.
    const overflowCulprits = overflow > 0 ? await page.evaluate(() => {
      const limit = document.documentElement.clientWidth;
      const describe = (node) => `${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ""}${[...node.classList].slice(0, 3).map((name) => `.${name}`).join("")}`;
      return [...document.querySelectorAll("body *")]
        .map((node) => ({ node, rect: node.getBoundingClientRect(), style: getComputedStyle(node) }))
        .filter(({ node, rect, style }) => rect.right > limit + 1 && style.position !== "fixed" && rect.width > 0 && node.getClientRects().length)
        // Keep the outermost offenders: skip a node whose parent already sticks out.
        .filter(({ node }) => !node.parentElement || node.parentElement.getBoundingClientRect().right <= limit + 1 || node.parentElement === document.body)
        .sort((left, right) => right.rect.right - left.rect.right)
        .slice(0, 8)
        .map(({ node, rect, style }) => ({ element: describe(node), path: [node.parentElement, node.parentElement?.parentElement].filter(Boolean).map(describe).reverse().join(" > "), right: Math.round(rect.right), width: Math.round(rect.width), minWidth: style.minWidth, gridTemplateColumns: style.gridTemplateColumns.slice(0, 80) }));
    }) : [];
    report.push({ viewport: name, page: label, file, blank: await rootIsEmpty(page), horizontalOverflowPx: overflow, overflowCulprits, pageErrors: errors });
  } catch (error) {
    report.push({ viewport: name, page: label, file: null, error: String(error?.message ?? error), pageErrors: errors });
  } finally {
    await page.close();
  }
}

await warmUp();
for (const viewport of viewports) {
  for (const [hash, label] of pages) await capture(viewport, hash, label, false);
}
for (const [hash, label] of mobilePages) {
  await capture({ name: "390", width: 390, height: 844, viewport: "mobile" }, hash, label, true);
}

await browser.close();
await writeFile(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(`Captured ${report.filter((item) => item.file).length}/${report.length} UI screenshots into ${outDir}`);
if (report.some(item => item.blank || item.error)) {
  console.error("预览来源、设备界面或页面内容核对失败，请查看 report.json。");
  process.exitCode = 1;
}
