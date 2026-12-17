import {assertConsumptionProductionCurrent,readConsumptionProductionConstraints} from "./rawMaterialConsumptionProductionGuard.mjs";
import { marginWriteConstraints, readMarginWorkspace } from "./rawMaterialMarginSourceGuard.mjs";
import { buildRawMaterialRollListResponse } from "./services/rawMaterialRollReadProjectionService.mjs";
import { buildSupplierReturnStockResponse, readSupplierReturnRollCode } from "./services/rawMaterialSupplierReturnReadService.mjs";
import { supplierReturnStaged } from "../shared/rawMaterialSupplierReturnStock.js";
import { mergeRawMaterialCurrentInbound } from "../shared/rawMaterialCurrentInbound.js";
import { summarizeRawMaterialTaskPicks } from "../shared/rawMaterialProductionTask.js";
import { createPostgresPoolClient } from "./postgresPoolClient.mjs";
import { createPostgresTransactionExecutor } from "./postgresTransactionExecutor.mjs";
import {
  buildPostgresIdempotencyRequest,
  readPostgresIdempotencyReplay,
  resolveRepositoryIdempotencyKey,
} from "./idempotency.mjs";
import {
  buildRawMaterialActionIdempotencyScope,
  readLocalRawMaterialActionReplay,
  recordLocalRawMaterialActionResult,
} from "./rawMaterialInboundConcurrency.mjs";
import {
  createRawMaterialInboundLocalStore,
  rawMaterialInboundStoreKey,
} from "./rawMaterialInboundLocalStore.mjs";
import {
  buildFindRawMaterialInboundPayloadQuery,
  buildFindRawMaterialInboundPayloadSql,
  buildInsertRawMaterialInboundDraftTransactionQuery,
  buildInsertRawMaterialInboundDraftTransactionSql,
  buildListRawMaterialInboundPayloadsQuery,
  buildListRawMaterialInboundPayloadsSql,
  buildUpsertRawMaterialInboundPayloadTransactionQuery,
  buildUpsertRawMaterialInboundPayloadTransactionSql,
} from "./rawMaterialInboundPostgresQueryBuilder.mjs";
import { buildRawMaterialInboundListResponse } from "./services/rawMaterialInboundReadProjectionService.mjs";
import {
  normalizeOperationLog,
  normalizeRawMaterialInbound,
  normalizeRawMaterialInboundActionResult,
  normalizeRawMaterialInbounds,
} from "./rawMaterialInboundRecordService.mjs";
import { findRawMaterialInbound } from "./services/rawMaterialInboundCommandService.mjs";
import { resolveStoreMode } from "./storeMode.mjs";

export { rawMaterialInboundStoreKey, normalizeRawMaterialInbounds, buildRawMaterialInboundListResponse };
export {
  buildFindRawMaterialInboundPayloadQuery,
  buildFindRawMaterialInboundPayloadSql,
  buildInsertRawMaterialInboundDraftTransactionQuery,
  buildInsertRawMaterialInboundDraftTransactionSql,
  buildListRawMaterialInboundPayloadsQuery,
  buildListRawMaterialInboundPayloadsSql,
  buildUpsertRawMaterialInboundPayloadTransactionQuery,
  buildUpsertRawMaterialInboundPayloadTransactionSql,
};

export function createRawMaterialInboundRepository(options = {}) {
  const mode = resolveStoreMode({
    explicitMode: options.mode,
    envKeys: ["ERP_RAW_MATERIAL_INBOUND_STORE", "ERP_RAW_MATERIAL_STORE"],
    runtimeMode: options.runtimeMode,
    allowLocalFixture: options.allowLocalFixture,
  });
  if (mode === "local") {
    return createLocalRawMaterialInboundRepository({
      storageRoot: options.storageRoot,
    });
  }
  if (mode === "postgres") {
    return createPostgresRawMaterialInboundRepository({
      databaseUrl:
        options.databaseUrl ??
        process.env.ERP_RAW_MATERIAL_INBOUND_DATABASE_URL ??
        process.env.ERP_RAW_MATERIAL_DATABASE_URL ??
        process.env.DATABASE_URL ??
        process.env.PGURL,
      queryJson: options.queryJson,
      transactionJson: options.transactionJson,
      idempotentTransactionJson: options.idempotentTransactionJson,
      postgresClient: options.postgresClient,
    });
  }
  throw new Error(`Unsupported raw material inbound repository mode: ${mode}`);
}
export function createLocalRawMaterialInboundRepository(options = {}) {
  const store = options.store ?? createRawMaterialInboundLocalStore({ storageRoot: options.storageRoot });
  return {
    kind: "local_json",
    loadState({ seedInbounds = [] } = {}) {
      return store.load({ seedInbounds });
    },
    listRawMaterialRolls({ workspace, query } = {}) {
      return buildRawMaterialRollListResponse(workspace?.rawMaterialInbounds, query);
    },
    readTaskPickTotals({ workspace, taskIds }) {
      const visible = new Set(taskIds);
      const records = (workspace.rawMaterialInbounds ?? []).filter(item => item.status !== "已作废")
        .flatMap(item => item.rawMaterialIssueRecords ?? []).filter(record => visible.has(record.productionTaskId));
      return summarizeRawMaterialTaskPicks(records);
    },
    listSupplierReturnStock({ workspace, query, access } = {}) {
      return buildSupplierReturnStockResponse(workspace?.rawMaterialInbounds, query, access);
    },
    listRawMaterialInbounds({ workspace, query } = {}) {
      return buildRawMaterialInboundListResponse(workspace?.rawMaterialInbounds, query);
    },
    getRawMaterialInbound({ workspace, inboundId }) {
      return findRawMaterialInbound(workspace, inboundId);
    },
    createRawMaterialInboundDraft({ workspace, inbound, operationLog }) {
      const safeInbound = normalizeRawMaterialInbound(inbound);
      if (!safeInbound?.id) throw Object.assign(new Error("Raw material inbound id is required"), { statusCode: 422 });
      const existing = findRawMaterialInbound(workspace, safeInbound.id);
      if (existing) {
        if (existing.ocrSourceDigest && existing.ocrSourceDigest === safeInbound.ocrSourceDigest) {
          return { inbound: existing, operationLog: null, deduplicated: true };
        }
        throw Object.assign(new Error(`Raw material inbound already exists: ${safeInbound.id}`), {
          statusCode: 409,
          code: "RAW_MATERIAL_INBOUND_ALREADY_EXISTS",
        });
      }
      const safeOperationLog = normalizeOperationLog(operationLog);
      const nextInbounds = [safeInbound, ...normalizeRawMaterialInbounds(workspace.rawMaterialInbounds)];
      store.save(nextInbounds, workspace.rawMaterialInboundActionReceipts ?? []);
      workspace.rawMaterialInbounds = nextInbounds;
      return { inbound: safeInbound, operationLog: safeOperationLog, deduplicated: false };
    },

    applyInboundAction(input = {}) {
      const replay = readLocalRawMaterialActionReplay(input);
      if (replay) return replay;
      const { workspace, inboundId } = input;
      const result = requireInboundDecision(input)({ workspace, inbounds: workspace?.rawMaterialInbounds });
      if (!result.inbound) {
        throw Object.assign(new Error(`Raw material inbound not found: ${inboundId}`), { statusCode: 404 });
      }
      assertConsumptionProductionCurrent(workspace, findRawMaterialInbound(workspace, inboundId), result.inbound);
      const stagedWorkspace = { ...workspace, rawMaterialInbounds: result.inbounds };
      recordLocalRawMaterialActionResult({ ...input, workspace: stagedWorkspace }, result);
      store.save(stagedWorkspace.rawMaterialInbounds, stagedWorkspace.rawMaterialInboundActionReceipts ?? []);
      workspace.rawMaterialInbounds = stagedWorkspace.rawMaterialInbounds;
      workspace.rawMaterialInboundActionReceipts = stagedWorkspace.rawMaterialInboundActionReceipts ?? [];
      return {
        inbound: result.inbound,
        operationLog: result.operationLog,
      };
    },
  };
}
export function createPostgresRawMaterialInboundRepository(options = {}) {
  const databaseUrl = options.databaseUrl;
  const postgresClient = options.postgresClient ?? (options.queryJson ? null : createPostgresPoolClient({ databaseUrl }));
  const queryJson =
    options.queryJson ??
    ((text, values) => postgresClient.queryJson(text, values));
  const { idempotentTransactionJson } = createPostgresTransactionExecutor({
    ...options,
    postgresClient,
  });
  async function retainCurrentOnReplay(input, replay) {
    const savedReplay = normalizeRawMaterialInboundActionResult(replay);
    if (savedReplay.inbound) {
      const currentQuery = buildFindRawMaterialInboundPayloadQuery(savedReplay.inbound.id);
      const currentInbound = normalizeRawMaterialInbound(await queryJson(currentQuery.text, currentQuery.values));
      input.workspace.rawMaterialInbounds = mergeRawMaterialCurrentInbound(input.workspace.rawMaterialInbounds, currentInbound);
    }
    return { ...savedReplay, replayed: true };
  }
  return {
    kind: "postgres",
    async loadState() {
      const builtQuery = buildListRawMaterialInboundPayloadsQuery({});
      return {
        rawMaterialInbounds: normalizeRawMaterialInbounds(await queryJson(builtQuery.text, builtQuery.values)),
      };
    },
    async listRawMaterialRolls({ query } = {}) {
      const builtQuery = buildListRawMaterialInboundPayloadsQuery({});
      return buildRawMaterialRollListResponse(await queryJson(builtQuery.text, builtQuery.values), query);
    },
    async readTaskPickTotals({ taskIds }) {
      if (!taskIds.length) return new Map();
      const records = await queryJson(`
        SELECT COALESCE(json_agg(json_build_object(
          'productionTaskId', issue->>'productionTaskId', 'rollId', issue->>'rollId',
          'issuedWeightKg', issue->>'issuedWeightKg', 'reassignedWeightKg', issue->>'reassignedWeightKg'
        )), '[]'::json) AS result
        FROM raw_material_inbounds CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(payload_json->'rawMaterialIssueRecords') = 'array'
            THEN payload_json->'rawMaterialIssueRecords' ELSE '[]'::jsonb END
        ) AS issue
        WHERE status <> '已作废' AND issue->>'productionTaskId' = ANY($1::text[])
      `, [taskIds]);
      return summarizeRawMaterialTaskPicks(records);
    },
    async listSupplierReturnStock({ query, access = {} } = {}) {
      const rollCode = readSupplierReturnRollCode(query);
      const inbounds = await queryJson(`
        SELECT COALESCE(json_agg(payload_json || jsonb_build_object('revision', revision)), '[]'::json) AS result
        FROM raw_material_inbounds
        WHERE status <> '已作废' AND (
          ($1::boolean AND $2 <> '' AND status = '退货单已复核') OR
          EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(payload_json->'rolls') = 'array' THEN payload_json->'rolls' ELSE '[]'::jsonb END
            ) AS roll
            WHERE roll->>'inventoryStatus' = $3 OR ($2 <> '' AND upper(btrim(roll->>'id')) = $2)
          )
        )
      `, [Boolean(access.canStage), rollCode, supplierReturnStaged]);
      return buildSupplierReturnStockResponse(inbounds, query, access);
    },
    async listRawMaterialInbounds({ query } = {}) {
      const builtQuery = buildListRawMaterialInboundPayloadsQuery({ query });
      return buildRawMaterialInboundListResponse(await queryJson(builtQuery.text, builtQuery.values), query);
    },
    async getRawMaterialInbound({ inboundId }) {
      const builtQuery = buildFindRawMaterialInboundPayloadQuery(inboundId);
      return normalizeRawMaterialInbound(await queryJson(builtQuery.text, builtQuery.values));
    },
    async createRawMaterialInboundDraft(input = {}) {
      const safeInbound = normalizeRawMaterialInbound(input.inbound);
      if (!safeInbound?.id) throw Object.assign(new Error("Raw material inbound id is required"), { statusCode: 422 });
      const existing = normalizeRawMaterialInbounds(input.workspace?.rawMaterialInbounds).find(
        (item) => item.id === safeInbound.id,
      );
      if (existing?.ocrSourceDigest && existing.ocrSourceDigest === safeInbound.ocrSourceDigest) {
        return { inbound: existing, operationLog: null, operationLogId: "", deduplicated: true };
      }
      const operationLog = normalizeOperationLog(input.operationLog);
      const builtQuery = buildInsertRawMaterialInboundDraftTransactionQuery(safeInbound, operationLog);
      const saved = normalizeRawMaterialInboundActionResult(
        await idempotentTransactionJson(
          buildPostgresIdempotencyRequest({
            scope: `raw-material.ocr.create.${safeInbound.id}`,
            idempotencyKey: resolveRepositoryIdempotencyKey(input.idempotencyKey, operationLog?.id ?? safeInbound.id),
            payload: input.idempotencyPayload ?? { inboundId: safeInbound.id, ocrSourceDigest: safeInbound.ocrSourceDigest },
            operatorId: input.operatorId,
            targetType: "raw_material_inbound",
            targetId: safeInbound.id,
            resourceLocks: [`raw-material:${safeInbound.id}`],
            query: builtQuery,
          }),
        ),
      );
      const savedInbound = saved.inbound ?? safeInbound;
      input.workspace.rawMaterialInbounds = mergeRawMaterialCurrentInbound(input.workspace.rawMaterialInbounds, savedInbound);
      return {
        inbound: savedInbound,
        operationLog: saved.operationLogId === operationLog?.id ? operationLog : null,
        operationLogId: saved.operationLogId,
        deduplicated: false,
      };
    },

    async applyInboundAction(input = {}) {
      const scope = buildRawMaterialActionIdempotencyScope(input);
      const replay = await readPostgresIdempotencyReplay({
        queryJson,
        scope,
        idempotencyKey: input.idempotencyKey,
        payload: input.idempotencyPayload ?? input.body ?? {},
      });
      if (replay) return retainCurrentOnReplay(input, replay);
      // Each process may hold an older workspace. Refresh only the command target
      // (and shared return source) before deciding; SQL still compares revisions at commit.
      const refreshIds = [input.inboundId];
      if (["stage_supplier_return", "stage-supplier-return", "供应商退货暂存"].includes(cleanText(input.action))
        && cleanText(input.body?.sourceReturnInboundId)) refreshIds.push(cleanText(input.body.sourceReturnInboundId));
      for (const inboundId of new Set(refreshIds)) {
        const query = buildFindRawMaterialInboundPayloadQuery(inboundId);
        const currentInbound = normalizeRawMaterialInbound(await queryJson(query.text, query.values));
        if (!currentInbound) throw Object.assign(new Error(`Raw material inbound not found: ${inboundId}`), { statusCode: 404 });
        input.workspace.rawMaterialInbounds = mergeRawMaterialCurrentInbound(input.workspace.rawMaterialInbounds, currentInbound);
      }
      const marginWorkspace = await readMarginWorkspace(queryJson, input);
      const decisionWorkspace = marginWorkspace ?? input.workspace;
      let result;
      try {
        result = requireInboundDecision(input)({
          workspace: decisionWorkspace,
          inbounds: decisionWorkspace?.rawMaterialInbounds,
        });
      } catch (error) {
        // The first identical request may have committed after our initial replay
        // lookup but before the authoritative target read. Preserve exact retries.
        if (error.code === "BUSINESS_WRITE_CONFLICT" && input.idempotencyKey) {
          const concurrentReplay = await readPostgresIdempotencyReplay({
            queryJson, scope, idempotencyKey: input.idempotencyKey,
            payload: input.idempotencyPayload ?? input.body ?? {},
          });
          if (concurrentReplay) return retainCurrentOnReplay(input, concurrentReplay);
        }
        throw error;
      }
      if (!result.inbound) {
        throw Object.assign(new Error(`Raw material inbound not found: ${input.inboundId}`), { statusCode: 404 });
      }
      const sourceReturnInboundId = result.operationLog?.action === "stage_supplier_return"
        ? cleanText(input.body?.sourceReturnInboundId) : "";
      if (sourceReturnInboundId && !options.idempotentTransactionJson && !postgresClient?.idempotentTransactionJson) {
        throw Object.assign(new Error("供应商退货必须通过具有共享事务锁的数据库执行器。"), {
          statusCode: 503, code: "RAW_MATERIAL_SUPPLIER_RETURN_ATOMIC_EXECUTOR_REQUIRED",
        });
      }
      const sourceReturn = sourceReturnInboundId
        ? normalizeRawMaterialInbounds(input.workspace?.rawMaterialInbounds).find((item) => item.id === sourceReturnInboundId) : null;
      const returnRecord = sourceReturnInboundId ? (result.inbound.rawMaterialSupplierReturnRecords ?? []).find((record) =>
        record.rollId === cleanText(input.body?.rollId) && record.sourceReturnInboundId === sourceReturnInboundId) : null;
      const supplierReturnConstraint = sourceReturnInboundId ? {
        sourceReturnInboundId,
        sourceRevision: sourceReturn?.revision ?? 0,
        weightKg: Math.abs(Number(returnRecord?.weightKg) || 0),
      } : null;
      const consumptionConstraints = await readConsumptionProductionConstraints(queryJson, findRawMaterialInbound(input.workspace, input.inboundId), result.inbound);
      if (consumptionConstraints.length && !options.idempotentTransactionJson && !postgresClient?.idempotentTransactionJson) {
        throw Object.assign(new Error("关联生产任务的领料或消耗必须通过具有共享事务锁的数据库执行器。"), {statusCode:503,code:"RAW_MATERIAL_CONSUMPTION_ATOMIC_EXECUTOR_REQUIRED"});
      }
      const marginConstraints = marginWriteConstraints(marginWorkspace, result.inbound);
      if (marginConstraints && !options.idempotentTransactionJson && !postgresClient?.idempotentTransactionJson) {
        throw Object.assign(new Error("合并材料成本需要共享事务锁。"), { statusCode: 503, code: "RAW_MATERIAL_MARGIN_ATOMIC_EXECUTOR_REQUIRED" });
      }
      const marginLineIds = marginConstraints?.lines.map(line => line.orderLineId) ?? [];
      const builtQuery = buildUpsertRawMaterialInboundPayloadTransactionQuery(
        { ...result.inbound, revision: result.expectedRevision },
        result.operationLog,
        { supplierReturnConstraint, consumptionConstraints, marginConstraints },
      );
      const saved = normalizeRawMaterialInboundActionResult(
        await idempotentTransactionJson(
          buildPostgresIdempotencyRequest({
            scope,
            idempotencyKey: resolveRepositoryIdempotencyKey(input.idempotencyKey, result.operationLog?.id),
            payload: input.idempotencyPayload ?? input.body ?? {},
            operatorId: input.operatorId,
            targetType: "raw_material_inbound",
            targetId: input.inboundId,
            resourceLocks: [...marginLineIds.map(id => `order-line:${id}`),
              ...(marginConstraints?.sources ?? []).map(row => `raw-material:${row.id}`),
              ...consumptionConstraints.flatMap(link => [
              `order-line:${link.orderLineId}`, ...(link.taskId ? [`production-task:${link.taskId}`] : []),
            ]), `raw-material:${input.inboundId}`, ...(sourceReturnInboundId ? [`raw-material:${sourceReturnInboundId}`] : [])],
            query: {...builtQuery, orderLineLockIds:[...marginLineIds, ...consumptionConstraints.map(link=>link.orderLineId)]},
          }),
        ),
      );
      const savedInbound = saved.inbound ?? result.inbound;
      input.workspace.rawMaterialInbounds = mergeRawMaterialCurrentInbound(input.workspace.rawMaterialInbounds, savedInbound);
      return {
        inbound: savedInbound,
        operationLog: saved.operationLogId === result.operationLog?.id ? result.operationLog : null,
        operationLogId: saved.operationLogId,
      };
    },
  };
}

function requireInboundDecision(input) {
  if (typeof input.decide !== "function") {
    throw new TypeError("Raw material inbound action requires a service decision.");
  }
  return input.decide;
}

function cleanText(value) {
  return String(value ?? "").trim();
}
