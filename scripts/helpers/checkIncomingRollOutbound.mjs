import assert from "node:assert/strict";

export async function checkIncomingRollOutbound({ pool, workspace, service, stateCounts }) {
  await pool.query(`
    INSERT INTO original_orders(id,biz_no,customer_id) VALUES ('EXT-ROLL-O','EXT-ROLL-O','C002');
    INSERT INTO order_lines(id,biz_no,order_id,customer_id,product_name,order_type,size,original_qty,
      qty_basis,incoming_roll_count,fulfillment_method,line_status,print_flag,print_color,print_side)
      VALUES ('EXT-ROLL-L','EXT-ROLL-L','EXT-ROLL-O','C002','外加工印刷','external_print','30*37*10',0,
        'incoming_rolls',10,'送货','待出库',true,'红色','单面');
    INSERT INTO production_tasks(id,biz_no,order_line_id,task_type,planned_qty,task_status)
      VALUES ('EXT-ROLL-PT','EXT-ROLL-PT','EXT-ROLL-L','丝印',0,'已完成');
    INSERT INTO workshop_reports(id,production_task_id,order_line_id,process_type,qualified_qty,completed_at)
      VALUES ('EXT-ROLL-WR','EXT-ROLL-PT','EXT-ROLL-L','丝印',800,now());
    INSERT INTO price_snapshots(id,order_line_id,snapshot_type,version_no,print_price,chargeable_qty,final_amount,source_evidence_json)
      VALUES ('EXT-ROLL-PRICE','EXT-ROLL-L','actual_print_quantity',1,0.09,800,72,
        '{"kind":"external_print_actual_quantity","workshopReportId":"EXT-ROLL-WR"}');
    INSERT INTO packing_tasks(id,biz_no,order_line_id,planned_qty,actual_packed_qty,status)
      VALUES ('EXT-ROLL-PACK','EXT-ROLL-PACK','EXT-ROLL-L',800,800,'已完成');
    INSERT INTO fulfillment_records(id,biz_no,order_line_id,customer_id,method,expected_qty,actual_qty,status,
      revision,paper_outbound_document_id,paper_outbound_status,legacy_state_review_required)
      VALUES ('EXT-ROLL-F','EXT-ROLL-F','EXT-ROLL-L','C002','送货',0,800,'待出库',1,'EXT-ROLL-PAPER','已交库房',false);
    INSERT INTO print_records(id,biz_no,target_type,target_id,print_action,status,document_type,printed_by,printed_at)
      VALUES ('EXT-ROLL-LABEL','EXT-ROLL-LABEL','fulfillment','EXT-ROLL-F','first_print','printed','package_label','U-OFFICE-A',now()),
        ('EXT-ROLL-PRINT','EXT-ROLL-PRINT','fulfillment','EXT-ROLL-F','first_print','printed','delivery_note','U-OFFICE-A',now());
    INSERT INTO packages(id,biz_no,order_line_id,fulfillment_id,packed_qty,label_print_record_id,status)
      VALUES ('EXT-ROLL-PKG','EXT-ROLL-PKG','EXT-ROLL-L','EXT-ROLL-F',800,'EXT-ROLL-LABEL','已打印标签');
    INSERT INTO paper_outbound_documents(id,fulfillment_id,print_record_id,document_type,document_version,status,revision,instruction_qty)
      VALUES ('EXT-ROLL-PAPER','EXT-ROLL-F','EXT-ROLL-PRINT','delivery_note',1,'已交库房',1,800);
  `);
  const outbound = w => service.recordWarehouseOutboundExecution({
    workspace:w, fulfillmentId:"EXT-ROLL-F", operatorId:"U-WAREHOUSE-A",
    body:{ expectedRevision:1, paperOutboundDocumentId:"EXT-ROLL-PAPER", paperDocumentVersion:1, paperDocumentRevision:1,
      result:"实物已出库", actualQty:800, physicalExecutorEmployeeId:"EMP-R3-WAREHOUSE", feedbackChannel:"当面",
      idempotencyKey:"incoming-rolls-warehouse-800" },
  });
  const before = await stateCounts();
  const setPaper = qty => pool.query("UPDATE paper_outbound_documents SET instruction_qty=$1 WHERE id='EXT-ROLL-PAPER'",[qty]);
  for (const [instruction, code] of [[null,"WAREHOUSE_INSTRUCTION_QUANTITY_REQUIRED"], [799,"WAREHOUSE_INSTRUCTION_QUANTITY_CONFLICT"]]) {
    await setPaper(instruction);
    const oldPage = await workspace();
    await assert.rejects(outbound(oldPage), { code });
    assert.deepEqual(await stateCounts(), before);
  }
  await setPaper(800);
  await pool.query(`UPDATE order_lines SET qty_basis='pieces',original_qty=1000,incoming_roll_count=NULL WHERE id='EXT-ROLL-L';
    UPDATE fulfillment_records SET expected_qty=1000 WHERE id='EXT-ROLL-F'`);
  await assert.rejects(outbound(await workspace()), { code:"WAREHOUSE_INSTRUCTION_QUANTITY_CONFLICT" });
  assert.deepEqual(await stateCounts(), before);
  await pool.query(`UPDATE order_lines SET qty_basis='incoming_rolls',original_qty=0,incoming_roll_count=10 WHERE id='EXT-ROLL-L';
    UPDATE fulfillment_records SET expected_qty=0 WHERE id='EXT-ROLL-F'`);
  // The operator already saw a valid instruction. A subsequent paper change
  // must also be caught by the transaction without consuming the retry key.
  for (const qty of [null,799]) {
    const stale = await workspace();
    await setPaper(qty);
    await assert.rejects(outbound(stale), {code:"BUSINESS_WRITE_CONFLICT"});
    assert.deepEqual(await stateCounts(), before);
    await setPaper(800);
  }
  // Neither an old, valid screen nor a fresh read may overrule contradictory production evidence.
  for (const [sql, isPackage] of [
    ["UPDATE workshop_reports SET qualified_qty=$1 WHERE id='EXT-ROLL-WR'"],
    ["UPDATE price_snapshots SET chargeable_qty=$1 WHERE id='EXT-ROLL-PRICE'"],
    ["UPDATE packing_tasks SET actual_packed_qty=$1 WHERE id='EXT-ROLL-PACK'"],
    ["UPDATE packages SET packed_qty=$1 WHERE id='EXT-ROLL-PKG'", true],
  ]) {
    const stale = await workspace();
    assert.equal((await pool.query(sql,[799])).rowCount,1);
    await assert.rejects(outbound(stale), {code:"BUSINESS_WRITE_CONFLICT"},sql);
    if (isPackage) {
      const rejected = await outbound(await workspace());
      assert.equal(rejected.statusCode, 409);
      assert.equal(rejected.code, "WAREHOUSE_PACKAGE_QUANTITY_MISMATCH");
    } else {
      await assert.rejects(outbound(await workspace()), {code:"WAREHOUSE_INSTRUCTION_QUANTITY_CONFLICT"},sql);
    }
    assert.deepEqual(await stateCounts(),before);
    assert.equal((await pool.query(sql,[800])).rowCount,1);
  }
  const result = await outbound(await workspace());
  assert.equal(result.response?.warehouseOutboundExecution.actualQty, 800, JSON.stringify(result));
  const after = await stateCounts();
  assert.equal(after.executions, before.executions + 1);
  assert.equal(after.lines, before.lines);
  assert.equal(after.ledgers, before.ledgers);
  const persisted = (await pool.query(`SELECT f.expected_qty,f.actual_qty,f.status,
      f.physical_outbound_at IS NOT NULL AS dispatched,f.final_delivery_at IS NULL AS undelivered,
      x.expected_qty AS instructed,x.actual_qty AS counted
    FROM fulfillment_records f JOIN warehouse_outbound_executions x ON x.fulfillment_id=f.id
    WHERE f.id='EXT-ROLL-F'`)).rows;
  assert.deepEqual(persisted,[{ expected_qty:0,actual_qty:800,status:"待司机装车",dispatched:true,undelivered:true,instructed:800,counted:800 }]);
  assert.ok((await outbound(await workspace())).response.replayed);
  assert.deepEqual(await stateCounts(), after);
  console.log("PASS incoming-roll external print: 10 rolls, 800 good prints, 800 labelled, no repeat outbound.");
}
