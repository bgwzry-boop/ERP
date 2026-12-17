import assert from "node:assert/strict";
import { mapApiInventoryItemToLocal } from "../../src/services/officeInventoryApiClient.js";
import { availableQty, getStockStateGroup, getStockTrustLabel } from "../../src/domain/officeRules.js";

// 在已有签名 API 的隔离库中执行。前几轮已占完同款的已清点库存。
export async function checkFinishedGoodsTrust({ pool, query, api, insertStock, quoteOrder, confirmBody, confirm }) {
  const legacy = mapApiInventoryItemToLocal({ inventory_item_id: "OLD", inventory_state: "仓库已清点", trust_level: "估算",
    on_hand_qty: 500, reserved_qty: 100, waiting_pickup_locked_qty: 50, pending_handling_qty: 25 });
  assert.deepEqual([legacy.inStock, legacy.reserved, legacy.locked, legacy.pending, availableQty(legacy)], [500, 100, 50, 25, 0]);
  assert.equal(getStockTrustLabel(legacy), "估算/待复核");
  const bin = "BIN-TRUST";
  await insertStock(bin, 500);
  const mark = trust => query("UPDATE inventory_items SET trust_level=$1 WHERE id=$2", [trust, bin]);
  const lookup = async () => {
    const { items } = await api("/inventory/items?keyword=BIN-TRUST");
    const item = items.find(row => row.id === bin);
    assert.ok(item);
    return item;
  };
  await mark("待复核");
  const first = await quoteOrder("trust", 500);
  assert.equal(first.quote.stockChecks[0].inventory, "需复核");
  assert.equal(first.quote.stockChecks[0].stockQty, 0);
  const beforeOrders = await query("SELECT id FROM original_orders WHERE source_draft_id=$1", [first.draftId]);
  for (const [index, trust] of ["估算", "待复核", "estimated", "pending_review"].entries()) {
    await mark(trust);
    const item = await lookup();
    assert.equal(item.inStock, 500);
    assert.equal(item.available, 0, trust);
    const mapped = mapApiInventoryItemToLocal(item);
    assert.equal(availableQty(mapped), 0);
    assert.equal(getStockStateGroup(mapped), "待复核");
    assert.equal(getStockTrustLabel(mapped), "估算/待复核");
    const result = await confirm(first, confirmBody(first, "trust-" + index, "split_produce"), 409);
    assert.equal(result.code, "ORDER_STOCK_REVIEW_REQUIRED");
  }
  assert.deepEqual(await query("SELECT id FROM original_orders WHERE source_draft_id=$1", [first.draftId]), beforeOrders);
  const recognition = await api("/order-drafts/recognize", {
    customerId: "C-PARTIAL", sourceChannel: "wechat_group", idempotencyKey: "recognize-hold-trust",
    sourceMessages: [{ id: "MSG-TRUST", conversationId: "GROUP-TRUST", customerId: "C-PARTIAL",
      sender: "黄松", senderRole: "customer", sentAt: "2099-07-12 10:00", text: "30*37 红色有的话给我留20个" }],
  });
  const holdPath = `/inventory/intents/${recognition.inventoryIntents[0].intentId}/hold`;
  const hold = { clientRevision: 1, candidateIndex: 0, qty: 20, inventoryItemId: bin, reason: "测试留货", expiresAt: "2099-07-12T12:00:00Z", idempotencyKey: "hold-trust" };
  assert.equal((await api(holdPath, hold, 409)).code, "TEMPORARY_HOLD_INVENTORY_NOT_VERIFIED");

  // 不改 revision，仅在另一事务等待时改可信度或提手色，确保失败来自锁内重新判断。
  async function changeWhileWaiting(start, changeHandle = false) {
    await mark("仓库已清点");
    const history = () => query("SELECT id,status,reserved_qty FROM inventory_reservations WHERE inventory_item_id=$1 ORDER BY id", [bin]);
    const ledger = () => query("SELECT id FROM inventory_ledger_entries WHERE inventory_item_id=$1 ORDER BY id", [bin]);
    const [priorHolds, priorLedger] = await Promise.all([history(), ledger()]);
    const worker = await pool.connect();
    let outcome;
    try {
      await worker.query("BEGIN");
      await worker.query(changeHandle
        ? "UPDATE inventory_items SET handle_color='黑色' WHERE id=$1"
        : "UPDATE inventory_items SET trust_level='估算' WHERE id=$1", [bin]);
      const [{ pid }] = (await worker.query("SELECT pg_backend_pid() AS pid")).rows;
      outcome = start().then(result => ({ result }), error => ({ error }));
      let waiting = false;
      for (let tries = 0; tries < 150; tries++) {
        if ((await query("SELECT 1 FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid))", [pid])).length) {
          waiting = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await worker.query("COMMIT");
      const { error, result } = await outcome;
      if (error) throw error;
      assert.ok(waiting, "实际等待库存行锁");
      assert.equal(result.code, "BUSINESS_WRITE_CONFLICT");
      assert.deepEqual(await query("SELECT reserved_qty FROM inventory_items WHERE id=$1", [bin]), [{ reserved_qty: 0 }]);
      assert.deepEqual(await history(), priorHolds);
      assert.deepEqual(await ledger(), priorLedger);
    } finally {
      await worker.query("ROLLBACK");
      worker.release();
      if (outcome) await outcome;
      if (changeHandle) await query("UPDATE inventory_items SET handle_color='' WHERE id=$1", [bin]);
    }
  }
  await changeWhileWaiting(() => api(holdPath, hold, 409));
  await changeWhileWaiting(() => api(holdPath, hold, 409), true);
  await mark("已清点");
  const created = await api(holdPath, hold);
  const holdId = created.hold.reservationId;
  assert.equal((await lookup()).available, 480);
  assert.ok((await api("/inventory/holds?inventoryItemId=BIN-TRUST")).items.some(item => item.reservationId === holdId));
  await mark("待复核");
  assert.equal((await api(holdPath, hold)).hold.reservationId, holdId, "重试应读取原收据");
  const blocked = await api("/order-drafts/recognize", {
    sourceText: "30*37 红色20个自提", customerId: "C-PARTIAL", sourceHoldId: holdId,
    sourceIntentId: created.intent.intentId, idempotencyKey: "recognize-trust-to-order",
  }, 409);
  assert.equal(blocked.code, "TEMPORARY_HOLD_INVENTORY_NOT_VERIFIED");
  const released = await api(`/inventory/holds/${holdId}/release`, {
    clientRevision: created.intent.revision, reason: "测试释放原留货", idempotencyKey: "release-trust",
  });
  assert.equal(released.hold.reservedQty, 0);
  assert.equal((await lookup()).available, 0, "释放占用不会让待复核库存变为可用");
  await mark("已清点");
  const verified = await quoteOrder("trust-reviewed", 500);
  const body = confirmBody(verified, "trust-reviewed", "split_produce");
  await changeWhileWaiting(() => confirm(verified, body, 409));
  await changeWhileWaiting(() => confirm(verified, body, 409), true);
  await mark("仓库已清点");
  assert.equal(availableQty(mapApiInventoryItemToLocal(await lookup())), 500);
  const made = await confirm(verified, body);
  assert.ok(made.orderId);
  assert.deepEqual(await query("SELECT on_hand_qty,reserved_qty FROM inventory_items WHERE id=$1", [bin]), [{ on_hand_qty: 500, reserved_qty: 500 }]);
  console.log("PASS 已签名 API：四类估算库存仅显示在库，留货和确认下单在行锁内复核，核实后同请求只占一次。");
}
