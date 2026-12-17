import assert from "node:assert/strict";
import { getPackageGroupContext, replacePackageGroup } from "../../server/services/packageGroupService.mjs";
import { createPostgresProductionPackingTransactionRepository } from "../../server/productionPackingTransactionRepository.mjs";

export async function checkShipmentStockAndQuantityPostgres({ pool, client, services, prepare, prepareStock, print, confirm }) {
  const operatorId = "U-OFFICE-A";
  const warehouseCheck = { warehouseStockConfirmation: { confirmedBy: "测试出库工" } };
  await pool.query(`
    INSERT INTO inventory_items(id,inventory_key,size,standard_color_id,handle_type,style,zone,inventory_state,
      on_hand_qty,reserved_qty,waiting_pickup_locked_qty,pending_handling_qty,trust_level)
    VALUES ('INV-QA','INV-QA','41*32*10','SC-RED','普通提','空白袋','QA区','仓库已清点',1000,200,300,500,'已清点');`);
  for (const suffix of ["HOLD", "OLD", "WAIT", "OK", "PROD"]) {
    const line = "L-QA-" + suffix;
    const status = suffix === "PROD" ? "待打包" : "待出库";
    await pool.query(`INSERT INTO order_lines(id,biz_no,order_id,customer_id,product_name,order_type,size,bag_color,
      handle_type,style,original_qty,fulfillment_method,line_status,created_by)
      VALUES ($1,$1,'ORD-0629-001','C001','空白袋','现货通货','41*32*10','红色','普通提','空白袋',300,'自提',$2,'U-OFFICE-A')`, [line, status]);
    await pool.query(`INSERT INTO fulfillment_records(id,biz_no,order_line_id,customer_id,customer_snapshot,method,expected_qty,actual_qty,status,created_by)
      VALUES ($1,$1,$2,'C001','{"name":"测试客户"}','自提',300,NULL,$3,'U-OFFICE-A')`, ["F-QA-" + suffix, line, status]);
    await pool.query(`INSERT INTO price_snapshots(id,order_line_id,snapshot_type,version_no,bag_price,chargeable_qty,final_amount,created_by)
      VALUES ($1,$2,'confirmation',1,0.43,300,129,'U-OFFICE-A')`, ["PRICE-" + line, line]);
  }
  await pool.query(`INSERT INTO inventory_reservations(id,order_line_id,inventory_item_id,reserved_qty,status,created_by)
    VALUES ('RSV-QA','L-QA-HOLD','INV-QA',200,'生效','U-OFFICE-A')`);
  const stock = async () => (await pool.query(`SELECT i.on_hand_qty, i.reserved_qty, r.reserved_qty AS held, r.status
    FROM inventory_items i JOIN inventory_reservations r ON r.inventory_item_id=i.id WHERE r.id='RSV-QA'`)).rows[0];
  const original = { on_hand_qty: 1000, reserved_qty: 200, held: 200, status: "生效" };
  await prepareStock("F-QA-OLD", "qa-old-prep");
  assert.equal((await print("F-QA-OLD", "qa-old-print")).code, "FULFILLMENT_NOTE_STOCK_SHORT");
  const checked = await print("F-QA-OLD", "qa-old-checked", warehouseCheck);
  assert.equal((await confirm(checked.printJob.printJobId, "qa-old-confirm")).printJob.jobStatus, "printed");
  assert.deepEqual(await stock(), original);
  assert.match((await pool.query("SELECT stock_deduction_note FROM fulfillment_records WHERE id='F-QA-OLD'")).rows[0].stock_deduction_note,
    /测试出库工.*没扣库存/);

  // 生成纸单后库存刚有变化。办公室可以如实确认印出了纸单，但未经实物核实不能免除出库再校验。
  await pool.query("UPDATE inventory_items SET pending_handling_qty=200 WHERE id='INV-QA'");
  await prepareStock("F-QA-WAIT", "qa-wait-prep");
  const waiting = await print("F-QA-WAIT", "qa-wait-print");
  await pool.query("UPDATE inventory_items SET pending_handling_qty=201 WHERE id='INV-QA'");
  assert.equal((await confirm(waiting.printJob.printJobId, "qa-wait-confirm")).printJob.jobStatus, "printed");
  const pending = (await pool.query("SELECT stock_deducted_at,stock_deduction_note FROM fulfillment_records WHERE id='F-QA-WAIT'")).rows[0];
  assert.equal(pending.stock_deducted_at, null);
  assert.match(pending.stock_deduction_note, /没扣库存/);
  const execute = async (method, extra) => {
    const workspace = await prepare();
    const paper = (await pool.query("SELECT id,document_version,revision FROM paper_outbound_documents WHERE fulfillment_id='F-QA-WAIT'")).rows[0];
    return services.fulfillmentActionCommandService[method]({ workspace, fulfillmentId: "F-QA-WAIT", operatorId, body: {
      expectedRevision: workspace.fulfillments.find(row => row.id === "F-QA-WAIT").revision, paperOutboundDocumentId: paper.id,
      paperDocumentVersion: paper.document_version, paperDocumentRevision: paper.revision, ...extra,
    } });
  };
  assert.ok((await execute("handoffPaperOutboundDocument", { idempotencyKey: "qa-wait-handoff" })).response);
  const denied = await execute("recordWarehouseOutboundExecution", { result: "实物已出库", actualQty: 300, allowUnreservedInventoryDeduction: true,
    physicalExecutorEmployeeId: "EMP-LIVE-MANAGER-001", feedbackChannel: "当面", idempotencyKey: "qa-wait-out" });
  assert.equal(denied.code, "LEGACY_FULFILLMENT_AVAILABLE_INVENTORY_INSUFFICIENT", JSON.stringify(denied));
  assert.deepEqual(await stock(), original);

  // 只剩 300 可用。旧快照仍有 300，但数据库中刚多了一件待处理，打印确认要在锁内重新计算。
  await pool.query("UPDATE inventory_items SET pending_handling_qty=200 WHERE id='INV-QA'");
  await prepareStock("F-QA-OK", "qa-ok-prep");
  const prepared = await prepare();
  // 旧行状态仍为已备货，现场另报了数量差异。新页面和旧页面都不能继续开单。
  await pool.query(`INSERT INTO fulfillment_exceptions(id,fulfillment_id,exception_type,expected_qty,actual_qty,reason)
    VALUES ('EX-QA','F-QA-OK','quantity_mismatch',300,299,'测试差异')`);
  assert.equal((await print("F-QA-OK", "qa-reject-open")).code, "FULFILLMENT_NOTE_NOT_READY");
  await assert.rejects(() => services.fulfillmentPrintCommandService.printFulfillment({ workspace: prepared, fulfillmentId: "F-QA-OK", operatorId,
    body: { documentType: "pickup_note", pickerName: "测试取货人", idempotencyKey: "qa-reject-open-stale" } }),
    error => error.code === "BUSINESS_WRITE_CONFLICT");
  await pool.query("UPDATE fulfillment_exceptions SET status='已解决' WHERE id='EX-QA'");
  const ok = await print("F-QA-OK", "qa-ok-print");
  const stale = await prepare();
  await pool.query("UPDATE inventory_items SET pending_handling_qty=201 WHERE id='INV-QA'");
  const printJobId = ok.printJob.printJobId;
  await assert.rejects(() => services.printJobLifecycleService.confirmBrowserPrint({ workspace: stale, operatorId, printJobId,
    body: { confirmed: true, idempotencyKey: "qa-ok-confirm" } }), error => error.statusCode === 409);
  assert.deepEqual(await stock(), original);
  assert.equal((await pool.query("SELECT 1 FROM inventory_ledger_entries WHERE inventory_item_id='INV-QA'")).rowCount, 0);
  await pool.query("UPDATE inventory_items SET pending_handling_qty=200 WHERE id='INV-QA'");
  assert.equal((await confirm(printJobId, "qa-ok-confirm")).printJob.jobStatus, "printed");
  assert.deepEqual(await stock(), { ...original, on_hand_qty: 700 });

  const fulfillmentId = "F-QA-PROD";
  await pool.query(`
    UPDATE order_lines SET exception_tags=ARRAY['库存不足'] WHERE id='L-QA-PROD';
    INSERT INTO production_tasks(id,biz_no,order_line_id,task_type,planned_qty,task_status)
      VALUES ('PT-QA','PT-QA','L-QA-PROD','制袋',300,'已完成');
    INSERT INTO workshop_reports(id,production_task_id,order_line_id,process_type,qualified_qty,completed_at,evidence_json)
      VALUES ('WR-QA','PT-QA','L-QA-PROD','制袋',300,now(),'{}');
    INSERT INTO packing_tasks(id,biz_no,order_line_id,planned_qty,actual_packed_qty,status)
      VALUES ('PK-QA','PK-QA','L-QA-PROD',300,0,'待打包');`);
  const pack = async packedQty => {
    const workspace = await prepare();
    workspace.productionPackingTransactionRepository = createPostgresProductionPackingTransactionRepository({ postgresClient: client });
    const { snapshotToken } = getPackageGroupContext(workspace, { fulfillmentId });
    return replacePackageGroup({ workspace, fulfillmentId, operatorId, body: { snapshotToken, physicalContentsConfirmed: true,
      fulfillmentIds: [fulfillmentId], reason: "测试实包核对", idempotencyKey: "qa-pack-" + packedQty,
      packages: [{ confirmed: true, items: [{ fulfillmentId, orderLineId: "L-QA-PROD", packedQty }] }] } });
  };
  await pack(180);
  assert.equal((await pool.query("SELECT status FROM fulfillment_records WHERE id=$1", [fulfillmentId])).rows[0].status, "数量差异待处理");
  assert.equal((await print(fulfillmentId, "qa-reject-short", warehouseCheck)).code, "FULFILLMENT_NOTE_NOT_READY");
  await pack(300);
  const ready = await prepare();
  await pool.query("UPDATE fulfillment_records SET expected_qty=299 WHERE id=$1", [fulfillmentId]);
  await assert.rejects(() => services.fulfillmentPrintCommandService.printFulfillment({ workspace: ready, fulfillmentId, operatorId,
    body: { documentType: "pickup_note", pickerName: "测试取货人", idempotencyKey: "qa-reject-stale", ...warehouseCheck } }),
    error => error.code === "BUSINESS_WRITE_CONFLICT");
  assert.equal((await pool.query("SELECT 1 FROM paper_outbound_documents WHERE fulfillment_id=$1", [fulfillmentId])).rowCount, 0);
  await pool.query("UPDATE fulfillment_records SET expected_qty=300 WHERE id=$1", [fulfillmentId]);
  const corrected = await print(fulfillmentId, "qa-ok-corrected", warehouseCheck);
  assert.ok(corrected.printJob, JSON.stringify(corrected));
  console.log("PASS 实物核实后不扣他单占用，可用量锁内复算，通货转产实包差异拦截和修正后重新打单");
}
