import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { handlePrintReadRoutes } from "../server/routes/printReadRoutes.mjs";
import { writeActionPermissions } from "../server/writeActionPermissions.mjs";
import { paginate } from "../server/seedData.mjs";
import { applyRawMaterialInboundAction } from "../server/services/rawMaterialInboundCommandService.mjs";

// No user data or network. Exercise the device API, phone handoff and office print controller.
const printer = id => ({
  printDeviceId: id, name: "标签机" + id, deviceType: "label_printer", status: "active",
  paperWidthMm: 76, paperHeightMm: 130, settings: { driverMode: "system_printer" },
  updatedAt: "2026-10-01T08:00:00Z", connectionUri: "PRIVATE_DEVICE_ADDRESS",
});
const devices = [printer("ONE"), printer("TWO"), printer("FAILED"), printer("MISMATCH"),
  { ...printer("CHANGED"), updatedAt: "2026-11-01T08:00:00Z" },
  { ...printer("PREVIEW"), settings: { driverMode: "preview_only" } },
  { ...printer("SMALL"), paperHeightMm: 60 }, { ...printer("OFF"), status: "disabled" }];
const workspace = {
  printDeviceRepository: { listPrintDevices: () => devices },
  printerDeviceFieldTestRepository: {
    listPrinterDeviceFieldTests({ filters: { printDeviceId, limit } }) {
      assert.equal(limit, 1);
      return [{ printDeviceId: printDeviceId === "MISMATCH" ? "OTHER" : printDeviceId,
        checkedAt: "2026-10-02T08:00:00Z", summary: { acceptance: { ready: printDeviceId !== "FAILED" } },
        note: "PRIVATE_QA_NOTE" }];
    },
  },
};
const actionPermissions = ["raw_material.label.print", "print.read"];
const auth = id => ({ session: { accessToken: id }, permissions: { actionPermissions, user: { userId: id } } });
async function list(url, permissions = actionPermissions) {
  let response;
  await handlePrintReadRoutes({
    url: new URL(url, "https://synthetic.invalid"), workspace, writeActionPermissions, paginate,
    requireActionPermission: (_response, _context, key) => permissions.includes(key),
    sendJson: (_response, status, body) => { response = Response.json(body, { status }); },
  });
  return response;
}
const path = "/api/print-devices?usage=raw_material_label";
for (const one of actionPermissions) assert.equal(await list(path, [one]), undefined);
const projection = await (await list(path)).json();
assert.doesNotMatch(JSON.stringify(projection), /PRIVATE_/);
assert.deepEqual(projection.items.map(row => row.printDeviceId), ["ONE", "TWO", "FAILED", "MISMATCH", "CHANGED"]);
assert.deepEqual(projection.items.filter(row => row.latestFieldTestRecord).map(row => row.printDeviceId), ["ONE", "TWO"]);

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  stdin: { contents: `export { RawMaterialMobileReceiving } from "./src/features/raw-materials/RawMaterialMobileReceiving.jsx";
    export { listOfficePrintDevices } from "./src/services/officePrintLazyApi.js";
    export { useInboundPageState } from "./src/features/raw-materials/useInboundPageState.js";`, resolveDir: process.cwd() },
  define: { "import.meta.env": "{}" }, loader: { ".css": "empty" }, bundle: true,
  format: "cjs", platform: "node", write: false, jsx: "automatic", external: ["react", "react-dom", "@ant-design/icons"],
});
const compiled = { exports: {} };
const testRequire = key => key === "@ant-design/icons" ? new Proxy({}, { get: () => () => null }) : require(key);
new Function("module", "exports", "require", outputFiles[0].text)(compiled, compiled.exports, testRequire);
const { createElement } = require("react");
const { create, act } = require("react-test-renderer");
const { RawMaterialMobileReceiving, useInboundPageState, listOfficePrintDevices } = compiled.exports;
const original = new Map(["fetch", "document", "window", "requestAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"].map(key => [key, globalThis[key]]));
const actions = [], reads = [];
let state, view, confirmPrint = false, printAttempts = 0, missingReceipt = false;
const ready = { id: "RMI-MOBILE", revision: 2, status: "已复核待打印标签", supplierName: "测试厂",
  rolls: [{ id: "RM-A-01", weightKg: 10, widthCm: 80, labelStatus: "待生成标签", inventoryStatus: "不可用" }] };
let inbound = { ...ready, revision: 1, status: "已识别待复核" };
function Harness({ account, desktop = false }) {
  state = useInboundPageState({
    authState: auth(account), inbounds: [inbound], selectedId: inbound.id, setSelectedId() {},
    onAction(action, inboundId, body) {
      assert.equal(inboundId, inbound.id);
      assert.equal(body.expectedRevision, inbound.revision);
      actions.push({ action, body });
      inbound = action === "复核送货单" ? ready : applyRawMaterialInboundAction({
        inbounds: [inbound], inboundId, action, body, operatorId: account,
      }).inbound;
      return missingReceipt ? { ...inbound, rolls: [] } : inbound;
    },
  });
  if (desktop) return null;
  return createElement(RawMaterialMobileReceiving, {
    selected: state.mobileSelected, records: [inbound], mobileStage: state.mobileStage, mobileMessage: state.mobileMessage,
    reviewState: state.reviewState, onStageChange: state.handleMobileStageChange,
  });
}
const textOf = el => typeof el === "string" ? el : el.children.map(textOf).join("");
function assertPhoneStage(stage) {
  const panel = view.root.findByProps({ "aria-label": "原材料手机收货" });
  assert.ok(panel.props.className.split(" ").includes("is-stage-" + stage));
  assert.equal(panel.findAllByProps({ "aria-label": "选择已验收的卷标打印机" }).length, 0);
  for (const button of panel.findAllByType("button")) {
    assert.doesNotMatch([button.props["aria-label"], textOf(button)].join(" "), /打印|补打|重打|暂缓|标签机|贴标|一键入库|确认入库/);
  }
  assert.deepEqual(reads, [], "phone must not load the printer list even with full printer permissions");
  assert.equal(printAttempts, 0, "phone must not initiate printing");
}
async function mount(account, desktop = false) {
  await act(async () => {
    view?.unmount();
    view = create(createElement(Harness, { account, desktop }));
  });
}
try {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.requestAnimationFrame = () => 0;
  globalThis.fetch = async (url, init) => {
    reads.push(init?.headers?.authorization);
    const target = new URL(url, "https://synthetic.invalid");
    assert.equal(init.method, "GET");
    assert.equal(target.pathname, "/api/print-devices");
    assert.equal(target.searchParams.get("usage"), "raw_material_label");
    return list(target);
  };
  globalThis.window = { confirm(message) { assert.match(message, /1 张 76×130/); return confirmPrint; } };
  globalThis.document = {
    body: { appendChild() {}, querySelector: () => ({ outerHTML: "<div>synthetic label</div>" }) },
    createElement() {
      const win = new EventTarget();
      win.focus = () => {};
      win.print = () => { printAttempts += 1; win.dispatchEvent(new Event("afterprint")); };
      return { setAttribute() {}, style: {}, remove() {}, contentWindow: win, contentDocument: { open() {}, write() {}, close() {} } };
    },
  };
  const api = await listOfficePrintDevices({
    authState: auth("OFFICE"), operatorId: "OFFICE", query: { usage: "raw_material_label" },
  }, { serverRequired: true });
  assert.equal(api.source, "api");
  assert.deepEqual(reads, ["Bearer OFFICE"]);
  assert.deepEqual(api.items.filter(row => row.latestFieldTestRecord?.summary?.acceptance?.ready).map(row => row.printDeviceId), ["ONE", "TWO"]);
  assert.doesNotMatch(JSON.stringify(api), /PRIVATE_/);
  reads.length = 0;

  await mount("A");
  assertPhoneStage("home");
  assert.ok(view.root.findByProps({ "aria-label": "未完成的原材料收货单" }));
  await act(async () => state.handleOcrReviewConfirm());
  assert.deepEqual(actions.map(item => item.action), ["复核送货单"]);
  assertPhoneStage("review-saved");
  assert.equal(inbound.status, "已复核待打印标签");
  assert.notEqual(inbound.rolls[0].inventoryStatus, "可用");
  const saved = view.root.findByProps({ "aria-label": "核对已保存" });
  assert.match(textOf(saved), /办公室电脑/);
  await act(async () => saved.findByType("button").props.onClick());
  assertPhoneStage("home");
  assert.equal(view.root.findAllByProps({ "aria-label": "未完成的原材料收货单" }).length, 0);
  for (const staleStage of ["print", "print-result", "print-success", "attach", "label-deferred"]) {
    await act(async () => state.handleMobileStageChange(staleStage, inbound.id));
    assertPhoneStage("home");
  }
  // Historical deferred receipts still need their original labels, on the office computer only.
  inbound = applyRawMaterialInboundAction({
    inbounds: [ready], inboundId: ready.id, action: "暂缓打印卷标", body: { expectedRevision: ready.revision }, operatorId: "OFFICE",
  }).inbound;
  assert.equal(inbound.status, "已入库待补打标签");
  assert.equal(inbound.rolls[0].inventoryStatus, "待补标");
  await mount("B");
  assertPhoneStage("home");
  assert.equal(view.root.findAllByProps({ "aria-label": "未完成的原材料收货单" }).length, 0);
  assert.deepEqual(actions.map(item => item.action), ["复核送货单"]);

  await mount("OFFICE", true);
  await act(async () => { assert.equal(await state.handlePrintLabels(), null); });
  assert.equal(printAttempts, 1);
  assert.equal(actions.length, 1, "cancelled output is never recorded as printed");
  assert.equal(inbound.status, "已入库待补打标签");
  confirmPrint = true;
  await act(async () => { assert.equal((await state.handlePrintLabels()).id, ready.id); });
  assert.equal(printAttempts, 2);
  assert.deepEqual(actions.map(item => item.action), ["复核送货单", "打印卷标"]);
  assert.equal(inbound.status, "已打印待贴标");
  assert.notEqual(inbound.rolls[0].inventoryStatus, "可用");
  assert.equal(state.mobileStage, "home");
  inbound = { ...ready, id: "RMI-INCOMPLETE-RECEIPT" };
  missingReceipt = true;
  await mount("OFFICE", true);
  await act(async () => { assert.equal(await state.handlePrintLabels(), null); });
  assert.equal(printAttempts, 3);
  assert.equal(actions.length, 3, "missing printed rolls must not trigger a second write");
  assert.match(state.ocrReviewSubmitError, /打印回执待核对/);
  assert.equal(state.mobileStage, "home");
} finally {
  if (view) await act(async () => view.unmount());
  for (const [key, value] of original) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
}
console.log("PASS phone receipt handoff without device reads or print actions; restricted device API, office cancellation, confirmed and incomplete print receipts. No physical printing.");
