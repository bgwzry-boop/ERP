import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { handlePrintReadRoutes } from "../server/routes/printReadRoutes.mjs";
import { writeActionPermissions } from "../server/writeActionPermissions.mjs";
import { paginate } from "../server/seedData.mjs";
import { applyRawMaterialInboundAction } from "../server/services/rawMaterialInboundCommandService.mjs";

// No user data or network. Exercise the actual list route, API client, hook and phone buttons.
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
assert.deepEqual(projection.items.filter(row => row.latestFieldTestRecord).map(row => row.printDeviceId), ["ONE", "TWO"]);

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  stdin: { contents: `export { RawMaterialMobileReceiving } from "./src/features/raw-materials/RawMaterialMobileReceiving.jsx";
    export { useInboundPageState } from "./src/features/raw-materials/useInboundPageState.js";`, resolveDir: process.cwd() },
  define: { "import.meta.env": "{}" }, loader: { ".css": "empty" }, bundle: true,
  format: "cjs", platform: "node", write: false, jsx: "automatic", external: ["react", "react-dom", "@ant-design/icons"],
});
const compiled = { exports: {} };
const testRequire = key => key === "@ant-design/icons" ? new Proxy({}, { get: () => () => null }) : require(key);
new Function("module", "exports", "require", outputFiles[0].text)(compiled, compiled.exports, testRequire);
const { createElement } = require("react");
const { create, act } = require("react-test-renderer");
const { RawMaterialMobileReceiving, useInboundPageState } = compiled.exports;
const original = new Map(["fetch", "document", "window", "requestAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"].map(key => [key, globalThis[key]]));
const actions = [], reads = [];
let state, view, confirmPrint = false, delayedResponse, unavailable = false, missingReceipt = false;
const ready = { id: "RMI-MOBILE", revision: 2, status: "已复核待打印标签", supplierName: "测试厂",
  rolls: [{ id: "RM-A-01", weightKg: 10, widthCm: 80, labelStatus: "待生成标签", inventoryStatus: "不可用" }] };
let inbound = { ...ready, revision: 1, status: "已识别待复核" };
function Phone({ account }) {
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
  return createElement(RawMaterialMobileReceiving, {
    selected: state.mobileSelected, records: [inbound], mobileStage: state.mobileStage, mobileMessage: state.mobileMessage,
    printerDeviceQa: state.printerDeviceQa, printState: state.printState, reviewState: state.reviewState,
    onPrint: state.handlePrintLabels, onDeferPrint: state.handleDeferLabels, onStageChange: state.handleMobileStageChange,
  });
}
const pick = () => view.root.findByProps({ "aria-label": "选择已验收的卷标打印机" });
const button = text => view.root.findAllByType("button").find(item => item.children.includes(text));
const print = () => button("打印 1 张卷标");
const choose = id => act(async () => pick().props.onChange({ target: { value: id } }));
try {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.requestAnimationFrame = () => 0;
  globalThis.fetch = async (url, init) => {
    const target = new URL(url, "https://synthetic.invalid");
    assert.equal(init.method, "GET");
    assert.equal(target.pathname, "/api/print-devices");
    assert.equal(target.searchParams.get("usage"), "raw_material_label");
    reads.push(init.headers.authorization);
    if (unavailable) throw new Error("offline");
    if (init.headers.authorization === "Bearer A") return new Promise(resolve => { delayedResponse = resolve; });
    return list(target);
  };
  globalThis.window = { confirm(message) { assert.match(message, /标签机TWO/); return confirmPrint; } };
  globalThis.document = {
    body: { appendChild() {}, querySelector: () => ({ outerHTML: "<div>synthetic label</div>" }) },
    createElement() {
      const win = new EventTarget();
      win.focus = () => {};
      win.print = () => win.dispatchEvent(new Event("afterprint"));
      return { setAttribute() {}, style: {}, remove() {}, contentWindow: win, contentDocument: { open() {}, write() {}, close() {} } };
    },
  };
  await act(async () => { view = create(createElement(Phone, { account: "A" })); });
  assert.equal(reads.length, 0);
  await act(async () => state.handleOcrReviewConfirm());
  assert.deepEqual(actions.map(item => item.action), ["复核送货单"]);
  assert.equal(state.mobileStage, "print");
  assert.equal(print().props.disabled, true);
  await act(async () => view.update(createElement(Phone, { account: "B" })));
  assert.deepEqual(reads, ["Bearer A", "Bearer B"]);
  assert.deepEqual(pick().findAllByType("option").map(item => item.props.value), ["", "ONE", "TWO"]);
  assert.equal(print().props.disabled, true);
  await choose("TWO");
  await act(async () => delayedResponse(Response.json({ items: [], total: 0 })));
  assert.equal(pick().props.value, "TWO", "a delayed reply from another account must be ignored");
  assert.equal(print().props.disabled, false);
  await act(async () => print().props.onClick());
  assert.equal(actions.length, 1, "cancelled output is never recorded as printed");
  assert.equal(state.mobileStage, "print-result");
  await act(async () => state.handleMobileStageChange("print", inbound.id));
  unavailable = true;
  await act(async () => button("刷新").props.onClick());
  assert.equal(print().props.disabled, true);
  assert.equal(pick().props.value, "");
  await act(async () => button("暂不打印，保存为待补标").props.onClick());
  assert.equal(inbound.status, "已入库待补打标签");
  assert.equal(inbound.rolls[0].inventoryStatus, "待补标");
  unavailable = false;
  await act(async () => state.handleMobileStageChange("print", inbound.id));
  await choose("TWO");
  confirmPrint = true;
  await act(async () => Promise.all([print().props.onClick(), print().props.onClick()]));
  assert.deepEqual(actions.map(item => item.action), ["复核送货单", "暂缓打印卷标", "打印卷标"]);
  assert.match(actions.at(-1).body.reason, /标签机TWO/);
  assert.equal(inbound.status, "已打印待贴标");
  assert.notEqual(inbound.rolls[0].inventoryStatus, "可用");
  assert.equal(state.mobileStage, "print-success");
  await act(async () => view.unmount());
  inbound = { ...ready, id: "RMI-INCOMPLETE-RECEIPT" };
  missingReceipt = true;
  await act(async () => { view = create(createElement(Phone, { account: "B" })); });
  await act(async () => state.handleMobileStageChange("print", inbound.id));
  await choose("TWO");
  await act(async () => print().props.onClick());
  assert.equal(state.mobileStage, "print-result");
  assert.equal(state.mobileMessage.receiptPending, true);
  assert.equal(button("重新打印"), undefined, "no immediate reprint when the server receipt lacks rolls");
} finally {
  if (view) await act(async () => view.unmount());
  for (const [key, value] of original) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
}
console.log("PASS mobile label printers: restricted read, explicit selection, stale sessions, manual deferral, cancelled and confirmed output. No physical printing.");
