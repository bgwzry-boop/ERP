import assert from "node:assert/strict";
import pg from "pg";
import { startLivePostgres, stopLivePostgres } from "./postgres-live/runtime.mjs";
import { createPostgresPoolClient } from "../server/postgresPoolClient.mjs";
import { createPostgresRawMaterialInboundRepository } from "../server/rawMaterialInboundRepository.mjs";
import { createRawMaterialInboundOrchestrator } from "../server/services/rawMaterialInboundOrchestrator.mjs";
import { buildRawMaterialInboundDraftFromOcr } from "../server/services/rawMaterialOcrParserService.mjs";
import { resolveRawMaterialUntaskedIssueAllowed } from "../server/services/rawMaterialUntaskedIssuePolicy.mjs";
import { buildRawMaterialPickList, checkRollAgainstPickTask } from "../src/domain/rawMaterialTaskPicking.js";
import { getRawMaterialScanOutboundBlocker, resolveRawMaterialRollScan } from "../src/domain/rawMaterialScanOutbound.js";

const runtime = await startLivePostgres();
let pool;
try {
  pool = new pg.Pool({ connectionString: runtime.resolveLiveDatabaseUrl(), statement_timeout: 15000 });
  const query = async (sql, values = []) => (await pool.query(sql, values)).rows;
  const postgres = createPostgresPoolClient({ pool });
  const validCases = [["BOUND", "PRINT-02", "SCH-BOUND"], ["POOL", "", "SCH-POOL"], ["STALE", "PRINT-02", "SCH-STALE"]];
  const cases = [...validCases, ["DRAFT", "PRINT-02", ""], ["MISSING", "PRINT-02", "SCH-MISSING"]];
  const workspace = { rawMaterialInbounds: [], orderLines: [], productionTasks: [], rawMaterialUntaskedIssueAllowed: false };
  await query(`INSERT INTO machines (id,biz_no,name,machine_type,workshop,status,enabled)
    VALUES ('PRINT-02','PRINT-02','2号丝印机','screen_printing','丝印车间','active',true) ON CONFLICT DO NOTHING`);
  for (const [id, machineId, publishedScheduleId] of cases) {
    const line = { id: `OL-PICK-${id}`, lineStatus: "丝印已排产", size: "30*37*10", bagColor: "红色", qty: 1000 };
    const task = { id: `PT-PICK-${id}`, orderLineId: line.id, machineId, publishedScheduleId, taskType: "丝印", taskStatus: "丝印已排产", plannedQty: 1000 };
    const inbound = { id: `RMI-PICK-${id}`, revision: 1, supplierName: "隔离供应商", materialType: "无纺布", factoryColor: "红色",
      status: "已贴标/可用库存", rollCount: 1, totalWeightKg: 40, unit: "kg", widthCm: 90,
      rolls: [{ id: `ROLL-PICK-${id}`, factoryColor: "红色", materialType: "无纺布", weightKg: 40,
        ocrLineId: "L2", widthCm: id === "MISSING" ? 0 : 90, inventoryStatus: "可用", labelStatus: "已贴标/可用库存" }] };
    await query(`INSERT INTO order_lines (id,biz_no,order_id,customer_id,product_name,order_type,size,bag_color,handle_type,style,original_qty,fulfillment_method,line_status)
      VALUES ($1,$1,'ORD-0629-001','C001','印刷袋','定制印刷',$2,$3,'普通提','空白袋',1000,'自提',$4)`, [line.id,line.size,line.bagColor,line.lineStatus]);
    await query(`INSERT INTO production_tasks(id,biz_no,order_line_id,task_type,machine_id,planned_qty,task_status,published_schedule_id)
      VALUES($1,$1,$2,'丝印',NULLIF($3,''),1000,$4,NULLIF($5,''))`, [task.id,line.id,machineId,task.taskStatus,publishedScheduleId]);
    await query(`INSERT INTO raw_material_inbounds(id,delivery_note_no,supplier_name,status,payload_json,revision)
      VALUES ($1,$1,$2,$3,$4::jsonb,1)`, [inbound.id,inbound.supplierName,inbound.status,JSON.stringify(inbound)]);
    workspace.orderLines.push(line);
    workspace.productionTasks.push(task);
    workspace.rawMaterialInbounds.push(inbound);
  }
  const tasks = buildRawMaterialPickList({ workshop: "丝印车间", queueItems: workspace.productionTasks.map(task => ({
    ...task, productionTaskId: task.id, machineId: task.machineId || "PRINT-01", assignedMachineId: task.machineId,
  })) });
  assert.deepEqual(tasks.map(task => [task.productionTaskId,task.target]), [
    ["PT-PICK-BOUND","2号丝印机"], ["PT-PICK-POOL","丝印车间"], ["PT-PICK-STALE","2号丝印机"], ["PT-PICK-MISSING","2号丝印机"],
  ]);
  const issue = (id, machineId, key, client = postgres) => {
    const repository = createPostgresRawMaterialInboundRepository({ postgresClient: client });
    return createRawMaterialInboundOrchestrator(repository).recordInboundAction({
      workspace, inboundId: `RMI-PICK-${id}`, actionSlug: "issue_to_machine", operatorId: "U-OFFICE-A",
      body: { expectedRevision: 1, rollId: `ROLL-PICK-${id}`, productionTaskId: `PT-PICK-${id}`,
        machineId, idempotencyKey: key, issuePurpose: "印刷（先印后制袋）" },
    });
  };
  const load = async id => (await query("SELECT revision,payload_json FROM raw_material_inbounds WHERE id=$1", [`RMI-PICK-${id}`]))[0];
  const wrongMachine = await issue("BOUND", "丝印车间", "raw-pick-wrong-machine");
  assert.equal(wrongMachine.code, "RAW_MATERIAL_PRODUCTION_TASK_MACHINE_MISMATCH");
  const unpublished = await issue("DRAFT", "2号丝印机", "raw-pick-unpublished");
  assert.equal(unpublished.code, "ERP_RAW_MATERIAL_PRODUCTION_CONFLICT");
  assert.equal((await load("DRAFT")).revision,1);

  // A second OCR line with no measured width cannot inherit the first line’s 90cm.
  const unmeasured = await load("MISSING");
  const rejected = await issue("MISSING", "2号丝印机", "raw-pick-unknown-width");
  assert.equal(rejected.code, "RAW_MATERIAL_PRODUCTION_TASK_WIDTH_REQUIRED");
  assert.deepEqual(await load("MISSING"), unmeasured, "缺幅宽不得转机边或产生领料流水");
  const originalStock = await load("STALE");
  // Hold the office's cancellation uncommitted until the real issue transaction
  // reaches its line lock. It has already made the decision from the active snapshot.
  const office = await pool.connect();
  let pending, result;
  try {
    await office.query("BEGIN");
    await office.query("UPDATE order_lines SET line_status='已作废',revision=revision+1 WHERE id='OL-PICK-STALE'");
    await office.query("UPDATE production_tasks SET task_status='已作废',revision=revision+1 WHERE id='PT-PICK-STALE'");
    pending = issue("STALE", "2号丝印机", "raw-pick-stale");
    await waitForOrderLineLock(query);
    await office.query("COMMIT");
  } finally {
    await office.query("ROLLBACK");
    office.release();
    if (pending) result = await pending;
  }
  assert.equal(result.statusCode,409,JSON.stringify(result));
  assert.deepEqual(await load("STALE"),originalStock,"作废后未发生领料，库存修订和原始记录完整");
  assert.equal((await query("SELECT COUNT(*)::int AS count FROM operation_logs WHERE target_id='RMI-PICK-STALE'"))[0].count,0);
  assert.equal((await query("SELECT COUNT(*)::int AS count FROM operation_idempotency_keys WHERE idempotency_key='raw-pick-stale'"))[0].count,0);

  for (const id of ["BOUND","POOL"]) {
    const task = tasks.find(item => item.productionTaskId === `PT-PICK-${id}`);
    const result = await issue(id, task.target, `raw-pick-${id}`);
    assert.equal(result.error,undefined,JSON.stringify(result));
    const saved = (await load(id)).payload_json;
    assert.equal(saved.rolls[0].inventoryStatus,"机边领用");
    assert.equal(saved.rolls[0].machineId,task.target);
    assert.equal(saved.rawMaterialIssueRecords[0].productionTaskOrderLineId,task.orderLineId);
    assert.equal(saved.rawMaterialIssueRecords[0].issuedWeightKg,40);
    const replay = await issue(id, task.target, `raw-pick-${id}`);
    assert.equal(replay.operationLogId,result.operationLogId);
    assert.equal((await load(id)).revision,2);
  }
  const repo = createPostgresRawMaterialInboundRepository({ postgresClient: postgres });
  const taskIds = ["PT-PICK-BOUND"];
  assert.deepEqual([...await repo.readTaskPickTotals({ taskIds })], [["PT-PICK-BOUND", { rollCount: 1, weightKg: 40 }]]);
  await query(`UPDATE raw_material_inbounds SET payload_json = jsonb_set(
    jsonb_set(payload_json, '{rolls,0,inventoryStatus}', '"已消耗"'),
    '{rawMaterialIssueRecords,0,reassignedWeightKg}', '30.125')
    WHERE id = 'RMI-PICK-BOUND'`);
  assert.deepEqual([...await repo.readTaskPickTotals({ taskIds })], [["PT-PICK-BOUND", { rollCount: 1, weightKg: 9.875 }]],
    "已消耗的卷保留原任务实际用量，转给其他任务的重量不重复计入");
  await checkReceiptToTaskIssue(postgres, query);
  console.log("PASS task raw material issue against isolated PostgreSQL: assigned screen machine, published common screen pool, unpublished denial, cancelled task transaction rollback and exact replay.");
} finally {
  await pool?.end();
  await stopLivePostgres(runtime);
}

// Full production policy after scheduling is enabled. Synthetic OCR cells and
// label events exercise persisted business states, not physical printer acceptance.
async function checkReceiptToTaskIssue(postgres, query) {
  const line = { id: "OL-PICK-FLOW", size: "30*37*10", bagColor: "红色", qty: 1000, lineStatus: "丝印已排产" };
  const task = { id: "PT-PICK-FLOW", orderLineId: line.id, machineId: "PRINT-02", taskType: "丝印",
    taskStatus: line.lineStatus, plannedQty: line.qty, publishedScheduleId: "SCH-PICK-FLOW" };
  await query(`INSERT INTO order_lines (id,biz_no,order_id,customer_id,product_name,order_type,size,bag_color,handle_type,style,original_qty,fulfillment_method,line_status)
    VALUES ($1,$1,'ORD-0629-003','C004','印刷袋','定制印刷',$2,$3,'普通提','空白袋',$4,'自提',$5)`,
    [line.id, line.size, line.bagColor, line.qty, line.lineStatus]);
  await query(`INSERT INTO production_tasks(id,biz_no,order_line_id,task_type,machine_id,planned_qty,task_status,published_schedule_id)
    VALUES($1,$1,$2,$3,$4,$5,$6,$7)`,
    [task.id, line.id, task.taskType, task.machineId, task.plannedQty, task.taskStatus, task.publishedScheduleId]);
  await query(`INSERT INTO production_schedule_records(id,biz_no,production_task_id,order_line_id,published_schedule_id,machine_id,queue_seq)
    VALUES($1,$1,$2,$3,$1,$4,1)`, [task.publishedScheduleId, task.id, line.id, task.machineId]);
  const workspace = { rawMaterialInbounds: [], orderLines: [line], productionTasks: [task],
    rawMaterialUntaskedIssueAllowed: resolveRawMaterialUntaskedIssueAllowed({ env: {}, runtimeConfig: { production: true } }) };
  const repository = createPostgresRawMaterialInboundRepository({ postgresClient: postgres });
  const commands = createRawMaterialInboundOrchestrator(repository);
  const inboundId = "RMI-PICK-FLOW";
  const load = async () => (await query("SELECT revision,payload_json FROM raw_material_inbounds WHERE id=$1", [inboundId]))[0];
  const act = (actionSlug, body, idempotencyKey, operatorId = "U-OFFICE-A") => commands.recordInboundAction({
    workspace, inboundId, actionSlug, operatorId, body: { ...body, idempotencyKey },
  });
  const rows = [["隔离原料厂"], ["品名", "颜色", "规格", "数量", "重量", "单价", "金额"],
    ["无纺布", "红色", "78*090*1500", "1", "40", "11.8", "472"]];
  const cells = rows.flatMap((row, y) => row.map((text, x) => ({
    text, rowTl: y, rowBr: y, colTl: x, colBr: x, confidence: 96,
  })));
  const inbound = buildRawMaterialInboundDraftFromOcr({
    inboundId, supplierNameHint: rows[0][0], knownSupplierNames: [rows[0][0]],
    documentDirectionHint: "supplier_delivery", ocr: { tables: [{ cells }] },
  });
  await repository.createRawMaterialInboundDraft({ workspace, inbound, operatorId: "U-OFFICE-A", idempotencyKey: "raw-flow-create" });
  const { payload_json: draft } = await load();
  assert.equal(draft.status, "已识别待复核");
  assert.equal(draft.ocrLines.length, 1);
  const reviewed = await act("review", {
    expectedRevision: 1, reviewFields: Object.fromEntries(draft.ocrReviewFields.map(field => [field.key, field.value])),
    lineReviews: [{ lineId: draft.ocrLines[0].lineId, values: { factoryColor: "红色" } }],
  }, "raw-flow-review");
  assert.equal(reviewed.error, undefined, reviewed.message);
  const { payload_json: checked } = await load();
  assert.equal(checked.status, "已复核待打印标签");
  assert.equal(checked.rolls.length, 1);
  const [roll] = checked.rolls;
  assert.equal(roll.id, "RM-PICK-FLOW-01");
  assert.deepEqual([roll.widthCm, roll.weightKg, roll.inventoryStatus, roll.labelStatus], [90, 40, "不可用", "待打印标签"]);

  const printed = await act("print_labels", { expectedRevision: 2 }, "raw-flow-print");
  assert.equal(printed.error, undefined, printed.message);
  const waiting = await load();
  const [label] = waiting.payload_json.rolls;
  assert.deepEqual([label.id, label.labelVersion, label.labelStatus, label.inventoryStatus], [roll.id, 1, "已打印待贴标", "不可用"]);
  const scan = row => resolveRawMaterialRollScan([row.payload_json], `*${label.id}*`).match;
  assert.ok(getRawMaterialScanOutboundBlocker(scan(waiting)));
  const queueItems = [{ ...task, productionTaskId: task.id, size: line.size, bagColor: line.bagColor }];
  const [pick] = buildRawMaterialPickList({ queueItems, workshop: "丝印车间" });
  assert.deepEqual([pick.productionTaskId, pick.orderLineId, pick.target], [task.id, line.id, "2号丝印机"]);
  const issue = (expectedRevision, rollId, productionTaskId, key) => act("issue_to_machine", {
    expectedRevision, rollId, productionTaskId, machineId: pick.target, issuePurpose: "印刷（先印后制袋）",
  }, key, "U-WORKSHOP-A");
  const premature = await issue(3, label.id, pick.productionTaskId, "raw-flow-premature");
  assert.equal(premature.code, "RAW_MATERIAL_ISSUE_REQUIRES_AVAILABLE_ROLL");
  assert.deepEqual(await load(), waiting);

  const attached = await act("attach_confirm", { expectedRevision: 3, rollId: label.id,
    expectedLabelVersion: label.labelVersion, matchResult: "matched" }, "raw-flow-attach", "U-WAREHOUSE-A");
  assert.equal(attached.error, undefined, attached.message);
  const ready = await load();
  const match = scan(ready);
  assert.equal(getRawMaterialScanOutboundBlocker(match), "");
  assert.deepEqual([ready.revision, match.roll.id, match.roll.inventoryStatus, match.roll.labelVerification.result],
    [4, roll.id, "可用", "匹配"]);
  assert.deepEqual(checkRollAgainstPickTask(pick, match.roll, match.inbound), { ok: true, problems: [] });
  const empty = await issue(4, match.roll.id, "", "raw-flow-empty");
  assert.deepEqual([empty.statusCode, empty.code], [409, "RAW_MATERIAL_ISSUE_TASK_REQUIRED"]);
  assert.deepEqual(await load(), ready, "未选任务不得消耗本卷或修改版本");

  const submit = () => issue(4, match.roll.id, pick.productionTaskId, "raw-flow-issued");
  const issued = await submit();
  assert.equal(issued.error, undefined, issued.message);
  assert.ok(issued.operationLogId);
  const saved = await load();
  const { rawMaterialIssueRecords: records, rolls } = saved.payload_json;
  assert.deepEqual([saved.revision, rolls.length, rolls[0].id, rolls[0].inventoryStatus, records.length], [5, 1, roll.id, "机边领用", 1]);
  const [record] = records;
  assert.ok(record.issueRecordId);
  assert.equal(record.issueRecordId, rolls[0].issueRecordId);
  assert.deepEqual([record.rollId, record.sourceWeightKg, record.issuedWeightKg, record.remainingWeightKg], [roll.id, 40, 40, 0]);
  assert.deepEqual([record.productionTaskId, record.productionTaskOrderLineId, record.productionTaskMatchStatus,
    record.machineId, record.issuedByUserId], [task.id, line.id, "已匹配", pick.target, "U-WORKSHOP-A"]);
  assert.deepEqual(buildRawMaterialPickList({ queueItems, inbounds: [saved.payload_json], workshop: "丝印车间" }), []);
  const replay = await submit();
  assert.equal(replay.operationLogId, issued.operationLogId);
  const repeated = await issue(5, match.roll.id, pick.productionTaskId, "raw-flow-rescan");
  assert.equal(repeated.code, "RAW_MATERIAL_ISSUE_REQUIRES_AVAILABLE_ROLL");
  assert.deepEqual(await load(), saved, "重试和再次扫码均不得重复扣减");
  assert.deepEqual(await query("SELECT id FROM operation_logs WHERE target_id=$1 AND action='issue_to_machine'", [inboundId]),
    [{ id: issued.operationLogId }]);
  console.log("PASS isolated PostgreSQL same-roll flow: synthetic receipt, review, label state, attachment, empty-task denial, task scan, exact retry and duplicate scan.");
}

async function waitForOrderLineLock(query) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [{ count }] = await query(`SELECT count(*)::int FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock'
        AND query LIKE '%SELECT id FROM order_lines WHERE id=ANY%'`);
    if (count > 0) return;
    await new Promise(resolve => setTimeout(resolve,50));
  }
  assert.fail("原料事务没有等待被占用的订单行锁");
}
