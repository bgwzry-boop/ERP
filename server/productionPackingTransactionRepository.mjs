import { finishedHandleKey } from "../shared/finishedGoodsAvailability.js";
import { normalizeOrderType, isStockOrderType, isReplenishmentRow } from "../shared/orderRouting.js";
import { createPackageGroupRepository } from "./packageGroupRepository.mjs";
import { createLocalSilkScreenClaimRepository, createPostgresSilkScreenClaimRepository } from "./silkScreenTaskClaimRepository.mjs";
import { createLocalEarlyShipmentSplitRepository, createPostgresEarlyShipmentSplitRepository } from "./earlyShipmentSplitRepository.mjs";
import { getBlockingProductionExceptions } from "../shared/productionExceptionPolicy.js";
import { createPostgresPoolClient } from "./postgresPoolClient.mjs";
import { createPostgresParameterBinder } from "./postgresSqlParameters.mjs";
import { createPostgresTransactionExecutor } from "./postgresTransactionExecutor.mjs";
import {
  normalizeInventoryAdjustments,
  normalizeInventoryLedgerEntries,
  normalizeInventoryReservations,
  normalizeOperationLog,
  normalizeOrderLine,
  normalizePackingCompletionTransactionResult,
  normalizePackingTask,
  normalizePackages,
  normalizeProductionException,
  normalizeProductionDailyProgressTransactionResult,
  normalizeProductionExceptionTransactionResult,
  normalizeProductionReportTransactionResult,
  normalizeProductionSchedulePublishTransactionResult,
  normalizeProductionScheduleRecord,
  normalizeProductionTask,
  normalizeTodo,
  normalizeTodoEvent,
  normalizeWorkshopReport,
  normalizeMachineCapacityBaseline,
  normalizeFulfillment,
} from "./productionPackingTransactionRecordNormalizer.mjs";
import { buildUpsertProductionScheduleRecordsSql } from "./productionScheduleRecordRepository.mjs";
import { applyProductionPackingWorkspaceMutation } from "./productionPackingWorkspaceProjection.mjs";
import {
  buildInsertWorkshopReportSql,
  buildUpdateOrderLineSql,
  buildUpsertMachineCapacityBaselineSql,
  buildUpsertPackingTaskSql,
  buildUpsertProductionTaskSql,
} from "./productionPackingTaskSqlFragments.mjs";
import {
  buildInsertInventoryLedgerEntriesSql,
  buildInsertProductionInventoryItemSql,
  buildInsertInventoryReservationsSql,
  buildInsertPackagesSql,
  buildUpdateFulfillmentSql,
  buildUpdateInventoryItemsSql,
} from "./productionPackingFulfillmentInventorySqlFragments.mjs";
import {
  buildInsertOperationLogSql,
  buildInsertProductionExceptionSql,
  buildInsertTodoEventSql,
  buildInsertTodoSql,
  buildUpdateProductionExceptionSql,
  buildUpdateTodoSql,
} from "./productionPackingExceptionTodoSqlFragments.mjs";
import {
  buildIdempotencyConflictError,
  buildIdempotencyRequestHash,
  buildPostgresIdempotencyRequest,
  readPostgresIdempotencyReplay,
  resolveRepositoryIdempotencyKey,
} from "./idempotency.mjs";
import {
  buildBusinessDecisionAttachmentLinksCte,
  buildInsertBusinessDecisionCte,
  buildSupersedeBusinessDecisionCte,
  normalizeDecisionRecord,
} from "./businessDecisionEvidenceRepository.mjs";
import { resolveStoreMode } from "./storeMode.mjs";

export function createProductionPackingTransactionRepository(options = {}) {
  const mode = resolveStoreMode({
    explicitMode: options.mode,
    envKeys: ["ERP_PRODUCTION_PACKING_TRANSACTION_STORE", "ERP_PRODUCTION_STORE"],
    runtimeMode: options.runtimeMode,
    allowLocalFixture: options.allowLocalFixture,
  });
  if (mode === "postgres") {
    return createPostgresProductionPackingTransactionRepository({
      ...options,
      databaseUrl:
        options.databaseUrl ?? process.env.ERP_PRODUCTION_DATABASE_URL ?? process.env.DATABASE_URL ?? process.env.PGURL,
    });
  }
  if (mode === "local") return createLocalProductionPackingTransactionRepository();
  throw new Error(`Unsupported production packing transaction repository mode: ${mode}`);
}

export function createLocalProductionPackingTransactionRepository() {
  const productionReportResults = new Map();
  const packingResults = new Map();
  const dailyResults = new Map();
  const productionExceptionResults = new Map();
  return {
    kind: "local_memory",
    ...createPackageGroupRepository(),
    ...createLocalSilkScreenClaimRepository(),
    ...createLocalEarlyShipmentSplitRepository(),

    findProductionReportIdempotentReplay(input = {}) {
      return readLocalProductionTransactionReplay(productionReportResults, input, "production.report.complete");
    },

    recordProductionReport(input) {
      const replay = readLocalProductionTransactionReplay(productionReportResults, input, "production.report.complete");
      if (replay) return replay;
      assertProductionStage(input);
      assertNewWorkshopReport(input);
      if (input.newInventoryItem && (input.workspace?.inventories ?? []).some(row => row.id === input.newInventoryItem.id || row.inventoryKey === input.newInventoryItem.inventoryKey)) throw contractError("ERP_INVENTORY_CONCURRENCY_CONFLICT");
      const transaction = normalizeProductionReportTransactionResult({
        downstreamProductionTask: input.downstreamProductionTask,
        todo: input.todo,
        productionTask: input.productionTask,
        workshopReport: input.workshopReport,
        orderLine: input.orderLine,
        packingTask: input.packingTask ?? null,
        machineCapacityBaseline: input.machineCapacityBaseline ?? null,
        inventoryReservations: input.inventoryReservations ?? [],
        inventoryLedgerEntries: input.inventoryLedgerEntries ?? [],
        inventoryItems: input.newInventoryItem ? [input.newInventoryItem] : [],
        operationLogId: input.operationLog?.id ?? "",
      });
      if ((input.priceSnapshots ?? []).length) {
        transaction.priceSnapshots = input.priceSnapshots.map((row) => structuredClone(row));
        input.workspace.priceSnapshots = [...(input.workspace.priceSnapshots ?? []).filter((row) => !transaction.priceSnapshots.some((next) => next.priceSnapshotId === (row.priceSnapshotId ?? row.id))), ...transaction.priceSnapshots];
      }
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        authoritative: Boolean(input.newInventoryItem),
        inventoryItems: transaction.inventoryItems,
        productionTask: transaction.productionTask,
        downstreamProductionTask: transaction.downstreamProductionTask,
        todo: transaction.todo,
        workshopReport: transaction.workshopReport,
        orderLine: transaction.orderLine,
        packingTask: transaction.packingTask,
        machineCapacityBaseline: transaction.machineCapacityBaseline,
        inventoryReservations: transaction.inventoryReservations,
        inventoryLedgerEntries: transaction.inventoryLedgerEntries,
        inventoryAdjustments: input.inventoryAdjustments ?? [],
        operationLog: input.operationLog,
      });
      saveLocalProductionTransactionReplay(productionReportResults, input, transaction, "production.report.complete");
      return transaction;
    },

    findDailyProgressIdempotentReplay(input) {
      return readLocalProductionTransactionReplay(dailyResults, input, "production.daily_progress.record");
    },

    recordProductionDailyProgress(input) {
      const replay = readLocalProductionTransactionReplay(dailyResults, input, "production.daily_progress.record");
      if (replay) return replay;
      assertNewWorkshopReport(input);
      const currentTask = (input.workspace?.productionTasks ?? []).find(t => (t.productionTaskId ?? t.id) === input.productionTask?.productionTaskId);
      if (!currentTask || ["已完成","待完工确认","异常暂停","数量差异待处理","已作废"].includes(currentTask.taskStatus ?? currentTask.status) || currentTask.orderLineId !== input.productionTask.orderLineId || currentTask.taskType !== input.productionTask.taskType) throw contractError("ERP_PRODUCTION_TASK_CONCURRENCY_CONFLICT");
      const transaction = normalizeProductionDailyProgressTransactionResult({
        productionTask: input.productionTask,
        workshopReport: input.workshopReport,
        operationLogId: input.operationLog?.id ?? "",
      });
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        productionTask: transaction.productionTask,
        workshopReport: transaction.workshopReport,
        operationLog: input.operationLog,
      });
      saveLocalProductionTransactionReplay(dailyResults, input, transaction, "production.daily_progress.record");
      return transaction;
    },

    recordProductionException(input) {
      const replay = readLocalProductionTransactionReplay(productionExceptionResults, input, "production.exception.record");
      if (replay) return replay;
      const transaction = normalizeProductionExceptionTransactionResult({
        productionTask: input.productionTask,
        productionException: input.productionException,
        todo: input.todo ?? null,
        todoEvent: input.todoEvent ?? null,
        operationLogId: input.operationLog?.id ?? "",
      });
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        productionTask: transaction.productionTask,
        productionException: transaction.productionException,
        todo: transaction.todo,
        todoEvent: transaction.todoEvent,
        operationLog: input.operationLog,
      });
      saveLocalProductionTransactionReplay(productionExceptionResults, input, transaction, "production.exception.record");
      return transaction;
    },

    resolveProductionException(input) {
      const replay = readLocalProductionTransactionReplay(productionExceptionResults, input, "production.exception.resolve");
      if (replay) return replay;
      const currentTask = (input.workspace.productionTasks ?? []).find((task) => (task.productionTaskId ?? task.id) === input.productionTask.productionTaskId);
      if (currentTask && Number(currentTask.revision ?? 1) !== Number(input.productionTask.revision ?? 1)) throw contractError("ERP_PRODUCTION_TASK_CONCURRENCY_CONFLICT");
      if (input.productionException.resolutionCode === "继续生产" && input.productionTask.taskStatus !== "异常暂停" && getBlockingProductionExceptions(input.workspace.productionExceptions, input.productionTask.productionTaskId, input.productionException.productionExceptionId).length) throw contractError("PRODUCTION_EXCEPTION_STILL_BLOCKED");
      const transaction = normalizeProductionExceptionTransactionResult({
        productionTask: input.productionTask,
        productionException: input.productionException,
        todo: input.todo ?? null,
        todoEvent: input.todoEvent ?? null,
        operationLogId: input.operationLog?.id ?? "",
      });
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        productionTask: transaction.productionTask,
        productionException: transaction.productionException,
        todo: transaction.todo,
        todoEvent: transaction.todoEvent,
        operationLog: input.operationLog,
      });
      saveLocalProductionTransactionReplay(productionExceptionResults, input, transaction, "production.exception.resolve");
      return transaction;
    },

    publishProductionSchedule(input) {
      const transaction = {
        ...normalizeProductionSchedulePublishTransactionResult({
        productionTask: input.productionTask,
        productionScheduleRecord: input.productionScheduleRecord,
        orderLine: input.orderLine,
        operationLogId: input.operationLog?.id ?? "",
        }),
        businessDecision: normalizeDecisionRecord(input.decisionRecord),
      };
      if (!transaction.businessDecision || !transaction.productionScheduleRecord) {
        throw new Error("A business decision and schedule record are required to publish a production schedule");
      }
      const committed = input.workspace.businessDecisionEvidenceRepository.commitDecisionBundle({
        workspace: input.workspace,
        decisionRecord: transaction.businessDecision,
        attachmentLinks: input.attachmentLinks,
        operationLog: input.operationLog,
        idempotencyScope: "production.schedule.publish",
        idempotencyKey: input.idempotencyKey,
        idempotencyPayload: input.idempotencyPayload,
        applyBusinessMutation(stagedWorkspace) {
          const currentTask = (stagedWorkspace.productionTasks ?? []).find(
            (task) => String(task?.productionTaskId ?? task?.id ?? "").trim() === transaction.productionTask.productionTaskId,
          );
          if (currentTask && Number(currentTask.revision ?? 1) !== Number(transaction.productionTask.revision ?? 1)) {
            const error = new Error("排产任务已被另一位办公室人员更新，请刷新后重新确认。");
            error.statusCode = 409;
            error.code = "BUSINESS_WRITE_CONFLICT";
            error.details = { currentRevision: Number(currentTask.revision ?? 1) };
            throw error;
          }
          const currentScheduleRecord = (stagedWorkspace.productionScheduleRecords ?? []).find(
            (record) =>
              String(record?.machineId ?? record?.machine_id ?? "").trim() === transaction.productionScheduleRecord.machineId &&
              String(record?.productionTaskId ?? record?.production_task_id ?? "").trim() === transaction.productionTask.productionTaskId,
          );
          const committedTransaction = {
            ...transaction,
            productionTask: {
              ...transaction.productionTask,
              revision: currentTask ? Number(currentTask.revision ?? 1) + 1 : 1,
            },
            productionScheduleRecord: {
              ...transaction.productionScheduleRecord,
              revision: currentScheduleRecord ? Number(currentScheduleRecord.revision ?? 1) + 1 : 1,
            },
          };
          applyProductionPackingWorkspaceMutation({
            workspace: stagedWorkspace,
            productionTask: committedTransaction.productionTask,
            orderLine: committedTransaction.orderLine,
          });
          upsertProductionScheduleRecord(stagedWorkspace, committedTransaction.productionScheduleRecord);
          return {
            commitKeys: ["productionTasks", "productionScheduleRecords", "orderLines"],
            result: committedTransaction,
          };
        },
      });
      return {
        ...committed.businessResult,
        businessDecision: committed.businessDecision,
        replayed: committed.replayed === true,
      };
    },

    findPackingIdempotentReplay(input) { return readLocalProductionTransactionReplay(packingResults, input, "packing.complete"); },

    completePackingTask(input) {
      const replay = readLocalProductionTransactionReplay(packingResults, input, "packing.complete");
      if (replay) return replay;
      assertPackingBindings(input);
      const transaction = normalizePackingCompletionTransactionResult({
        packingTask: input.packingTask,
        packages: input.packages ?? [],
        fulfillment: input.fulfillment ? { ...input.fulfillment, revision: Number(input.fulfillment.revision ?? 1) + 1 } : null,
        fulfillmentException: input.fulfillmentException,
        orderLine: input.orderLine ?? null,
        inventoryLedgerEntries: input.inventoryLedgerEntries ?? [],
        todo: input.todo ?? null,
        todoEvent: input.todoEvent ?? null,
        operationLogId: input.operationLog?.id ?? "",
      });
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        packingTask: transaction.packingTask,
        packages: transaction.packages,
        fulfillment: transaction.fulfillment,
        fulfillmentException: transaction.fulfillmentException,
        orderLine: transaction.orderLine,
        inventoryLedgerEntries: transaction.inventoryLedgerEntries,
        todo: transaction.todo,
        todoEvent: transaction.todoEvent,
        inventoryAdjustments: input.inventoryAdjustments ?? [],
        operationLog: input.operationLog,
      });
      saveLocalProductionTransactionReplay(packingResults, input, transaction, "packing.complete");
      return transaction;
    },
  };
}

export function createPostgresProductionPackingTransactionRepository(options = {}) {
  const databaseUrl = options.databaseUrl;
  const postgresClient =
    options.postgresClient ?? (options.queryJson || options.transactionJson ? null : createPostgresPoolClient({ databaseUrl }));
  const { queryJson, idempotentTransactionJson } = createPostgresTransactionExecutor({
    ...options,
    databaseUrl,
    postgresClient,
  });

  return {
    kind: "postgres",
    ...createPackageGroupRepository({ queryJson, idempotentTransactionJson }),
    ...createPostgresSilkScreenClaimRepository({ idempotentTransactionJson }),
    ...createPostgresEarlyShipmentSplitRepository({ idempotentTransactionJson }),

    async findProductionReportIdempotentReplay(input = {}) {
      const replay = await readPostgresIdempotencyReplay({
        queryJson,
        scope: "production.report.complete",
        idempotencyKey: input.idempotencyKey,
        payload: input.idempotencyPayload,
      });
      return replay ? normalizeProductionReportTransactionResult(replay) : null;
    },

    async recordProductionReport(input) {
      const builtQuery = buildRecordProductionReportTransactionQuery(input);
      const saved = normalizeProductionReportTransactionResult(
        await executeIdempotentProductionTransaction({
          input,
          scope: "production.report.complete",
          query: builtQuery,
          idempotentTransactionJson,
          resourceLocks: buildProductionResourceLocks(input),
        }),
      );
      if (!saved.productionTask || !saved.workshopReport) {
        throw new Error("PostgreSQL production report transaction returned an invalid result");
      }
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        authoritative: true,
        productionTask: saved.productionTask,
        downstreamProductionTask: saved.downstreamProductionTask,
        todo: saved.todo,
        workshopReport: saved.workshopReport,
        orderLine: saved.orderLine,
        packingTask: saved.packingTask,
        machineCapacityBaseline: saved.machineCapacityBaseline,
        inventoryReservations: saved.inventoryReservations,
        inventoryLedgerEntries: saved.inventoryLedgerEntries,
        inventoryItems: saved.inventoryItems,
        inventoryAdjustments: input.inventoryAdjustments ?? [],
        operationLog: toSavedOperationLog(input.operationLog, saved.operationLogId),
      });
      return saved;
    },

    async findDailyProgressIdempotentReplay(input) {
      const replay = await readPostgresIdempotencyReplay({
        queryJson, scope: "production.daily_progress.record", idempotencyKey: input.idempotencyKey, payload: input.idempotencyPayload,
      });
      return replay ? normalizeProductionDailyProgressTransactionResult(replay) : null;
    },

    async recordProductionDailyProgress(input) {
      const builtQuery = buildRecordProductionDailyProgressTransactionQuery(input);
      const saved = normalizeProductionDailyProgressTransactionResult(
        await executeIdempotentProductionTransaction({
          input,
          scope: "production.daily_progress.record",
          query: builtQuery,
          idempotentTransactionJson,
          resourceLocks: buildProductionResourceLocks(input),
        }),
      );
      if (!saved.productionTask || !saved.workshopReport) {
        throw new Error("PostgreSQL production daily progress transaction returned an invalid result");
      }
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        authoritative: true,
        productionTask: saved.productionTask,
        workshopReport: saved.workshopReport,
        operationLog: toSavedOperationLog(input.operationLog, saved.operationLogId),
      });
      return saved;
    },

    async recordProductionException(input) {
      const builtQuery = buildRecordProductionExceptionTransactionQuery(input);
      const saved = normalizeProductionExceptionTransactionResult(
        await executeIdempotentProductionTransaction({
          input,
          scope: "production.exception.record",
          query: builtQuery,
          idempotentTransactionJson,
          resourceLocks: buildProductionResourceLocks(input),
        }),
      );
      if (!saved.productionTask || !saved.productionException || !saved.todo) {
        throw new Error("PostgreSQL production exception transaction returned an invalid result");
      }
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        authoritative: true,
        productionTask: saved.productionTask,
        productionException: saved.productionException,
        todo: saved.todo,
        todoEvent: saved.todoEvent,
        operationLog: toSavedOperationLog(input.operationLog, saved.operationLogId),
      });
      return saved;
    },

    async resolveProductionException(input) {
      const builtQuery = buildResolveProductionExceptionTransactionQuery(input);
      const saved = normalizeProductionExceptionTransactionResult(
        await executeIdempotentProductionTransaction({
          input,
          scope: "production.exception.resolve",
          query: builtQuery,
          idempotentTransactionJson,
          resourceLocks: buildProductionResourceLocks(input),
        }),
      );
      if (!saved.productionTask || !saved.productionException || !saved.todo) {
        throw new Error("PostgreSQL production exception resolution transaction returned an invalid result");
      }
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        authoritative: true,
        productionTask: saved.productionTask,
        productionException: saved.productionException,
        todo: saved.todo,
        todoEvent: saved.todoEvent,
        operationLog: toSavedOperationLog(input.operationLog, saved.operationLogId),
      });
      return saved;
    },

    async publishProductionSchedule(input) {
      const builtQuery = buildPublishProductionScheduleTransactionQuery(input);
      const rawSaved = await executeIdempotentProductionTransaction({
          input,
          scope: "production.schedule.publish",
          query: builtQuery,
          idempotentTransactionJson,
          resourceLocks: buildProductionResourceLocks(input),
        });
      const saved = {
        ...normalizeProductionSchedulePublishTransactionResult(rawSaved),
        businessDecision: normalizeDecisionRecord(rawSaved?.businessDecision ?? rawSaved?.business_decision),
      };
      if (!saved.productionTask) {
        throw new Error("PostgreSQL production schedule publish transaction returned an invalid result");
      }
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        authoritative: true,
        productionTask: saved.productionTask,
        orderLine: saved.orderLine,
        operationLog: toSavedOperationLog(input.operationLog, saved.operationLogId),
      });
      upsertProductionScheduleRecord(input.workspace, saved.productionScheduleRecord);
      applyBusinessDecisionWorkspaceMutation(input.workspace, saved.businessDecision, input.attachmentLinks);
      return saved;
    },

    async findPackingIdempotentReplay(input) {
      const replay = await readPostgresIdempotencyReplay({ queryJson, scope: "packing.complete", idempotencyKey: input.idempotencyKey, payload: input.idempotencyPayload });
      return replay ? normalizePackingCompletionTransactionResult(replay) : null;
    },

    async completePackingTask(input) {
      const builtQuery = buildCompletePackingTaskTransactionQuery(input);
      const saved = normalizePackingCompletionTransactionResult(
        await executeIdempotentProductionTransaction({
          input,
          scope: "packing.complete",
          query: builtQuery,
          idempotentTransactionJson,
          resourceLocks: buildPackingResourceLocks(input),
        }),
      );
      if (!saved.packingTask) {
        throw new Error("PostgreSQL packing completion transaction returned an invalid result");
      }
      applyProductionPackingWorkspaceMutation({
        workspace: input.workspace,
        authoritative: true,
        packingTask: saved.packingTask,
        packages: saved.packages,
        fulfillment: saved.fulfillment,
        fulfillmentException: saved.fulfillmentException,
        orderLine: saved.orderLine,
        inventoryLedgerEntries: saved.inventoryLedgerEntries,
        inventoryItems: saved.inventoryItems,
        todo: saved.todo,
        todoEvent: saved.todoEvent,
        inventoryAdjustments: input.inventoryAdjustments ?? [],
        operationLog: toSavedOperationLog(input.operationLog, saved.operationLogId),
      });
      return saved;
    },
  };
}

function executeIdempotentProductionTransaction({ input, scope, query, idempotentTransactionJson, resourceLocks }) {
  return idempotentTransactionJson(
    buildPostgresIdempotencyRequest({
      scope,
      idempotencyKey: resolveRepositoryIdempotencyKey(input.idempotencyKey, input.operationLog?.id),
      payload: input.idempotencyPayload ?? {},
      operatorId: input.operationLog?.operatorId,
      targetType: input.operationLog?.targetType,
      targetId: input.operationLog?.targetId,
      resourceLocks,
      query,
    }),
  );
}

function readLocalProductionTransactionReplay(store, input = {}, scope) {
  const key = resolveRepositoryIdempotencyKey(input.idempotencyKey, input.operationLog?.id);
  const existing = store.get(`${scope}:${key}`);
  if (!existing) return null;
  if (existing.requestHash !== buildIdempotencyRequestHash(input.idempotencyPayload ?? {})) {
    throw buildIdempotencyConflictError();
  }
  return structuredClone(existing.result);
}

function saveLocalProductionTransactionReplay(store, input = {}, result, scope) {
  const key = resolveRepositoryIdempotencyKey(input.idempotencyKey, input.operationLog?.id);
  store.set(`${scope}:${key}`, {
    requestHash: buildIdempotencyRequestHash(input.idempotencyPayload ?? {}),
    result: structuredClone(result),
  });
}

function toSavedOperationLog(operationLog, operationLogId) {
  const id = String(operationLogId ?? "").trim();
  return operationLog && id ? { ...operationLog, id } : null;
}

function buildProductionResourceLocks(input) {
  return [
    `production-task:${input.productionTask?.productionTaskId ?? input.productionTask?.id ?? ""}`,
    `order-line:${input.orderLine?.orderLineId ?? input.productionTask?.orderLineId ?? ""}`,
    ...(input.inventoryAdjustments ?? []).map((item) => `inventory-item:${item.inventoryItemId ?? ""}`),
    ...(input.newInventoryItem ? [`inventory-item:${input.newInventoryItem.id}`, `inventory-key:${input.newInventoryItem.inventoryKey}`] : []),
    ...(input.inventoryReservations ?? []).map((item) => `inventory-reservation:${item.reservationId ?? ""}`),
  ];
}

function buildPackingResourceLocks(input) {
  return [
    `packing-task:${input.packingTask?.packingTaskId ?? input.packingTask?.id ?? ""}`,
    `order-line:${input.orderLine?.orderLineId ?? input.packingTask?.orderLineId ?? ""}`,
    ...(input.fulfillment ? [`fulfillment:${input.fulfillment.fulfillmentId ?? input.fulfillment.id ?? ""}`] : []),
  ];
}

export function buildRecordProductionReportTransactionSql(input) {
  return buildRecordProductionReportTransactionQuery(input).text;
}

export function buildRecordProductionReportTransactionQuery(input) {
  assertProductionStage(input);
  const downstreamProductionTask = normalizeProductionTask(input.downstreamProductionTask);
  const todo = normalizeTodo(input.todo);
  const productionTask = normalizeProductionTask(input.productionTask);
  const workshopReport = normalizeWorkshopReport(input.workshopReport);
  const orderLine = normalizeOrderLine(input.orderLine);
  const packingTask = normalizePackingTask(input.packingTask);
  const machineCapacityBaseline = normalizeMachineCapacityBaseline(input.machineCapacityBaseline ?? input.capacityBaseline);
  const inventoryReservations = normalizeInventoryReservations(input.inventoryReservations ?? []);
  const inventoryAdjustments = normalizeInventoryAdjustments(input.inventoryAdjustments ?? []);
  const inventoryLedgerEntries = normalizeInventoryLedgerEntries(input.inventoryLedgerEntries ?? []);
  const operationLog = normalizeOperationLog(input.operationLog);
  if (!productionTask || !workshopReport || !operationLog) {
    throw new Error("Production task, workshop report, and operation log are required for production report transaction");
  }
  const priceSnapshots = (input.priceSnapshots ?? []).map(normalizeActualPrintPriceSnapshot);

  const parameters = createPostgresParameterBinder();
  const writeGuardCtes = buildProductionWriteGuardCtes({
    productionTask,
    orderLine,
    inventoryAdjustments,
    previousQualifiedQty: workshopReport.evidence.previousQualifiedQty,
    requireAssignment: true,
    newInventoryItem: input.newInventoryItem,
    disallowedStatuses: ["已完成", "异常暂停", "数量差异待处理", "已作废"],
  }, parameters);
  return {
    text: `
BEGIN;
WITH ${writeGuardCtes}
inserted_inventory_item AS (
  ${buildInsertProductionInventoryItemSql(input.newInventoryItem, parameters)}
),
inventory_ready AS MATERIALIZED (
  SELECT ok FROM write_guard WHERE (SELECT count(*) FROM inserted_inventory_item) >= 0
),
upserted_production_task AS (
  ${buildUpsertProductionTaskSql(productionTask, parameters, "write_guard")}
),
inserted_downstream_task AS (
  ${downstreamProductionTask ? buildUpsertProductionTaskSql(downstreamProductionTask, parameters, "write_guard").replace(/ON CONFLICT \(id\) DO UPDATE SET[\s\S]*?RETURNING/, "RETURNING") : "SELECT NULL::json AS result WHERE false"}
),
inserted_todo AS (
  ${buildInsertTodoSql(todo, parameters, "write_guard")}
),
inserted_workshop_report AS (
  ${buildInsertWorkshopReportSql(workshopReport, parameters, "write_guard")}
),
updated_order_line AS (
  ${buildUpdateOrderLineSql(orderLine, parameters, "write_guard")}
),
upserted_packing_task AS (
  ${buildUpsertPackingTaskSql(packingTask, parameters, "write_guard")}
),
upserted_machine_capacity_baseline AS (
  ${buildUpsertMachineCapacityBaselineSql(machineCapacityBaseline, parameters, "write_guard")}
),
inserted_inventory_reservations AS (
  ${buildInsertInventoryReservationsSql(inventoryReservations, parameters, "inventory_ready")}
),
updated_inventory_items AS (
  ${buildUpdateInventoryItemsSql(inventoryAdjustments, parameters, "write_guard")}
),
inserted_inventory_ledger_entries AS (
  ${buildInsertInventoryLedgerEntriesSql(inventoryLedgerEntries, parameters, "inventory_ready")}
),
inserted_price_snapshots AS (
  ${buildInsertActualPrintPriceSnapshotsSql(priceSnapshots, parameters)}
),
inserted_operation_log AS (
  ${buildInsertOperationLogSql(operationLog, parameters, "write_guard")}
)
SELECT json_build_object(
  'productionTask', (SELECT result FROM upserted_production_task),
  'downstreamProductionTask', (SELECT result FROM inserted_downstream_task),
  'priceSnapshots', (SELECT COALESCE(json_agg(result), '[]'::json) FROM inserted_price_snapshots),
  'todo', (SELECT result FROM inserted_todo),
  'workshopReport', (SELECT result FROM inserted_workshop_report),
  'orderLine', (SELECT result FROM updated_order_line),
  'packingTask', (SELECT result FROM upserted_packing_task),
  'machineCapacityBaseline', (SELECT result FROM upserted_machine_capacity_baseline),
  'inventoryReservations', (SELECT COALESCE(json_agg(result ORDER BY result->>'reservationId'), '[]'::json) FROM inserted_inventory_reservations),
  'inventoryItems', (SELECT COALESCE(json_agg(result ORDER BY result->>'inventoryItemId'), '[]'::json) FROM (SELECT result FROM updated_inventory_items UNION ALL SELECT result FROM inserted_inventory_item) AS saved_inventory),
  'inventoryLedgerEntries', (SELECT COALESCE(json_agg(result ORDER BY result->>'ledgerId'), '[]'::json) FROM inserted_inventory_ledger_entries),
  'operationLogId', (SELECT id FROM inserted_operation_log)
) AS result;
COMMIT;
`.trim(),
    values: parameters.values,
  };
}

export function buildRecordProductionDailyProgressTransactionSql(input) {
  return buildRecordProductionDailyProgressTransactionQuery(input).text;
}

export function buildRecordProductionExceptionTransactionSql(input) {
  return buildRecordProductionExceptionTransactionQuery(input).text;
}

export function buildRecordProductionExceptionTransactionQuery(input) {
  const productionTask = normalizeProductionTask(input.productionTask);
  const productionException = normalizeProductionException(input.productionException);
  const orderLine = normalizeOrderLine(input.orderLine);
  const todo = normalizeTodo(input.todo);
  const todoEvent = normalizeTodoEvent(input.todoEvent);
  const operationLog = normalizeOperationLog(input.operationLog);
  if (!productionTask || !productionException || !todo || !todoEvent || !operationLog) {
    throw new Error("Production task, production exception, todo, todo event, and operation log are required");
  }

  const parameters = createPostgresParameterBinder();
  const writeGuardCtes = buildProductionWriteGuardCtes({
    productionTask,
    orderLine,
    inventoryAdjustments: [],
    disallowedStatuses: ["已完成", "已作废"],
  }, parameters);
  return {
    text: `
BEGIN;
WITH ${writeGuardCtes}
upserted_production_task AS (
  ${buildUpsertProductionTaskSql(productionTask, parameters, "write_guard")}
),
inserted_production_exception AS (
  ${buildInsertProductionExceptionSql(productionException, parameters, "write_guard")}
),
inserted_todo AS (
  ${buildInsertTodoSql(todo, parameters, "write_guard")}
),
inserted_todo_event AS (
  ${buildInsertTodoEventSql(todoEvent, parameters, "inserted_todo")}
),
inserted_operation_log AS (
  ${buildInsertOperationLogSql(operationLog, parameters, "write_guard")}
)
SELECT json_build_object(
  'productionTask', (SELECT result FROM upserted_production_task),
  'productionException', (SELECT result FROM inserted_production_exception),
  'todo', (SELECT result FROM inserted_todo),
  'todoEvent', (SELECT result FROM inserted_todo_event),
  'operationLogId', (SELECT id FROM inserted_operation_log)
) AS result;
COMMIT;
`.trim(),
    values: parameters.values,
  };
}

export function buildResolveProductionExceptionTransactionSql(input) {
  return buildResolveProductionExceptionTransactionQuery(input).text;
}

export function buildResolveProductionExceptionTransactionQuery(input) {
  const productionTask = normalizeProductionTask(input.productionTask);
  const productionException = normalizeProductionException(input.productionException);
  const todo = normalizeTodo(input.todo);
  const todoEvent = normalizeTodoEvent(input.todoEvent);
  const operationLog = normalizeOperationLog(input.operationLog);
  if (!productionTask || !productionException || !todo || !todoEvent || !operationLog) {
    throw new Error("Production task, production exception, todo, todo event, and operation log are required for exception resolution");
  }

  const parameters = createPostgresParameterBinder();
  const writeGuardCtes = buildProductionExceptionResolutionWriteGuardCtes({ productionTask, productionException, todo }, parameters);
  return {
    text: `
BEGIN;
WITH ${writeGuardCtes}
updated_production_task AS (
  ${buildUpsertProductionTaskSql(productionTask, parameters, "write_guard")}
),
updated_production_exception AS (
  ${buildUpdateProductionExceptionSql(productionException, parameters, "write_guard")}
),
updated_todo AS (
  ${buildUpdateTodoSql(todo, parameters, "write_guard")}
),
inserted_todo_event AS (
  ${buildInsertTodoEventSql(todoEvent, parameters, "updated_todo")}
),
inserted_operation_log AS (
  ${buildInsertOperationLogSql(operationLog, parameters, "write_guard")}
)
SELECT json_build_object(
  'productionTask', (SELECT result FROM updated_production_task),
  'productionException', (SELECT result FROM updated_production_exception),
  'todo', (SELECT result FROM updated_todo),
  'todoEvent', (SELECT result FROM inserted_todo_event),
  'operationLogId', (SELECT id FROM inserted_operation_log)
) AS result;
COMMIT;
`.trim(),
    values: parameters.values,
  };
}

export function buildRecordProductionDailyProgressTransactionQuery(input) {
  const productionTask = normalizeProductionTask(input.productionTask);
  const workshopReport = normalizeWorkshopReport(input.workshopReport);
  const orderLine = normalizeOrderLine(input.orderLine);
  const operationLog = normalizeOperationLog(input.operationLog);
  if (!productionTask || !workshopReport || !operationLog) {
    throw new Error("Production task, workshop daily progress report, and operation log are required");
  }

  const parameters = createPostgresParameterBinder();
  const writeGuardCtes = buildProductionWriteGuardCtes({
    productionTask,
    orderLine,
    inventoryAdjustments: [],
    previousQualifiedQty: workshopReport.evidence.previousQualifiedQty,
    requireAssignment: true,
    disallowedStatuses: ["已完成", "待完工确认", "异常暂停", "数量差异待处理", "已作废"],
  }, parameters);
  return {
    text: `
BEGIN;
WITH ${writeGuardCtes}
upserted_production_task AS (
  ${buildUpsertProductionTaskSql(productionTask, parameters, "write_guard")}
),
inserted_workshop_report AS (
  ${buildInsertWorkshopReportSql(workshopReport, parameters, "write_guard")}
),
inserted_operation_log AS (
  ${buildInsertOperationLogSql(operationLog, parameters, "write_guard")}
)
SELECT json_build_object(
  'productionTask', (SELECT result FROM upserted_production_task),
  'workshopReport', (SELECT result FROM inserted_workshop_report),
  'operationLogId', (SELECT id FROM inserted_operation_log)
) AS result;
COMMIT;
`.trim(),
    values: parameters.values,
  };
}

export function buildPublishProductionScheduleTransactionSql(input) {
  return buildPublishProductionScheduleTransactionQuery(input).text;
}

export function buildPublishProductionScheduleTransactionQuery(input) {
  const productionTask = normalizeProductionTask(input.productionTask);
  const productionScheduleRecord = normalizeProductionScheduleRecord(input.productionScheduleRecord);
  const orderLine = normalizeOrderLine(input.orderLine);
  const operationLog = normalizeOperationLog(input.operationLog);
  const decisionRecord = normalizeDecisionRecord(input.decisionRecord);
  if (!productionTask || !productionScheduleRecord || !operationLog || !decisionRecord) {
    throw new Error("Production task, schedule record, business decision, and operation log are required for production schedule publish transaction");
  }

  const parameters = createPostgresParameterBinder();
  const writeGuardCtes = buildProductionWriteGuardCtes({
    allowCreate: true,
    validateMachine: true,
    productionTask,
    orderLine,
    inventoryAdjustments: [],
    disallowedStatuses: ["已完成", "异常暂停", "数量差异待处理", "已作废"],
  }, parameters);
  const decisionCtes = buildProductionScheduleDecisionCtes(decisionRecord, input.attachmentLinks, parameters);
  return {
    text: `
BEGIN;
WITH ${writeGuardCtes}
upserted_production_task AS (
  ${buildUpsertProductionTaskSql(productionTask, parameters, "write_guard")}
),
upserted_schedule_record AS (
  ${buildUpsertProductionScheduleRecordsSql([productionScheduleRecord], parameters, "write_guard")}
),
updated_order_line AS (
  ${buildUpdateOrderLineSql(orderLine, parameters, "write_guard")}
),
inserted_operation_log AS (
  ${buildInsertOperationLogSql(operationLog, parameters, "write_guard")}
),
${decisionCtes}
SELECT json_build_object(
  'productionTask', (SELECT result FROM upserted_production_task),
  'productionScheduleRecord', (SELECT result FROM upserted_schedule_record),
  'orderLine', (SELECT result FROM updated_order_line),
  'businessDecision', (SELECT result FROM inserted_business_decision),
  'operationLogId', (SELECT id FROM inserted_operation_log)
) AS result;
COMMIT;
`.trim(),
    values: parameters.values,
  };
}

export function buildCompletePackingTaskTransactionSql(input) {
  return buildCompletePackingTaskTransactionQuery(input).text;
}

function insertPackingDifference(row, parameters) {
  if (!row) return "SELECT NULL::json AS result WHERE false";
  return `INSERT INTO fulfillment_exceptions (
    id, fulfillment_id, exception_type, expected_qty, actual_qty, reason_code, reason,
    status, todo_id, reported_by, occurred_at, created_at, updated_at
  ) SELECT ${parameters.text(row.exceptionId)}, ${parameters.text(row.fulfillmentId)}, ${parameters.text(row.exceptionType)},
    ${parameters.integer(row.expectedQty)}, ${parameters.integer(row.actualQty)}, ${parameters.text(row.reasonCode)},
    ${parameters.text(row.reason)}, ${parameters.text(row.status)}, ${parameters.text(row.todoId)}, ${parameters.text(row.reportedBy)},
    ${parameters.timestamp(row.occurredAt)}, ${parameters.timestamp(row.createdAt)}, ${parameters.timestamp(row.updatedAt)}
  FROM write_guard WHERE ok AND erp_require(EXISTS (SELECT 1 FROM inserted_todo), 'ERP_PACKING_DIFFERENCE_TODO_CONFLICT')
  RETURNING ${parameters.json(row)} AS result`;
}

export function buildCompletePackingTaskTransactionQuery(input) {
  assertPackingBindings(input);
  const packingTask = normalizePackingTask(input.packingTask);
  const packages = normalizePackages(input.packages ?? []);
  const fulfillment = normalizeFulfillment(input.fulfillment);
  const orderLine = normalizeOrderLine(input.orderLine);
  const inventoryAdjustments = normalizeInventoryAdjustments(input.inventoryAdjustments ?? []);
  const inventoryLedgerEntries = normalizeInventoryLedgerEntries(input.inventoryLedgerEntries ?? []);
  const todo = normalizeTodo(input.todo);
  const todoEvent = normalizeTodoEvent(input.todoEvent);
  const operationLog = normalizeOperationLog(input.operationLog);
  if (!packingTask || !operationLog) {
    throw new Error("Packing task and operation log are required for packing completion transaction");
  }

  const parameters = createPostgresParameterBinder();
  const writeGuardCtes = buildPackingWriteGuardCtes({ packingTask, orderLine, fulfillment, createForStock: input.createForStock === true }, parameters);
  return {
    text: `
BEGIN;
WITH ${writeGuardCtes}
upserted_packing_task AS (
  ${buildUpsertPackingTaskSql(packingTask, parameters, "write_guard")}
),
inserted_packages AS (
  ${buildInsertPackagesSql(packages, parameters, "write_guard")}
),
updated_fulfillment AS (
  ${buildUpdateFulfillmentSql(fulfillment, parameters, "write_guard")}
),
updated_order_line AS (
  ${buildUpdateOrderLineSql(orderLine, parameters, "write_guard")}
),
updated_inventory_items AS (
  ${buildUpdateInventoryItemsSql(inventoryAdjustments, parameters, "write_guard")}
),
inserted_inventory_ledger_entries AS (
  ${buildInsertInventoryLedgerEntriesSql(inventoryLedgerEntries, parameters, "write_guard")}
),
inserted_todo AS (
  ${buildInsertTodoSql(todo, parameters, "write_guard")}
),
inserted_todo_event AS (
  ${buildInsertTodoEventSql(todoEvent, parameters, "inserted_todo")}
),
inserted_packing_difference AS (
  ${insertPackingDifference(input.fulfillmentException, parameters)}
),
inserted_operation_log AS (
  ${buildInsertOperationLogSql(operationLog, parameters, "write_guard")}
)
SELECT json_build_object(
  'packingTask', (SELECT result FROM upserted_packing_task),
  'packages', (SELECT COALESCE(json_agg(result ORDER BY (result->>'packageSeq')::int), '[]'::json) FROM inserted_packages),
  'fulfillment', (SELECT result FROM updated_fulfillment),
  'fulfillmentException', (SELECT result FROM inserted_packing_difference),
  'orderLine', (SELECT result FROM updated_order_line),
  'inventoryItems', (SELECT COALESCE(json_agg(result ORDER BY result->>'inventoryItemId'), '[]'::json) FROM updated_inventory_items),
  'inventoryLedgerEntries', (SELECT COALESCE(json_agg(result ORDER BY result->>'ledgerId'), '[]'::json) FROM inserted_inventory_ledger_entries),
  'todo', (SELECT result FROM inserted_todo),
  'todoEvent', (SELECT result FROM inserted_todo_event),
  'operationLogId', (SELECT id FROM inserted_operation_log)
) AS result;
COMMIT;
`.trim(),
    values: parameters.values,
  };
}

function buildProductionWriteGuardCtes({ productionTask, orderLine, inventoryAdjustments, newInventoryItem, previousQualifiedQty, disallowedStatuses, allowCreate = false, validateMachine = false, requireAssignment = false }, parameters) {
  const inventoryIds = inventoryAdjustments.map((item) => item.inventoryItemId);
  const taskStatusGuard = disallowedStatuses.length
    ? `AND task_status <> ALL(${parameters.textArray(disallowedStatuses)})`
    : "";
  const orderLineCondition = orderLine
    ? `EXISTS (
      SELECT 1 FROM locked_order_line
      WHERE revision = ${parameters.integer(orderLine.revision ?? 1)}
    )`
    : "TRUE";
  const inventoryConditions = inventoryAdjustments
    .filter((item) => item.expectedRevision !== null)
    .map(
      (item) => `erp_require(EXISTS (
      SELECT 1 FROM locked_inventory_items
      WHERE id = ${parameters.text(item.inventoryItemId)}
        AND revision = ${parameters.integer(item.expectedRevision)}
        ${item.expectedOnHandQty === null ? "" : `AND on_hand_qty = ${parameters.integer(item.expectedOnHandQty)}`}
        ${item.expectedReservedQty === null ? "" : `AND reserved_qty = ${parameters.integer(item.expectedReservedQty)}`}
    ), 'ERP_INVENTORY_CONCURRENCY_CONFLICT')`,
    )
    .join("\n    AND ");
  return `locked_production_task AS MATERIALIZED (
  SELECT id, revision, task_status, order_line_id, task_type, machine_id, published_schedule_id, planned_qty FROM production_tasks
  WHERE id = ${parameters.text(productionTask.productionTaskId)}
  FOR UPDATE
),
locked_order_line AS MATERIALIZED (
  SELECT id, revision, size, bag_color, handle_type, handle_color, style, order_type FROM order_lines
  WHERE id = ${parameters.text(orderLine?.orderLineId ?? productionTask.orderLineId)}
  FOR UPDATE
),
locked_inventory_items AS MATERIALIZED (
  SELECT id, revision, on_hand_qty, reserved_qty, handle_color, handle_color_review_required FROM inventory_items
  WHERE id = ANY(${parameters.textArray(inventoryIds)})
  FOR UPDATE
),
write_guard AS MATERIALIZED (
  SELECT erp_require(
    (
      ${allowCreate ? "NOT EXISTS (SELECT 1 FROM locked_production_task)" : "FALSE"}
      OR EXISTS (
        SELECT 1 FROM locked_production_task
        WHERE revision = ${parameters.integer(productionTask.revision ?? 1)}
        AND order_line_id = ${parameters.text(productionTask.orderLineId)}
        AND task_type = ${parameters.text(productionTask.taskType)}
        ${requireAssignment ? `AND NULLIF(btrim(machine_id), '') = ${parameters.text(productionTask.machineId)}
        AND COALESCE(btrim(published_schedule_id), '') = ${parameters.text(productionTask.publishedScheduleId)}
        AND (NULLIF(btrim(published_schedule_id), '') IS NOT NULL OR (
          task_status IN ('跨日继续', '待完工确认', '丝印中', '制袋中') AND EXISTS (
            SELECT 1 FROM workshop_reports prior
            WHERE prior.production_task_id = locked_production_task.id
              AND prior.order_line_id = locked_production_task.order_line_id
              AND prior.machine_id = locked_production_task.machine_id
              AND prior.process_type = locked_production_task.task_type
              AND prior.evidence_json->>'reportKind' = ${parameters.text("daily_progress")} AND prior.qualified_qty > 0
          )
        ))
        AND planned_qty = ${parameters.integer(productionTask.plannedQty)}
        AND task_status !~ '待排产|待排定|未排定|已取消|已作废'` : ""}
        ${taskStatusGuard}
      )
    ),
    'ERP_PRODUCTION_TASK_CONCURRENCY_CONFLICT'
  )
  AND erp_require(${orderLineCondition}, 'ERP_ORDER_LINE_CONCURRENCY_CONFLICT')
  AND erp_require(NOT EXISTS (SELECT 1 FROM locked_inventory_items item CROSS JOIN locked_order_line line
      WHERE item.handle_color_review_required OR item.handle_color IS DISTINCT FROM erp_goods_handle_key(line.bag_color, line.handle_color)),
    'ERP_INVENTORY_CONCURRENCY_CONFLICT')
  ${previousQualifiedQty === undefined ? "" : `AND erp_require(
    (SELECT COALESCE(sum(report.qualified_qty), 0) FROM workshop_reports report
      WHERE report.production_task_id = ${parameters.text(productionTask.productionTaskId)}
      AND report.evidence_json->>'reportKind' = ${parameters.text("daily_progress")}) = ${parameters.integer(previousQualifiedQty)},
    'ERP_PRODUCTION_TASK_CONCURRENCY_CONFLICT')`}
  ${newInventoryItem ? `AND erp_require(
    EXISTS (SELECT 1 FROM locked_order_line WHERE size = ${parameters.text(newInventoryItem.size)}
      AND erp_goods_color_name(bag_color) = ${parameters.text(newInventoryItem.color)} AND handle_type = ${parameters.text(newInventoryItem.handle)}
      AND erp_goods_handle_key(bag_color, handle_color) = ${parameters.text(newInventoryItem.handleColor ?? "")}
      AND style = ${parameters.text(newInventoryItem.style)}
      AND order_type = ANY(${parameters.textArray(["stock", "stock_plain", "stock_printed", "laminated_plain", "laminated_printed", "replenishment", "现货", "现货有货", "现货缺货", "现货通货", "标准通货", "印刷通货"])}))
    AND EXISTS (SELECT 1 FROM standard_colors WHERE id = ${parameters.text(newInventoryItem.standardColorId)} AND erp_goods_color_name(name) = ${parameters.text(newInventoryItem.color)} AND enabled = true)
    AND NOT EXISTS (SELECT 1 FROM inventory_items item LEFT JOIN standard_colors color ON color.id = item.standard_color_id
      WHERE item.id = ${parameters.text(newInventoryItem.id)} OR item.inventory_key = ${parameters.text(newInventoryItem.inventoryKey)}
      OR (item.size = ${parameters.text(newInventoryItem.size)} AND erp_goods_color_name(color.name) = ${parameters.text(newInventoryItem.color)}
        AND item.handle_type = ${parameters.text(newInventoryItem.handle)} AND item.style = ${parameters.text(newInventoryItem.style)}
        AND item.handle_color = ${parameters.text(newInventoryItem.handleColor ?? "")}
        AND item.inventory_state NOT LIKE '%待处理%' AND item.inventory_state NOT LIKE '%报废%')),
    'ERP_INVENTORY_CONCURRENCY_CONFLICT')` : ""}
  ${validateMachine ? `AND erp_require(EXISTS (SELECT 1 FROM machines WHERE id = ${parameters.text(productionTask.machineId)} AND enabled = true AND status = 'active' AND machine_type = ${parameters.text(productionTask.taskType === "制袋" ? "bag_making" : productionTask.taskType === "丝印" ? "screen_printing" : "unsupported")} FOR SHARE), 'ERP_PRODUCTION_MACHINE_NOT_AVAILABLE_CONFLICT')` : ""}
  ${inventoryConditions ? `AND ${inventoryConditions}` : ""} AS ok
),`;
}

function buildProductionExceptionResolutionWriteGuardCtes({ productionTask, productionException, todo }, parameters) {
  return `locked_production_task AS MATERIALIZED (
  SELECT id, revision, task_status, order_line_id, task_type FROM production_tasks
  WHERE id = ${parameters.text(productionTask.productionTaskId)}
  FOR UPDATE
),
locked_production_exception AS MATERIALIZED (
  SELECT id, production_task_id, status FROM production_exception_records
  WHERE id = ${parameters.text(productionException.productionExceptionId)}
  FOR UPDATE
),
locked_todo AS MATERIALIZED (
  SELECT id, ref_type, ref_id FROM todos
  WHERE id = ${parameters.text(todo.id)}
  FOR UPDATE
),
write_guard AS MATERIALIZED (
  SELECT erp_require(
    EXISTS (
      SELECT 1 FROM locked_production_task
      WHERE revision = ${parameters.integer(productionTask.revision ?? 1)}
        AND task_status <> ALL(${parameters.textArray(["已完成", "已作废"])})
    ),
    'ERP_PRODUCTION_TASK_CONCURRENCY_CONFLICT'
  )
  AND erp_require(
    EXISTS (
      SELECT 1 FROM locked_production_exception
      WHERE production_task_id = ${parameters.text(productionTask.productionTaskId)}
        AND status <> ALL(${parameters.textArray(["已恢复生产", "已作废"])})
    ),
    'ERP_PRODUCTION_EXCEPTION_CONCURRENCY_CONFLICT'
  )
  AND erp_require(
    EXISTS (
      SELECT 1 FROM locked_todo
      WHERE ref_type = 'production_task'
        AND ref_id = ${parameters.text(productionTask.productionTaskId)}
    ),
    'ERP_TODO_CONCURRENCY_CONFLICT'
  ) AND erp_require(
    ${parameters.boolean(productionException.resolutionCode !== "继续生产" || productionTask.taskStatus === "异常暂停")}
    OR NOT EXISTS (SELECT 1 FROM production_exception_records WHERE production_task_id = ${parameters.text(productionTask.productionTaskId)} AND id <> ${parameters.text(productionException.productionExceptionId)} AND continuation_mode = '暂停等确认' AND status NOT IN ('已恢复生产', '已作废')),
    'PRODUCTION_EXCEPTION_STILL_BLOCKED'
  ) AS ok
),`;
}

function buildPackingWriteGuardCtes({ packingTask, orderLine, fulfillment, createForStock }, parameters) {
  const orderLineCondition = orderLine
    ? `EXISTS (SELECT 1 FROM locked_order_line WHERE revision = ${parameters.integer(orderLine.revision ?? 1)})`
    : "TRUE";
  const fulfillmentCondition = fulfillment
    ? `EXISTS (SELECT 1 FROM locked_fulfillment WHERE revision = ${parameters.integer(fulfillment.revision ?? 1)} AND order_line_id = ${parameters.text(packingTask.orderLineId)} AND status NOT IN ('已交付','已取消','已作废','已出库','已拉走','配送中') AND physical_outbound_at IS NULL AND final_delivery_at IS NULL AND delivered_at IS NULL AND loaded_at IS NULL)`
    : "TRUE";
  return `locked_packing_task AS MATERIALIZED (
  SELECT id, revision, status, order_line_id, planned_qty FROM packing_tasks
  WHERE id = ${parameters.text(packingTask.packingTaskId)}
  FOR UPDATE
),
locked_order_line AS MATERIALIZED (
  SELECT id, revision, order_type, line_status, qty_basis FROM order_lines
  WHERE id = ${parameters.text(orderLine?.orderLineId ?? packingTask.orderLineId)}
  FOR UPDATE
),
locked_fulfillment AS MATERIALIZED (
  SELECT id, revision, order_line_id, status, physical_outbound_at, final_delivery_at, delivered_at, loaded_at FROM fulfillment_records
  WHERE id = ${parameters.text(fulfillment?.fulfillmentId ?? "")}
  FOR UPDATE
),
write_guard AS MATERIALIZED (
  SELECT erp_require(
    EXISTS (
      SELECT 1 FROM locked_packing_task
      WHERE revision = ${parameters.integer(packingTask.revision ?? 1)}
        AND order_line_id = ${parameters.text(packingTask.orderLineId)}
        AND (NOT EXISTS (SELECT 1 FROM locked_order_line WHERE qty_basis='incoming_rolls')
          OR planned_qty >= ${parameters.integer(packingTask.actualPackedQty)})
        AND status <> '已完成'
    ) OR (${parameters.boolean(createForStock === true)} AND NOT EXISTS (SELECT 1 FROM locked_packing_task)
      AND ${parameters.text(packingTask.packingTaskId)} = 'PKT-F-' || ${parameters.text(fulfillment?.fulfillmentId ?? "")}
      AND EXISTS (SELECT 1 FROM locked_order_line WHERE line_status NOT IN ('待排产','待生产') AND order_type IN ('stock','stock_plain','stock_printed','laminated_plain','laminated_printed','replenishment','现货','现货有货','现货缺货','现货通货','标准通货','印刷通货'))
      AND EXISTS (SELECT 1 FROM locked_fulfillment WHERE order_line_id=${parameters.text(packingTask.orderLineId)} AND physical_outbound_at IS NULL AND final_delivery_at IS NULL AND status IN ('待出库','待库房备货','已备货','待打印标签'))
      AND NOT EXISTS (SELECT 1 FROM packing_tasks WHERE order_line_id=${parameters.text(packingTask.orderLineId)})
      AND NOT EXISTS (SELECT 1 FROM packages WHERE fulfillment_id=${parameters.text(fulfillment?.fulfillmentId ?? "")})),
    'ERP_PACKING_TASK_CONCURRENCY_CONFLICT'
  )
  AND erp_require(${orderLineCondition}, 'ERP_ORDER_LINE_CONCURRENCY_CONFLICT')
  AND erp_require(${fulfillmentCondition}, 'ERP_FULFILLMENT_CONCURRENCY_CONFLICT') AS ok
),`;
}

function buildProductionScheduleDecisionCtes(decisionRecord, attachmentLinks, parameters) {
  return `superseded_business_decision AS (
  ${buildSupersedeBusinessDecisionCte(decisionRecord, parameters, "write_guard")}
),
inserted_business_decision AS (
  ${buildInsertBusinessDecisionCte(decisionRecord, parameters, "write_guard")}
),
inserted_business_decision_attachment_links AS (
  ${buildBusinessDecisionAttachmentLinksCte(attachmentLinks, parameters, "inserted_business_decision")}
)`;
}

function applyBusinessDecisionWorkspaceMutation(workspace, businessDecision, attachmentLinks = []) {
  const decision = normalizeDecisionRecord(businessDecision);
  if (!workspace || !decision) return;
  workspace.businessDecisionRecords = [
    decision,
    ...(workspace.businessDecisionRecords ?? []).filter(
      (record) => String(record?.id ?? record?.businessDecisionId ?? "").trim() !== decision.id,
    ),
  ];
  for (const link of Array.isArray(attachmentLinks) ? attachmentLinks : []) {
    const linkId = String(link?.id ?? "").trim();
    workspace.attachmentLinks = [
      link,
      ...(workspace.attachmentLinks ?? []).filter((record) => String(record?.id ?? "").trim() !== linkId),
    ];
  }
}

function upsertProductionScheduleRecord(workspace, value) {
  const record = normalizeProductionScheduleRecord(value);
  if (!workspace || !record) return;
  workspace.productionScheduleRecords = [
    record,
    ...(workspace.productionScheduleRecords ?? []).filter(
      (item) =>
        String(item?.scheduleRecordId ?? item?.id ?? "").trim() !== record.scheduleRecordId &&
        !(
          String(item?.machineId ?? item?.machine_id ?? "").trim() === record.machineId &&
          String(item?.productionTaskId ?? item?.production_task_id ?? "").trim() === record.productionTaskId
        ),
    ),
  ];
}

function contractError(code) {
  return Object.assign(new Error(code), {
    code,
    statusCode: 409
  });
}
function assertPackingBindings(input) {
  const task = input.packingTask;
  const lineId = task?.orderLineId;
  const packages = input.packages ?? [];
  const fulfillmentId = input.fulfillment?.fulfillmentId ?? input.fulfillment?.id;
  const savedFulfillment = (input.workspace?.fulfillments ?? []).find(f => (f.fulfillmentId ?? f.id) === fulfillmentId);
  if (savedFulfillment && Number(savedFulfillment.revision ?? 1) !== Number(input.fulfillment?.revision ?? 1)) throw contractError("ERP_FULFILLMENT_CONCURRENCY_CONFLICT");
  if (savedFulfillment && (["已交付","已取消","已作废","已出库","已拉走","配送中"].includes(savedFulfillment.status) || savedFulfillment.physicalOutboundAt || savedFulfillment.finalDeliveryAt || savedFulfillment.deliveredAt || savedFulfillment.loadedAt)) throw contractError("ERP_FULFILLMENT_CONCURRENCY_CONFLICT");
  if (packages.some(p => (input.workspace?.packages ?? []).some(existing => (existing.packageId ?? existing.id) === p.packageId))) throw contractError("PACKING_PACKAGE_ID_ALREADY_EXISTS");
  const existing = (input.workspace?.packingTasks ?? []).find(t => (t.id ?? t.packingTaskId) === task?.packingTaskId);
  if (existing?.status === "已完成") throw contractError("ERP_PACKING_TASK_CONCURRENCY_CONFLICT");
  if (existing && (existing.orderLineId ?? existing.lineId) !== lineId || input.orderLine && (input.orderLine.orderLineId ?? input.orderLine.id) !== lineId || input.fulfillment && input.fulfillment.orderLineId !== lineId) throw contractError("PACKING_TASK_BINDING_MISMATCH");
  if (!Number.isSafeInteger(task?.actualPackedQty) || task.actualPackedQty <= 0 || !packages.length || new Set(packages.map(p => p.packageId)).size !== packages.length || new Set(packages.map(p => p.packageSeq)).size !== packages.length || packages.some(p => !Number.isSafeInteger(p.packedQty) || p.packedQty <= 0 || p.orderLineId !== lineId || (p.fulfillmentId ?? "") !== (input.fulfillment?.fulfillmentId ?? input.fulfillment?.id ?? "")) || packages.reduce((sum, p) => sum + p.packedQty, 0) !== task.actualPackedQty) throw contractError("PACKING_PACKAGE_QUANTITY_MISMATCH");
}

function assertProductionStage(input) {
  const task = input.productionTask;
  const existing = (input.workspace?.productionTasks ?? []).find(t => (t.productionTaskId ?? t.id) === task?.productionTaskId);
  if (existing && (["已完成","异常暂停","数量差异待处理","已作废"].includes(existing.taskStatus ?? existing.status) || existing.taskType !== task.taskType)) throw contractError("ERP_PRODUCTION_TASK_CONCURRENCY_CONFLICT");
  const lineId = task?.orderLineId;
  if (input.workshopReport?.processType !== task?.taskType || input.workshopReport?.orderLineId !== lineId || (input.orderLine && (input.orderLine.orderLineId ?? input.orderLine.id) !== lineId)) throw contractError("PRODUCTION_TASK_BINDING_MISMATCH");
  // 外加工印刷: printing is the final process — packing next, no bag-making task, no stock.
  const externalPrint = normalizeOrderType(input.orderLine?.orderType) === "external_print";
  const noStockEffects = !input.newInventoryItem && !(input.inventoryAdjustments ?? []).length && !(input.inventoryReservations ?? []).length && !(input.inventoryLedgerEntries ?? []).length;
  const createdItem = input.newInventoryItem;
  const original = input.workspace?.orderLines?.find(row => (row.orderLineId ?? row.id) === lineId) ?? input.orderLine;
  const handleKey = finishedHandleKey(original);
  const adjusted = (input.inventoryAdjustments ?? []).map(change => (input.workspace?.inventories ?? [])
    .find(item => (item.inventoryItemId ?? item.id) === change.inventoryItemId));
  if ([createdItem, ...adjusted].some(item => item && (handleKey === null || item.handleColorReviewRequired || finishedHandleKey(item) !== handleKey))) {
    throw contractError("ERP_INVENTORY_CONCURRENCY_CONFLICT");
  }
  if (createdItem && (task.taskType !== "制袋" || !isStockOrderType(input.orderLine?.orderType)
    || createdItem.onHandQty !== input.workshopReport?.qualifiedQty
    || createdItem.reservedQty !== (isReplenishmentRow(input.orderLine) ? 0 : input.workshopReport?.qualifiedQty)
    || createdItem.waitingPickupLockedQty !== 0 || createdItem.pendingHandlingQty !== 0
    || (input.inventoryAdjustments ?? []).length)) throw contractError("PRODUCTION_PROCESS_EFFECT_MISMATCH");
  if (task?.taskType === "丝印" && externalPrint && (!noStockEffects || !input.packingTask || input.downstreamProductionTask)) throw contractError("PRODUCTION_PROCESS_EFFECT_MISMATCH");
  // Only an external print ordered by incoming rolls gets its price at completion.
  if ((input.priceSnapshots ?? []).length && (!externalPrint || task?.taskType !== "丝印"
    || String(input.orderLine?.qtyBasis ?? "") !== "incoming_rolls"
    || input.priceSnapshots.some((row) => row.orderLineId !== lineId || row.chargeableQty !== input.workshopReport?.qualifiedQty))) throw contractError("PRODUCTION_PROCESS_EFFECT_MISMATCH");
  if (task?.taskType === "丝印" && !externalPrint && (!noStockEffects || input.packingTask || !input.downstreamProductionTask)) throw contractError("PRODUCTION_PROCESS_EFFECT_MISMATCH");
  const next = input.downstreamProductionTask;
  if (next && (task.taskType !== "丝印" || next.taskType !== "制袋" || next.orderLineId !== lineId || next.plannedQty !== input.workshopReport.qualifiedQty || (input.workspace?.productionTasks ?? []).some(t => (t.id ?? t.productionTaskId) === next.productionTaskId))) throw contractError("PRODUCTION_DOWNSTREAM_TASK_CONFLICT");
}

function assertNewWorkshopReport(input) {
 const reportId = input.workshopReport?.reportId;
 if ((input.workspace?.workshopReports ?? []).some(report => (report.reportId ?? report.id) === reportId)) throw contractError("PRODUCTION_REPORT_ALREADY_EXISTS");
}

// 按来料卷数下单的外加工：印完按实际数量定价的快照（负责人 2026-11-03）。只允许这一种类型。
function normalizeActualPrintPriceSnapshot(row = {}) {
  const snapshot = {
    priceSnapshotId: String(row.priceSnapshotId ?? row.id ?? "").trim(),
    orderLineId: String(row.orderLineId ?? "").trim(),
    snapshotType: String(row.snapshotType ?? "").trim(),
    versionNo: Number(row.versionNo ?? 1),
    printPrice: Number(row.printPrice),
    chargeableQty: Number(row.chargeableQty),
    finalAmount: Number(row.finalAmount),
    createdBy: String(row.createdBy ?? "").trim(),
    createdAt: String(row.createdAt ?? "").trim(),
    sourceEvidence: row.sourceEvidence && typeof row.sourceEvidence === "object" ? row.sourceEvidence : {},
  };
  if (!snapshot.priceSnapshotId || !snapshot.orderLineId || snapshot.snapshotType !== "actual_print_quantity"
    || !(snapshot.printPrice > 0) || !Number.isSafeInteger(snapshot.chargeableQty) || snapshot.chargeableQty < 1
    || !Number.isFinite(snapshot.finalAmount) || snapshot.finalAmount < 0) throw contractError("PRODUCTION_PROCESS_EFFECT_MISMATCH");
  return snapshot;
}

function buildInsertActualPrintPriceSnapshotsSql(snapshots, parameters) {
  if (!snapshots.length) return "SELECT NULL::json AS result WHERE false";
  const values = snapshots.map((row) => `(
    ${parameters.text(row.priceSnapshotId)}, ${parameters.text(row.orderLineId)}, ${parameters.text(row.snapshotType)},
    ${parameters.integer(row.versionNo)}, 0::numeric, ${parameters.number(row.printPrice)}, 0::numeric, 0::numeric,
    ${parameters.integer(row.chargeableQty)}, ${parameters.number(row.finalAmount)}, ${parameters.nullableText(row.createdBy)},
    ${parameters.timestamp(row.createdAt)}, ${parameters.text(JSON.stringify(row.sourceEvidence))}::jsonb
  )`).join(",\n");
  return `INSERT INTO price_snapshots (
  id, order_line_id, snapshot_type, version_no, bag_price, print_price, other_fee, adjustment_amount,
  chargeable_qty, final_amount, created_by, created_at, source_evidence_json
) SELECT input.* FROM (VALUES ${values}) AS input(
  id, order_line_id, snapshot_type, version_no, bag_price, print_price, other_fee, adjustment_amount,
  chargeable_qty, final_amount, created_by, created_at, source_evidence_json
) CROSS JOIN write_guard AS guard
WHERE guard.ok
RETURNING json_build_object('priceSnapshotId', id, 'orderLineId', order_line_id, 'snapshotType', snapshot_type,
  'printPrice', print_price, 'chargeableQty', chargeable_qty, 'finalAmount', final_amount) AS result`;
}
