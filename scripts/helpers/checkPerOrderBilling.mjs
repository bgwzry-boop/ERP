import assert from "node:assert/strict";

// This fixture only runs inside the isolated migrated PostgreSQL regression.
export async function checkPerOrderBilling({ pool, workspace, service }) {
  await pool.query(`
    INSERT INTO customers(id,biz_no,name,settlement_cycle)
      VALUES('CB-ORDER','CB-ORDER','按单结清测试','每单结清');
    INSERT INTO original_orders(id,biz_no,customer_id)
      SELECT id,id,'CB-ORDER' FROM (VALUES ('CB-A'),('CB-B'),('CB-C')) t(id);
    INSERT INTO order_lines(id,biz_no,order_id,customer_id,product_name,order_type,size,original_qty,fulfillment_method)
      SELECT id,id,parent,'CB-ORDER','合成测试','现货有货','30*37*10',100,'快递快运'
      FROM (VALUES ('CB-A1','CB-A'),('CB-A2','CB-A'),('CB-B1','CB-B'),('CB-C1','CB-C')) t(id,parent);
    INSERT INTO price_snapshots(id,order_line_id,snapshot_type,version_no,bag_price,chargeable_qty,final_amount,created_by)
      SELECT 'PS-' || id,id,'confirmation',1,0.4,100,40,'U-OFFICE-A' FROM order_lines WHERE customer_id='CB-ORDER';
    INSERT INTO fulfillment_records(id,biz_no,order_line_id,customer_id,method,expected_qty,actual_qty,status,
      physical_outbound_at,physical_outbound_document_id,legacy_state_review_required)
      SELECT id,id,line,'CB-ORDER','express_ltl',qty,qty,'待承运方拉走','2026-07-01T00:00:00Z','P-' || id,false
      FROM (VALUES ('CB-F1','CB-A1',60),('CB-F2','CB-A2',100),('CB-F3','CB-A1',40),
        ('CB-F4','CB-B1',100),('CB-F5','CB-C1',100)) t(id,line,qty);
  `);
  const deliver = (w, batch, day = 12) => service.updateFulfillmentStatus({
    workspace: w, fulfillmentId: `CB-F${batch}`, action: "确认已拉走", operatorId: "U-OFFICE-A",
    body: { expectedRevision: 1, confirmedFinalDelivery: true, actualHandoffAt: `2026-07-${day}T03:00:00Z`,
      idempotencyKey: `check-per-order-${batch}` },
  });
  const stale = await workspace();
  const first = await deliver(await workspace(), 1);
  assert.ok(first.response?.statementId, JSON.stringify(first));
  // Different line + day for the same order, both believed they were first.
  await assert.rejects(deliver(stale, 2, 11), { code: "BUSINESS_WRITE_CONFLICT" });
  const recovered = await workspace();
  assert.equal(recovered.fulfillments.find(row => row.id === "CB-F2").finalDeliveryAt, "");
  assert.equal((await deliver(recovered, 2, 11)).response.statementId, first.response.statementId);
  assert.equal((await deliver(await workspace(), 3, 13)).response.statementId, first.response.statementId);
  assert.equal((await deliver(await workspace(), 3, 13)).response.replayed, true);
  // A different order may still use its original snapshot without sharing the first bill.
  const second = await deliver(stale, 4);
  assert.notEqual(second.response.statementId, first.response.statementId);
  await pool.query("UPDATE statements SET last_sent_at=now(),revision=revision+1 WHERE id=$1", [first.response.statementId]);
  await pool.query("UPDATE statements SET received_amount=receivable_amount,variance_amount=0,status='收款待确认',revision=revision+1 WHERE id=$1", [second.response.statementId]);
  const beforeCycleChange = await workspace();
  await pool.query("UPDATE customers SET settlement_cycle='月结' WHERE id='CB-ORDER'");
  await assert.rejects(deliver(beforeCycleChange, 5), { code: "BUSINESS_WRITE_CONFLICT" });
  await pool.query("UPDATE customers SET settlement_cycle='每单结清' WHERE id='CB-ORDER'");
  const third = await deliver(await workspace(), 5);
  const cold = await workspace();
  const bills = cold.statements.filter(row => row.customerId === "CB-ORDER");
  assert.equal(bills.length, 3);
  const a = bills.find(row => row.id === first.response.statementId);
  assert.deepEqual([a.period, a.receivable, a.variance], ["2026-07-11 至 2026-07-13", 80, 80]);
  assert.deepEqual(a.lineIds.slice().sort(), ["CB-A1", "CB-A1", "CB-A2"]);
  assert.equal(bills.find(row => row.id === second.response.statementId).received, 40);
  assert.deepEqual(bills.find(row => row.id === third.response.statementId).lineIds, ["CB-C1"]);
  console.log("PASS PostgreSQL per-order billing, independent same-day orders, split batches, closed neighbors, stale writes and replay.");
}
