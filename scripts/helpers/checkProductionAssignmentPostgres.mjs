import assert from "node:assert/strict";
import { createApiSharedServiceRegistry } from "../../server/apiSharedServiceRegistry.mjs";
import { createPostgresProductionPackingReadRepository } from "../../server/productionPackingReadRepository.mjs";
import { authorizeProductionWriteScope, projectWorkerTask } from "../../server/services/businessReadAccessService.mjs";
import { resolvePublishedRow } from "../../server/orderDraftPublishedPricing.mjs";
import { publishOfficeProductionSchedule } from "../../src/services/officeProductionPackingApiClient.js";
import { mapProductionTaskListItemToLine } from "../../src/state/officeProductionPackingState.js";
import { productionQuantityDraft } from "../../src/services/productionReportConfirmationClient.js";
import { formatProductionDailyProgressLabel, productionAssignmentHint } from "../../src/features/production/productionPackingPresentation.js";

// The caller owns a disposable PostgreSQL instance. Each command reloads the DB,
// including production progress, rather than relying on a mutated local workspace.
export async function checkProductionAssignmentPostgres({ pool, client, prepare }) {
  const { productionSchedulingCommandService: scheduling, productionReportingCommandService: reporting } = createApiSharedServiceRegistry();
  const read = createPostgresProductionPackingReadRepository({ postgresClient: client });
  const productionTaskId = "PT-INCOMING";
  const orderLineId = "OL-INCOMING";
  const sql = async text => (await pool.query(text)).rows;
  const line = { orderType: "external_print", qty: 0, qtyBasis: "incoming_rolls", incomingRollCount: 10, printColor: "红/蓝", printSide: "单面" };
  const quote = resolvePublishedRow({ priceTable: { id: "PT-1", versionNo: 1 }, priceItems: [] }, line);
  await sql(`INSERT INTO order_lines (id,biz_no,order_id,customer_id,product_name,order_type,size,print_flag,print_color,print_side,original_qty,qty_basis,incoming_roll_count,fulfillment_method,line_status,created_by)
    VALUES ('OL-INCOMING','OL-INCOMING','ORD-0629-001','C001','来料印刷','external_print','30*37',true,'红/蓝','单面',0,'incoming_rolls',10,'送货','待排产','U-OFFICE-A'),
           ('OL-NOPLAN','OL-NOPLAN','ORD-0629-001','C001','普通袋','stock','30*37',false,'','',300,'pieces',null,'送货','待排产','U-OFFICE-A');
    INSERT INTO production_tasks (id,biz_no,order_line_id,task_type,planned_qty,task_status)
    VALUES ('PT-INCOMING','PT-INCOMING','OL-INCOMING','丝印',0,'待排产'), ('PT-NOPLAN','PT-NOPLAN','OL-NOPLAN','制袋',300,'待排产');`);
  await pool.query(`INSERT INTO price_snapshots (id,order_line_id,snapshot_type,chargeable_qty,final_amount,source_evidence_json,created_by)
    VALUES ('PS-INCOMING','OL-INCOMING','order_confirm',0,0,$1,'U-OFFICE-A')`, [quote.sourceEvidence]);
  const detail = () => read.getProductionTaskDetail({ productionTaskId });
  const office = { operatorId: "U-OFFICE-A", productionTaskId: "PT-NOPLAN", workspace: await prepare() };
  for (const extra of [{}, { machineId: "BAG-03", publishedScheduleId: "CLIENT-ONLY" }]) {
    const body = { ...extra, dailyQualifiedQty: 100, qualifiedQty: 100, idempotencyKey: "noplan-" + Boolean(extra.machineId) };
    for (const action of ["recordDailyProgress", "completeProductionReport"]) {
      assert.equal((await reporting[action]({ ...office, body })).code, "PRODUCTION_MACHINE_ASSIGNMENT_REQUIRED");
    }
  }
  assert.deepEqual(await sql(`SELECT task_status, machine_id, published_schedule_id,
    (SELECT count(*)::int FROM workshop_reports WHERE production_task_id = 'PT-NOPLAN') reports
    FROM production_tasks WHERE id = 'PT-NOPLAN'`), [{ task_status: "待排产", machine_id: null, published_schedule_id: null, reports: 0 }]);
  const permissions = ["production.schedule.publish", "production.schedule.direct", "business_decision.act_directly"];
  const decisionContext = {
    users: [{ id: "U-MANAGER-A", employeeId: "EMP-LIVE-MANAGER-001" }],
    businessDecisionAuthorizations: await sql("SELECT * FROM business_decision_authorizations WHERE decision_scope='production_schedule'"),
  };
  const publish = async (body, actionPermissions = permissions, taskId = productionTaskId) =>
    scheduling.publishSchedule({ workspace: { ...await prepare(), ...decisionContext }, productionTaskId: taskId, operatorId: "U-MANAGER-A", actionPermissions, body });
  const schedule = { productionTaskId, orderLineId, plannedQty: 0, machineId: "PRINT-FIRST", processType: "丝印", expectedRevision: 1,
    directDecisionContent: { summary: "核对客户来料 10 卷，排丝印机" }, idempotencyKey: "incoming-schedule-test" };
  assert.equal((await publish({ ...schedule, plannedQty: 5000 })).statusCode, 422, "no estimate for incoming rolls");
  assert.equal((await publish({ ...schedule, machineId: "BAG-03" })).code, "PRODUCTION_MACHINE_PROCESS_MISMATCH");
  const ordinary = { ...schedule, orderLineId: "OL-NOPLAN", productionTaskId: "PT-NOPLAN", machineId: "BAG-03", processType: "制袋" };
  assert.equal((await publish(ordinary, permissions, "PT-NOPLAN")).statusCode, 422);
  assert.equal((await publish(schedule, ["production.schedule.publish"])).statusCode, 403, "a direct decision needs decision authority");
  const before = await detail();
  assert.ok(productionAssignmentHint(mapProductionTaskListItemToLine(before)));
  let sent;
  const result = await publishOfficeProductionSchedule({ ...schedule, orderLine: before.orderLine }, { serverRequired: true, fetchImpl: async (_, init) => {
    sent = JSON.parse(init.body);
    const saved = await publish(sent);
    return { status: saved.statusCode ?? 200, ok: !!saved.response, json: async () => saved.response ?? saved };
  } });
  assert.equal(sent?.plannedQty, 0, JSON.stringify(result));
  assert.ok(result.publishedScheduleId, JSON.stringify(result));
  const worker = { productionTaskId, operatorId: "U-WORKSHOP-A" };
  const checkScope = async defaultMachineId => authorizeProductionWriteScope({
    url: { pathname: "/api/production-tasks/PT-INCOMING/daily-progress" },
    workspace: { productionPackingReadRepository: read }, permissionContext: { user: { userId: worker.operatorId, defaultMachineId }, actionPermissions: ["production.report.complete"] },
    sendJson: (_, status) => assert.equal(status, 403),
  });
  assert.equal(await checkScope("BAG-03"), false);
  assert.equal(await checkScope("PRINT-FIRST"), true);
  const mobileLine = async () => mapProductionTaskListItemToLine(projectWorkerTask(await detail()));
  assert.equal(productionAssignmentHint(await mobileLine()), "");
  assert.equal(productionQuantityDraft(await mobileLine()).finalValid, false);
  const stale = await prepare();
  const daily = async (qty, key, workspace) => reporting.recordDailyProgress({ ...worker, workspace: workspace ?? await prepare(),
    body: { dailyQualifiedQty: qty, idempotencyKey: key } });
  // A concurrent withdrawal must still win even if an older writer missed the revision bump.
  await sql("UPDATE production_tasks SET published_schedule_id = NULL WHERE id='PT-INCOMING'");
  await assert.rejects(daily(50, "incoming-withdrawn", stale), { statusCode: 409, code: "BUSINESS_WRITE_CONFLICT" });
  await pool.query("UPDATE production_tasks SET published_schedule_id = $1 WHERE id='PT-INCOMING'", [result.publishedScheduleId]);
  const [deskA, deskB] = await Promise.all([prepare(), prepare()]);
  const parallel = await Promise.allSettled([daily(2000, "incoming-day-one-A", deskA), daily(2000, "incoming-day-one-B", deskB)]);
  const written = parallel.findIndex(outcome => outcome.status === "fulfilled");
  assert.notEqual(written, -1);
  assert.equal(parallel[1 - written].reason?.code, "BUSINESS_WRITE_CONFLICT");
  const first = parallel[written].value;
  assert.equal(first.response?.taskStatus, "跨日继续", JSON.stringify(first));
  assert.equal(first.response.remainingQty, null);
  assert.equal((await daily(2000, written === 0 ? "incoming-day-one-A" : "incoming-day-one-B")).response.reportId, first.response.reportId);
  await assert.rejects(daily(100, "incoming-stale-day", stale), { statusCode: 409, code: "BUSINESS_WRITE_CONFLICT" });
  // An old carried-over task may lack a schedule ID. Its existing report must
  // belong to the same task, order line, process and machine.
  await sql("UPDATE production_tasks SET published_schedule_id = NULL, machine_id='BAG-03' WHERE id='PT-INCOMING'");
  assert.equal((await daily(1000, "incoming-other-machine")).code, "PRODUCTION_MACHINE_ASSIGNMENT_REQUIRED");
  await sql("UPDATE production_tasks SET machine_id='PRINT-FIRST' WHERE id='PT-INCOMING'");
  const second = await daily(1000, "incoming-day-two");
  assert.equal(second.response?.cumulativeQualifiedQty, 3000, JSON.stringify(second));
  await pool.query("UPDATE production_tasks SET published_schedule_id = $1 WHERE id='PT-INCOMING'", [result.publishedScheduleId]);
  const mapped = await mobileLine();
  assert.equal(mapped.dailyProgress.remainingQty, null);
  assert.match(formatProductionDailyProgressLabel(mapped), /累计印好 3000$/);
  assert.equal((await sql("SELECT id FROM packing_tasks WHERE order_line_id='OL-INCOMING'")).length, 0);
  assert.equal((await sql("SELECT id FROM price_snapshots WHERE order_line_id='OL-INCOMING'")).length, 1);
  const final = productionQuantityDraft(mapped, { additionalQualifiedQty: 1960 });
  const complete = async () => reporting.completeProductionReport({ ...worker, workspace: await prepare(),
    body: { ...final.completion, qualifiedQty: final.finalInput, machineCount: 5100, idempotencyKey: "incoming-complete" } });
  const done = await complete();
  assert.equal(done.response?.orderLineStatus, "待打包", JSON.stringify(done));
  assert.equal((await complete()).response.reportId, done.response.reportId);
  assert.deepEqual(await sql(`SELECT chargeable_qty, print_price::float8, final_amount::float8 FROM price_snapshots
    WHERE order_line_id='OL-INCOMING' AND snapshot_type='actual_print_quantity'`), [{ chargeable_qty: 4960, print_price: 0.18, final_amount: 892.8 }]);
  assert.deepEqual(await sql("SELECT planned_qty FROM packing_tasks WHERE order_line_id='OL-INCOMING'"), [{ planned_qty: 4960 }]);
  assert.deepEqual(await sql("SELECT task_type, planned_qty, task_status FROM production_tasks WHERE order_line_id='OL-INCOMING'"),
    [{ task_type: "丝印", planned_qty: 0, task_status: "已完成" }]);
  assert.equal((await sql("SELECT id FROM inventory_reservations WHERE order_line_id='OL-INCOMING'")).length, 0);
  assert.equal((await sql("SELECT id FROM workshop_reports WHERE production_task_id='PT-INCOMING'")).length, 3);
  const pack = createApiSharedServiceRegistry().packingCommandService;
  const [{ id: packingTaskId }] = await sql("SELECT id FROM packing_tasks WHERE order_line_id='OL-INCOMING'");
  const submit = async (qty, workspace) => pack.completePackingTask({
    workspace, packingTaskId, operatorId: "U-OFFICE-A",
    body: { actualPackedQty: qty, packages: [{ packedQty: qty, confirmed: true }], remark: "已逐包清点", idempotencyKey: "pack-roll-" + qty },
  });
  assert.equal((await submit(4961, await prepare())).code, "PACKING_EXCEEDS_PRINTED_QUANTITY");
  const stalePacking = await prepare();
  await pool.query("UPDATE packing_tasks SET planned_qty=4959 WHERE id=$1", [packingTaskId]);
  await assert.rejects(submit(4960, stalePacking), { statusCode: 409 });
  assert.equal((await sql("SELECT id FROM packages WHERE order_line_id='OL-INCOMING'")).length, 0);
  await pool.query("UPDATE packing_tasks SET planned_qty=4960 WHERE id=$1", [packingTaskId]);
  const packed = await submit(4960, await prepare());
  assert.ok(packed.response, JSON.stringify(packed));
  console.log("PASS PostgreSQL production assignment: unpublished blocked, wrong machine/authority rejected, stale writes blocked, 10 rolls → 4960 good prints → 892.80, replay safe.");
}
