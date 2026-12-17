import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Actual React hooks/components, anonymous in-memory command receipts. No API,
// OCR, attachment upload, inventory write or physical printing is performed.
const require = createRequire(import.meta.url);
const directory = await mkdtemp(join(tmpdir(), "erp-stock-operations-"));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.document = { activeElement: null };
const originalFetch = globalThis.fetch;
globalThis.fetch = async input => {
  const path = String(input);
  if (path.includes("/production-schedules/machine-queue")) return Response.json({ items: [{
    productionTaskId: "PT-PICK", orderLineId: "OL-PICK", publishedScheduleId: "SCH-PICK",
    materialPick: { rollCount: 0, weightKg: 0 },
    machineId: "PRINT-02", assignedMachineId: "PRINT-02", taskType: "丝印", status: "丝印已排产", bagColor: "红色",
  }], total: 1 });
  if (path.endsWith("/health")) return Response.json({ rawMaterialUntaskedIssue: { allowed: false } });
  throw new Error(`Unexpected test fetch: ${path}`);
};
let tree;
try {
  const bundle = await build({
    stdin: { contents: `import React from "react"; import {create,act} from "react-test-renderer"; import {RawMaterialStockOperationsDialog} from "./docs/prototypes/raw-material-roll-inventory-review/src/RawMaterialStockOperationsDialog.jsx"; export {create,act}; export const element=props=><RawMaterialStockOperationsDialog {...props}/>;`, resolveDir: process.cwd(), loader: "jsx" },
    bundle: true, platform: "node", format: "cjs", jsx: "automatic", write: false, logLevel: "silent",
    loader: { ".jpg": "dataurl", ".jpeg": "dataurl", ".png": "dataurl", ".svg": "dataurl" },
    plugins: [{ name: "component-test-boundaries", setup(builder) {
      builder.onResolve({ filter: /^(react(?:\/.*)?|react-test-renderer)$/ }, args => ({ path: require.resolve(args.path), external: true }));
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
    } }],
  });
  const path = join(directory, "test.cjs");
  await writeFile(path, bundle.outputFiles[0].text);
  const { create, act, element } = require(path);
  const makeSource = (status = "可用", revision = 7) => ({
    id: "RMI-ANONYMOUS", revision, status: status === "可用" ? "已贴标/可用库存" : "部分领料/机边",
    supplierName: "测试原料厂", materialType: "无纺布", unit: "kg", factoryColor: "红色", spec: "78*090*1500",
    rolls: [
      { id: "ROLL-SELECTED", inventoryStatus: status, labelStatus: "已贴标/可用库存", weightKg: 100, factoryColor: "红色", supplierColor: "大红", machineId: status === "可用" ? "" : "1号机" },
      { id: "ROLL-OTHER", inventoryStatus: "可用", labelStatus: "已贴标/可用库存", weightKg: 80, factoryColor: "宝蓝" },
    ],
    rawMaterialIssueRecords: [], rawMaterialConsumptionRecords: [],
  });
  const calls = [], queue = [];
  let closed = 0;
  const permissions = ["raw_material.issue.create", "raw_material.consumption.confirm"];
  const makeProps = (source, allowed = permissions) => ({
    formal: {
      authState: { session: { accessToken: "anonymous-test-session" } },
      permissionContext: { user: { userId: "U-ANONYMOUS" }, actionPermissions: allowed },
      data: { rawMaterialInbounds: [source], productionTasks: [] },
      actions: { updateRawMaterialInbound: (...args) => { calls.push(args); return new Promise((resolve, reject) => queue.push({ resolve, reject })); } },
    },
    inboundId: source.id, rollId: "ROLL-SELECTED", onClose: () => { closed += 1; },
  });
  const text = node => typeof node === "string" ? node : (node.children || []).map(text).join("");
  const button = name => tree.root.findAllByType("button").find(node => text(node) === name);
  const outer = () => tree.root.findByProps({ className: "raw-stock-operations-dialog" });
  const issueForm = () => tree.root.findByProps({ className: "raw-material-label-verification raw-material-issue-selection" });
  const measure = () => tree.root.findByProps({ className: "raw-material-measurement-dialog" });
  const render = async props => {
    await act(async () => {
      tree = create(element(props), { createNodeMock: () => ({ showModal() {}, close() {}, querySelector() { return null; } }) });
    });
  };
  const update = async props => { await act(async () => tree.update(element(props))); };
  const unmount = async () => { await act(async () => tree.unmount()); tree = null; };
  const submit = form => form.props.onSubmit({ preventDefault() {} });

  const source = makeSource();
  await render(makeProps(source));
  const rows = tree.root.findAllByProps({ className: "raw-material-roll-row" });
  assert.equal(rows.length, 1, "inventory operations must render only the selected physical roll");
  assert.ok(text(rows[0]).includes("ROLL-SELECTED"));
  assert.ok(!text(rows[0]).includes("ROLL-OTHER"));
  for (const name of ["生成成本草稿", "确认成本草稿", "校准损耗", "生成毛利快照", "复核毛利快照"]) assert.equal(button(name), undefined);
  assert.equal(button("机边领料").props.disabled, false);
  assert.equal(button("确认消耗").props.disabled, true);
  await act(async () => button("机边领料").props.onClick());
  await act(async () => issueForm().findByType("select").props.onChange({ target: { value: "PT-PICK" } }));
  await act(async () => { void submit(issueForm()); void submit(issueForm()); });
  assert.equal(calls.length, 1, "double-click issue must send one command");
  assert.equal(calls[0][0], "扫码出库");
  assert.equal(calls[0][2].rollId, "ROLL-SELECTED");
  assert.equal(calls[0][2].expectedRevision, 7);
  assert.equal(calls[0][2].productionTaskId, "PT-PICK");
  assert.equal(calls[0][2].note, "按生产任务 PT-PICK 整卷领料。");
  assert.equal(calls[0][2].machineId, "2号丝印机");
  assert.match(calls[0][2].idempotencyKey, /^erp-stock-issue-/u);
  assert.equal(tree.root.findByProps({ "aria-label": "关闭卷料操作" }).props.disabled, true);
  let prevented = false;
  await act(async () => outer().props.onCancel({ preventDefault() { prevented = true; } }));
  assert.equal(prevented, true); assert.equal(closed, 0);
  const issued = makeSource("机边领用", 8);
  issued.rolls[0].issueRecordId = "ISSUE-SELECTED";
  await act(async () => queue.shift().resolve({ source: "api", inbound: issued }));
  await update(makeProps(issued));
  assert.equal(button("机边领料").props.disabled, true);
  assert.equal(button("确认消耗").props.disabled, false);
  await act(async () => button("部分消耗").props.onClick());
  assert.equal(calls.length, 1, "opening measurement must not directly call a command");
  assert.equal(tree.root.findByProps({ "aria-label": "关闭卷料操作" }).props.disabled, true);
  await act(async () => outer().props.onCancel({ preventDefault() {} }));
  assert.equal(closed, 0, "outer dialog must not dismiss a pending measurement");
  assert.equal(measure().findByType("input").props.value, "", "never prefill an assumed half consumption");
  await act(async () => { void submit(measure().findByType("form")); });
  assert.equal(calls.length, 1, "empty measured quantity and basis must block submission");
  await act(async () => {
    measure().findByType("input").props.onChange({ target: { value: "20" } });
    measure().findByType("textarea").props.onChange({ target: { value: "现场实称，剩余80kg" } });
  });
  await act(async () => { void submit(measure().findByType("form")); void submit(measure().findByType("form")); });
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0], "确认消耗");
  assert.equal(calls[1][2].consumedWeightKg, 20);
  assert.equal(calls[1][2].expectedRevision, 8);
  assert.equal(calls[1][2].partialConsumption, true);
  const measuredKey = calls[1][2].idempotencyKey;
  await act(async () => queue.shift().resolve({ source: "api_error", blocked: true, error: { message: "版本已变化，请核实" } }));
  assert.equal(measure().findByType("input").props.value, "20", "failed receipt must retain measurement input");
  const concurrentlyChanged = { ...issued, revision: 9 };
  await update(makeProps(concurrentlyChanged));
  await act(async () => { void submit(measure().findByType("form")); });
  assert.equal(calls.length, 3);
  assert.equal(calls[2][2].expectedRevision, 8, "retry must preserve measured snapshot CAS instead of upgrading it");
  assert.equal(calls[2][2].idempotencyKey, measuredKey, "uncertain measurement retry must retain one request identity");
  const consumed = structuredClone(issued);
  consumed.revision = 10;
  consumed.rolls[0].weightKg = 80;
  consumed.rawMaterialConsumptionRecords = [{ consumptionRecordId: "CONSUMPTION-SELECTED", rollId: "ROLL-SELECTED", consumedWeightKg: 20 }];
  await act(async () => queue.shift().resolve({ source: "api", inbound: consumed }));
  assert.equal(tree.root.findAllByProps({ className: "raw-material-measurement-dialog" }).length, 0);
  await unmount();

  const wholeSource = makeSource("机边领用", 11);
  await render(makeProps(wholeSource));
  await act(async () => button("确认消耗").props.onClick());
  assert.equal(calls.length, 3, "whole consumption must also open measurement before any command");
  assert.equal(measure().findByType("input").props.value, "");
  await act(async () => {
    measure().findByType("input").props.onChange({ target: { value: "100" } });
    measure().findByType("textarea").props.onChange({ target: { value: "本卷全部实测消耗100kg" } });
  });
  await act(async () => { void submit(measure().findByType("form")); });
  assert.equal(calls.length, 4);
  assert.equal(calls[3][2].consumedWeightKg, 100);
  assert.equal(calls[3][2].expectedRevision, 11);
  assert.equal(calls[3][2].partialConsumption, undefined);
  const wholeConsumed = structuredClone(wholeSource);
  wholeConsumed.revision = 12;
  wholeConsumed.rolls[0].inventoryStatus = "已消耗";
  wholeConsumed.rolls[0].weightKg = 0;
  wholeConsumed.rawMaterialConsumptionRecords = [{ consumptionRecordId: "CONSUMPTION-WHOLE", rollId: "ROLL-SELECTED", consumedWeightKg: 100 }];
  await act(async () => queue.shift().resolve({ source: "api", inbound: wholeConsumed }));
  assert.equal(tree.root.findAllByProps({ className: "raw-material-measurement-dialog" }).length, 0);
  await unmount();

  await render(makeProps(makeSource(), []));
  assert.equal(button("机边领料").props.disabled, true);
  assert.equal(button("确认消耗").props.disabled, true);
  assert.ok(text(outer()).includes("当前账号没有领料或消耗权限"));
  await unmount();
  const invalid = makeProps(makeSource()); invalid.rollId = "ROLL-NOT-FOUND";
  await render(invalid);
  assert.ok(text(outer()).includes("未找到所选实物卷"));
  assert.equal(button("机边领料"), undefined);
  await unmount();
  await render(makeProps(makeSource("余料待复核")));
  assert.equal(button("机边领料"), undefined);
  assert.equal(button("确认消耗"), undefined);
  assert.equal(calls.length, 4);
  await unmount();

  // 2026-11-12 机边卷转挂订单：只列同颜色、还在做的订单；没选订单或没写原因不能点；原订单作废要提示
  const reassignSource = makeSource("机边领用", 13);
  Object.assign(reassignSource.rolls[0], { issueRecordId: "ISSUE-A", productionTaskId: "PT-A" });
  const reassignProps = makeProps(reassignSource);
  reassignProps.formal.data.productionTasks = [
    { productionTaskId: "PT-A", orderLineId: "OL-A", taskType: "制袋", taskStatus: "已作废" },
    { productionTaskId: "PT-B", orderLineId: "OL-B", taskType: "制袋", taskStatus: "制袋中", publishedScheduleId: "SCH-B", machineId: "BAG-02" },
    { productionTaskId: "PT-W", orderLineId: "OL-W", taskType: "制袋", taskStatus: "制袋中", publishedScheduleId: "SCH-W", machineId: "BAG-03" },
    { productionTaskId: "PT-DRAFT", orderLineId: "OL-B", taskType: "制袋", taskStatus: "待排产", machineId: "BAG-04" },
  ];
  reassignProps.formal.data.orderLines = [
    { id: "OL-A", customerName: "客户甲", size: "30*37*10", bagColor: "红色", qty: 1000, lineStatus: "已作废" },
    { id: "OL-B", customerName: "客户乙", size: "30*37*10", bagColor: "红色", qty: 2000, lineStatus: "制袋中" },
    { id: "OL-W", customerName: "客户丙", size: "30*37*10", bagColor: "白色", qty: 500, lineStatus: "制袋中" },
  ];
  await render(reassignProps);
  const panel = () => tree.root.findByProps({ className: "raw-stock-reassign" });
  assert.ok(text(panel()).includes("原订单或任务已结束，请转挂后再确认消耗"));
  assert.deepEqual(panel().findAllByType("option").map((node) => node.props.value), ["", "PT-B"], "只列同颜色、还在做的订单");
  assert.equal(button("转挂到这个订单").props.disabled, true);
  await act(async () => panel().findByType("select").props.onChange({ target: { value: "PT-B" } }));
  assert.equal(button("转挂到这个订单").props.disabled, true, "没写原因不能转挂");
  await act(async () => panel().findByType("textarea").props.onChange({ target: { value: "订单作废，剩下的布做客户乙" } }));
  const refreshed = reassignProps.formal.data.productionTasks.map((task) => task.productionTaskId === "PT-B"
    ? { ...task, taskStatus: "已完成" } : task);
  refreshed.push({ productionTaskId: "PT-C", orderLineId: "OL-B", taskType: "丝印", taskStatus: "丝印已排产", publishedScheduleId: "SCH-C" });
  await update({ ...reassignProps, formal: { ...reassignProps.formal, data: { ...reassignProps.formal.data, productionTasks: refreshed } } });
  assert.deepEqual(panel().findAllByType("option").map((node) => node.props.value), ["", "PT-C"]);
  assert.equal(button("转挂到这个订单").props.disabled, true, "核对时原选择已完工，不得照旧转挂");
  await act(async () => { void button("转挂到这个订单").props.onClick(); });
  assert.equal(calls.length, 4, "已过期选择不能发起写入");
  await update(reassignProps);
  await act(async () => panel().findByType("select").props.onChange({ target: { value: "PT-B" } }));
  await act(async () => { void button("转挂到这个订单").props.onClick(); });
  assert.equal(calls.length, 5);
  assert.equal(calls[4][0], "转挂订单");
  assert.equal(calls[4][2].productionTaskId, "PT-B");
  assert.equal(calls[4][2].reason, "订单作废，剩下的布做客户乙");
  assert.equal(calls[4][2].expectedRevision, 13);
  assert.match(calls[4][2].idempotencyKey, /^erp-stock-reassign-/u);
  const moved = structuredClone(reassignSource);
  moved.revision = 14;
  Object.assign(moved.rolls[0], { issueRecordId: "ISSUE-B", productionTaskId: "PT-B" });
  await act(async () => queue.shift().resolve({ source: "api", inbound: moved }));
  assert.ok(text(outer()).includes("已转挂到新订单"));
  await unmount();
  const noConsumePermission = makeProps(makeSource("机边领用", 15), ["raw_material.issue.create"]);
  await render(noConsumePermission);
  assert.equal(tree.root.findAllByProps({ className: "raw-stock-reassign" }).length, 0, "没有消耗权限不显示转挂");
  await unmount();
  console.log("PASS selected real-roll isolation, permission/state gates, single-flight issue, exact CAS, measured whole/partial consumption, retained retry key/input, protected close and no cost actions; anonymous in-memory commands only.");
} finally {
  globalThis.fetch = originalFetch;
  if (tree) tree.unmount();
  await rm(directory, { recursive: true, force: true });
}
