import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// Hold the same customer lock as the delivery transaction. Verify that two
// distinct PostgreSQL backends actually queue before either one can commit.
async function waitForWriters(blocker, count) {
  const query = `SELECT count(DISTINCT waiter.pid)::int AS waiting
    FROM pg_locks owner JOIN pg_locks waiter USING (database, classid, objid, objsubid)
    WHERE owner.pid = pg_backend_pid() AND owner.locktype = 'advisory'
      AND owner.granted AND waiter.locktype = 'advisory' AND NOT waiter.granted`;
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await blocker.query(query)).rows[0].waiting === count) return;
    await delay(20);
  }
  assert.fail(`Expected ${count} delivery writers waiting for the billing lock`);
}

async function seed(pool, customer, cycle, sameOrder) {
  await pool.query("INSERT INTO customers(id,biz_no,name,settlement_cycle) VALUES($1,$1,'合成交付并发验证',$2)", [customer, cycle]);
  for (const sequence of [1, 2]) {
    const id = `${customer}-${sequence}`;
    const order = sameOrder ? customer : id;
    if (sequence === 1 || !sameOrder) {
      await pool.query("INSERT INTO original_orders(id,biz_no,customer_id) VALUES($1,$1,$2)", [order, customer]);
    }
    await pool.query(`INSERT INTO order_lines(id,biz_no,order_id,customer_id,product_name,order_type,size,original_qty,fulfillment_method)
      VALUES($1,$1,$2,$3,'合成测试','现货有货','30*37*10',100,'快递快运')`, [id, order, customer]);
    await pool.query(`INSERT INTO price_snapshots(id,order_line_id,snapshot_type,version_no,bag_price,chargeable_qty,final_amount,created_by)
      VALUES('PS-' || $1,$1,'confirmation',1,$2,100,$3,'U-OFFICE-A')`, [id, sequence / 10, 10 * sequence]);
    await pool.query(`INSERT INTO fulfillment_records(id,biz_no,order_line_id,customer_id,method,expected_qty,actual_qty,status,
      physical_outbound_at,physical_outbound_document_id,legacy_state_review_required)
      VALUES($1,$1,$1,$2,'express_ltl',100,100,'待承运方拉走','2026-07-01T00:00:00Z','P-' || $1,false)`, [id, customer]);
  }
}

async function checkRace({ pool, workspace, service }, { customer, cycle, sameOrder = false, secondDay, separate }) {
  await seed(pool, customer, cycle, sameOrder);
  const [left, right] = await Promise.all([workspace(), workspace()]);
  const deliver = (state, sequence) => service.updateFulfillmentStatus({
    workspace: state, fulfillmentId: `${customer}-${sequence}`, action: "确认已拉走", operatorId: "U-OFFICE-A",
    body: { expectedRevision: 1, confirmedFinalDelivery: true,
      actualHandoffAt: `2026-07-${sequence === 1 ? 11 : secondDay}T03:00:00Z`,
      idempotencyKey: `billing-race-${customer}-${sequence}` },
  });
  const blocker = await pool.connect();
  const pending = [];
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [`carrier-billing-customer:${customer}`]);
    for (const state of [left, right]) {
      pending.push(deliver(state, pending.length + 1).catch(error => ({ error })));
      await waitForWriters(blocker, pending.length);
    }
    await blocker.query("COMMIT");
  } finally {
    try { await blocker.query("ROLLBACK"); } finally { blocker.release(); }
    await Promise.all(pending);
  }
  const [first, second] = await Promise.all(pending);
  assert.ok(first.response?.statementId, JSON.stringify(first));
  if (separate) {
    assert.ok(second.response?.statementId, JSON.stringify(second));
    assert.notEqual(second.response.statementId, first.response.statementId);
  } else {
    assert.equal(second.error?.code, "BUSINESS_WRITE_CONFLICT", JSON.stringify(second));
    const fresh = await workspace();
    assert.equal(fresh.fulfillments.find(row => row.id === customer + "-2").finalDeliveryAt, "");
    assert.equal(fresh.statements.find(row => row.id === first.response.statementId).receivable, 10);
    assert.equal((await deliver(fresh, 2)).response.statementId, first.response.statementId);
  }
  assert.equal((await deliver(await workspace(), 2)).response.replayed, true);
  const rows = await pool.query(`SELECT s.receivable_amount::float AS amount, s.variance_amount::float AS variance,
      s.period_start::text AS start, s.period_end::text AS end, array_agg(sl.fulfillment_id ORDER BY sl.fulfillment_id) AS ids,
      sum(sl.final_amount)::float AS total
    FROM statements s LEFT JOIN statement_lines sl ON sl.statement_id=s.id
    WHERE s.customer_id=$1 GROUP BY s.id ORDER BY s.receivable_amount`, [customer]);
  assert.equal(rows.rowCount, separate ? 2 : 1);
  assert.deepEqual(rows.rows.map(row => row.amount), separate ? [10, 20] : [30]);
  assert.deepEqual(rows.rows.flatMap(row => row.ids), [customer + "-1", customer + "-2"]);
  for (const row of rows.rows) {
    assert.equal(row.amount, row.total);
    assert.equal(row.amount, row.variance);
  }
  if (cycle === "周结") {
    assert.deepEqual(rows.rows.map(row => [row.start, row.end]), separate
      ? [["2026-07-11", "2026-07-17"], ["2026-07-18", "2026-07-24"]]
      : [["2026-07-11", "2026-07-17"]]);
  }
}

async function checkCycleChange({ pool, workspace, service }) {
  const customer = "RACE-CHANGE";
  await seed(pool, customer, "月结", false);
  const deliver = (state, sequence, day = 12) => service.updateFulfillmentStatus({
    workspace: state, fulfillmentId: customer + "-" + sequence, action: "确认已拉走", operatorId: "U-OFFICE-A",
    body: { expectedRevision: 1, confirmedFinalDelivery: true, actualHandoffAt: `2026-07-${day}T03:00:00Z`,
      idempotencyKey: "billing-cycle-change-" + sequence },
  });
  const stale = await workspace();
  await pool.query("UPDATE customers SET settlement_cycle='每单结清' WHERE id=$1", [customer]);
  const first = await deliver(await workspace(), 1);
  assert.ok(first.response?.statementId, JSON.stringify(first));
  await pool.query("UPDATE customers SET settlement_cycle='月结' WHERE id=$1", [customer]);
  const original = (await workspace()).statements.find(row => row.id === first.response.statementId);
  assert.equal(original.receivable, 10);
  await assert.rejects(deliver(stale, 2), { code: "BUSINESS_WRITE_CONFLICT" });
  await assert.rejects(deliver(await workspace(), 2), { code: "FULFILLMENT_BILLING_CYCLE_CONFLICT" });
  const after = await workspace();
  assert.deepEqual(after.statements.filter(row => row.customerId === customer), [original]);
  assert.equal(after.fulfillments.find(row => row.id === customer + "-2").finalDeliveryAt, "");
  await pool.query("UPDATE statements SET last_sent_at=now(),revision=revision+1 WHERE id=$1", [original.id]);
  const sent = (await workspace()).statements.find(row => row.id === original.id);
  await assert.rejects(deliver(await workspace(), 2), { code: "FULFILLMENT_BILLING_CYCLE_CONFLICT" });
  // The stale monthly snapshot covers the whole month, including the sent
  // bill on July 12. Only a fresh read may open July 13–31 for the next order.
  await assert.rejects(deliver(stale, 2, 13), { code: "BUSINESS_WRITE_CONFLICT" });
  const retry = await deliver(await workspace(), 2, 13);
  const cold = await workspace();
  assert.deepEqual(cold.statements.find(row => row.id === original.id), sent);
  const next = cold.statements.find(row => row.id === retry.response.statementId);
  assert.equal(next.period, "2026-07-13 至 2026-07-31");
  assert.equal(next.receivable, 20);
}

export async function checkConcurrentDeliveryBilling(context) {
  await checkRace(context, { customer: "RACE-BILLS", cycle: "每单结清", secondDay: 11, separate: true });
  await checkRace(context, { customer: "RACE-SPLIT", cycle: "每单结清", sameOrder: true, secondDay: 12, separate: false });
  await checkRace(context, { customer: "RACE-WEEK", cycle: "周结", secondDay: 17, separate: false });
  await checkRace(context, { customer: "RACE-NEXT", cycle: "周结", secondDay: 18, separate: true });
  await checkCycleChange(context);
  console.log("PASS PostgreSQL two-writer delivery billing: separate orders, same order, weekly boundary, cycle edit, retry, replay and totals.");
}
