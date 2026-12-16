import assert from "node:assert/strict";
import { createRequire, Module } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { recognizeOfficeRawMaterialDeliveryNote } from "../../../../src/services/officeRawMaterialApiClient.js";

const require = createRequire(new URL("../../../../package.json", import.meta.url));
const React = require("react");
const { act, create } = require("react-test-renderer");
const bundle = await build({
  stdin: {
    contents: `export { RawMaterialReceiveDialog } from "./src/features/raw-materials/RawMaterialReceiveDialog.jsx";
      export { registerConfirmDialogHost, resolveCurrentConfirmDialog } from "./src/shared/ui/confirmDialog.js";`,
    resolveDir: fileURLToPath(new URL("../../../../", import.meta.url)),
  },
  bundle: true, platform: "node", format: "cjs", jsx: "automatic", write: false, logLevel: "silent",
  plugins: [{ name: "receive-dialog-boundaries", setup(builder) {
    builder.onResolve({ filter: /^react(?:\/.*)?$/ }, args => ({ path: require.resolve(args.path), external: true }));
    builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
    builder.onLoad({ filter: /DeliveryNoteCameraCapture\.jsx$/ }, () => ({ contents: "export const DeliveryNoteCameraCapture=()=>null;" }));
    builder.onResolve({ filter: /^@ant-design\/icons$/ }, args => ({ path: args.path, namespace: "icons" }));
    builder.onLoad({ filter: /.*/, namespace: "icons" }, () => ({ contents: "export const CameraOutlined=()=>null,CloseOutlined=()=>null,FileImageOutlined=()=>null;" }));
  } }],
});
const loaded = new Module(fileURLToPath(import.meta.url));
loaded._compile(bundle.outputFiles[0].text, fileURLToPath(import.meta.url));
const { RawMaterialReceiveDialog, registerConfirmDialogHost, resolveCurrentConfirmDialog } = loaded.exports;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.document = { activeElement: null };

const duplicate = { code: "RAW_MATERIAL_DELIVERY_NOTE_DUPLICATE_CONFIRMATION_REQUIRED",
  message: "票号与已有记录相同。", details: { jobId: "job-a", confirmationToken: "token-a" } };
const failure = { code: "RAW_MATERIAL_DELIVERY_NOTE_PAGE_OCR_FAILED", message: "第二页识别失败。", details: { jobId: "job-a" } };
const success = { source: "api", inbound: { id: "inbound-a", status: "已识别待复核" } };

async function mount(t, onRecognize, busy = false) {
  let tree;
  const form = busy => React.createElement(RawMaterialReceiveDialog, { inbounds: [{ supplierName: "甲厂" }], busy, onRecognize });
  await act(async () => { tree = create(form(busy)); });
  t.after(async () => { await act(async () => tree.unmount()); });
  const input = () => tree.root.findByType("input");
  const select = () => tree.root.findByType("select");
  const button = name => tree.root.findAllByType("button").find(b => b.children.includes(name) || b.props["aria-label"] === name);
  return {
    input, select,
    ready: () => act(async () => tree.update(form(false))),
    count: () => tree.root.findAllByType("li").length,
    click: name => act(async () => {
      assert.ok(button(name), name);
      assert.equal(Boolean(button(name).props.disabled), false, name);
      button(name).props.onClick();
    }),
    add: (...ids) => act(async () => input().props.onChange({ target: { files:
      ids.map(i => ({ name: i + ".png", type: "image/png", size: 3, contentDataUrl: "data:image/png;base64,AAE" + i })),
    } })),
  };
}

test("a delivery after choosing a return supplier has no hidden supplier hint", async t => {
  let request;
  const form = await mount(t, async payload => { request = payload; return success; }, true);
  assert.equal(form.input().props.disabled, true);
  await form.ready();
  await form.click("原料退货单");
  await act(async () => form.select().props.onChange({ target: { value: "甲厂" } }));
  await form.click("送货单");
  await form.click("原料退货单");
  assert.equal(form.select().props.value, "");
  await form.click("送货单");
  await form.add(1, 2);
  assert.equal(form.count(), 2);
  await form.click("开始识别");
  assert.equal(request.documentDirectionHint, "supplier_delivery");
  assert.equal(request.supplierNameHint, "");
});

test("explicit duplicate confirmation reuses the failed job and requires fresh consent after cancel", async t => {
  const calls = [], prompts = [];
  const unmount = registerConfirmDialogHost({ show(prompt) { prompts.push(prompt); }, hide() {} });
  t.after(unmount);
  const form = await mount(t, async payload => {
    calls.push(payload);
    if (calls.length === 1) return { error: failure };
    if (calls.length === 2) return { error: duplicate };
    return success;
  });
  await form.add(1, 2);
  await form.click("开始识别");
  await form.click("重试失败页");
  assert.equal(calls[1].ocrJobId, "job-a");
  assert.equal(calls[1].duplicateConfirmationToken, undefined);
  assert.equal(prompts.length, 1);
  await act(async () => resolveCurrentConfirmDialog(false));
  assert.equal(form.count(), 2);
  assert.equal(calls.length, 2);
  await form.click("核对疑似重复单");
  assert.equal(prompts.length, 2);
  await act(async () => resolveCurrentConfirmDialog(true));
  assert.equal(calls.length, 3);
  assert.equal(calls[2].ocrJobId, "job-a");
  assert.equal(calls[2].duplicateConfirmationToken, "token-a");
});

test("adding, deleting or replacing pages invalidates the prior job and confirmation", async t => {
  const calls = [];
  const form = await mount(t, async payload => { calls.push(payload); return { error: duplicate }; });
  await form.add(1);
  await form.click("开始识别");
  await form.add(2);
  await form.click("开始识别");
  await form.click("删除第 1 页");
  await form.click("开始识别");
  await form.click("删除第 1 页");
  await form.add(3);
  await form.click("开始识别");
  assert.deepEqual(calls.map(call => call.pages.map(page => page.fileName)), [["1.png"], ["1.png", "2.png"], ["2.png"], ["3.png"]]);
  assert.ok(calls.every(call => !call.ocrJobId && !call.duplicateConfirmationToken));
});

test("losing the first status response only queries the known job, without retrying or uploading again", async t => {
  const requests = [];
  let polls = 0;
  const fetchImpl = async url => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === "/api/attachments/binary") return Response.json({ attachmentId: "ATT-A", hasContent: true, status: "uploaded" });
    if (path === "/api/raw-material-inbounds/ocr-jobs") return Response.json({ job: { jobId: "job-a" } });
    if (path.endsWith("/job-a/status") && ++polls === 1) throw new TypeError("Load failed");
    return Response.json({ job: { jobId: "job-a", status: "completed", result: success } });
  };
  let result;
  const form = await mount(t, async request => {
    result = await recognizeOfficeRawMaterialDeliveryNote({ ...request, operatorId: "U-A" }, { fetchImpl, apiBaseUrl: "http://erp.test/api" });
    return result;
  });
  await form.add(1);
  await form.click("开始识别");
  assert.equal(result.error.details.jobId, "job-a");
  await form.click("查询识别结果");
  assert.equal(result.inbound.id, "inbound-a");
  assert.deepEqual(requests, ["/api/attachments/binary", "/api/raw-material-inbounds/ocr-jobs",
    "/api/raw-material-inbounds/ocr-jobs/job-a/status", "/api/raw-material-inbounds/ocr-jobs/job-a/status"]);
});

test("a confirmed expired job stops polling without automatically sending the document again", async t => {
  const requests = [];
  const fetchImpl = async url => {
    requests.push(new URL(url).pathname);
    return Response.json({ code: "RAW_MATERIAL_DELIVERY_NOTE_JOB_NOT_FOUND", message: "已失效" }, { status: 404 });
  };
  const calls = [];
  const form = await mount(t, async payload => {
    calls.push(payload);
    if (calls.length === 1) return { error: { details: { jobId: "expired", statusOnly: true } } };
    if (calls.length > 2) return success;
    return recognizeOfficeRawMaterialDeliveryNote({ ...payload, operatorId: "U-A" }, { fetchImpl, apiBaseUrl: "http://erp.test/api" });
  });
  await form.add(1);
  await form.click("开始识别");
  await form.click("查询识别结果");
  assert.deepEqual(requests, ["/api/raw-material-inbounds/ocr-jobs/expired/status"]);
  assert.equal(calls.length, 2);
  assert.equal(form.count(), 1);
  await form.click("开始识别");
  assert.equal(calls[2].ocrJobId, undefined);
});
