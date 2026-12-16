import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { buildXlsxWorkbookFromWorksheets } from "../../src/domain/xlsxWorkbook.js";
import { getRolePermissionSet } from "../../shared/auth/roleCatalog.js";
import { getUiActionState } from "../../src/auth/seedPermissions.js";
import { createOfficeRawMaterialActions } from "../../src/app/createOfficeRawMaterialActions.js";
import * as supplierApi from "../../src/services/officeRawMaterialSupplierStatementApiClient.js";

const require = createRequire(import.meta.url);

export async function checkSupplierSettlementWorkspace(baseUrl, draft) {
  assert.match(baseUrl, /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
  const dir = await mkdtemp(join(tmpdir(), "erp-supplier-root-"));
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  let tree;
  try {
    const built = await build({
      stdin: {
        contents: `import { RawMaterialRoute } from "./src/app/routes/RawMaterialRoute.jsx";
          export { create, act } from "react-test-renderer";
          export const element = props => <RawMaterialRoute {...props} firstReleaseMode />;`,
        resolveDir: process.cwd(), loader: "jsx",
      },
      bundle: true, platform: "node", format: "cjs", jsx: "automatic", write: false, logLevel: "silent",
      loader: { ".jpg": "text", ".svg": "text", ".png": "text" },
      plugins: [{ name: "test-components", setup(context) {
        context.onResolve({ filter: /^(react(?:\/.*)?|react-test-renderer)$/ }, (args) => ({ path: require.resolve(args.path), external: true }));
        context.onResolve({ filter: /^@ant-design\/icons$/ }, () => ({ path: "icons", namespace: "no-dom" }));
        context.onLoad({ filter: /.*/, namespace: "no-dom" }, () => ({ contents: Object.keys(require("@ant-design/icons")).filter((name) => name.endsWith("Outlined") || name.endsWith("Filled") || name.endsWith("TwoTone")).map((name) => `export const ${name} = () => null;`).join("\n"), loader: "js" }));
        context.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
      } }],
    });
    const file = join(dir, "test.cjs");
    await writeFile(file, built.outputFiles[0].text);
    const { act, create, element } = require(file);
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const prompts = [];
    let approve = true;
    globalThis.window = { confirm: (message) => { prompts.push(message); return approve; } };
    const options = { apiBaseUrl: `${baseUrl}/api` };
    // Bind the page's fresh all-inbound read to this isolated office fixture.
    globalThis.fetch = (url, init) => {
      const location = new URL(url);
      if (location.pathname === "/api/raw-material-inbounds" && init?.method === "GET") {
        return previousFetch(`${baseUrl}${location.pathname}${location.search}`, {
          ...init, headers: { ...init.headers, "x-erp-user-id": "U-OFFICE-A" },
        });
      }
      assert.equal(location.origin, baseUrl);
      return previousFetch(url, init);
    };
    const api = Object.fromEntries(Object.entries(supplierApi).map(([name, call]) => [name, (input) => call(input, options)]));
    let reviews = [draft];
    let meta = { source: "api", total: 1 };
    const events = [];
    let pending;
    const write = (operation) => (...args) => {
      pending = operation(...args);
      return pending;
    };
    const render = async (role) => {
      const userId = role === "office" ? "U-OFFICE-A" : "U-FINANCE-A";
      const permissions = getRolePermissionSet([role]);
      const authState = { session: { userId }, permissions };
      const helpers = { getUiActionState: (surface, action) => getUiActionState(permissions, surface, action) };
      const controller = createOfficeRawMaterialActions({
        api, authState, currentUserId: userId, allowLocalFallback: false,
        guardUiAction: (surface, action) => !helpers.getUiActionState(surface, action).disabled,
        rawMaterialSupplierStatementReviewsRef: { current: reviews },
        setRawMaterialSupplierStatementReviewMeta: (update) => { meta = update(meta); },
        setRawMaterialSupplierStatementReviews: (update) => { reviews = update(reviews); },
        setToast: (message) => events.push(message),
      });
      const view = element({
        state: { authState, currentUser: { userId }, helpers, inbounds: [], statementReviews: reviews,
          statementReviewMeta: meta },
        actions: {
          onStatementReviewDraftCreate: write(controller.saveRawMaterialSupplierStatementReviewDraft),
          onStatementPeriodSave: write(controller.setRawMaterialSupplierStatementPeriod),
          onStatementReviewConfirm: write(controller.confirmRawMaterialSupplierStatementReviewDraft),
          onStatementConfirm: write(controller.confirmRawMaterialSupplierStatement),
          onPayableDraftGenerate: write(controller.generateRawMaterialSupplierPayableDraft),
          onPaymentConfirm: write(controller.confirmRawMaterialSupplierPayment),
        },
      });
      await act(async () => { if (tree) tree.update(view); else tree = create(view); });
    };
    const text = () => JSON.stringify(tree.toJSON());
    const button = (label) => {
      const match = tree.root.findAllByType("button").find((item) => JSON.stringify(item.children.filter((child) => typeof child === "string")).includes(label));
      assert.ok(match, `找不到操作：${label}`);
      assert.ok(!match.props.disabled, `操作不可用：${label}`);
      return match;
    };
    const change = (input, value) => act(async () => input.props.onChange({ target: { value } }));
    const submit = async (trigger) => {
      pending = null;
      await act(async () => { await trigger(); });
      assert.ok(pending, "a confirmed command must reach its real controller");
      let result;
      await act(async () => { result = await pending; });
      assert.ok(result?.operationLogId, `缺少签收日志：${events.at(-1)}`);
      assert.equal(result.review.reviewId, draft.reviewId);
      return result.review;
    };
    const click = (label) => submit(() => button(label).props.onClick());
    await render("office");
    const tab = tree.root.findAllByProps({ role: "tab" }).find((item) => item.findAllByType("span").some((child) => child.children.includes("月结对账")));
    assert.ok(tab, "first-release settlement must be reachable without selecting any receipt");
    await act(async () => tab.props.onClick());
    const dates = tree.root.findAllByProps({ type: "date" });
    assert.equal(dates.length, 2);
    await change(dates[0], "2026-07-01");
    await change(dates[1], "2026-07-15");
    assert.equal((await click("保存账期并重新核对")).periodEnd, "2026-07-15");
    await render("office");
    assert.equal((await click("核对一致")).reviewStatus, "reviewed");
    await render("office");
    assert.ok((await click("确认对账")).statementConfirmationId);
    await render("office");
    assert.equal(tree.root.findByProps({ className: "supplier-action-scope" }).props.disabled, true);
    await render("finance");
    assert.equal(tree.root.findByProps({ className: "supplier-action-scope" }).props.disabled, false);
    assert.equal((await click("生成应付")).supplierPayableDraft.payableAmount, 1816.14);
    await render("finance");
    const field = (label) => tree.root.findByProps({ "aria-label": label });
    const pay = () => tree.root.findByType("form").props.onSubmit({ preventDefault() {} });
    await change(field("本次实付"), "1000");
    await change(field("流水号或财务凭证号"), "BANK-ROOT-001");
    approve = false;
    const before = pending;
    await act(async () => { await pay(); });
    assert.equal(pending, before, "cancel must not write any records");
    approve = true;
    const first = await submit(pay);
    assert.equal(first.paymentStatus, "部分付款");
    assert.equal(first.supplierPayableRemaining, 816.14);
    await render("finance");
    await change(field("本次实付"), "816");
    await change(field("抹零"), "0.14");
    await change(field("流水号或财务凭证号"), "BANK-ROOT-002");
    const complete = await submit(pay);
    assert.equal(complete.paymentStatus, "已确认付款");
    assert.equal(complete.supplierPaidTotal, 1816);
    assert.equal(complete.supplierRoundingTotal, 0.14);
    assert.equal(complete.supplierPayableRemaining, 0);
    assert.equal(complete.inventoryEffect, "none");
    assert.ok(complete.supplierPaymentRecords.every((item) => item.confirmedByUserId === "U-FINANCE-A"));
    assert.match(prompts.at(-1), /办理这笔结算/);
    await render("finance");
    assert.match(text(), /该月结已付清/);
    assert.equal(tree.root.findAllByType("form").length, 0);
    const reread = await api.listOfficeRawMaterialSupplierStatementReviews({ operatorId: "U-FINANCE-A" });
    assert.deepEqual(reread.items[0].supplierPaymentRecords.map((payment) => payment.paymentReferenceNo), ["BANK-ROOT-001", "BANK-ROOT-002"]);
    // A second unrelated spreadsheet must save as a draft, never as a payment.
    await render("office");
    const workbook = buildXlsxWorkbookFromWorksheets({
      title: "另一供应商 8 月对账单", worksheets: [{
        name: "对账单", columns: [90, 110, 110, 130, 80, 60, 70, 70, 70, 70, 70, 80, 70, 80],
        rows: [
          ["制单日期", "单号", "客户名称", "商品名称", "颜色", "数量", "重1", "重2", "重3", "重4", "重5", "总重", "单价", "金额"],
          ["2026-08-04", "NEW-001", "测试工厂", "白色无纺布", "本白", 1, 100, "", "", "", "", 100, 8.6, 860],
        ],
      }],
    });
    await change(tree.root.findByProps({ placeholder: "表名未注明时填写" }), "另一供应商");
    await act(async () => field("上传供应商月结 Excel").props.onChange({
      target: { files: [new File([workbook], "another-202608.xlsx")] },
    }));
    const preview = field("对账单预检");
    const period = preview.findAllByProps({ type: "date" });
    await change(period[0], "2026-08-01");
    await change(period[1], "2026-08-31");
    const saveDraft = api.createOfficeRawMaterialSupplierStatementReviewDraft;
    let firstRequest;
    api.createOfficeRawMaterialSupplierStatementReviewDraft = async (request) => {
      if (!firstRequest) {
        firstRequest = structuredClone(request);
        return { source: "api_error", blocked: true, error: { status: 503, message: "隔离测试临时失败" } };
      }
      assert.deepEqual(request, firstRequest, "retry must reuse the exact file, period and idempotency key");
      return saveDraft(request);
    };
    await act(async () => button("保存，开始核对").props.onClick());
    assert.equal((await pending).blocked, true);
    await render("office");
    assert.equal(meta.source, "api");
    await act(async () => button("按原文件核对保存结果").props.onClick());
    const saved = await pending;
    assert.ok(saved?.operationLogId, events.at(-1));
    assert.equal(saved.review.supplierName, "另一供应商");
    assert.equal(saved.review.periodStart, "2026-08-01");
    assert.equal(saved.review.periodEnd, "2026-08-31");
    assert.match(saved.review.sourceFileDigest, /^[0-9a-f]{64}$/);
    assert.equal(saved.review.reviewStatus, "draft");
    assert.equal(saved.review.inventoryEffect, "none");
    assert.equal(saved.review.payableEffect, "none");
    assert.equal(saved.review.paymentEffect, "none");
    await act(async () => tree.unmount());
    console.log("PASS first-release root supplier UI + isolated HTTP: Excel import, period, review, permissions, cancel, two payments, final rounding, audit and readback.");
  } finally {
    globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    await rm(dir, { recursive: true, force: true });
  }
}
