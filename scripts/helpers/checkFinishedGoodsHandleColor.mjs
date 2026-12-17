import assert from "node:assert/strict";
import { loadMigrationFiles } from "../dbMigrationUtils.mjs";
import { FACTORY_STANDARD_COLORS, FACTORY_STANDARD_COLOR_INPUT_ALIASES } from "../../shared/factoryStandardColors.js";
import { finishedHandleKey, finishedColorLabel, matchesFinishedGoods } from "../../shared/finishedGoodsAvailability.js";
import { mapApiInventoryItemToLocal } from "../../src/services/officeInventoryApiClient.js";
import { mapDraftRowsToApiLines, mapRecognizedDraftRows } from "../../src/services/officeOrderApiClient.js";
import { confirmDraftFieldReview, getPendingDraftFieldReviews } from "../../shared/orderDraftFieldReview.mjs";
import { resolveProductionInventory } from "../../server/services/productionInventoryItem.mjs";
import { buildMiniappInventoryMatchQuery } from "../../server/miniapp/miniappErpProjectionAdapter.mjs";

// 用同一一次性容器的独立 schema，先按 0074 建旧表，再实际执行升级。
async function checkHandleUpgrade(pool) {
  const db = await pool.connect();
  try {
    await db.query("CREATE SCHEMA old_finished_goods; SET search_path TO old_finished_goods");
    const migrations = loadMigrationFiles();
    for (const file of migrations.slice(0, 74)) await db.query(file.sql);
    await db.query(`
      INSERT INTO standard_colors(id,color_key,name) VALUES ('SC-R','test-red','红色');
      INSERT INTO customers(id,biz_no,name) VALUES ('C','C','测试客户');
      INSERT INTO original_orders(id,biz_no,customer_id) VALUES ('O','O','C');
      INSERT INTO order_lines(id,biz_no,order_id,customer_id,product_name,order_type,size,bag_color,handle_color,original_qty)
        SELECT id,id,'O','C','空白袋','现货通货','30*37*10','红色',color,500
        FROM (VALUES ('A','黑色'),('B','大红'),('C','白色')) AS source(id,color);
      INSERT INTO inventory_items(id,inventory_key,size,standard_color_id,handle_type,style,zone,on_hand_qty)
        SELECT id,id,'30*37*10','SC-R','普通提','空白袋',id,500 FROM unnest(ARRAY['A','B','C','D']) AS x(id);
      INSERT INTO inventory_reservations(id,order_line_id,inventory_item_id,reserved_qty)
        VALUES ('A','A','A',50),('B','B','B',50);
      UPDATE inventory_items SET reserved_qty=50 WHERE id IN ('A','B');
      INSERT INTO workshop_reports(id,order_line_id,process_type,qualified_qty) VALUES('R','C','制袋',500);
      INSERT INTO inventory_ledger_entries(id,inventory_item_id,change_type,qty_before,qty_change,qty_after,source_type,source_id)
        VALUES('L','C','入库',0,500,500,'production_report','R');`);
    await db.query(migrations.find(file => file.id === "0075_finished_goods_handle_color").sql);
    const result = (await db.query("SELECT id,handle_color,handle_color_review_required,on_hand_qty,reserved_qty FROM inventory_items ORDER BY id")).rows;
    assert.deepEqual(result.map(row => Object.values(row)), [
      ["A","",true,500,50], ["B","",false,500,50], ["C","",true,500,0], ["D","",false,500,0],
    ]);
    await db.query(`INSERT INTO inventory_items(id,inventory_key,size,standard_color_id,handle_type,handle_color,style,zone,on_hand_qty)
      VALUES('E','E','30*37*10','SC-R','普通提','黑色','空白袋','D',10)`);
    await assert.rejects(db.query(`INSERT INTO inventory_items(id,inventory_key,size,standard_color_id,handle_type,handle_color,style,zone)
      VALUES('F','F','30*37*10','SC-R','普通提','黑色','空白袋','D')`), { code: "23505" });
  } finally {
    await db.query("RESET search_path");
    db.release();
  }
}

export async function checkFinishedGoodsHandleColor({ pool, query, api, confirm, confirmBody }) {
  await checkHandleUpgrade(pool);
  const colors = ["", "同色", "黑", "大红色", "待确认", "未知颜色", ...FACTORY_STANDARD_COLORS, ...FACTORY_STANDARD_COLOR_INPUT_ALIASES];
  const dbKeys = await query("SELECT erp_goods_handle_key('红色', value) AS key FROM unnest($1::text[]) AS t(value)", [colors]);
  assert.deepEqual(dbKeys.map(row => row.key), colors.map(handleColor => finishedHandleKey({ color: "红色", handleColor })));
  const red = { size: "30*37*10", orderType: "stock", color: "红色", handle: "普通提", style: "空白袋" };
  const black = { ...red, handleColor: "黑色" };
  assert.ok(matchesFinishedGoods(red, { ...red, handleColor: "大红" }));
  assert.ok(!matchesFinishedGoods(red, black));
  assert.ok(!matchesFinishedGoods(red, { ...red, handleColor: "不确定" }));
  const empty = { inventories: [], standardColors: [{ id:"SC-RED", name:"红色" }] };
  const first = resolveProductionInventory(empty, black).inventoryItem;
  assert.equal(first.handleColor, "黑色");
  assert.equal(resolveProductionInventory({ ...empty, inventories:[first] }, { ...red, handleColor:"黑" }).inventoryItem.id, first.id);
  assert.notEqual(resolveProductionInventory({ ...empty, inventories:[first] }, red).inventoryItem.id, first.id);
  assert.equal(resolveProductionInventory({ ...empty, inventories:[first] }, red, first.id).code, "PRODUCTION_INVENTORY_BINDING_MISMATCH");

  await query(`INSERT INTO inventory_items(id,inventory_key,size,standard_color_id,handle_type,handle_color,style,zone,on_hand_qty)
    VALUES('HANDLE-BLACK','HANDLE-BLACK','30*37*10','SC-RED','普通提','黑色','空白袋','提手测试',520)`);
  const item = (await api("/inventory/items?keyword=" + encodeURIComponent("黑色"))).items.find(row => row.id === "HANDLE-BLACK");
  assert.equal(finishedColorLabel(mapApiInventoryItemToLocal(item)), "红色袋黑色提");
  const mini = async (handleColor, color = "红色") => {
    const statement = buildMiniappInventoryMatchQuery({ ...red, color, handleColor, bagColor:color });
    return (await query(statement.text, statement.values))[0].result.availableQty;
  };
  assert.equal(await mini("黑"),520);
  assert.equal(await mini("黑色","大红"),520);
  assert.equal(await mini("白色"),0);
  async function makeDraft(key, handleColor, status = 200) {
    const draft = await api("/order-drafts/recognize", { sourceText:"3037 红 500 个 黄松", idempotencyKey:"variant-" + key });
    const lines = draft.lines.map(row => ({ ...row, handleColor, fulfillmentMethod:"送货", latestNeededAt:"2099-07-12" }));
    const draftId = draft.draft.draftId;
    const receipt = await api(`/order-drafts/${draftId}/price-quote`, {
      lines, expectedRevision:draft.draft.clientRevision, idempotencyKey:"quote-variant-" + key,
    }, status);
    return { lines, draftId, quote:receipt.quote, code:receipt.code };
  }
  assert.equal((await makeDraft("unknown","未知提手",422)).code,"ORDER_HANDLE_COLOR_REVIEW_REQUIRED");
  const mismatch = await makeDraft("white","白色");
  assert.equal(mismatch.quote.stockChecks[0].stockQty,0);
  const missed = await confirm(mismatch, confirmBody(mismatch,"handle-white","split_produce"));
  assert.equal((await query("SELECT line_status FROM order_lines WHERE order_id=$1",[missed.orderId]))[0].line_status,"待排产");
  const intent = await api("/order-drafts/recognize", {
    customerId:"C-PARTIAL", sourceChannel:"wechat_group", idempotencyKey:"variant-hold",
    sourceMessages:[{id:"MSG-VARIANT",conversationId:"GROUP-VARIANT",customerId:"C-PARTIAL",sender:"黄松",senderRole:"customer",
      sentAt:"2099-07-12 10:00",text:"30*37 红色有的话给我留20个"}],
  });
  const held = await api(`/inventory/intents/${intent.inventoryIntents[0].intentId}/hold`, {
    clientRevision:1,candidateIndex:0,qty:20,inventoryItemId:"HANDLE-BLACK",reason:"隔离验收",expiresAt:"2099-07-12T12:00:00Z",idempotencyKey:"variant-hold-create",
  },409);
  assert.equal(held.code,"TEMPORARY_HOLD_SPEC_MISMATCH");
  const blackRequest = await api("/order-drafts/recognize", {
    customerId:"C-PARTIAL", sourceChannel:"wechat_group", idempotencyKey:"variant-hold-black",
    sourceMessages:[{id:"MSG-VARIANT-BLACK", conversationId:"GROUP-VARIANT", customerId:"C-PARTIAL", sender:"黄松",
      senderRole:"customer",sentAt:"2099-07-12 10:01", text:"30*37 红袋黑提有的话给我留20个"}],
  });
  const blackIntent = blackRequest.inventoryIntents[0];
  const created = await api(`/inventory/intents/${blackIntent.intentId}/hold`, {
    clientRevision:1,candidateIndex:0,qty:20,inventoryItemId:"HANDLE-BLACK",reason:"隔离验收",expiresAt:"2099-07-12T12:00:00Z",idempotencyKey:"variant-hold-black-create",
  });
  const heldSource = { customerId:"C-PARTIAL",sourceHoldId:created.hold.reservationId,sourceIntentId:blackIntent.intentId };
  // 模拟旧留货声明白提、却错占黑提库位。即使新消息改成黑提，也应先核实原留货。
  const [prior] = await query("SELECT metadata_json FROM inventory_reservations WHERE id=$1", [created.hold.reservationId]);
  await query(`UPDATE inventory_reservations SET metadata_json=jsonb_set(metadata_json, '{candidate,handleColor}', '"白色"') WHERE id=$1`, [created.hold.reservationId]);
  const inconsistent = await api("/order-drafts/recognize", {
    ...heldSource, sourceText:`我要 空白袋 30*37*10 ${finishedColorLabel(black)} 普通提 空白袋 20个`, idempotencyKey:"variant-old-hold",
  },409);
  assert.equal(inconsistent.code,"TEMPORARY_HOLD_SPEC_MISMATCH");
  await query("UPDATE inventory_reservations SET metadata_json=$1 WHERE id=$2", [prior.metadata_json,created.hold.reservationId]);
  const wrong = await api("/order-drafts/recognize", {
    ...heldSource, sourceText:"我要 空白袋 30*37*10 红色 普通提 空白袋 20个", idempotencyKey:"variant-wrong-conversion",
  },409);
  assert.equal(wrong.code,"TEMPORARY_HOLD_SPEC_MISMATCH");
  const linked = await api("/order-drafts/recognize", {
    ...heldSource, sourceText:`我要 空白袋 30*37*10 ${finishedColorLabel(black)} 普通提 空白袋 20个`, idempotencyKey:"variant-black-conversion",
  });
  assert.equal(linked.lines[0].handleColor,"黑色");
  const reviewed = mapRecognizedDraftRows(linked).map(row => {
    for (const review of getPendingDraftFieldReviews(row)) row = confirmDraftFieldReview(row, review.reviewId);
    return { ...row, fulfillment: "自提", latest: "2099-07-12" };
  });
  const lines = mapDraftRowsToApiLines(reviewed);
  const draftId = linked.draft.draftId;
  const { quote } = await api(`/order-drafts/${draftId}/price-quote`, {
    lines, expectedRevision:linked.draft.clientRevision, idempotencyKey:"variant-linked-quote",
  });
  const converted = await confirm({ draftId },confirmBody({ quote, lines },"handle-linked",""));
  const reserved = await query("SELECT r.id,r.reserved_qty FROM inventory_reservations r JOIN order_lines l ON l.id=r.order_line_id WHERE l.order_id=$1",[converted.orderId]);
  assert.deepEqual(reserved,[{id:created.hold.reservationId,reserved_qty:20}]);
  assert.equal(await mini("黑色"),500,"只转换留货，不重复占库存");
  const same = await makeDraft("black","黑");
  assert.equal(same.quote.stockChecks[0].stockQty,500);
  const matched = await confirm(same,confirmBody(same,"handle-black",""));
  const allocation = await query("SELECT r.inventory_item_id,r.reserved_qty FROM inventory_reservations r JOIN order_lines l ON l.id=r.order_line_id WHERE l.order_id=$1",[matched.orderId]);
  assert.deepEqual(allocation,[{ inventory_item_id:"HANDLE-BLACK", reserved_qty:500 }]);
  console.log("PASS 旧库升级、标准色及别名、异色提补库分库、临时留货校验、小程序库存、缺货排产与同色占用。");
}
