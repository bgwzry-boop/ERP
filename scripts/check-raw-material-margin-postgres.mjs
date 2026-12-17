import assert from "node:assert/strict";
import pg from "pg";
import { startLivePostgres, stopLivePostgres } from "./postgres-live/runtime.mjs";
import { createPostgresPoolClient } from "../server/postgresPoolClient.mjs";
import { createPostgresRawMaterialInboundRepository } from "../server/rawMaterialInboundRepository.mjs";
import { createRawMaterialInboundOrchestrator } from "../server/services/rawMaterialInboundOrchestrator.mjs";

const runtime = await startLivePostgres();
let pool;
try {
  pool = new pg.Pool({ connectionString: runtime.resolveLiveDatabaseUrl(), statement_timeout: 15000 });
  const query = async (sql, values = []) => (await pool.query(sql, values)).rows;
  const postgres = createPostgresPoolClient({ pool });
  const action = (inboundId, actionSlug, expectedRevision, idempotencyKey, client = postgres) => {
    const repository = createPostgresRawMaterialInboundRepository({ postgresClient: client });
    return createRawMaterialInboundOrchestrator(repository).recordInboundAction({
      workspace: { rawMaterialInbounds: [], orderLines: [{ id: "OL-MRG", amount: 99999 }], users: [] },
      inboundId, actionSlug, operatorId: "U-OFFICE-A", body: { expectedRevision, idempotencyKey },
    });
  };
  await query(`INSERT INTO order_lines (id,biz_no,order_id,customer_id,product_name,order_type,size,bag_color,handle_type,style,original_qty,fulfillment_method,line_status)
    VALUES ('OL-MRG','OL-MRG','ORD-0629-001','C001','印刷袋','定制印刷','30×37','红','普通提','空白袋',1000,'自提','制袋中')`);
  const receipt = async (id, cost) => {
    const payload = { id, revision: 1, status: "已领料/机边", supplierName: "隔离供应商", deliveryNoteNo: id,
      rawMaterialIssueRecords: [{ issueRecordId: "I-" + id, rollId: "R-" + id, productionTaskOrderLineId: "OL-MRG" }],
      rawMaterialConsumptionRecords: [{ issueRecordId: "I-" + id, consumptionRecordId: "U-" + id, rollId: "R-" + id }],
      rawMaterialCostAllocationDrafts: [{ inboundId: id, orderLineId: "OL-MRG", costAllocationDraftId: "D-" + id,
        consumptionRecordId: "U-" + id, issueRecordId: "I-" + id, rollId: "R-" + id,
        costConfirmationId: "C-" + id, lossCalibrationId: "L-" + id, calibratedCostAmount: cost }],
      rawMaterialCostAllocationConfirmations: [{ inboundId: id, costConfirmationId: "C-" + id, confirmedCostAmount: cost }],
      rawMaterialCostLossCalibrations: [{ inboundId: id, lossCalibrationId: "L-" + id, costConfirmationIds: ["C-" + id],
        consumptionRecordIds: ["U-" + id], issueRecordIds: ["I-" + id],
        confirmedCostAmount: cost, orderLineIds: ["OL-MRG"], costAllocationDraftIds: ["D-" + id] }] };
    await query(`INSERT INTO raw_material_inbounds(id,delivery_note_no,supplier_name,status,payload_json,revision)
      VALUES ($1,$1,$2,$3,$4::jsonb,1)`, [id, payload.supplierName, payload.status, JSON.stringify(payload)]);
  };
  const load = async id => (await query("SELECT revision,payload_json FROM raw_material_inbounds WHERE id=$1", [id]))[0];
  const a = "RMI-MRG-A", b = "RMI-MRG-B";
  const generate = "generate-margin-snapshot", review = "review-margin-snapshot";
  await receipt(a, 120);
  await receipt(b, 80);
  const before = await load(a);
  const missing = await action(a, generate, 1, "margin-no-income");
  assert.equal(missing.code, "RAW_MATERIAL_MARGIN_SNAPSHOT_REQUIRES_ORDER_REVENUE", JSON.stringify(missing));
  assert.deepEqual(await load(a), before);
  await query(`INSERT INTO price_snapshots(id,order_line_id,snapshot_type,version_no,bag_price,chargeable_qty,final_amount,created_by)
    VALUES ('PS-MRG','OL-MRG','quantity_adjustment',1,1,1000,1000,'U-OFFICE-A')`);
  const results = await Promise.all([a, b].map(id => action(id, generate, 1, "margin-gen-" + id)));
  assert.equal(results.filter(row => row.inbound).length, 1, JSON.stringify(results.map(row => [row.code, row.error])));
  const winner = results.find(row => row.inbound).inbound;
  const other = winner.id === a ? b : a;
  const snapshot = winner.rawMaterialOrderMarginSnapshots[0];
  assert.equal(snapshot.totalSalesAmount, 1000);
  assert.equal(snapshot.totalMaterialCostAmount, 200);
  assert.equal(snapshot.grossProfitAmount, 800);
  assert.deepEqual(snapshot.materialSources.map(row => row.inboundId).sort(), [a, b]);
  const repeat = await action(winner.id, generate, 1, "margin-gen-" + winner.id);
  assert.equal(repeat.inbound.marginSnapshotId, snapshot.marginSnapshotId);
  const racingClient = { ...postgres, async idempotentTransactionJson(request) {
    await query("UPDATE raw_material_inbounds SET revision=revision+1 WHERE id=$1", [other]);
    return postgres.idempotentTransactionJson(request);
  } };
  const stale = await action(winner.id, review, 2, "margin-race", racingClient);
  assert.equal(stale.statusCode, 409, JSON.stringify(stale));
  assert.equal((await load(winner.id)).revision, 2);
  const recheck = await action(winner.id, review, 2, "margin-review-stale");
  assert.equal(recheck.code, "RAW_MATERIAL_MARGIN_SOURCE_CONFLICT", JSON.stringify(recheck));
  const refreshed = await action(winner.id, generate, 2, "margin-refresh");
  assert.ok(refreshed.inbound, JSON.stringify(refreshed));
  assert.deepEqual(refreshed.inbound.rawMaterialOrderMarginSnapshots[0], snapshot);
  assert.deepEqual(refreshed.inbound.rawMaterialOrderMarginSnapshots[1].supersedesMarginSnapshotIds, [snapshot.marginSnapshotId]);
  const checked = await action(winner.id, review, 3, "margin-review-final");
  assert.ok(checked.inbound, JSON.stringify(checked));
  const [report] = checked.inbound.rawMaterialOrderMarginReports;
  assert.equal(report.totalSalesAmount, 1000);
  assert.equal(report.totalMaterialCostAmount, 200);
  assert.equal(report.grossProfitAmount, 800);
  assert.equal(report.materialSources.length, 2);
  assert.equal((await action(other, generate, 2, "margin-other")).code, "RAW_MATERIAL_MARGIN_SOURCE_CONFLICT");
  assert.equal((await load(other)).revision, 2);
  assert.deepEqual((await load(winner.id)).payload_json.rawMaterialOrderMarginSnapshots[0], snapshot);
  console.log("PASS PostgreSQL material margin: missing price blocked, concurrent two-receipt generation posts one income, stale review rolls back, new immutable revision and single report.");
} finally {
  await pool?.end();
  await stopLivePostgres(runtime);
}
