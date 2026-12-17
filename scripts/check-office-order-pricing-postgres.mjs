import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import pg from "pg";
import {
  loadMigrationFiles,
  validateMigrationSet,
} from "./dbMigrationUtils.mjs";
import { postgresLiveBusinessSeedSql } from "./helpers/postgresLiveBusinessSeed.mjs";
import {
  officePricingWorkspace,
  pricingService,
  permissions,
  makeQuote,
  confirmQuote,
  materialFacts,
} from "./check-office-order-pricing.mjs";
import { createPostgresOrderDraftRepository } from "../server/orderDraftRepository.mjs";
import { createPostgresOrderConfirmationTransactionRepository } from "../server/orderConfirmationTransactionRepository.mjs";
import { createPostgresCoreWorkspaceReadRepository } from "../server/coreWorkspaceReadRepository.mjs";
import { closeSharedPostgresPools,createPostgresPoolClient } from "../server/postgresPoolClient.mjs";
import {createPostgresRawMaterialInboundRepository} from "../server/rawMaterialInboundRepository.mjs";
import {createPostgresPrintJobRepository} from "../server/printJobRepository.mjs";
import {applyRawMaterialInboundAction} from "../server/services/rawMaterialInboundCommandService.mjs";
const name = `erp-office-quote-${process.pid}-${Date.now()}`;
const docker = (args) => {
  const r = spawnSync("docker", args, { encoding: "utf8" });
  if (r.status) throw Error(r.stderr || r.stdout);
  return r.stdout.trim();
};
let pool;
try {
  docker([
    "run",
    "--rm",
    "-d",
    "--name",
    name,
    "-p",
    "127.0.0.1::5432",
    "-e",
    "POSTGRES_DB=erp",
    "-e",
    "POSTGRES_USER=erp",
    "-e",
    "POSTGRES_PASSWORD=erp",
    "postgres:16-alpine",
  ]);
  for (let i = 0; i < 60; i++) {
    if (
      spawnSync("docker", [
        "exec",
        name,
        "pg_isready",
        "-h",
        "127.0.0.1",
        "-U",
        "erp",
      ]).status === 0
    )
      break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const url = `postgres://erp:erp@127.0.0.1:${docker(["port", name, "5432/tcp"]).split(":").at(-1)}/erp`;
  pool = new pg.Pool({ connectionString: url });
  const migrations = loadMigrationFiles();
  validateMigrationSet(migrations);
  for (const m of migrations) await pool.query(m.sql);
  await pool.query(postgresLiveBusinessSeedSql);
  await pool.query(
    "INSERT INTO users(id,login_name,display_name) VALUES ('U-PRICE','officequote.test','合成办公室报价');INSERT INTO customers(id,biz_no,name) VALUES ('C-PRICE','C-PRICE','合成报价客户');UPDATE price_table_items SET bag_price=.90 WHERE price_table_id='PT-TEST-PUBLISHED'",
  );
  const workspace = officePricingWorkspace({ print: true });
  workspace.orderDraftRepository = createPostgresOrderDraftRepository({
    databaseUrl: url,
  });
  workspace.orderConfirmationTransactionRepository =
    createPostgresOrderConfirmationTransactionRepository({ databaseUrl: url });
  workspace.coreWorkspaceReadRepository =
    createPostgresCoreWorkspaceReadRepository({ databaseUrl: url });
  workspace.rawMaterialInboundRepository=createPostgresRawMaterialInboundRepository({databaseUrl:url});
  workspace.printJobRepository=createPostgresPrintJobRepository({databaseUrl:url});
  async function saveDraft(lines, key) {
    const prior = workspace.orderDrafts[0];
    const id = `D-PRICE-${key}`;
    workspace.currentPricingDraftId = id;
    const saved = await workspace.orderDraftRepository.saveOrderDraft({
      workspace,
      draft: {
        ...prior,
        id,
        bizNo: id,
        draftId: id,
        status: "待审核",
        revision: 0,
        clientRevision: 0,
        recognitionContext: null,
        lines,
        createdBy: "U-PRICE",
      },
      expectedRevision: 0,
      idempotencyKey: `pg-office-quote-save-${key}`,
      operationLog: {
        id: `LOG-PG-OQ-${key}`,
        targetType: "order_draft",
        targetId: id,
        action: "save_order_draft",
        operatorId: "U-PRICE",
      },
    });
    return saved.draft;
  }

  const first = structuredClone(workspace.orderDrafts[0].lines[0]);
  await saveDraft([first], "original");
  const originalQuote = await makeQuote(workspace, {}, "pg-original");
  assert.ok(originalQuote.response, JSON.stringify(originalQuote));
  const original = await confirmQuote(
    workspace,
    originalQuote.response.quote,
    {},
    "pg-original",
  );
  assert.ok(original.response, JSON.stringify(original));
  const oldLine = original.response.orderLines[0].id;
  const oldPrice = (
    await pool.query("SELECT * FROM price_snapshots WHERE order_line_id=$1", [
      oldLine,
    ])
  ).rows[0];
  await saveDraft(
    [{ ...first, id: "D-PG-SUP", draftLineId: "D-PG-SUP" }],
    "supplement",
  );
  const supplementation = {
    orderLineIds: [oldLine],
    targetDraftLineId: "D-PG-SUP",
    confirmedSameBatch: true,
    batchReference: "PG-SYNTHETIC-BATCH",
    reason: "合成未开印补单",
  };
  const sup = await makeQuote(workspace, { supplementation }, "pg-supplement");
  assert.ok(sup.response, JSON.stringify(sup));
  assert.equal(sup.response.quote.affectedOrders[0].revisedPrintPrice, 0.06);
  const counts = async () =>
    (
      await pool.query(
        "SELECT jsonb_build_object('orders',(SELECT count(*) FROM original_orders),'lines',(SELECT count(*) FROM order_lines),'prices',(SELECT count(*) FROM price_snapshots),'changes',(SELECT count(*) FROM order_line_change_records),'draft',(SELECT sum(revision) FROM order_drafts WHERE id LIKE 'D-PRICE-%')) v",
      )
    ).rows[0].v;
  const before = await counts();
  assert.equal(
    (await confirmQuote(workspace, sup.response.quote, {}, "pg-no-ack")).code,
    "ORDER_PRINT_AFFECTED_CONFIRMATION_REQUIRED",
  );
  assert.deepEqual(await counts(), before);
  // A concurrent start invalidates the frozen quote at the actual transaction.
  const startingRepository=workspace.orderConfirmationTransactionRepository;
  workspace.orderConfirmationTransactionRepository={...startingRepository,confirmOrder:async input=>{
    await pool.query("UPDATE production_tasks SET task_status='丝印中',revision=revision+1 WHERE order_line_id=$1",[oldLine]);
    return startingRepository.confirmOrder(input);
  }};
  await assert.rejects(
    confirmQuote(
      workspace,
      sup.response.quote,
      { confirmedAffectedOrderLineIds: [oldLine] },
      "pg-stale-start",
    ),
    { statusCode: 409 },
  );
  assert.deepEqual(await counts(), before);
  workspace.orderConfirmationTransactionRepository=startingRepository;
  await pool.query(
    "UPDATE production_tasks SET task_status='待排产',revision=revision-1 WHERE order_line_id=$1",
    [oldLine],
  );
  const printingTask=(await pool.query("SELECT id FROM production_tasks WHERE order_line_id=$1 AND task_type ~ '丝印|印刷'",[oldLine])).rows[0].id;
  let rawSequence=0;
  async function issuedRaw() {
    const id=`RM-SUP-EXECUTION-${++rawSequence}`,rollId=`${id}-ROLL`,issueRecordId=`${id}-ISSUE`;
    const inbound={id,revision:1,status:'已入库',unit:'kg',rolls:[{id:rollId,weightKg:10,inventoryStatus:'机边领用',issueRecordId,machineId:'SYNTHETIC-PRINT-MACHINE',productionTaskId:printingTask}],rawMaterialIssueRecords:[{issueRecordId,rollId,machineId:'SYNTHETIC-PRINT-MACHINE',productionTaskId:printingTask,productionTaskOrderLineId:oldLine}]};
    await pool.query("INSERT INTO raw_material_inbounds(id,status,payload_json,revision) VALUES($1,'已入库',$2::jsonb,1)",[id,JSON.stringify(inbound)]);
    return {id,rollId};
  }
  function pauseCommit() {
    let release,entered,pid;const enteredPromise=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
    const client=createPostgresPoolClient({pool:{query:(...args)=>pool.query(...args),async connect(){const c=await pool.connect();pid=(await c.query('SELECT pg_backend_pid() pid')).rows[0].pid;return {query:async(...args)=>{const query=args[0];if((typeof query==='string'?query:query.text)==='COMMIT'){entered();await gate;}return c.query(...args);},release:()=>c.release()};}}});
    return {client,entered:enteredPromise,release:()=>release(),pid:()=>pid};
  }
  async function waitForRealWait(pid) {
    for(let i=0;i<250;i++){if((await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid))',[pid])).rowCount)return;await new Promise(r=>setTimeout(r,10));}
    throw Error('Expected the actual order-line advisory/row lock wait');
  }
  async function consumeRaw(raw,repository,key) {
    const body={expectedRevision:1,rollId:raw.rollId,consumedWeightKg:5};
    return repository.applyInboundAction({workspace,inboundId:raw.id,action:'confirm_consumption',body,idempotencyKey:key,idempotencyPayload:body,operatorId:'U-PRICE',decide:({workspace:current,inbounds})=>applyRawMaterialInboundAction({workspace:current,inbounds,inboundId:raw.id,action:'confirm_consumption',body,operatorId:'U-PRICE',serverNow:'2026-10-24T04:00:00Z'})});
  }
  // Actual raw writer owns the order lock and has written 5kg, but its commit is paused.
  const forwardRaw=await issuedRaw(),forwardPause=pauseCommit();
  const writing=consumeRaw(forwardRaw,createPostgresRawMaterialInboundRepository({postgresClient:forwardPause.client}),'pg-supplement-consuming-first');
  await forwardPause.entered;
  const forwardConfirm=confirmQuote(workspace,sup.response.quote,{confirmedAffectedOrderLineIds:[oldLine]},'pg-supplement-consumption-wins').then(value=>({value}),error=>({error}));
  await waitForRealWait(forwardPause.pid());forwardPause.release();
  const actualConsumption=await writing;assert.equal(actualConsumption.inbound.rawMaterialConsumptionRecords[0].consumedWeightKg,5);
  const forward=await forwardConfirm;assert.equal(forward.error?.statusCode,409,'After lock wait the SQL must see committed printing consumption');
  assert.deepEqual(await counts(),before,'No supplemental order, old-price revision or draft/audit change survives the rejection');
  assert.equal((await makeQuote(workspace,{supplementation},'pg-after-consumption-quote')).code,'ORDER_PRINT_SUPPLEMENT_NOT_ELIGIBLE');
  assert.equal((await confirmQuote(workspace,sup.response.quote,{confirmedAffectedOrderLineIds:[oldLine]},'pg-after-consumption-confirm')).code,'ORDER_PRINT_SUPPLEMENT_NOT_ELIGIBLE');
  assert.equal(Number((await pool.query("SELECT payload_json->'rawMaterialConsumptionRecords'->0->>'consumedWeightKg' qty FROM raw_material_inbounds WHERE id=$1",[forwardRaw.id])).rows[0].qty),5,'Rejected price changes preserve the original 5kg evidence');
  // Only reset this disposable fixture between independent race directions.
  await pool.query('DELETE FROM raw_material_inbounds WHERE id=$1',[forwardRaw.id]);
  const replayDraft = workspace.orderDrafts.find(
    (d) => d.id === workspace.currentPricingDraftId,
  );
  const replayBody = {
    expectedRevision: replayDraft.revision,
    lines: structuredClone(replayDraft.lines),
    pricingQuoteId: sup.response.quote.quoteId,
    confirmedAffectedOrderLineIds: [oldLine],
    idempotencyKey: "office-pricing-confirm-pg-supplement-ok",
  };
  // Reverse race: actual supplemental confirmation commits first. A consumption
  // prepared against the old line revision must roll back, never attach silently.
  const reverseRaw=await issuedRaw(),confirmationPause=pauseCommit(),normalConfirmation=workspace.orderConfirmationTransactionRepository;
  workspace.orderConfirmationTransactionRepository=createPostgresOrderConfirmationTransactionRepository({postgresClient:confirmationPause.client});
  const confirming=confirmQuote(workspace,sup.response.quote,{confirmedAffectedOrderLineIds:[oldLine]},'pg-supplement-ok');
  await confirmationPause.entered;
  const staleConsume=consumeRaw(reverseRaw,workspace.rawMaterialInboundRepository,'pg-consume-after-supplement-lock').then(value=>({value}),error=>({error}));
  await waitForRealWait(confirmationPause.pid());confirmationPause.release();
  const confirmed=await confirming;assert.ok(confirmed.response,JSON.stringify(confirmed));
  workspace.orderConfirmationTransactionRepository=normalConfirmation;
  const reverse=await staleConsume;assert.equal(reverse.error?.statusCode,409,'Stale consume must compare the new original-line revision after waiting');
  const unconsumed=(await pool.query('SELECT payload_json FROM raw_material_inbounds WHERE id=$1',[reverseRaw.id])).rows[0].payload_json;
  assert.equal(unconsumed.rawMaterialConsumptionRecords?.length??0,0);assert.equal(unconsumed.rolls[0].weightKg,10);
  // A new reviewed consumption is legitimate after the completed supplement;
  // the old exact success must remain replayable ahead of all later facts.
  const later=await consumeRaw(reverseRaw,workspace.rawMaterialInboundRepository,'pg-later-reviewed-consumption');
  assert.equal(later.inbound.rawMaterialConsumptionRecords[0].consumedWeightKg,5);
  assert.deepEqual(
    (
      await pool.query("SELECT * FROM price_snapshots WHERE id=$1", [
        oldPrice.id,
      ])
    ).rows[0],
    oldPrice,
    "Original accepted price is immutable",
  );
  const revisions = (
    await pool.query(
      "SELECT * FROM price_snapshots WHERE order_line_id=$1 ORDER BY created_at DESC,version_no DESC",
      [oldLine],
    )
  ).rows;
  assert.equal(revisions.length, 2);
  assert.equal(Number(revisions[0].print_price), 0.06);
  assert.equal(revisions[0].snapshot_type, "print_group_revision");
  assert.equal(
    Number(
      (
        await pool.query("SELECT revision FROM order_lines WHERE id=$1", [
          oldLine,
        ])
      ).rows[0].revision,
    ),
    2,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM order_line_change_records WHERE order_line_id=$1",
        [oldLine],
      )
    ).rows[0].count,
    "1",
  );
  const after = await counts();
  await pricingService.confirmOrderDraft({
    workspace,
    draftId: workspace.currentPricingDraftId,
    operatorId: "U-PRICE",
    actionPermissions: permissions,
    body: replayBody,
  });
  assert.deepEqual(await counts(), after);
  // Formal special-price calculation consumes real, confirmed synthetic material
  // rows, then rechecks their exact batch price again inside confirmation.
  const special = officePricingWorkspace({ special: true });
  await saveDraft(
    special.orderDrafts[0].lines.map((line) => ({
      ...line,
      id: "D-PG-MANUAL",
      draftLineId: "D-PG-MANUAL",
    })),
    "manual",
  );
  const manual = await makeQuote(
    workspace,
    {
      overrides: [
        {
          draftLineId: "D-PG-MANUAL",
          bagPrice: 0.88,
          reason: "合成特殊单授权成交价",
        },
      ],
    },
    "pg-manual",
  );
  assert.ok(manual.response, JSON.stringify(manual));
  assert.ok(
    (
      await confirmQuote(
        workspace,
        manual.response.quote,
        {},
        "pg-manual-confirm",
      )
    ).response,
  );
  const manualSnapshot = (
    await pool.query(
      "SELECT final_amount,override_reason,source_evidence_json FROM price_snapshots WHERE source_evidence_json->>'officeQuoteId'=$1",
      [manual.response.quote.quoteId],
    )
  ).rows[0];
  assert.equal(Number(manualSnapshot.final_amount), 4400);
  assert.equal(manualSnapshot.override_reason, "合成特殊单授权成交价");
  assert.equal(
    manualSnapshot.source_evidence_json.override.operatorId,
    "U-PRICE",
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM todos WHERE ref_id=$1 AND type='本单改价待查看'",
        [workspace.currentPricingDraftId],
      )
    ).rows[0].count,
    "1",
  );
  materialFacts(special);
  for (const inbound of special.rawMaterialInbounds)
    await pool.query(
      "INSERT INTO raw_material_inbounds(id,supplier_name,status,payload_json,updated_at) VALUES($1,$2,'已入库',$3::jsonb,$4)",
      [
        inbound.id,
        inbound.supplierName,
        JSON.stringify(inbound),
        inbound.updatedAt,
      ],
    );
  await saveDraft(
    special.orderDrafts[0].lines.map((l) => ({
      ...l,
      id: "D-PG-SPECIAL",
      draftLineId: "D-PG-SPECIAL",
    })),
    "special",
  );
  const sq = await makeQuote(workspace, {}, "pg-special");
  assert.ok(sq.response, JSON.stringify(sq));
  const sb = await counts();
  await pool.query(
    "UPDATE raw_material_inbounds SET payload_json=jsonb_set(payload_json,'{rolls,0,unitPrice}','10'::jsonb) WHERE id='RM-Q-BODY'",
  );
  await assert.rejects(
    confirmQuote(workspace, sq.response.quote, {}, "pg-special-stale"),
    { statusCode: 409 },
  );
  assert.deepEqual(await counts(), sb);
  await pool.query(
    "UPDATE raw_material_inbounds SET payload_json=jsonb_set(payload_json,'{rolls,0,unitPrice}','9.2'::jsonb) WHERE id='RM-Q-BODY'",
  );
  assert.ok(
    (await confirmQuote(workspace, sq.response.quote, {}, "pg-special-ok"))
      .response,
  );
  const incoming = { ...first, id: "L-ROLL", qty: 0, product: "外加工印刷", orderType: "external_print",
    qtyBasis: "incoming_rolls", incomingRollCount: 10, printMethod: "丝印", printColorCount: 2, printColor: "红/蓝" };
  await saveDraft([incoming], "external-print");
  const rollQuote = await makeQuote(workspace, {}, "pg-external-print");
  assert.ok(rollQuote.response, JSON.stringify(rollQuote));
  const { quote } = rollQuote.response;
  assert.equal(quote.lines[0].pricedOnActualPrints, true);
  assert.equal(quote.lines[0].incomingRollCount, 10);
  const result = await confirmQuote(workspace, quote, {}, "pg-external-print");
  assert.ok(result.response, JSON.stringify(result));
  const confirmedLine = result.response.orderLines[0].id;
  assert.deepEqual((await pool.query(`SELECT l.original_qty, l.incoming_roll_count, t.planned_qty,
    p.final_amount::float8 AS amount, p.source_evidence_json->'base'->>'pricedOnActualPrints' AS deferred
    FROM order_lines l JOIN production_tasks t ON t.order_line_id=l.id JOIN price_snapshots p ON p.order_line_id=l.id
    WHERE l.id=$1`, [confirmedLine])).rows, [{ original_qty: 0, incoming_roll_count: 10, planned_qty: 0, amount: 0, deferred: "true" }]);
  console.log(
    "Office pricing PostgreSQL: deferred external roll quote, persisted server quote, immutable original + atomic cross-order pricing revision/audit, affected acknowledgements, concurrent printing start, exact material-source conflict/rollback and successful special confirmation; real printing-consumption versus supplemental confirmation locks in both directions, 5kg retention and later-consumption exact original receipt replay passed.",
  );
} finally {
  if (pool) await pool.end();
  await closeSharedPostgresPools();
  spawnSync("docker", ["rm", "-f", name], { encoding: "utf8" });
}
