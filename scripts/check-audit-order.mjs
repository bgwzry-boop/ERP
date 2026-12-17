import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { create, act } from "react-test-renderer";

import { buildFulfillmentPrintTemplate } from "../src/domain/printTemplates.js";
import { buildDriverDeliveryTask } from "../server/services/driverDeliveryTaskProjectionService.mjs";
import { normalizeCoreWorkspaceState } from "../server/coreWorkspaceReadRepository.mjs";
import { createOrderDraftCommandService } from "../server/services/orderDraftCommandService.mjs";
import { createWorkspaceRecordService } from "../server/services/workspaceRecordService.mjs";
import { createOrderWorkflowProjectionService } from "../server/services/orderWorkflowProjectionService.mjs";
import { createCommandResultHttpAdapterService } from "../server/services/commandResultHttpAdapterService.mjs";
import { handleOrderWriteRoutes } from "../server/routes/orderWriteRoutes.mjs";
import { createLocalOrderDraftRepository, buildListOrderDraftsQuery } from "../server/orderDraftRepository.mjs";
import { createLocalOrderConfirmationTransactionRepository } from "../server/orderConfirmationTransactionRepository.mjs";
import { buildPublishedOrderPriceFixture } from "./helpers/publishedOrderPriceFixture.mjs";
import { parseOrderText } from "../src/lib/orderParser.js";
import { recognizeOrderConversation } from "../src/lib/orderConversationRecognition.js";
import { calculateLinePricing } from "../src/domain/priceTable.js";
import { confirmDraftOrder } from "../src/state/officeOrderActions.js";
import {
  confirmOfficeDraftViaApi, getOfficeDraft, mapDraftRowsToApiLines, mapRecognizedDraftRows,
  recognizeOfficeDraft, saveOfficeDraft,
} from "../src/services/officeOrderApiClient.js";

const require = createRequire(import.meta.url);
const service = createOrderDraftCommandService({
  ...createWorkspaceRecordService(),
  ...createOrderWorkflowProjectionService({ calculateLinePricing }),
  toTodoSummary: item => item,
  confirmDraftOrder, parseOrderText, recognizeOrderConversation,
});
const operatorId = "TEST-OFFICE";
const permissions = ["order.confirm", "order.draft.save", "attachment.create"];
const workspace = {
  ...buildPublishedOrderPriceFixture(),
  orderDrafts: [], operationLogs: [], todos: [], inventoryIntents: [], inventories: [],
  orderLines: [], fulfillments: [], productionTasks: [], inventoryReservations: [], inventoryLedgerEntries: [],
  priceSnapshots: [], originalOrders: [],
  customers: [
    { id: "A", name: "黄松", addresses: [{ addressId: "A1", address: "甲店", isDefault: true }, { addressId: "A2", address: "甲分店" }] },
    { id: "B", name: "晓佳", addresses: [{ addressId: "B1", address: "乙店", isDefault: true }] },
  ],
  orderDraftRepository: createLocalOrderDraftRepository(),
  orderConfirmationTransactionRepository: createLocalOrderConfirmationTransactionRepository(),
};
const writes = [];
const uploads = [];
const stock = { id: "I1", size: "30*37*10", color: "红色", handle: "普通提", style: "空白袋", state: "可用", inStock: 10000, reserved: 0, locked: 0, pending: 0, revision: 1 };
const first = "3037 红 500 个 黄松";
const second = "4030 黄 300 个 晓佳";
const printed = "【奶茶】30*37*10 双面印刷 3000个 红色白字（双面一样） 等通知印刷  黄松";
const latest = () => workspace.orderDrafts[0];

async function recognize(sourceText) {
  const { response } = await service.recognizeOrderDraft({ workspace, body: { sourceText }, operatorId });
  return { draftId: response.draft.draftId, rows: mapRecognizedDraftRows(structuredClone(response)), sourceText };
}
async function saveAndReopen(input, expectedRevision = 1) {
  const { draftId, sourceText, rows } = input;
  const saved = await service.saveOrderDraft({ workspace, draftId, operatorId,
    body: { expectedRevision, sourceText, customerId: rows[0].customerId, lines: mapDraftRowsToApiLines(rows) } });
  assert.ok(saved.response, JSON.stringify(saved));
  const draft = workspace.orderDraftRepository.getOrderDraft({ workspace, draftId });
  const reopened = await getOfficeDraft({ draftId }, { fetchImpl: async () => Response.json({ items: [draft] }) });
  return { draftId, sourceText, rows: reopened.item.rows, revision: draft.revision };
}
async function quote(input, expectedRevision = 1) {
  return service.quoteOrderDraftPrice({ workspace, draftId: input.draftId, operatorId,
    body: { idempotencyKey: crypto.randomUUID(), expectedRevision, sourceText: input.sourceText, lines: mapDraftRowsToApiLines(input.rows) } });
}

// O1. An ordinary confirmation, even a shortage cancellation, cannot join
// customers. The same two lines must remain legal through explicit split.
const multi = await recognize([first, second].join("\n"));
multi.rows.forEach(row => { row.latest = "2099-10-25"; });
const multiQuote = (await quote(multi)).response.quote;
const multiBody = {
  expectedRevision: 2, customerId: "A", lines: mapDraftRowsToApiLines(multi.rows),
  pricingQuoteId: multiQuote.quoteId, shortageDecision: { choice: "split_produce" },
};
const multiCommand = { workspace, draftId: multi.draftId, operatorId, body: multiBody };
assert.equal((await service.confirmOrderDraft(multiCommand)).code, "ORDER_DRAFT_MULTIPLE_CUSTOMERS");
assert.equal(workspace.originalOrders.length, 0);
const plan = (await service.previewOrderDraftSplit(multiCommand)).response.splitPlan;
assert.equal(plan.canConfirm, true);
const split = await service.confirmSplitOrderDraft({ ...multiCommand, body: { ...multiBody, splitPlanHash: plan.planHash } });
assert.equal(split.response?.orderIds.length, 2, JSON.stringify(split));
for (const line of workspace.orderLines) {
  assert.equal(workspace.originalOrders.find(o => o.orderId === line.orderNo).customerId, line.customerId);
  assert.equal(workspace.fulfillments.find(f => f.lineId === line.id).customerId, line.customerId);
}
assert.deepEqual(new Set(workspace.orderLines.map(line => line.customerId)), new Set(["A", "B"]));
assert.match(buildListOrderDraftsQuery().text, /COALESCE\(line\.evidence_json->>'customerId', draft\.customer_id/);

// O4–O5. The UI reads the mapped rows (not the original raw draft).
for (const fields of [{}, { deliveryAddressId: "A2" }, { deliveryAddress: "乙门店" },
  { orderType: "external_print", qty: 0, qtyBasis: "incoming_rolls", incomingRollCount: 3, printMethod: "丝印", printColorCount: 2 }]) {
  const input = await recognize(first);
  Object.assign(input.rows[0], fields);
  const restored = await saveAndReopen(input);
  const [line] = mapDraftRowsToApiLines(restored.rows);
  for (const [key, value] of Object.entries(fields)) assert.equal(line[key], value);
  if (!fields.deliveryAddress && !fields.deliveryAddressId) assert.ok(!line.deliveryAddress && !line.deliveryAddressId);
}
const noteDraft = await recognize(printed);
assert.equal(noteDraft.rows[0].customerNote, "等通知再印");
const originalNote = await saveAndReopen(noteDraft);
assert.equal(originalNote.rows[0].note, "等通知再印");
originalNote.rows[0].officeNote = "复核印色";
const twoNotes = await saveAndReopen(originalNote, 2);
assert.equal(twoNotes.rows[0].note, "等通知再印、复核印色");
assert.ok((await quote(twoNotes, 3)).response);
assert.equal(latest().lines[0].customerNote, "等通知再印");
assert.equal(latest().lines[0].officeNote, "复核印色");
twoNotes.rows[0].customerNote = "";
const removed = await saveAndReopen(twoNotes, 4);
assert.equal(removed.rows[0].note, "复核印色");
removed.rows[0].officeNote = "";
assert.equal((await saveAndReopen(removed, 5)).rows[0].note, "");

// Uploaded metadata must resolve to an active file belonging to this line.
const claimed = await recognize(printed);
const ownerId = claimed.draftId + ":" + claimed.rows[0].id;
const upload = { attachmentId: "ART-P", ownerType: "order_draft_line", ownerId,
  purpose: "print_artwork", fileName: "真实名称.pdf", mimeType: "application/pdf", status: "uploaded", hasContent: true };
Object.assign(claimed.rows[0], { latest: "2099-10-25", artworkStatus: "已上传" });
assert.equal((await quote(claimed)).code, "ORDER_ARTWORK_INVALID");
claimed.rows[0].artworkAttachment = { attachmentId: upload.attachmentId, fileName: "错误名称.pdf" };
for (const patch of [{ ownerId: ownerId + "-other" }, { ownerType: "customer" }, { status: "voided" },
  { hasContent: false }, { purpose: "other" }]) {
  workspace.attachments = [{ ...upload, ...patch }];
  assert.equal((await quote(claimed)).code, "ORDER_ARTWORK_INVALID");
}
workspace.attachments = [upload];
const acceptedQuote = (await quote(claimed)).response.quote;
assert.equal(latest().lines[0].artworkAttachment.fileName, upload.fileName);
workspace.attachments = [];
const expired = { workspace, draftId: claimed.draftId, operatorId, body: {
  expectedRevision: 2, pricingQuoteId: acceptedQuote.quoteId, lines: mapDraftRowsToApiLines(claimed.rows),
} };
assert.equal((await service.confirmOrderDraft(expired)).code, "ORDER_ARTWORK_INVALID");
assert.equal(latest().revision, 2);

// O7. A stored confirmation is bound to its value, never to a reusable client flag.
const suspicious = "40+30 米白咖提300个 黄松";
const pending = await recognize(suspicious);
pending.rows[0].size = "40*32*10";
assert.equal((await quote(pending)).code, "ORDER_DRAFT_FIELD_REVIEW_REQUIRED");
const review = pending.rows[0].fieldReviews[0];
Object.assign(review, { status: "confirmed", confirmedBy: "other", confirmedAt: "invalid", confirmedValue: pending.rows[0].size });
const accepted = await saveAndReopen(pending);
const saved = accepted.rows[0].fieldReviews[0];
assert.equal(saved.confirmedBy, operatorId);
assert.ok(Number.isFinite(Date.parse(saved.confirmedAt)));
assert.equal(saved.originalValue, "40+30");
assert.equal(saved.confirmedValue, "40*32*10");
assert.ok((await quote(accepted, 2)).response);
accepted.rows[0].size = "40*30*10";
assert.equal((await quote(accepted, 3)).code, "ORDER_DRAFT_FIELD_REVIEW_REQUIRED");

// Run the actual desktop component and front-end client through the command
// route. Only attachment storage, customer lookup and network I/O are stubbed.
const dir = await mkdtemp(join(tmpdir(), "erp-order-audit-"));
const oldFetch = globalThis.fetch;
const oldWindow = globalThis.window;
const oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
let blockedOnce = false;
let loseReceipt = false;
let tree;
try {
  const built = await build({
    entryPoints: ["docs/prototypes/raw-material-roll-inventory-review/src/OrderPricingEntryWorkspace.jsx"],
    bundle: true, platform: "node", format: "cjs", jsx: "automatic", write: false, logLevel: "silent",
    define: { "import.meta.env": "{}" },
    plugins: [{ name: "workspace-test", setup(builder) {
      builder.onResolve({ filter: /^(react(?:\/.*)?|react-dom(?:\/.*)?)$/ }, args => ({ path: require.resolve(args.path), external: true }));
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
    } }],
  });
  const file = join(dir, "entry.cjs");
  await writeFile(file, built.outputFiles[0].text);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = { addEventListener() {}, removeEventListener() {}, confirm: () => true };
  const Workspace = require(file).default;
  globalThis.fetch = async (url, init) => {
    const target = new URL(url, "https://test.invalid");
    const path = target.pathname;
    if (path.endsWith("/attachments/binary")) {
      uploads.push(target.searchParams);
      workspace.attachments = [{ ...upload, attachmentId: "ART-1", fileName: "奶茶.pdf",
        ownerId: target.searchParams.get("ownerId"), purpose: target.searchParams.get("purpose") }];
      return Response.json(workspace.attachments[0]);
    }
    if (init.method === "GET") return Response.json({ items: [{ customerId: "B", name: "晓佳" }, { customerId: "A", name: "黄松" }] });
    const body = { ...JSON.parse(init.body), idempotencyKey: init.headers["idempotency-key"] };
    writes.push({ path, body });
    let result;
    const { sendCommandResponse } = createCommandResultHttpAdapterService({
      sendJson: (_, status, data) => { result = Response.json(data, { status }); },
      sendNotFound: () => { throw new Error("unexpected not found"); },
      sendBusinessError: (_, status, code, message, details) => { result = Response.json({ ...details, code, message }, { status }); },
    });
    await handleOrderWriteRoutes({
      method: init.method, url: target, workspace, body, permissionContext: { actionPermissions: permissions },
      writeActionPermissions: {}, requireActionPermission: () => true, getPermissionOperatorId: () => operatorId,
      orderDraftCommandService: blockedOnce ? {
        ...service,
        async confirmOrderDraft(input) {
          // Exercise the server's committed rejection receipt despite the new
          // desktop pre-check. Simulate a server-only missing-field rule.
          blockedOnce = false;
          const rejecting = createOrderDraftCommandService({
            ...createWorkspaceRecordService(), ...createOrderWorkflowProjectionService({ calculateLinePricing }),
            toTodoSummary: item => item, parseOrderText, recognizeOrderConversation,
            confirmDraftOrder: ({ draftRows }) => ({ blocked: true, checkedRows: draftRows, draftStatus: "缺字段拦截", toast: "补录后再试" }),
          });
          return rejecting.confirmOrderDraft(input);
        },
      } : service,
      sendCommandResponse,
    });
    if (loseReceipt && path.endsWith("/confirm")) {
      loseReceipt = false;
      throw new Error("simulated dropped receipt");
    }
    return result;
  };
  const { createElement } = require("react");
  const formal = {
    authState: {}, operatorId, permissionContext: { actionPermissions: permissions }, entryCreationId: 1,
    data: { orderDrafts: [], orderLines: [] }, actions: {
      recognizeOrderText: (sourceText, request) => recognizeOfficeDraft({ sourceText, ...request }, { serverRequired: true }),
      confirmOrderDraft: input => confirmOfficeDraftViaApi({ ...input, draftRows: input.rows }, { serverRequired: true }),
      saveOrderDraft: input => saveOfficeDraft({ ...input, draftRows: input.rows }, { serverRequired: true }),
      refreshAll: async () => {},
    },
  };
  async function start() {
    await act(async () => {
      tree?.unmount();
      tree = create(createElement(Workspace, { formal: { ...formal, entryCreationId: ++formal.entryCreationId } }));
    });
  }
  const byLabel = label => tree.root.findByProps({ "aria-label": label });
  const button = name => tree.root.findAllByType("button").find(b => b.children.join("") === name);
  async function click(target) {
    const b = typeof target === "string" ? button(target) : target;
    assert.ok(b && !b.props.disabled, "button unavailable: " + String(target));
    await act(async () => { b.props.onClick(); });
  }
  const change = async (node, value) => act(async () => node.props.onChange({ target: { value } }));
  async function enter(text) {
    await change(tree.root.findByProps({ id: "pricing-source" }), text);
    await click("识别客户消息");
  }
  await start();
  await enter([first, second].join("\n"));
  assert.equal(button("开单").props.disabled, true);
  assert.ok(!button("按客户/交付拆单").props.disabled);

  // O3. No stale choice or note after recognition, or after editing quantity.
  await enter(first);
  await click("开单");
  const cancel = () => tree.root.findByProps({ value: "cancel_whole" });
  await change(cancel(), "cancel_whole");
  await change(tree.root.findByProps({ maxLength: 500 }), "上一个客户取消");
  const prior = latest();
  await enter(second);
  await click("开单");
  assert.equal(cancel().props.checked, false);
  assert.equal(tree.root.findByProps({ maxLength: 500 }).props.value, "");
  assert.equal(prior.status, "待审核");
  assert.equal(latest().status, "待审核");
  assert.equal(writes.filter(w => w.path.endsWith("/confirm")).length, 0);
  await change(cancel(), "cancel_whole");
  await change(byLabel("第1行数量"), 400);
  await click("开单");
  assert.equal(cancel().props.checked, false);

  // O2. Changing customer with an expanded or collapsed address must deliver
  // to B's address. Re-selecting the same customer preserves the line address.
  workspace.inventories = [stock];
  for (const oldAddress of ["__one_off__", "A2"]) {
    await start();
    await enter(first);
    await click(byLabel("第1行更多"));
    await change(byLabel("第1行送货地址"), oldAddress);
    if (oldAddress === "__one_off__") await change(byLabel("第1行本单送货地址"), "甲客户临时门店");
    await change(tree.root.findByProps({ id: "pricing-customer-input" }), "黄松");
    await act(async () => new Promise(resolve => setTimeout(resolve, 300)));
    await act(async () => tree.root.findAllByProps({ role: "option" })[1].props.onMouseDown({ preventDefault() {} }));
    assert.equal(byLabel("第1行送货地址").props.value, oldAddress);
    if (oldAddress === "__one_off__") assert.equal(byLabel("第1行本单送货地址").props.value, "甲客户临时门店");
    await click(byLabel("第1行收起"));
    await change(tree.root.findByProps({ id: "pricing-customer-input" }), "晓佳");
    await act(async () => new Promise(resolve => setTimeout(resolve, 300)));
    await act(async () => tree.root.findAllByProps({ role: "option" })[0].props.onMouseDown({ preventDefault() {} }));
    await click("开单");
    const delivery = workspace.fulfillments[0];
    assert.equal(delivery.customerId, "B");
    assert.equal(delivery.customerSnapshot?.address, "乙店");
    assert.equal(delivery.customerSnapshot.deliveryAddressSource, "customer_default");
  }

  // O6. Missing artwork blocks. Verify both the existing-artwork flow and a
  // real client-side file upload through the standard attachment mapping.
  for (const existing of [true, false]) {
    await start();
    await enter(printed);
    assert.equal(button("确认下单").props.disabled, true);
    await click(byLabel("第1行更多"));
    await change(byLabel("第1行办公室备注"), "仅供办公室核费");
    if (existing) await change(byLabel("第1行稿件状态"), "已有稿件");
    else {
      const pdf = new File(["%PDF-1.4"], "奶茶.pdf", { type: "application/pdf" });
      await act(async () => { byLabel("第1行上传印刷稿件").props.onChange({ target: { files: [pdf] } }); });
      assert.equal(uploads.at(-1)?.get("purpose"), "print_artwork");
      assert.equal(uploads.at(-1)?.get("ownerId"), latest().id + ":" + latest().lines[0].id);
    }
    await click("确认下单");
    assert.equal(latest().status, "已生成正式订单");
    assert.equal(workspace.orderLines[0].product, "奶茶");
    const orderLine = workspace.orderLines[0];
    const fulfillment = workspace.fulfillments.find(item => item.lineId === orderLine.id);
    const instructions = workspace.orderLineInstructions[orderLine.id];
    assert.equal(instructions.officeNote, "仅供办公室核费");
    assert.equal(instructions.customerNote, "等通知再印");
    assert.equal(instructions.draftLineId, latest().lines[0].id);
    assert.equal(orderLine.note, "等通知再印");
    assert.equal(instructions.artworkAttachment?.attachmentId, existing ? undefined : "ART-1");
    assert.equal(latest().lines[0].artworkAttachment?.attachmentId, existing ? undefined : "ART-1");
    const reloaded = normalizeCoreWorkspaceState({ orderLines: [{ id: orderLine.id, instructions_json: instructions }] });
    assert.equal(reloaded.orderLines[0].note, "等通知再印");
    assert.equal(reloaded.orderLineInstructions[orderLine.id].officeNote, "仅供办公室核费");
    assert.doesNotMatch(JSON.stringify(reloaded.orderLines), /仅供办公室核费|ART-1/);
    const task = buildDriverDeliveryTask(workspace, { ...fulfillment, method: "送货" });
    assert.equal(task.customerNote, "等通知再印");
    assert.equal(task.officeNote, "仅供办公室核费");
    assert.doesNotMatch(task.goodsSummary, /仅供办公室核费|ART-1/);
    for (const documentType of ["delivery_note", "pickup_note", "express_ltl_label"]) {
      const template = buildFulfillmentPrintTemplate({ fulfillment, orderLine, documentType });
      assert.doesNotMatch(JSON.stringify(template), /仅供办公室核费|ART-1/);
      assert.match(template.fields.goodsSummary, /等通知再印/);
    }
  }

  await start();
  await enter(suspicious);
  await change(byLabel("第1行规格"), "40*32*10");
  assert.equal(button("开单").props.disabled, true);
  await click(byLabel("第1行确认尺寸"));
  await click("保存草稿");
  assert.equal(latest().lines[0].fieldReviews[0].confirmedBy, operatorId);
  await change(byLabel("第1行规格"), "40*30*10");
  assert.equal(button("开单").props.disabled, true);

  // O8. Missing placeholders never reach confirmation. A blocked receipt
  // advances only the attempted revision, never an unrelated writer's update.
  await start();
  await enter("3037 500个 黄松");
  assert.equal(button("开单").props.disabled, true);
  await change(byLabel("第1行袋身颜色"), "红色");
  blockedOnce = true;
  loseReceipt = true;
  await click("开单");
  assert.equal(latest().revision, 3);
  const firstAttempt = writes.at(-1).body;
  await click("按原内容重试开单");
  assert.deepEqual(writes.at(-1).body, firstAttempt);
  assert.equal(latest().revision, 3);
  assert.equal(byLabel("第1行袋身颜色").props.value, "红色");
  await change(byLabel("第1行数量"), 501);
  await click("开单");
  assert.equal(writes.filter(w => w.path.endsWith("/price-quote")).at(-1).body.expectedRevision, 3);
  assert.equal(latest().status, "已生成正式订单");
  await start();
  await enter(first);
  latest().revision += 1;
  await click("开单");
  await change(byLabel("第1行数量"), 600);
  await click("开单");
  assert.equal(writes.filter(w => w.path.endsWith("/price-quote")).at(-1).body.expectedRevision, 1);
  assert.equal(latest().status, "待审核");
  console.log("PASS O1–O8: customer isolation, addresses, shortage choices, draft replay, notes, artwork, field reviews and revision recovery.");
} finally {
  if (tree) await act(async () => tree.unmount());
  globalThis.fetch = oldFetch;
  globalThis.window = oldWindow;
  globalThis.IS_REACT_ACT_ENVIRONMENT = oldAct;
  await rm(dir, { recursive: true, force: true });
}
