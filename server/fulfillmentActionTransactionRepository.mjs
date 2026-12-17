import { orderBillFilterSql } from "./services/orderStatementScope.mjs";
import { verifiedRollBatchSql } from "./services/incomingRollShipment.mjs";
import { matchesDeliveryPeriod, deliveryPeriodGuardSql } from "./services/customerStatementPeriod.mjs";
import {
  createLocalNoteCorrectionMethods, createPostgresNoteCorrectionMethods, netDeductedFulfillmentQuantity,
  netDeductedFulfillmentQuantitySql, operationalPaperNetDeduction,
} from "./fulfillmentNoteCorrectionTransaction.mjs";
import { directProductionOrderTypeAliases, isDirectProductionOrderType } from "../shared/orderRouting.js";
import { availableFinishedGoodsQty, isEligibleFinishedGoods, finishedHandleKey } from "../shared/finishedGoodsAvailability.js";
import { eligibleFinishedGoodsSql } from "./finishedGoodsAvailabilitySql.mjs";
import { AUTO_QUANTITY_TOLERANCE_RATE } from "../shared/quantityTolerance.js";
// P2-05: produced orders whose outbound may differ from the plan by up to 1% without an office decision.
const PRODUCTION_MADE_ORDER_TYPE_ALIASES = directProductionOrderTypeAliases();
import { hasVoidedNoteSource } from "./services/queuedFulfillmentNoteReadiness.mjs";
import { fulfillmentNoteReadinessSql } from "./fulfillmentNoteReadinessSql.mjs";
import { fulfillmentNoteReadiness, noteDocumentTypes, stockPreparationAction } from "../shared/fulfillmentNoteReadiness.js";
import { invalidPackageStatuses, packageAnchorId } from "../shared/packageContents.js";
import { deliveryMethods, outboundPackageEvidence, outboundPackageLabels } from "./services/outboundPackageEvidence.mjs";
import { captureWarehouseInstruction, mayReportDeductedPaperMismatchBeforeHandoff, resolveWarehouseInstructionQuantity } from "./services/warehouseInstructionQuantityService.mjs";
import { isReleasableInventoryReservation, releasableInventoryReservationStatuses } from "./services/inventoryReservationPolicyService.mjs";
import { acceptsWorkspaceRecordVersion } from "./workspaceRecordVersion.mjs";
import { hasTrustedWarehousePaper } from "../shared/warehousePaperTrust.js";
import {buildPrintTodoCompletionCtes,completeLocalPrintTodos,printTodoCompletionResultSql} from "./fulfillmentPrintTodoCompletion.mjs";
import { matchesDeliveryEvidenceSnapshot } from "../shared/deliveryEvidenceSnapshot.js";
import { buildPrintTodoRecoveryCtes, recoverLocalPrintTodo, printTodoRecoveryResultSql } from "./fulfillmentPrintTodoRecovery.mjs";
import { isFulfillmentPrintAction, readFulfillmentPrintCurrentState, mergeFulfillmentPrintCurrentState } from "./fulfillmentPrintCurrentState.mjs";
import { assertFulfillmentPrintReplay } from "./fulfillmentPrintRequest.mjs";
import { createPostgresParameterBinder } from "./postgresSqlParameters.mjs";
import { captureLegacyPrintOrderPrice } from "./services/fulfillmentPrintPricingService.mjs";
import { captureFulfillmentBillingSnapshot, buildFulfillmentBillingSnapshotGuard } from "./services/fulfillmentBillingSnapshotService.mjs";
import { createPostgresTransactionExecutor } from "./postgresTransactionExecutor.mjs";
import {
  buildIdempotencyRequestHash,
  buildIdempotencyConflictError,
  buildPostgresIdempotencyRequest,
  normalizeIdempotencyKey,
  resolveRepositoryIdempotencyKey,
} from "./idempotency.mjs";
import { normalizePrintJobRecord, printJobJsonExpression } from "./printJobRepository.mjs";
import { resolveStoreMode } from "./storeMode.mjs";
import {
  buildBusinessDecisionAttachmentLinksCte,
  buildInsertBusinessDecisionCte,
  buildSupersedeBusinessDecisionCte,
  normalizeDecisionRecord,
} from "./businessDecisionEvidenceRepository.mjs";

export function createFulfillmentActionTransactionRepository(options = {}) {
  const mode = resolveStoreMode({
    explicitMode: options.mode,
    envKeys: ["ERP_FULFILLMENT_ACTION_TRANSACTION_STORE", "ERP_FULFILLMENT_STORE"],
    runtimeMode: options.runtimeMode,
    allowLocalFixture: options.allowLocalFixture,
  });
  if (mode === "postgres") {
    return createPostgresFulfillmentActionTransactionRepository({
      databaseUrl:
        options.databaseUrl ?? process.env.ERP_FULFILLMENT_DATABASE_URL ?? process.env.DATABASE_URL ?? process.env.PGURL,
      queryJson: options.queryJson,
      transactionJson: options.transactionJson,
      idempotentTransactionJson: options.idempotentTransactionJson,
      postgresClient: options.postgresClient,
    });
  }
  if (mode === "local") return createLocalFulfillmentActionTransactionRepository();
  throw new Error(`Unsupported fulfillment action transaction repository mode: ${mode}`);
}

export function createLocalFulfillmentActionTransactionRepository() {
  return {
    kind: "local_memory",
    // 负责人 2026-11-12：送货单 / 自提单作废重打。
    ...createLocalNoteCorrectionMethods(),
    findCarrierHandoffReplay({ workspace, payload, idempotencyKey }) {
      return resolveExactActionReplay((workspace.operationIdempotencyRecords ?? []).find(row => row.scope === "fulfillment.confirm_carrier_final_handoff" && row.idempotencyKey === normalizeIdempotencyKey(idempotencyKey)), payload, payload.fulfillmentId);
    },
    findWarehouseExecutionReplay({ workspace, fulfillmentId, body, operatorId }) {
      return resolveExactActionReplay((workspace.operationIdempotencyRecords ?? []).find(row => row.scope === "fulfillment.record_warehouse_outbound_execution" && row.idempotencyKey === normalizeIdempotencyKey(body.idempotencyKey)), { ...body, operatorId }, fulfillmentId);
    },
    findStockPreparationReplay({ workspace, payload }) {
      return resolveExactActionReplay((workspace.operationIdempotencyRecords ?? []).find(row => row.scope === `fulfillment.${stockPreparationAction}`
        && row.idempotencyKey === normalizeIdempotencyKey(payload.idempotencyKey)), payload, payload.fulfillmentId);
    },
    findFulfillmentPrintReplay({ workspace, ...request }) {
      const key = normalizeIdempotencyKey(request.body.idempotencyKey);
      if (!key) return null;
      const existing = (workspace.operationIdempotencyRecords ?? []).find(record =>
        record.scope === "fulfillment.print_fulfillment" && record.idempotencyKey === key);
      if (!existing) return null;
      const saved = normalizeFulfillmentActionTransactionResult(cloneJson(existing.response));
      if (!saved.printJob) {
        const log = (workspace.operationLogs ?? []).find(record => record.id === `${saved.operationLogId}-PRINT-JOB`
          && record.action === "create_print_job" && record.targetType === "print_job");
        if (log?.after) {
          saved.printJob = normalizePrintJobRecord({ ...log.after, operationLogId: log.id });
          saved.printJobOperationLogId = log.id;
        }
      }
      assertFulfillmentPrintReplay(existing, saved, request);
      return { ...saved, replayed: true };
    },
    findPrintVoidReplay({ workspace, printRecordId, body, operatorId }) {
      const key = normalizeIdempotencyKey(body.idempotencyKey);
      if (!key) return null;
      const existing = (workspace.operationIdempotencyRecords ?? []).find(record =>
        record.scope === "fulfillment.void_print_record" && record.idempotencyKey === key);
      return resolvePrintVoidReplay(existing, { printRecordId, body, operatorId });
    },

    findDriverExceptionResolutionReplay({workspace,body,operatorId}) {
      const key=normalizeIdempotencyKey(body.idempotencyKey);
      const existing=(workspace?.operationIdempotencyRecords ?? []).find(item=>item.scope === "fulfillment.resolve_driver_delivery_exception" && item.idempotencyKey === key);
      return resolveDriverResolutionReplay(existing,body,operatorId);
    },
    recordFulfillmentAction(requestedInput) {
      const input = consumeFulfillmentActionDecision(requestedInput);
      if (input.quantityVarianceResolution || input.decisionRecord) {
        return commitLocalFulfillmentDecision(input);
      }
      return commitLocalFulfillmentAction(input);
    },
  };
}

function consumeFulfillmentActionDecision(input) {
  if (!input.decision) return input;
  return {
    ...input,
    fulfillment: input.fulfillment
      ? { ...input.fulfillment, status: input.decision.nextStatus }
      : input.fulfillment,
    operationLog: input.operationLog
      ? { ...input.operationLog, action: input.decision.auditAction }
      : input.operationLog,
  };
}

const localFulfillmentWorkspaceKeys = Object.freeze([
  "fulfillments",
  "printRecords",
  "printJobs",
  "paperOutboundDocuments",
  "warehouseOutboundExecutions",
  "packages",
  "fulfillmentExceptions",
  "inventoryReservations",
  "inventories",
  "inventoryLedgers",
  "statements",
  "statementLines",
  "todos",
  "todoEvents",
  "operationLogs",
  "operationIdempotencyRecords",
]);

function commitLocalFulfillmentAction(input) {
  const workspace = input.workspace;
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const scope = `fulfillment.${input.operationLog?.action || "action"}`;
  const requestHash = idempotencyKey ? buildIdempotencyRequestHash(input.idempotencyPayload ?? {}) : "";
  const existing = (workspace?.operationIdempotencyRecords ?? []).find(
    (record) => record.scope === scope && record.idempotencyKey === idempotencyKey,
  );
  if (existing) {
    if (existing.requestHash !== requestHash) {
      const error = new Error("The idempotency key was already used with different request content.");
      error.statusCode = 409;
      error.code = "IDEMPOTENCY_KEY_REUSED";
      throw error;
    }
    return { ...cloneJson(existing.response), replayed: true };
  }

  if (isFulfillmentPrintAction(input.operationLog?.action)) {
    for (const log of [input.operationLog, input.printJobOperationLog].filter(Boolean)) {
      if ((workspace.operationLogs ?? []).some(existing => existing.id === log.id)) {
        throw new Error("Print audit identity already exists");
      }
    }
  }
  assertDriverResolutionInput(input);
  const stagedWorkspace = stageLocalFulfillmentWorkspace(workspace);
  assertLocalFulfillmentOperationalBounds(input);
  if (input.statementCandidate?.periodEvidence && !matchesDeliveryPeriod(workspace, input.statementCandidate)) {
    throw fulfillmentConflict(input.fulfillment.revision);
  }
  assertLocalOutboundInventoryConservation(input);
  assertLocalPrintPricingSnapshot(input);
  const beforeDriverResolution = input.operationLog?.action === "resolve_driver_delivery_exception" ? (workspace.fulfillments ?? []).find(item=>(item.id ?? item.fulfillmentId)===(input.fulfillment.id ?? input.fulfillment.fulfillmentId)) : null;
  const fulfillment = commitLocalFulfillmentRevision(stagedWorkspace, beforeDriverResolution ? {...beforeDriverResolution,status:input.fulfillment.status,driverStatus:input.fulfillment.status,exceptionReason:input.fulfillment.exceptionReason,exceptionReasonCode:input.fulfillment.exceptionReasonCode,exceptionOccurredAt:input.fulfillment.exceptionOccurredAt} : input.fulfillment);
  const transaction = normalizeFulfillmentActionTransactionResult({
    fulfillment,
    printRecord: input.printRecord ?? null,
    printJob: input.printJob ?? null,
    paperOutboundDocument: input.paperOutboundDocument ?? null,
    warehouseOutboundExecution: input.warehouseOutboundExecution ?? null,
    packages: input.packages ?? [],
    fulfillmentException: input.fulfillmentException ?? null,
    inventoryReservations: input.inventoryReservations ?? [],
    inventoryLedgerEntries: input.inventoryLedgerEntries ?? [],
    statement: input.statementCandidate?.statement ?? null,
    statementLine: input.statementCandidate?.statementLine ?? null,
    todo: input.todo ?? null,
    operationLogId: input.operationLog?.id ?? "",
    printJobOperationLogId: input.printJobOperationLog?.id ?? "",
  });
  applyFulfillmentActionWorkspaceMutation({
    workspace: stagedWorkspace,
    fulfillment,
    printRecord: input.printRecord ?? null,
    printJob: input.printJob ?? null,
    paperOutboundDocument: input.paperOutboundDocument ?? null,
    warehouseOutboundExecution: input.warehouseOutboundExecution ?? null,
    packages: input.packages ?? [],
    fulfillmentException: input.fulfillmentException ?? null,
    inventoryReservations: input.inventoryReservations ?? [],
    inventoryLedgerEntries: input.inventoryLedgerEntries ?? [],
    inventoryAdjustments: input.inventoryAdjustments ?? [],
    statement: input.statementCandidate?.statement ?? null,
    statementLine: input.statementCandidate?.statementLine ?? null,
    todo: input.todo ?? null,
    operationLog: input.operationLog,
    printJobOperationLog: input.printJobOperationLog,
  });
  const response = { ...transaction, replayed: false };
  response.completedPrintTodos = completeLocalPrintTodos(input, stagedWorkspace);
  response.recoveredPrintTodos = recoverLocalPrintTodo(input, stagedWorkspace);
  if (idempotencyKey) {
    stagedWorkspace.operationIdempotencyRecords.unshift({
      scope,
      idempotencyKey,
      requestHash,
      response: cloneJson(response),
    });
  }
  for (const key of localFulfillmentWorkspaceKeys) workspace[key] = stagedWorkspace[key];
  return response;
}

function stageLocalFulfillmentWorkspace(workspace) {
  const staged = { ...workspace };
  for (const key of localFulfillmentWorkspaceKeys) staged[key] = cloneJson(workspace?.[key] ?? []);
  return staged;
}

function commitLocalFulfillmentDecision(input) {
  const decisionRecord = normalizeDecisionRecord(input.decisionRecord);
  const resolution = normalizeQuantityVarianceResolution(input.quantityVarianceResolution);
  if (!decisionRecord || !resolution) {
    throw new Error("A business decision and quantity variance resolution are required");
  }
  const committed = input.workspace.businessDecisionEvidenceRepository.commitDecisionBundle({
    workspace: input.workspace,
    decisionRecord,
    attachmentLinks: input.attachmentLinks,
    operationLog: input.operationLog,
    idempotencyScope: "fulfillment.quantity_variance.resolve",
    idempotencyKey: input.idempotencyKey,
    idempotencyPayload: input.idempotencyPayload,
    applyBusinessMutation(stagedWorkspace) {
      const fulfillment = commitLocalFulfillmentRevision(stagedWorkspace, input.fulfillment);
      const transaction = normalizeFulfillmentActionTransactionResult({
        fulfillment,
        fulfillmentException: input.fulfillmentException ?? null,
        quantityVarianceResolution: resolution,
        todo: input.todo ?? null,
        businessDecision: decisionRecord,
        operationLogId: input.operationLog?.id ?? "",
      });
      applyFulfillmentActionWorkspaceMutation({
        workspace: stagedWorkspace,
        fulfillment,
        fulfillmentException: input.fulfillmentException ?? null,
        todo: input.todo ?? null,
      });
      stagedWorkspace.fulfillmentQuantityVarianceResolutions = upsertById(
        stagedWorkspace.fulfillmentQuantityVarianceResolutions ?? [],
        resolution,
      );
      return {
        commitKeys: ["fulfillments", "fulfillmentExceptions", "todos", "fulfillmentQuantityVarianceResolutions"],
        result: transaction,
      };
    },
  });
  return {
    ...committed.businessResult,
    businessDecision: committed.businessDecision,
    replayed: committed.replayed === true,
  };
}

function commitLocalFulfillmentRevision(workspace, fulfillment) {
  if (!fulfillment) return fulfillment;
  const fulfillmentId = String(fulfillment.fulfillmentId ?? fulfillment.id ?? "").trim();
  const persisted = (workspace?.fulfillments ?? []).find(
    (item) => String(item.fulfillmentId ?? item.id ?? "").trim() === fulfillmentId,
  );
  const expectedRevision = Math.max(1, toFiniteInteger(fulfillment.revision ?? persisted?.revision ?? 1));
  if (persisted && Math.max(1, toFiniteInteger(persisted.revision ?? 1)) !== expectedRevision) {
    throw fulfillmentConflict(persisted.revision);
  }
  return { ...fulfillment, revision: expectedRevision + 1 };
}

function fulfillmentConflict(currentRevision) {
  const error = new Error("出库任务已被另一位办公室人员更新，请刷新后重新确认。");
  error.statusCode = 409;
  error.code = "BUSINESS_WRITE_CONFLICT";
  error.details = { currentRevision: Math.max(1, toFiniteInteger(currentRevision ?? 1)) };
  return error;
}

export function createPostgresFulfillmentActionTransactionRepository(options = {}) {
  const { idempotentTransactionJson, queryJson } = createPostgresTransactionExecutor(options);

  const recordFulfillmentAction = async (requestedInput) => {
    const input = consumeFulfillmentActionDecision(requestedInput);
    const query = buildRecordFulfillmentActionTransactionQuery(input);
    const fulfillmentId = input.fulfillment?.fulfillmentId ?? input.fulfillment?.id ?? "";
    const idempotencyRequest = buildPostgresIdempotencyRequest({
      scope: `fulfillment.${input.operationLog?.action || "action"}`,
      idempotencyKey: resolveRepositoryIdempotencyKey(input.idempotencyKey, input.operationLog?.id),
      payload: input.idempotencyPayload ?? buildFulfillmentActionIdempotencyPayload(input),
      operatorId: input.operationLog?.operatorId,
      targetType: "fulfillment",
      targetId: fulfillmentId,
      resourceLocks: [
        `fulfillment:${fulfillmentId}`,
        ...((packageAnchorId((input.workspace?.fulfillments??[]).find(f=>(f.fulfillmentId??f.id)===fulfillmentId))||packageAnchorId(input.fulfillment)) ? [`packing-group:${packageAnchorId((input.workspace?.fulfillments??[]).find(f=>(f.fulfillmentId??f.id)===fulfillmentId))||packageAnchorId(input.fulfillment)}`] : []),
        ...((input.statementCandidate?.periodEvidence || input.finalDeliveryTimeEvidence)
          ? [`carrier-billing-customer:${input.statementCandidate?.periodEvidence?.customerId ?? input.finalDeliveryTimeEvidence.customerId}`] : []),
        ...((input.printRecord || input.printJob || input.paperOutboundDocument) ? [`order-line:${input.fulfillment?.orderLineId ?? input.fulfillment?.lineId ?? ""}`] : []),
        ...(checksOutboundInventory(input) ? [`order-line:${input.fulfillment?.orderLineId ?? input.fulfillment?.lineId ?? ""}`] : []),
        ...((input.statementCandidate?.billingSnapshot ?? input.printBillingSnapshot) ? [`order-line:${(input.statementCandidate?.billingSnapshot ?? input.printBillingSnapshot).orderLineId}`] : []),
        ...(input.paperOutboundDocument?.paperOutboundDocumentId ?? input.paperOutboundDocument?.id
          ? [`paper-outbound:${input.paperOutboundDocument.paperOutboundDocumentId ?? input.paperOutboundDocument.id}`]
          : []),
        ...(input.warehouseOutboundExecution?.warehouseOutboundExecutionId ?? input.warehouseOutboundExecution?.id
          ? [`warehouse-outbound:${input.warehouseOutboundExecution.warehouseOutboundExecutionId ?? input.warehouseOutboundExecution.id}`]
          : []),
        ...(input.printJob?.printJobId ?? input.printJob?.id ? [`print-job:${input.printJob.printJobId ?? input.printJob.id}`] : []),
        ...(input.packages ?? []).map((item) => `package:${item.packageId ?? item.id ?? ""}`),
        ...(input.inventoryReservations ?? []).map((item) => `reservation:${item.reservationId ?? item.id ?? ""}`),
        ...(input.inventoryAdjustments ?? []).map((item) => `inventory:${item.inventoryItemId ?? ""}`),
        ...(input.statementCandidate?.statement?.id ? [`statement:${input.statementCandidate.statement.id}`] : []),
        ...(input.quantityVarianceResolution?.id ?? input.quantityVarianceResolution?.resolutionId
          ? [`fulfillment-quantity-variance:${input.quantityVarianceResolution.id ?? input.quantityVarianceResolution.resolutionId}`]
          : []),
      ],
      query,
    });
    const result = await idempotentTransactionJson({ ...idempotencyRequest, includeReplayMetadata: true });
    const hasReplayMetadata = typeof result?.replayed === "boolean" && Object.hasOwn(result, "value");
    const saved = normalizeFulfillmentActionTransactionResult(hasReplayMetadata ? result.value : result);
    if (!saved.fulfillment) {
      throw new Error("PostgreSQL fulfillment action transaction returned an invalid result");
    }
    if (isFulfillmentPrintAction(input.operationLog?.action)) {
      if (saved.fulfillment.fulfillmentId !== fulfillmentId) throw new Error("Print receipt belongs to another fulfillment");
      const current = await readFulfillmentPrintCurrentState(queryJson, saved);
      mergeFulfillmentPrintCurrentState(input.workspace, current);
      return saved;
    }
    // A receipt is immutable history, not a current workspace snapshot. Two
    // callers can both miss the pre-read and the second can replay inside the
    // pool after a later command has already advanced this shared workspace.
    if (hasReplayMetadata && result.replayed) return saved;
    const current = (input.workspace?.fulfillments ?? []).find(
      (record) => (record.fulfillmentId ?? record.id) === saved.fulfillment.fulfillmentId,
    );
    if (!acceptsWorkspaceRecordVersion(current, saved.fulfillment)) return saved;
    applyFulfillmentActionWorkspaceMutation({
      workspace: input.workspace,
      preserveNewerRecords: true,
      fulfillment: { ...input.fulfillment, ...saved.fulfillment },
      printRecord: saved.printRecord ? { ...input.printRecord, ...saved.printRecord } : null,
      printJob: saved.printJob ? { ...input.printJob, ...saved.printJob } : null,
      paperOutboundDocument: saved.paperOutboundDocument
        ? { ...input.paperOutboundDocument, ...saved.paperOutboundDocument }
        : null,
      warehouseOutboundExecution: saved.warehouseOutboundExecution
        ? { ...input.warehouseOutboundExecution, ...saved.warehouseOutboundExecution }
        : null,
      packages: saved.packages.length > 0 ? saved.packages : input.packages ?? [],
      fulfillmentException: saved.fulfillmentException
        ? { ...input.fulfillmentException, ...saved.fulfillmentException }
        : null,
      inventoryReservations: saved.inventoryReservations,
      inventoryLedgerEntries: saved.inventoryLedgerEntries,
      inventoryItems: saved.inventoryItems,
      statement: saved.statement
        ? {
            ...input.statementCandidate?.statement,
            ...saved.statement,
            lineIds: [
              ...new Set([
                ...(input.statementCandidate?.statement?.lineIds ?? []),
                ...(saved.statement.lineIds ?? []),
              ]),
            ],
          }
        : null,
      statementLine: saved.statementLine ? { ...input.statementCandidate?.statementLine, ...saved.statementLine } : null,
      todo: saved.todo ? { ...input.todo, ...saved.todo } : null,
      operationLog: saved.operationLogId === input.operationLog?.id ? input.operationLog : null,
      printJobOperationLog:
        saved.printJobOperationLogId === input.printJobOperationLog?.id ? input.printJobOperationLog : null,
    });
    applyFulfillmentDecisionWorkspaceMutation(
      input.workspace,
      saved.businessDecision,
      saved.quantityVarianceResolution,
      input.attachmentLinks,
    );
    return saved;
  };

  return {
    kind: "postgres",
    async findCarrierHandoffReplay({ payload, idempotencyKey }) {
      const key = normalizeIdempotencyKey(idempotencyKey);
      if (!key) return null;
      const existing = await queryJson("SELECT json_build_object('requestHash', request_hash, 'response', response_json) AS result FROM operation_idempotency_keys WHERE scope='fulfillment.confirm_carrier_final_handoff' AND idempotency_key=$1", [key]);
      return resolveExactActionReplay(existing, payload, payload.fulfillmentId);
    },
    async findWarehouseExecutionReplay({ fulfillmentId, body, operatorId }) {
      const key = normalizeIdempotencyKey(body.idempotencyKey);
      if (!key) return null;
      const existing = await queryJson("SELECT json_build_object('requestHash', request_hash, 'response', response_json) AS result FROM operation_idempotency_keys WHERE scope='fulfillment.record_warehouse_outbound_execution' AND idempotency_key=$1", [key]);
      return resolveExactActionReplay(existing, { ...body, operatorId }, fulfillmentId);
    },
    async findFulfillmentPrintReplay({ workspace, ...request }) {
      const key = normalizeIdempotencyKey(request.body.idempotencyKey);
      if (!key) return null;
      const existing = await queryJson("SELECT json_build_object('requestHash', request_hash, 'response', response_json) AS result FROM operation_idempotency_keys WHERE scope = 'fulfillment.print_fulfillment' AND idempotency_key = $1", [key]);
      if (!existing) return null;
      const saved = normalizeFulfillmentActionTransactionResult(cloneJson(existing.response));
      assertFulfillmentPrintReplay(existing, saved, request);
      const current = await readFulfillmentPrintCurrentState(queryJson, saved);
      mergeFulfillmentPrintCurrentState(workspace, current);
      return { ...saved, replayed: true };
    },
    async findStockPreparationReplay({ payload }) {
      const key = normalizeIdempotencyKey(payload.idempotencyKey);
      if (!key) return null;
      const existing = await queryJson("SELECT json_build_object('requestHash', request_hash, 'response', response_json) AS result FROM operation_idempotency_keys WHERE scope=$1 AND idempotency_key=$2", [`fulfillment.${stockPreparationAction}`, key]);
      return resolveExactActionReplay(existing, payload, payload.fulfillmentId);
    },
    async findPrintVoidReplay({ workspace, printRecordId, body, operatorId }) {
      const key = normalizeIdempotencyKey(body.idempotencyKey);
      if (!key) return null;
      const existing = await queryJson("SELECT json_build_object('requestHash', request_hash, 'response', response_json) AS result FROM operation_idempotency_keys WHERE scope = 'fulfillment.void_print_record' AND idempotency_key = $1", [key]);
      const saved = resolvePrintVoidReplay(existing, { printRecordId, body, operatorId });
      if (!saved) return null;
      const current = await readFulfillmentPrintCurrentState(queryJson, saved);
      mergeFulfillmentPrintCurrentState(workspace, current);
      return saved;
    },
    async findDriverExceptionResolutionReplay({body,operatorId}) {
      const key=normalizeIdempotencyKey(body.idempotencyKey);if(!key)return null;
      const existing=await queryJson("SELECT json_build_object('requestHash',request_hash,'response',response_json) AS result FROM operation_idempotency_keys WHERE scope='fulfillment.resolve_driver_delivery_exception' AND idempotency_key=$1",[key]);
      return resolveDriverResolutionReplay(existing,body,operatorId);
    },
    recordFulfillmentAction,
    recordFulfillmentPrint: recordFulfillmentAction,
    // 负责人 2026-11-12：送货单 / 自提单作废重打。
    ...createPostgresNoteCorrectionMethods({ idempotentTransactionJson, queryJson }),
  };
}

function resolveExactActionReplay(existing, payload, fulfillmentId) {
  if (!existing) return null;
  if (existing.requestHash !== buildIdempotencyRequestHash(payload)) throw buildIdempotencyConflictError();
  const result = normalizeFulfillmentActionTransactionResult(cloneJson(existing.response));
  if (result.fulfillment?.fulfillmentId !== fulfillmentId) throw buildIdempotencyConflictError();
  return { ...result, replayed: true };
}

function resolvePrintVoidReplay(existing, { printRecordId, body, operatorId }) {
  if (!existing) return null;
  // Old receipts predate explicit target hashing. Their immutable result must
  // still bind this exact record; neither a different operator nor body may pass.
  const hashes = [
    buildIdempotencyRequestHash({ ...body, operatorId, printRecordId }),
    buildIdempotencyRequestHash({ ...body, operatorId }),
  ];
  if (!hashes.includes(existing.requestHash)) throw buildIdempotencyConflictError();
  const saved = normalizeFulfillmentActionTransactionResult(cloneJson(existing.response));
  if (saved.printRecord?.printRecordId !== printRecordId
    || saved.printRecord.status !== "voided"
    || saved.printRecord.targetType !== "fulfillment"
    || !saved.fulfillment?.fulfillmentId
    || saved.printRecord.targetId !== saved.fulfillment.fulfillmentId) {
    throw buildIdempotencyConflictError();
  }
  return { ...saved, replayed: true };
}

function buildFulfillmentActionIdempotencyPayload(input = {}) {
  return {
    action: input.operationLog?.action,
    fulfillment: input.fulfillment,
    printRecord: input.printRecord,
    printJob: input.printJob,
    paperOutboundDocument: input.paperOutboundDocument,
    warehouseOutboundExecution: input.warehouseOutboundExecution,
    packages: input.packages,
    printJobWriteMode: input.printJobWriteMode,
    fulfillmentException: input.fulfillmentException,
    inventoryReservations: input.inventoryReservations,
    inventoryLedgerEntries: input.inventoryLedgerEntries,
    inventoryAdjustments: input.inventoryAdjustments,
    statementCandidate: input.statementCandidate,
    todo: input.todo,
    quantityVarianceResolution: input.quantityVarianceResolution,
    decisionRecord: input.decisionRecord,
    printJobOperationLog: input.printJobOperationLog,
  };
}

export function buildRecordFulfillmentActionTransactionSql(input) {
  return buildRecordFulfillmentActionTransactionQuery(input).text;
}

export function buildRecordFulfillmentActionTransactionQuery(input) {
  assertDriverResolutionInput(input);
  const parameters = createPostgresParameterBinder();
  return {
    text: buildRecordFulfillmentActionTransactionText(input, parameters),
    values: parameters.values,
  };
}

// The phone and the office both read attachments before the transaction.
// Recheck the actual linked uploads under row locks, including after a wait
// for a concurrent void. A rejected upload must still be returnable for retake.
function deliveryPhotoGuardSql(fulfillment, log, p) {
  const review = log.action === "review_delivery_evidence";
  const retake = log.action === "driver_resubmit_delivery_evidence";
  if (!review && !retake && log.action !== "driver_complete_delivery") return "TRUE";
  const signed = fulfillment.signatureStatus === "signed";
  if (signed ? (!fulfillment.signaturePhotoAttachmentId || fulfillment.unsignedReason)
    : (fulfillment.signatureStatus !== "unsigned" || !fulfillment.unsignedReason || fulfillment.signaturePhotoAttachmentId)) return "FALSE";
  const uploader = review ? fulfillment.watermarkOperatorId || fulfillment.loadedBy || fulfillment.driverId : log.operatorId;
  function activePhoto(id, purpose, oldId) {
    return `EXISTS (
      SELECT 1 FROM attachments a JOIN attachment_links link ON link.attachment_id = a.id
      WHERE a.id = ${p.text(id)} AND a.status = 'uploaded' AND a.has_content
        AND a.file_type = 'image' AND a.mime_type LIKE 'image/%' AND a.uploaded_by IS NOT NULL
        AND a.purpose = ${p.text(purpose)} AND link.purpose = a.purpose
        ${purpose === "delivery_watermark_photo" ? "AND (a.metadata_json->>'watermarkImageStatus') IS DISTINCT FROM 'metadata_only'" : ""}
        AND link.owner_type = 'fulfillment' AND link.owner_id = f.id
        ${uploader ? `AND a.uploaded_by = ${p.text(uploader)}` : ""}
        ${retake ? `AND (a.id = f.${oldId} OR f.delivery_evidence_reviewed_at IS NULL OR a.uploaded_at >= f.delivery_evidence_reviewed_at)` : ""}
      FOR SHARE OF a, link)`;
  }
  const watermark = fulfillment.watermarkedPhotoAttachmentId;
  const signature = fulfillment.signaturePhotoAttachmentId;
  const phase = retake
    ? `f.status IN ('已交付','已完成') AND f.delivery_evidence_review_status = '需重拍'
       AND (f.watermarked_photo_attachment_id IS DISTINCT FROM ${p.text(watermark)}
         ${signed ? `OR f.signature_photo_attachment_id IS DISTINCT FROM ${p.text(signature)}` : ""})`
    : review ? "f.status IN ('已交付','已完成') AND f.delivery_evidence_review_status <> '需重拍'"
      : "f.status = '配送中'";
  return `EXISTS (SELECT 1 FROM locked_fulfillment f WHERE ${phase}
    AND ${activePhoto(watermark, "delivery_watermark_photo", "watermarked_photo_attachment_id")}
    ${signed ? `AND ${activePhoto(signature, "signature_photo", "signature_photo_attachment_id")}` : ""})`;
}

function buildRecordFulfillmentActionTransactionText(input, parameters) {
  const fulfillment = normalizeFulfillmentRecord(input.fulfillment);
  const printRecord = normalizePrintRecord(input.printRecord, input.operationLog?.operatorId);
  const printJob = normalizePrintJobRecord(input.printJob);
  const printJobWriteMode = normalizePrintJobWriteMode(input.printJobWriteMode, printJob);
  const paperOutboundDocument = normalizePaperOutboundDocument(input.paperOutboundDocument);
  const warehouseOutboundExecution = normalizeWarehouseOutboundExecution(input.warehouseOutboundExecution);
  const packages = normalizePackages(input.packages ?? []);
  const fulfillmentException = normalizeFulfillmentException(input.fulfillmentException, input.operationLog?.operatorId);
  const inventoryReservations = normalizeInventoryReservations(input.inventoryReservations ?? []);
  const inventoryLedgerEntries = normalizeInventoryLedgerEntries(input.inventoryLedgerEntries ?? []);
  const inventoryAdjustments = normalizeInventoryAdjustments(input.inventoryAdjustments ?? []);
  const statementCandidate = normalizeStatementCandidate(input.statementCandidate);
  const todo = normalizeTodoForPersistence(input.todo, input.operationLog?.operatorId);
  const operationLog = normalizeOperationLogForPersistence(input.operationLog);
  const printJobOperationLog = input.printJobOperationLog
    ? normalizeOperationLogForPersistence(input.printJobOperationLog)
    : null;
  const decisionCtes = buildFulfillmentDecisionCtes(input, parameters);
  if (!fulfillment || !operationLog) {
    throw new Error("Fulfillment and operation log are required for fulfillment action transaction");
  }
  const packageEvidenceQty = outboundPackageEvidenceQuantity(input, fulfillment, warehouseOutboundExecution);

  return `
BEGIN;
WITH locked_fulfillment AS MATERIALIZED (
  SELECT id, revision, order_line_id, method, status, actual_qty, expected_qty, packing_group_anchor_id, packing_group_revision, physical_outbound_at, loaded_at, final_delivery_at, delivered_at, watermarked_photo_attachment_id, signature_photo_attachment_id, stock_deducted_at,
    delivery_evidence_review_status, delivery_evidence_reviewed_at
  FROM fulfillment_records
  WHERE id = ${parameters.text(fulfillment.fulfillmentId)}
  FOR UPDATE
),
locked_inventory_order_line AS MATERIALIZED (
  SELECT line.id, line.order_type, line.bag_color, line.handle_color FROM order_lines AS line
  WHERE line.id = (SELECT order_line_id FROM locked_fulfillment)
    AND ${checksOutboundInventory(input) ? "TRUE" : "FALSE"}
  FOR UPDATE OF line
),
locked_driver_exceptions AS MATERIALIZED (
  SELECT id, status FROM fulfillment_exceptions
  WHERE fulfillment_id = ${parameters.text(fulfillment.fulfillmentId)} AND exception_type = 'delivery_exception'
    AND ${operationLog.action === 'resolve_driver_delivery_exception' ? 'TRUE' : 'FALSE'}
  ORDER BY id FOR UPDATE
),
locked_driver_exception_todo AS MATERIALIZED (
  SELECT id, type, ref_id, status, handled_by, handled_at, handling_result FROM todos
  WHERE id = ${parameters.text(input.driverExceptionTodoBefore?.id)}
    AND ${operationLog.action === 'resolve_driver_delivery_exception' ? 'TRUE' : 'FALSE'}
  FOR UPDATE
),
locked_print_job AS MATERIALIZED (
  ${buildLockedPrintJobSql(printJob, printJobWriteMode, parameters)}
),
locked_execution_paper_document AS MATERIALIZED (
  ${buildLockedWarehouseExecutionPaperDocumentSql(warehouseOutboundExecution, parameters)}
),
${buildOutboundPackageEvidenceCtes(packageEvidenceQty, parameters)}
locked_carrier_statements AS MATERIALIZED (
  ${buildLockedCarrierStatementsSql(input, parameters)}
),
package_updates AS MATERIALIZED (
  ${buildPackageUpdatesSql(packages, parameters)}
),
locked_packages AS MATERIALIZED (
  SELECT package.id, package.revision
  FROM packages AS package
  JOIN package_updates AS updates ON updates.id = package.id
  ORDER BY package.id
  FOR UPDATE OF package
),
reservation_updates AS MATERIALIZED (
  ${buildInventoryReservationUpdatesSql(inventoryReservations, parameters)}
),
locked_inventory_reservations AS MATERIALIZED (
  SELECT reservation.id, reservation.order_line_id, reservation.inventory_item_id, reservation.reserved_qty, reservation.status
  FROM inventory_reservations AS reservation
  JOIN reservation_updates AS updates ON updates.id = reservation.id
  ORDER BY reservation.id
  FOR UPDATE OF reservation
),
inventory_deltas AS MATERIALIZED (
  ${buildInventoryAdjustmentDeltasSql(inventoryAdjustments, parameters)}
),
inventory_ledger_deltas AS MATERIALIZED (
  ${buildOutboundLedgerDeltasSql(inventoryLedgerEntries, fulfillment.fulfillmentId, parameters)}
),
locked_inventory_items AS MATERIALIZED (
  SELECT
    item.id,
    item.on_hand_qty,
    item.reserved_qty,
    item.waiting_pickup_locked_qty,
    item.pending_handling_qty,
    item.inventory_state,
    item.trust_level, item.handle_color, item.handle_color_review_required,
    delta.on_hand_qty_change,
    delta.reserved_qty_change
  FROM inventory_items AS item
  JOIN inventory_deltas AS delta ON delta.inventory_item_id = item.id
  ORDER BY item.id
  FOR UPDATE OF item
),
fulfillment_write_guard AS MATERIALIZED (
  SELECT erp_require(
    (SELECT COUNT(*) FROM locked_fulfillment WHERE revision = ${parameters.integer(fulfillment.revision)}) = 1
      AND (SELECT order_line_id FROM locked_fulfillment) = ${parameters.text(fulfillment.orderLineId)}
      AND (${input.deliveryEvidenceSnapshot ? `EXISTS (SELECT 1 FROM locked_fulfillment WHERE revision = ${parameters.integer(input.deliveryEvidenceSnapshot.revision)} AND COALESCE(watermarked_photo_attachment_id,'') = ${parameters.text(input.deliveryEvidenceSnapshot.watermarkedPhotoAttachmentId)} AND COALESCE(signature_photo_attachment_id,'') = ${parameters.text(input.deliveryEvidenceSnapshot.signaturePhotoAttachmentId)})` : 'TRUE'})
      AND (${deliveryPhotoGuardSql(fulfillment, operationLog, parameters)})
      AND (${fulfillmentOperationalBoundsSql(operationLog.action,fulfillment,parameters)})
      AND (${["print_fulfillment", "confirm_fulfillment_print_from_driver"].includes(operationLog.action) ? fulfillmentNoteReadinessSql(printRecord, fulfillment, parameters, operationLog.action, input.confirmingNoteJob ?? input.printJob) : "TRUE"})
      AND (${operationLog.action === "resolve_driver_delivery_exception" ? `${buildDriverExceptionTodoGuardSql(input,parameters)} AND EXISTS (SELECT 1 FROM locked_driver_exceptions WHERE id=${parameters.text(fulfillmentException?.exceptionId)} AND status=${parameters.text(input.driverExceptionBefore?.status)} AND status NOT IN ('已解决','已作废')) AND ${parameters.text(fulfillment.status)} = (SELECT CASE WHEN (SELECT count(*) FROM locked_driver_exceptions WHERE status NOT IN ('已解决','已作废'))>1 THEN '送货异常' WHEN loaded_at IS NOT NULL THEN '配送中' ELSE '待送货' END FROM locked_fulfillment) AND NOT EXISTS (SELECT 1 FROM operation_logs WHERE id=${parameters.text(operationLog.id)})` : 'TRUE'})
      AND (${input.statementCandidate?.periodEvidence ? deliveryPeriodGuardSql(input.statementCandidate, parameters) : "TRUE"})
      AND (${buildFulfillmentBillingSnapshotGuard(input.statementCandidate?.billingSnapshot ?? input.printBillingSnapshot, parameters)}),
    'ERP_FULFILLMENT_CONCURRENCY_CONFLICT'
  ) AND erp_require(${buildCarrierHandoffTimeGuardSql(input, fulfillment, parameters)}, 'ERP_CARRIER_HANDOFF_TIME_CONFLICT')
    ${packageEvidenceQty === null ? "" : `AND erp_require(${buildOutboundPackageEvidenceGuard(packageEvidenceQty, parameters)}, 'ERP_FULFILLMENT_CONCURRENCY_CONFLICT')`}
    ${operationLog.action === "driver_confirm_loaded" ? `AND erp_require_driver_packages(${parameters.text(fulfillment.fulfillmentId)}, ${parameters.text(fulfillment.orderLineId)}, ${parameters.textArray(operationLog.after?.checkedPackageIds ?? [])})` : ""} AS ok
),
package_write_guard AS MATERIALIZED (
  SELECT erp_require(
    (SELECT COUNT(*) FROM locked_packages) = (SELECT COUNT(*) FROM package_updates)
      AND NOT EXISTS (
        SELECT 1
        FROM locked_packages AS locked
        JOIN package_updates AS updates ON updates.id = locked.id
        WHERE locked.revision <> updates.expected_revision
      ),
    'ERP_PACKAGE_CONCURRENCY_CONFLICT'
  ) AS ok
),
reservation_write_guard AS MATERIALIZED (
  SELECT erp_require(
    (SELECT COUNT(*) FROM locked_inventory_reservations) = (SELECT COUNT(*) FROM reservation_updates)
      AND NOT EXISTS (
        SELECT 1 FROM locked_inventory_reservations AS locked
        JOIN reservation_updates AS updates ON updates.id = locked.id
        WHERE locked.order_line_id <> ${parameters.text(fulfillment.orderLineId)}
           OR locked.order_line_id <> updates.order_line_id
           OR locked.inventory_item_id <> updates.inventory_item_id
      ),
    'ERP_RESERVATION_CONCURRENCY_CONFLICT'
  ) AS ok
),
inventory_write_guard AS MATERIALIZED (
  SELECT erp_require(
    (SELECT COUNT(*) FROM locked_inventory_items) = (SELECT COUNT(*) FROM inventory_deltas)
      AND NOT EXISTS (
        SELECT 1
        FROM locked_inventory_items
        WHERE on_hand_qty + on_hand_qty_change < 0
           OR reserved_qty + reserved_qty_change < 0
      ),
    'ERP_INVENTORY_CONCURRENCY_CONFLICT'
  ) AND erp_require(
    ${buildOutboundInventoryConservationSql(input, fulfillment, parameters)},
    'ERP_FULFILLMENT_INVENTORY_CONSERVATION_CONFLICT'
  ) AS ok
),
updated_fulfillment AS (
  UPDATE fulfillment_records
  SET
    ${operationLog.action === 'resolve_driver_delivery_exception'
      ? `status = ${parameters.text(fulfillment.status)},`
      : `    biz_no = ${parameters.text(fulfillment.bizNo)},
    customer_snapshot = ${parameters.json(fulfillment.customerSnapshot)},
    method = ${parameters.text(fulfillment.method)},
    expected_qty = ${parameters.integer(fulfillment.expectedQty)},
    actual_qty = ${parameters.nullableInteger(fulfillment.actualQty)},
    status = ${parameters.text(fulfillment.status)},
    latest_needed_at = COALESCE(${parameters.nullableTimestamp(fulfillment.latestNeededAt)}, fulfillment_records.latest_needed_at),
    delivered_at = COALESCE(${parameters.nullableTimestamp(fulfillment.deliveredAt)}, fulfillment_records.delivered_at),
    confirmed_at = COALESCE(${parameters.nullableTimestamp(fulfillment.confirmedAt)}, fulfillment_records.confirmed_at),
    confirmed_by = COALESCE(${parameters.nullableText(fulfillment.confirmedBy)}, fulfillment_records.confirmed_by),
    loaded_at = COALESCE(${parameters.nullableTimestamp(fulfillment.loadedAt)}, fulfillment_records.loaded_at),
    loaded_by = COALESCE(${parameters.nullableText(fulfillment.loadedBy)}, fulfillment_records.loaded_by),
    driver_remark = COALESCE(NULLIF(${parameters.text(fulfillment.driverRemark)}, ''), fulfillment_records.driver_remark),
    receiver_name = COALESCE(NULLIF(${parameters.text(fulfillment.receiverName)}, ''), fulfillment_records.receiver_name),
    paper_note_status = COALESCE(NULLIF(${parameters.text(fulfillment.paperNoteStatus)}, ''), fulfillment_records.paper_note_status),
    paper_outbound_status = ${parameters.text(fulfillment.paperOutboundStatus)},
    paper_outbound_document_id = COALESCE(${parameters.nullableText(fulfillment.paperOutboundDocumentId)}, fulfillment_records.paper_outbound_document_id),
    physical_outbound_at = COALESCE(${parameters.nullableTimestamp(fulfillment.physicalOutboundAt)}, fulfillment_records.physical_outbound_at),
    stock_deducted_at = COALESCE(fulfillment_records.stock_deducted_at, ${parameters.nullableTimestamp(fulfillment.stockDeductedAt)}),
    stock_deduction_note = COALESCE(NULLIF(fulfillment_records.stock_deduction_note, ''), ${parameters.text(fulfillment.stockDeductionNote ?? "")}),
    physical_executor_employee_id = COALESCE(${parameters.nullableText(fulfillment.physicalExecutorEmployeeId)}, fulfillment_records.physical_executor_employee_id),
    physical_outbound_document_id = COALESCE(${parameters.nullableText(fulfillment.physicalOutboundDocumentId)}, fulfillment_records.physical_outbound_document_id),
    physical_outbound_document_version = COALESCE(${parameters.nullableInteger(
      fulfillment.physicalOutboundDocumentVersion > 0 ? fulfillment.physicalOutboundDocumentVersion : null,
    )}, fulfillment_records.physical_outbound_document_version),
    final_delivery_status = ${parameters.text(fulfillment.finalDeliveryStatus)},
    final_delivery_at = COALESCE(${parameters.nullableTimestamp(fulfillment.finalDeliveryAt)}, fulfillment_records.final_delivery_at),
    legacy_state_review_required = ${parameters.boolean(fulfillment.legacyStateReviewRequired)},
    watermarked_photo_attached = ${parameters.boolean(fulfillment.watermarkedPhotoAttached)},
    watermarked_photo_attachment_id = ${parameters.text(fulfillment.watermarkedPhotoAttachmentId)},
    watermarked_photo_url = ${parameters.text(fulfillment.watermarkedPhotoUrl)},
    watermark_id = ${parameters.text(fulfillment.watermarkId)},
    watermark_text = ${parameters.text(fulfillment.watermarkText)},
    watermark_captured_at = ${parameters.nullableTimestamp(fulfillment.watermarkCapturedAt)},
    watermark_location_label = ${parameters.text(fulfillment.watermarkLocationLabel)},
    watermark_geo_point = ${parameters.text(fulfillment.watermarkGeoPoint)},
    watermark_address = ${parameters.text(fulfillment.watermarkAddress)},
    watermark_operator_id = ${parameters.nullableText(fulfillment.watermarkOperatorId)},
    watermark_operator_name = ${parameters.text(fulfillment.watermarkOperatorName)},
    signature_status = ${parameters.text(fulfillment.signatureStatus)},
    unsigned_reason = ${parameters.text(fulfillment.unsignedReason)},
    signature_photo_attached = ${parameters.boolean(fulfillment.signaturePhotoAttached)},
    signature_photo_attachment_id = ${parameters.text(fulfillment.signaturePhotoAttachmentId)},
    delivery_evidence_review_status = ${parameters.text(fulfillment.deliveryEvidenceReviewStatus)},
    delivery_evidence_reviewed_at = ${parameters.nullableTimestamp(fulfillment.deliveryEvidenceReviewedAt)},
    delivery_evidence_reviewed_by = ${parameters.text(fulfillment.deliveryEvidenceReviewedBy)},
    delivery_evidence_reviewed_by_user_id = ${parameters.nullableText(fulfillment.deliveryEvidenceReviewedByUserId)},
    delivery_evidence_issue_reason = ${parameters.text(fulfillment.deliveryEvidenceIssueReason)},
    delivery_evidence_review_remark = ${parameters.text(fulfillment.deliveryEvidenceReviewRemark)},
    delivery_evidence_review_updated_at = ${parameters.nullableTimestamp(fulfillment.deliveryEvidenceReviewUpdatedAt)},
`}
    revision = fulfillment_records.revision + 1,
    updated_at = now()
  FROM locked_fulfillment AS locked, fulfillment_write_guard AS guard
  WHERE fulfillment_records.id = locked.id AND guard.ok
  RETURNING ${fulfillmentJsonExpression("fulfillment_records")} AS result
),
inserted_print_record AS (
  ${buildInsertPrintRecordSql(printRecord, parameters)}
),
updated_packages AS (
  ${buildUpdatePackagesSql(packages)}
),
inserted_print_job_operation_log AS (
  ${buildInsertOperationLogSql(printJobOperationLog, parameters, isFulfillmentPrintAction(operationLog.action))}
),
written_print_job AS (
  ${buildWritePrintJobSql(printJob, printJobWriteMode, parameters)}
),
${buildPrintTodoCompletionCtes(input, parameters)},
${buildPrintTodoRecoveryCtes(input, parameters)},
written_paper_outbound_document AS (
  ${buildWritePaperOutboundDocumentSql(paperOutboundDocument, parameters)}
),
paper_outbound_document_write_guard AS MATERIALIZED (
  SELECT erp_require(
    ${paperOutboundDocument ? "(SELECT COUNT(*) FROM written_paper_outbound_document) = 1" : "true"},
    'ERP_PAPER_OUTBOUND_DOCUMENT_CONCURRENCY_CONFLICT'
  ) AS ok
),
warehouse_execution_write_guard AS MATERIALIZED (
  SELECT erp_require(
    ${buildWarehouseExecutionGuardSql(warehouseOutboundExecution, parameters)},
    'ERP_WAREHOUSE_OUTBOUND_EXECUTION_CONCURRENCY_CONFLICT'
  ) AS ok
),
inserted_warehouse_outbound_execution AS (
  ${buildInsertWarehouseOutboundExecutionSql(warehouseOutboundExecution, parameters)}
),
warehouse_execution_insert_guard AS MATERIALIZED (
  SELECT erp_require(
    ${warehouseOutboundExecution ? "(SELECT COUNT(*) FROM inserted_warehouse_outbound_execution) = 1" : "true"},
    'ERP_WAREHOUSE_OUTBOUND_EXECUTION_IDEMPOTENCY_CONFLICT'
  ) AS ok
),
print_job_write_guard AS MATERIALIZED (
  SELECT erp_require(
    ${printJob ? "(SELECT COUNT(*) FROM written_print_job) = 1" : "true"},
    'ERP_FULFILLMENT_PRINT_JOB_CONCURRENCY_CONFLICT'
  ) AS ok
),
inserted_todo AS (
  ${operationLog.action === 'resolve_driver_delivery_exception'
    ? `UPDATE todos SET status = ${parameters.text(todo.status)}, handled_by = ${parameters.nullableText(todo.handledBy)}, handled_at = ${parameters.nullableTimestamp(todo.handledAt)}, handling_result = ${parameters.nullableText(todo.handlingResult)}, updated_at = now()
       WHERE id = ${parameters.text(todo.id)} AND EXISTS (SELECT 1 FROM updated_fulfillment)
       RETURNING ${todoJsonExpression('todos')} AS result`
    : buildInsertTodoSql(todo, parameters)}
),
inserted_fulfillment_exception AS (
  ${operationLog.action === 'resolve_driver_delivery_exception'
    ? `UPDATE fulfillment_exceptions SET status = '已解决', updated_at = now()
       WHERE id = ${parameters.text(fulfillmentException?.exceptionId)} AND EXISTS (SELECT 1 FROM updated_fulfillment)
       RETURNING ${fulfillmentExceptionJsonExpression('fulfillment_exceptions')} AS result`
    : buildInsertFulfillmentExceptionSql(fulfillmentException, parameters)}
),
updated_inventory_reservations AS (
  ${buildUpdateInventoryReservationsSql(inventoryReservations)}
),
updated_inventory_items AS (
  ${buildUpdateInventoryItemsSql(inventoryAdjustments)}
),
inserted_inventory_ledger_entries AS (
  ${buildInsertInventoryLedgerEntriesSql(inventoryLedgerEntries, parameters)}
),
upserted_statement AS (
  ${buildUpsertStatementSql(statementCandidate?.statement, statementCandidate?.statementLine, parameters, input.statementCandidate?.periodEvidence?.orderId)}
),
inserted_statement_line AS (
  ${buildInsertStatementLineSql(statementCandidate?.statementLine, parameters)}
),
inserted_operation_log AS (
  ${buildInsertOperationLogSql(operationLog, parameters, isFulfillmentPrintAction(operationLog.action))}
),
${decisionCtes}
SELECT json_build_object(
  'fulfillment', (SELECT result FROM updated_fulfillment),
  'printRecord', (SELECT result FROM inserted_print_record),
  'printJob', (SELECT result FROM written_print_job),
  'paperOutboundDocument', (SELECT result FROM written_paper_outbound_document),
  'warehouseOutboundExecution', (SELECT result FROM inserted_warehouse_outbound_execution),
  'packages', (SELECT COALESCE(json_agg(result ORDER BY result->>'packageId'), '[]'::json) FROM updated_packages),
  'completedPrintTodos', ${printTodoCompletionResultSql},
  'printTodoSourceGuard', (SELECT ok FROM print_todo_source_guard),
  'recoveredPrintTodos', ${printTodoRecoveryResultSql},
  'printTodoRecoveryGuard', (SELECT ok FROM print_todo_recovery_guard),
  'fulfillmentException', (SELECT result FROM inserted_fulfillment_exception),
  'inventoryReservations', (SELECT COALESCE(json_agg(result ORDER BY result->>'reservationId'), '[]'::json) FROM updated_inventory_reservations),
  'inventoryItems', (SELECT COALESCE(json_agg(result ORDER BY result->>'inventoryItemId'), '[]'::json) FROM updated_inventory_items),
  'inventoryLedgerEntries', (SELECT COALESCE(json_agg(result ORDER BY result->>'ledgerId'), '[]'::json) FROM inserted_inventory_ledger_entries),
  'statement', (SELECT result FROM upserted_statement),
  'statementLine', (SELECT result FROM inserted_statement_line),
  'todo', (SELECT result FROM inserted_todo),
  'quantityVarianceResolution', (SELECT result FROM inserted_quantity_variance_resolution),
  'businessDecision', (SELECT result FROM inserted_business_decision),
  'operationLogId', (SELECT id FROM inserted_operation_log),
  'printJobOperationLogId', (SELECT id FROM inserted_print_job_operation_log),
  'writeGuard', (
    SELECT fulfillment_guard.ok
      AND package_guard.ok
      AND reservation_guard.ok
      AND inventory_guard.ok
      AND print_job_guard.ok
      AND paper_guard.ok
      AND warehouse_guard.ok
      AND warehouse_insert_guard.ok
    FROM fulfillment_write_guard AS fulfillment_guard,
         package_write_guard AS package_guard,
         reservation_write_guard AS reservation_guard,
         inventory_write_guard AS inventory_guard,
         print_job_write_guard AS print_job_guard,
         paper_outbound_document_write_guard AS paper_guard,
         warehouse_execution_write_guard AS warehouse_guard,
         warehouse_execution_insert_guard AS warehouse_insert_guard
  )
) AS result;
COMMIT;
`.trim();
}

export function normalizeFulfillmentActionTransactionResult(value) {
  if (!value || typeof value !== "object") {
    return {
      fulfillment: null,
      printRecord: null,
      printJob: null,
      paperOutboundDocument: null,
      warehouseOutboundExecution: null,
      packages: [],
      completedPrintTodos: [],
      recoveredPrintTodos: [],
      fulfillmentException: null,
      inventoryReservations: [],
      inventoryItems: [],
      inventoryLedgerEntries: [],
      statement: null,
      statementLine: null,
      todo: null,
      quantityVarianceResolution: null,
      businessDecision: null,
      operationLogId: "",
      printJobOperationLogId: "",
    };
  }
  return {
    fulfillment: value.fulfillment ? normalizeFulfillmentRecord(value.fulfillment) : null,
    printRecord: value.printRecord ? normalizePrintRecord(value.printRecord) : null,
    printJob: value.printJob ? normalizePrintJobRecord(value.printJob) : null,
    paperOutboundDocument: value.paperOutboundDocument
      ? normalizePaperOutboundDocument(value.paperOutboundDocument)
      : null,
    warehouseOutboundExecution: value.warehouseOutboundExecution
      ? normalizeWarehouseOutboundExecution(value.warehouseOutboundExecution)
      : null,
    packages: normalizePackages(value.packages ?? []),
    completedPrintTodos: Array.isArray(value.completedPrintTodos) ? value.completedPrintTodos : [],
    recoveredPrintTodos: Array.isArray(value.recoveredPrintTodos) ? value.recoveredPrintTodos : [],
    fulfillmentException: value.fulfillmentException ? normalizeFulfillmentException(value.fulfillmentException) : null,
    inventoryReservations: normalizeInventoryReservations(value.inventoryReservations ?? value.inventory_reservations ?? []),
    inventoryItems: normalizeInventoryItems(value.inventoryItems ?? value.inventory_items ?? []),
    inventoryLedgerEntries: normalizeInventoryLedgerEntries(value.inventoryLedgerEntries ?? value.inventory_ledger_entries ?? []),
    statement: normalizeStatement(value.statement),
    statementLine: normalizeStatementLine(value.statementLine ?? value.statement_line),
    todo: value.todo ? normalizeTodoForPersistence(value.todo) : null,
    quantityVarianceResolution: normalizeQuantityVarianceResolution(
      value.quantityVarianceResolution ?? value.quantity_variance_resolution,
    ),
    businessDecision: normalizeDecisionRecord(value.businessDecision ?? value.business_decision),
    operationLogId: String(value.operationLogId ?? value.operation_log_id ?? ""),
    printJobOperationLogId: String(value.printJobOperationLogId ?? value.print_job_operation_log_id ?? ""),
  };
}

function buildFulfillmentDecisionCtes(input, parameters) {
  const decisionRecord = normalizeDecisionRecord(input.decisionRecord);
  const resolution = normalizeQuantityVarianceResolution(input.quantityVarianceResolution);
  if (!decisionRecord && !resolution) {
    return `inserted_business_decision AS (SELECT NULL::json AS result WHERE false),
inserted_business_decision_attachment_links AS (SELECT NULL::json AS result WHERE false),
inserted_quantity_variance_resolution AS (SELECT NULL::json AS result WHERE false)`;
  }
  if (!decisionRecord || !resolution) {
    throw new Error("A business decision and quantity variance resolution must be written together");
  }
  return `superseded_business_decision AS (
  ${buildSupersedeBusinessDecisionCte(decisionRecord, parameters, "fulfillment_write_guard")}
),
inserted_business_decision AS (
  ${buildInsertBusinessDecisionCte(decisionRecord, parameters, "fulfillment_write_guard")}
),
inserted_business_decision_attachment_links AS (
  ${buildBusinessDecisionAttachmentLinksCte(input.attachmentLinks, parameters, "inserted_business_decision")}
),
inserted_quantity_variance_resolution AS (
  INSERT INTO fulfillment_quantity_variance_resolutions (
    id, fulfillment_id, fulfillment_exception_id, expected_qty, actual_qty,
    resolution_result, business_decision_id, recorded_by, revision,
    operation_log_id, created_at, updated_at
  ) SELECT
    ${parameters.text(resolution.id)}, ${parameters.text(resolution.fulfillmentId)},
    ${parameters.nullableText(resolution.fulfillmentExceptionId)}, ${parameters.integer(resolution.expectedQty)},
    ${parameters.integer(resolution.actualQty)}, ${parameters.text(resolution.resolutionResult)},
    ${parameters.text(resolution.businessDecisionId)}, ${parameters.text(resolution.recordedBy)}, 1,
    ${parameters.text(resolution.operationLogId)}, ${parameters.timestamp(resolution.createdAt)},
    ${parameters.timestamp(resolution.updatedAt)}
  WHERE EXISTS (SELECT 1 FROM inserted_business_decision)
  ON CONFLICT (id) DO NOTHING
  RETURNING ${quantityVarianceResolutionJsonExpression("fulfillment_quantity_variance_resolutions")} AS result
)`;
}

function normalizeQuantityVarianceResolution(record) {
  if (!record || typeof record !== "object") return null;
  const id = String(record.id ?? record.resolutionId ?? record.quantityVarianceResolutionId ?? "").trim();
  const fulfillmentId = String(record.fulfillmentId ?? record.fulfillment_id ?? "").trim();
  if (!id || !fulfillmentId) return null;
  return {
    id,
    resolutionId: id,
    quantityVarianceResolutionId: id,
    fulfillmentId,
    fulfillmentExceptionId: String(record.fulfillmentExceptionId ?? record.fulfillment_exception_id ?? "").trim(),
    expectedQty: Math.max(0, toFiniteInteger(record.expectedQty ?? record.expected_qty ?? 0)),
    actualQty: Math.max(0, toFiniteInteger(record.actualQty ?? record.actual_qty ?? 0)),
    resolutionResult: String(record.resolutionResult ?? record.resolution_result ?? "").trim(),
    businessDecisionId: String(record.businessDecisionId ?? record.business_decision_id ?? "").trim(),
    recordedBy: String(record.recordedBy ?? record.recorded_by ?? "").trim(),
    revision: Math.max(1, toFiniteInteger(record.revision ?? 1)),
    operationLogId: String(record.operationLogId ?? record.operation_log_id ?? "").trim(),
    createdAt: record.createdAt ?? record.created_at ?? new Date().toISOString(),
    updatedAt: record.updatedAt ?? record.updated_at ?? record.createdAt ?? record.created_at ?? new Date().toISOString(),
  };
}

function quantityVarianceResolutionJsonExpression(alias) {
  return `json_build_object(
    'quantityVarianceResolutionId', ${alias}.id,
    'fulfillmentId', ${alias}.fulfillment_id,
    'fulfillmentExceptionId', ${alias}.fulfillment_exception_id,
    'expectedQty', ${alias}.expected_qty,
    'actualQty', ${alias}.actual_qty,
    'resolutionResult', ${alias}.resolution_result,
    'businessDecisionId', ${alias}.business_decision_id,
    'recordedBy', ${alias}.recorded_by,
    'revision', ${alias}.revision,
    'operationLogId', ${alias}.operation_log_id,
    'createdAt', ${alias}.created_at,
    'updatedAt', ${alias}.updated_at
  )`;
}

function applyFulfillmentDecisionWorkspaceMutation(workspace, businessDecision, resolution, attachmentLinks = []) {
  if (!workspace) return;
  const decision = normalizeDecisionRecord(businessDecision);
  if (decision) {
    workspace.businessDecisionRecords = upsertById(workspace.businessDecisionRecords ?? [], decision);
  }
  const normalizedResolution = normalizeQuantityVarianceResolution(resolution);
  if (normalizedResolution) {
    workspace.fulfillmentQuantityVarianceResolutions = upsertById(
      workspace.fulfillmentQuantityVarianceResolutions ?? [],
      normalizedResolution,
    );
  }
  for (const link of Array.isArray(attachmentLinks) ? attachmentLinks : []) {
    workspace.attachmentLinks = upsertById(workspace.attachmentLinks ?? [], link);
  }
}

function applyFulfillmentActionWorkspaceMutation(input) {
  const workspace = input.workspace;
  if (!workspace) return;
  const upsert = input.preserveNewerRecords ? upsertCurrentById : upsertById;
  workspace.fulfillments = upsert(workspace.fulfillments ?? [], toWorkspaceFulfillment(input.fulfillment));
  if (input.printRecord) {
    workspace.printRecords = upsert(workspace.printRecords ?? [], input.printRecord, getPrintRecordId);
  }
  if (input.printJob) {
    workspace.printJobs = upsert(workspace.printJobs ?? [], input.printJob, getPrintJobId);
  }
  if (input.paperOutboundDocument) {
    workspace.paperOutboundDocuments = upsert(
      workspace.paperOutboundDocuments ?? [],
      toWorkspacePaperOutboundDocument(input.paperOutboundDocument),
      getPaperOutboundDocumentId,
    );
  }
  if (input.warehouseOutboundExecution) {
    workspace.warehouseOutboundExecutions = upsert(
      workspace.warehouseOutboundExecutions ?? [],
      toWorkspaceWarehouseOutboundExecution(input.warehouseOutboundExecution),
      getWarehouseOutboundExecutionId,
    );
  }
  for (const packageRecord of normalizePackages(input.packages ?? [])) {
    workspace.packages = upsert(workspace.packages ?? [], toWorkspacePackage(packageRecord), getPackageId);
  }
  if (input.fulfillmentException) {
    workspace.fulfillmentExceptions = upsert(
      workspace.fulfillmentExceptions ?? [],
      toWorkspaceFulfillmentException(input.fulfillmentException),
    );
  }
  if (Array.isArray(input.inventoryItems)) {
    applyWorkspaceInventoryItems(workspace, input.inventoryItems, input.preserveNewerRecords);
  } else {
    applyWorkspaceInventoryAdjustments(workspace, input.inventoryAdjustments ?? []);
  }
  for (const reservation of normalizeInventoryReservations(input.inventoryReservations ?? [])) {
    workspace.inventoryReservations = upsert(
      workspace.inventoryReservations ?? [],
      toWorkspaceInventoryReservation(reservation),
    );
  }
  for (const ledgerEntry of normalizeInventoryLedgerEntries(input.inventoryLedgerEntries ?? [])) {
    workspace.inventoryLedgers = upsert(workspace.inventoryLedgers ?? [], toWorkspaceInventoryLedgerEntry(ledgerEntry));
  }
  if (input.statement) {
    workspace.statements = upsert(workspace.statements ?? [], input.statement);
  }
  if (input.statementLine) {
    workspace.statementLines = upsert(workspace.statementLines ?? [], input.statementLine);
  }
  if (input.todo) {
    workspace.todos = upsert(workspace.todos ?? [], input.todo);
  }
  if (input.operationLog) {
    workspace.operationLogs = upsert(workspace.operationLogs ?? [], input.operationLog);
  }
  if (input.printJobOperationLog) {
    workspace.operationLogs = upsert(workspace.operationLogs ?? [], input.printJobOperationLog);
  }
}

function upsertCurrentById(rows, row, getId = (value) => value?.id) {
  if (!row) return rows;
  const previous = rows.find((item) => getId(item) === getId(row));
  return acceptsWorkspaceRecordVersion(previous, row) ? upsertById(rows, row, getId) : rows;
}

function upsertById(rows, row, getId = (value) => value?.id) {
  if (!row) return rows;
  const id = getId(row);
  if (!id) return rows;
  const index = rows.findIndex((item) => getId(item) === id);
  if (index < 0) return [row, ...rows];
  return rows.map((item, itemIndex) => (itemIndex === index ? { ...item, ...row } : item));
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function toWorkspaceFulfillment(fulfillment) {
  if (!fulfillment) return null;
  const normalized = normalizeFulfillmentRecord(fulfillment);
  return {
    ...fulfillment,
    id: normalized.fulfillmentId,
    lineId: fulfillment.lineId ?? normalized.orderLineId,
    customerId: normalized.customerId,
    method: normalized.method,
    qty: normalized.expectedQty,
    actualQty: normalized.actualQty,
    status: normalized.status,
    latest: fulfillment.latest ?? normalized.latestNeededAt,
    deliveredAt: fulfillment.deliveredAt ?? normalized.deliveredAt,
    confirmedAt: fulfillment.confirmedAt ?? normalized.confirmedAt,
    confirmedBy: fulfillment.confirmedBy ?? normalized.confirmedBy,
    loadedAt: fulfillment.loadedAt ?? normalized.loadedAt,
    loadedBy: fulfillment.loadedBy ?? normalized.loadedBy,
    driverRemark: fulfillment.driverRemark ?? normalized.driverRemark,
    receiverName: fulfillment.receiverName ?? normalized.receiverName,
    paperNoteStatus: fulfillment.paperNoteStatus ?? normalized.paperNoteStatus,
    paperOutboundStatus: normalized.paperOutboundStatus,
    paperOutboundDocumentId: normalized.paperOutboundDocumentId,
    physicalOutboundAt: normalized.physicalOutboundAt,
    stockDeductedAt: normalized.stockDeductedAt,
    stockDeductionNote: normalized.stockDeductionNote,
    physicalExecutorEmployeeId: normalized.physicalExecutorEmployeeId,
    physicalOutboundDocumentId: normalized.physicalOutboundDocumentId,
    physicalOutboundDocumentVersion: normalized.physicalOutboundDocumentVersion,
    finalDeliveryStatus: normalized.finalDeliveryStatus,
    finalDeliveryAt: normalized.finalDeliveryAt,
    legacyStateReviewRequired: normalized.legacyStateReviewRequired,
    watermarkedPhotoAttached: normalized.watermarkedPhotoAttached,
    watermarkedPhotoAttachmentId: normalized.watermarkedPhotoAttachmentId,
    watermarkedPhotoUrl: normalized.watermarkedPhotoUrl,
    watermarkId: normalized.watermarkId,
    watermarkText: normalized.watermarkText,
    watermarkCapturedAt: normalized.watermarkCapturedAt,
    watermarkLocationLabel: normalized.watermarkLocationLabel,
    watermarkGeoPoint: normalized.watermarkGeoPoint,
    watermarkAddress: normalized.watermarkAddress,
    watermarkOperatorId: normalized.watermarkOperatorId,
    watermarkOperatorName: normalized.watermarkOperatorName,
    signatureStatus: normalized.signatureStatus,
    unsignedReason: normalized.unsignedReason,
    signaturePhotoAttached: normalized.signaturePhotoAttached,
    signaturePhotoAttachmentId: normalized.signaturePhotoAttachmentId,
    deliveryEvidenceReviewStatus: normalized.deliveryEvidenceReviewStatus,
    deliveryEvidenceReviewedAt: normalized.deliveryEvidenceReviewedAt,
    deliveryEvidenceReviewedBy: normalized.deliveryEvidenceReviewedBy,
    deliveryEvidenceReviewedByUserId: normalized.deliveryEvidenceReviewedByUserId,
    deliveryEvidenceIssueReason: normalized.deliveryEvidenceIssueReason,
    deliveryEvidenceReviewRemark: normalized.deliveryEvidenceReviewRemark,
    deliveryEvidenceReviewUpdatedAt: normalized.deliveryEvidenceReviewUpdatedAt,
    revision: normalized.revision,
  };
}

function toWorkspacePackage(record) {
  const normalized = normalizePackage(record);
  if (!normalized) return null;
  return {
    ...record,
    id: normalized.packageId,
    packageId: normalized.packageId,
    orderLineId: normalized.orderLineId,
    fulfillmentId: normalized.fulfillmentId,
    contents: Array.isArray(record.contents ?? record.contents_json) ? (record.contents ?? record.contents_json) : [],
    packingRevision: Number(record.packingRevision ?? record.packing_revision ?? 0),
    supersededByBatchId: String(record.supersededByBatchId ?? record.superseded_by_batch_id ?? ""),
    packageSeq: normalized.packageSeq,
    packageCount: normalized.packageCount,
    packedQty: normalized.packedQty,
    labelPrintRecordId: normalized.labelPrintRecordId,
    status: normalized.status,
    revision: normalized.revision,
    createdBy: normalized.createdBy,
    createdAt: normalized.createdAt,
  };
}

function toWorkspaceFulfillmentException(fulfillmentException) {
  const normalized = normalizeFulfillmentException(fulfillmentException);
  if (!normalized) return null;
  return {
    ...fulfillmentException,
    id: fulfillmentException.id ?? normalized.exceptionId,
    exceptionId: normalized.exceptionId,
    fulfillmentId: normalized.fulfillmentId,
    exceptionType: normalized.exceptionType,
    expectedQty: normalized.expectedQty,
    actualQty: normalized.actualQty,
    reasonCode: normalized.reasonCode,
    reason: normalized.reason,
    status: normalized.status,
    todoId: normalized.todoId,
    reportedBy: normalized.reportedBy,
    occurredAt: normalized.occurredAt,
  };
}

function toWorkspaceInventoryReservation(record) {
  const normalized = normalizeInventoryReservation(record);
  if (!normalized) return null;
  return {
    ...record,
    id: normalized.reservationId,
    reservationId: normalized.reservationId,
    orderLineId: normalized.orderLineId,
    inventoryItemId: normalized.inventoryItemId,
    qty: normalized.reservedQty,
    reservedQty: normalized.reservedQty,
    reservationType: normalized.reservationType,
    status: normalized.status,
    expiresAt: normalized.expiresAt,
    createdBy: normalized.createdBy,
    createdAt: normalized.createdAt,
  };
}

function toWorkspaceInventoryLedgerEntry(record) {
  const normalized = normalizeInventoryLedgerEntry(record);
  if (!normalized) return null;
  return {
    ...record,
    id: normalized.ledgerId,
    ledgerId: normalized.ledgerId,
    inventoryItemId: normalized.inventoryItemId,
    changeType: normalized.changeType,
    qtyBefore: normalized.qtyBefore,
    qtyChange: normalized.qtyChange,
    qtyAfter: normalized.qtyAfter,
    sourceType: normalized.sourceType,
    sourceId: normalized.sourceId,
    operatorId: normalized.operatorId,
    confirmedBy: normalized.confirmedBy,
    occurredAt: normalized.occurredAt,
    createdAt: normalized.createdAt,
    reason: normalized.reason,
    remark: normalized.remark,
  };
}

function applyWorkspaceInventoryAdjustments(workspace, inventoryAdjustments) {
  const adjustments = normalizeInventoryAdjustments(inventoryAdjustments);
  if (!Array.isArray(workspace.inventories) || adjustments.length === 0) return;
  workspace.inventories = workspace.inventories.map((inventory) => {
    const matchingAdjustments = adjustments.filter((adjustment) => adjustment.inventoryItemId === inventory.id);
    if (matchingAdjustments.length === 0) return inventory;
    const onHandDelta = matchingAdjustments.reduce((sum, adjustment) => sum + adjustment.onHandQtyChange, 0);
    const reservedDelta = matchingAdjustments.reduce((sum, adjustment) => sum + adjustment.reservedQtyChange, 0);
    return {
      ...inventory,
      inStock: Math.max(0, Number(inventory.inStock ?? 0) + onHandDelta),
      reserved: Math.max(0, Number(inventory.reserved ?? 0) + reservedDelta),
    };
  });
}

function applyWorkspaceInventoryItems(workspace, inventoryItems, preserveNewerRecords = false) {
  const committedItems = new Map(normalizeInventoryItems(inventoryItems).map((item) => [item.inventoryItemId, item]));
  if (!Array.isArray(workspace.inventories) || committedItems.size === 0) return;
  workspace.inventories = workspace.inventories.map((inventory) => {
    const committed = committedItems.get(inventory.id ?? inventory.inventoryItemId);
    if (!committed || (preserveNewerRecords && !acceptsWorkspaceRecordVersion(inventory, committed))) return inventory;
    return {
      ...inventory,
      inStock: committed.onHandQty,
      reserved: committed.reservedQty,
      revision: committed.revision,
    };
  });
}

function normalizeFulfillmentRecord(record) {
  if (!record || typeof record !== "object") return null;
  const fulfillmentId = String(record.fulfillmentId ?? record.id ?? "").trim();
  if (!fulfillmentId) return null;
  return {
    fulfillmentId,
    bizNo: String(record.bizNo ?? record.biz_no ?? fulfillmentId).trim() || fulfillmentId,
    orderLineId: String(record.orderLineId ?? record.order_line_id ?? record.lineId ?? "").trim(),
    customerId: String(record.customerId ?? record.customer_id ?? "").trim(),
    customerSnapshot: normalizeObject(record.customerSnapshot ?? record.customer_snapshot),
    method: String(record.method ?? "").trim(),
    packingGroupAnchorId: String(record.packingGroupAnchorId ?? record.packing_group_anchor_id ?? ""),
    packingGroupRevision: Number(record.packingGroupRevision ?? record.packing_group_revision ?? 0),
    expectedQty: toFiniteInteger(record.expectedQty ?? record.expected_qty ?? record.qty),
    actualQty: optionalInteger(record.actualQty ?? record.actual_qty),
    status: String(record.status ?? "").trim(),
    latestNeededAt: record.latestNeededAt ?? record.latest_needed_at ?? record.latest ?? "",
    deliveredAt: record.deliveredAt ?? record.delivered_at ?? "",
    confirmedAt: record.confirmedAt ?? record.confirmed_at ?? "",
    confirmedBy: String(record.confirmedBy ?? record.confirmed_by ?? "").trim(),
    loadedAt: record.loadedAt ?? record.loaded_at ?? "",
    loadedBy: String(record.loadedBy ?? record.loaded_by ?? "").trim(),
    driverRemark: String(record.driverRemark ?? record.driver_remark ?? "").trim(),
    receiverName: String(record.receiverName ?? record.receiver_name ?? "").trim(),
    paperNoteStatus: String(record.paperNoteStatus ?? record.paper_note_status ?? "").trim(),
    paperOutboundStatus: String(record.paperOutboundStatus ?? record.paper_outbound_status ?? "待生成纸单").trim() || "待生成纸单",
    paperOutboundDocumentId: String(record.paperOutboundDocumentId ?? record.paper_outbound_document_id ?? "").trim(),
    physicalOutboundAt: record.physicalOutboundAt ?? record.physical_outbound_at ?? "",
    stockDeductedAt: record.stockDeductedAt ?? record.stock_deducted_at ?? "",
    stockDeductionNote: String(record.stockDeductionNote ?? record.stock_deduction_note ?? "").trim(),
    physicalExecutorEmployeeId: String(
      record.physicalExecutorEmployeeId ?? record.physical_executor_employee_id ?? "",
    ).trim(),
    physicalOutboundDocumentId: String(
      record.physicalOutboundDocumentId ?? record.physical_outbound_document_id ?? "",
    ).trim(),
    physicalOutboundDocumentVersion: Math.max(
      0,
      toFiniteInteger(record.physicalOutboundDocumentVersion ?? record.physical_outbound_document_version ?? 0),
    ),
    finalDeliveryStatus: String(record.finalDeliveryStatus ?? record.final_delivery_status ?? "待最终交付").trim() || "待最终交付",
    finalDeliveryAt: record.finalDeliveryAt ?? record.final_delivery_at ?? "",
    legacyStateReviewRequired:
      record.legacyStateReviewRequired === true || record.legacy_state_review_required === true,
    watermarkedPhotoAttached: record.watermarkedPhotoAttached === true || record.watermarked_photo_attached === true,
    watermarkedPhotoAttachmentId: String(record.watermarkedPhotoAttachmentId ?? record.watermarked_photo_attachment_id ?? "").trim(),
    watermarkedPhotoUrl: String(record.watermarkedPhotoUrl ?? record.watermarked_photo_url ?? "").trim(),
    watermarkId: String(record.watermarkId ?? record.watermark_id ?? "").trim(),
    watermarkText: String(record.watermarkText ?? record.watermark_text ?? "").trim(),
    watermarkCapturedAt: record.watermarkCapturedAt ?? record.watermark_captured_at ?? "",
    watermarkLocationLabel: String(record.watermarkLocationLabel ?? record.watermark_location_label ?? "").trim(),
    watermarkGeoPoint: String(record.watermarkGeoPoint ?? record.watermark_geo_point ?? "").trim(),
    watermarkAddress: String(record.watermarkAddress ?? record.watermark_address ?? "").trim(),
    watermarkOperatorId: String(record.watermarkOperatorId ?? record.watermark_operator_id ?? "").trim(),
    watermarkOperatorName: String(record.watermarkOperatorName ?? record.watermark_operator_name ?? "").trim(),
    signatureStatus: String(record.signatureStatus ?? record.signature_status ?? "").trim(),
    unsignedReason: String(record.unsignedReason ?? record.unsigned_reason ?? "").trim(),
    signaturePhotoAttached: record.signaturePhotoAttached === true || record.signature_photo_attached === true,
    signaturePhotoAttachmentId: String(record.signaturePhotoAttachmentId ?? record.signature_photo_attachment_id ?? "").trim(),
    deliveryEvidenceReviewStatus: String(record.deliveryEvidenceReviewStatus ?? record.delivery_evidence_review_status ?? "").trim(),
    deliveryEvidenceReviewedAt: record.deliveryEvidenceReviewedAt ?? record.delivery_evidence_reviewed_at ?? "",
    deliveryEvidenceReviewedBy: String(record.deliveryEvidenceReviewedBy ?? record.delivery_evidence_reviewed_by ?? "").trim(),
    deliveryEvidenceReviewedByUserId: String(
      record.deliveryEvidenceReviewedByUserId ?? record.delivery_evidence_reviewed_by_user_id ?? "",
    ).trim(),
    deliveryEvidenceIssueReason: String(record.deliveryEvidenceIssueReason ?? record.delivery_evidence_issue_reason ?? "").trim(),
    deliveryEvidenceReviewRemark: String(record.deliveryEvidenceReviewRemark ?? record.delivery_evidence_review_remark ?? "").trim(),
    deliveryEvidenceReviewUpdatedAt: record.deliveryEvidenceReviewUpdatedAt ?? record.delivery_evidence_review_updated_at ?? "",
    revision: Math.max(1, toFiniteInteger(record.revision ?? 1)),
    createdBy: String(record.createdBy ?? record.created_by ?? "").trim(),
    createdAt: record.createdAt ?? record.created_at ?? "",
  };
}

function normalizePaperOutboundDocument(record) {
  if (!record || typeof record !== "object") return null;
  const paperOutboundDocumentId = String(record.paperOutboundDocumentId ?? record.id ?? "").trim();
  const fulfillmentId = String(record.fulfillmentId ?? record.fulfillment_id ?? "").trim();
  const printRecordId = String(record.printRecordId ?? record.print_record_id ?? "").trim();
  if (!paperOutboundDocumentId || !fulfillmentId || !printRecordId) return null;
  return {
    paperOutboundDocumentId,
    fulfillmentId,
    printRecordId,
    documentType: String(record.documentType ?? record.document_type ?? "outbound_note").trim() || "outbound_note",
    instructionQty: optionalInteger(record.instructionQty ?? record.instruction_qty),
    instructionResolutionId: String(record.instructionResolutionId ?? record.instruction_resolution_id ?? ""),
    instructionDecisionId: String(record.instructionDecisionId ?? record.instruction_decision_id ?? ""),
    documentVersion: Math.max(1, toFiniteInteger(record.documentVersion ?? record.document_version ?? 1)),
    status: String(record.status ?? "待打印确认").trim() || "待打印确认",
    printedBy: String(record.printedBy ?? record.printed_by ?? "").trim(),
    printedAt: record.printedAt ?? record.printed_at ?? "",
    handedToWarehouseBy: String(record.handedToWarehouseBy ?? record.handed_to_warehouse_by ?? "").trim(),
    handedToWarehouseAt: record.handedToWarehouseAt ?? record.handed_to_warehouse_at ?? "",
    handoverNote: String(record.handoverNote ?? record.handover_note ?? "").trim(),
    voidedBy: String(record.voidedBy ?? record.voided_by ?? "").trim(),
    voidedAt: record.voidedAt ?? record.voided_at ?? "",
    voidReason: String(record.voidReason ?? record.void_reason ?? "").trim(),
    revision: Math.max(1, toFiniteInteger(record.revision ?? 1)),
    createdAt: record.createdAt ?? record.created_at ?? new Date().toISOString(),
    updatedAt: record.updatedAt ?? record.updated_at ?? new Date().toISOString(),
  };
}

function normalizeWarehouseOutboundExecution(record) {
  if (!record || typeof record !== "object") return null;
  const warehouseOutboundExecutionId = String(record.warehouseOutboundExecutionId ?? record.id ?? "").trim();
  const fulfillmentId = String(record.fulfillmentId ?? record.fulfillment_id ?? "").trim();
  const paperOutboundDocumentId = String(record.paperOutboundDocumentId ?? record.paper_outbound_document_id ?? "").trim();
  if (!warehouseOutboundExecutionId || !fulfillmentId || !paperOutboundDocumentId) return null;
  return {
    warehouseOutboundExecutionId,
    fulfillmentId,
    paperOutboundDocumentId,
    paperDocumentVersion: Math.max(1, toFiniteInteger(record.paperDocumentVersion ?? record.paper_document_version ?? 1)),
    paperDocumentRevision: Math.max(
      1,
      toFiniteInteger(record.paperDocumentRevision ?? record.paper_document_revision ?? 1),
    ),
    result: String(record.result ?? "").trim(),
    expectedQty: Math.max(0, toFiniteInteger(record.expectedQty ?? record.expected_qty ?? 0)),
    actualQty: optionalInteger(record.actualQty ?? record.actual_qty),
    physicalExecutorEmployeeId: String(
      record.physicalExecutorEmployeeId ?? record.physical_executor_employee_id ?? "",
    ).trim(),
    feedbackChannel: String(record.feedbackChannel ?? record.feedback_channel ?? "").trim(),
    executedAt: record.executedAt ?? record.executed_at ?? new Date().toISOString(),
    note: String(record.note ?? "").trim(),
    authenticatedOperatorId: String(
      record.authenticatedOperatorId ?? record.authenticated_operator_id ?? "",
    ).trim(),
    recordedAt: record.recordedAt ?? record.recorded_at ?? new Date().toISOString(),
    revision: Math.max(1, toFiniteInteger(record.revision ?? 1)),
    createdAt: record.createdAt ?? record.created_at ?? new Date().toISOString(),
    updatedAt: record.updatedAt ?? record.updated_at ?? new Date().toISOString(),
  };
}

function toWorkspacePaperOutboundDocument(record) {
  const normalized = normalizePaperOutboundDocument(record);
  return normalized
    ? { ...record, id: normalized.paperOutboundDocumentId, ...normalized }
    : null;
}

function toWorkspaceWarehouseOutboundExecution(record) {
  const normalized = normalizeWarehouseOutboundExecution(record);
  return normalized
    ? { ...record, id: normalized.warehouseOutboundExecutionId, ...normalized }
    : null;
}

function normalizePackages(records) {
  if (!Array.isArray(records)) return [];
  return records.map((record) => normalizePackage(record)).filter(Boolean);
}

function normalizePackage(record) {
  if (!record || typeof record !== "object") return null;
  const packageId = String(record.packageId ?? record.id ?? "").trim();
  const orderLineId = String(record.orderLineId ?? record.order_line_id ?? "").trim();
  if (!packageId || !orderLineId) return null;
  return {
    packageId,
    bizNo: String(record.bizNo ?? record.biz_no ?? packageId).trim() || packageId,
    orderLineId,
    fulfillmentId: String(record.fulfillmentId ?? record.fulfillment_id ?? "").trim(),
    contents: Array.isArray(record.contents ?? record.contents_json) ? (record.contents ?? record.contents_json) : [],
    packingRevision: Number(record.packingRevision ?? record.packing_revision ?? 0),
    supersededByBatchId: String(record.supersededByBatchId ?? record.superseded_by_batch_id ?? ""),
    packageSeq: Math.max(1, toFiniteInteger(record.packageSeq ?? record.package_seq ?? 1)),
    packageCount: Math.max(1, toFiniteInteger(record.packageCount ?? record.package_count ?? 1)),
    packedQty: toFiniteInteger(record.packedQty ?? record.packed_qty ?? record.qty),
    labelPrintRecordId: String(record.labelPrintRecordId ?? record.label_print_record_id ?? "").trim(),
    status: String(record.status ?? "待打印标签").trim() || "待打印标签",
    revision: Math.max(1, toFiniteInteger(record.revision ?? 1)),
    createdBy: String(record.createdBy ?? record.created_by ?? "").trim(),
    createdAt: record.createdAt ?? record.created_at ?? new Date().toISOString(),
  };
}

function normalizePackageSnapshot(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => ({
      packageId: String(item?.packageId ?? item?.id ?? "").trim(),
      revision: Math.max(1, toFiniteInteger(item?.revision ?? 1)),
    }))
    .filter((item) => item.packageId)
    .sort((left, right) => left.packageId.localeCompare(right.packageId));
}

function normalizeInventoryReservations(records) {
  if (!Array.isArray(records)) return [];
  return records.map((record) => normalizeInventoryReservation(record)).filter(Boolean);
}

function normalizeInventoryReservation(record) {
  if (!record || typeof record !== "object") return null;
  const reservationId = String(record.reservationId ?? record.id ?? "").trim();
  const orderLineId = String(record.orderLineId ?? record.order_line_id ?? "").trim();
  const inventoryItemId = String(record.inventoryItemId ?? record.inventory_item_id ?? "").trim();
  if (!reservationId || !orderLineId || !inventoryItemId) return null;
  return {
    reservationId,
    orderLineId,
    inventoryItemId,
    reservedQty: toFiniteInteger(record.reservedQty ?? record.reserved_qty ?? record.qty),
    reservationType: String(record.reservationType ?? record.reservation_type ?? "出库占用").trim() || "出库占用",
    status: String(record.status ?? "生效").trim() || "生效",
    expiresAt: record.expiresAt ?? record.expires_at ?? "",
    createdBy: String(record.createdBy ?? record.created_by ?? "").trim(),
    createdAt: record.createdAt ?? record.created_at ?? new Date().toISOString(),
  };
}

function normalizeInventoryLedgerEntries(records) {
  if (!Array.isArray(records)) return [];
  return records.map((record) => normalizeInventoryLedgerEntry(record)).filter(Boolean);
}

function normalizeInventoryLedgerEntry(record) {
  if (!record || typeof record !== "object") return null;
  const ledgerId = String(record.ledgerId ?? record.id ?? "").trim();
  const inventoryItemId = String(record.inventoryItemId ?? record.inventory_item_id ?? "").trim();
  if (!ledgerId || !inventoryItemId) return null;
  return {
    ledgerId,
    inventoryItemId,
    changeType: String(record.changeType ?? record.change_type ?? "出库扣减").trim() || "出库扣减",
    qtyBefore: toFiniteInteger(record.qtyBefore ?? record.qty_before ?? 0),
    qtyChange: toFiniteInteger(record.qtyChange ?? record.qty_change ?? 0),
    qtyAfter: toFiniteInteger(record.qtyAfter ?? record.qty_after ?? 0),
    sourceType: String(record.sourceType ?? record.source_type ?? "fulfillment_complete").trim() || "fulfillment_complete",
    sourceId: String(record.sourceId ?? record.source_id ?? "").trim(),
    operatorId: String(record.operatorId ?? record.operator_id ?? "").trim(),
    confirmedBy: String(record.confirmedBy ?? record.confirmed_by ?? "").trim(),
    occurredAt: record.occurredAt ?? record.occurred_at ?? new Date().toISOString(),
    createdAt: record.createdAt ?? record.created_at ?? new Date().toISOString(),
    reason: String(record.reason ?? "").trim(),
    remark: String(record.remark ?? "").trim(),
  };
}

function normalizeInventoryAdjustments(records) {
  if (!Array.isArray(records)) return [];
  return records.map((record) => normalizeInventoryAdjustment(record)).filter(Boolean);
}

function normalizeInventoryItems(records) {
  if (!Array.isArray(records)) return [];
  return records
    .map((record) => {
      const inventoryItemId = String(record?.inventoryItemId ?? record?.inventory_item_id ?? record?.id ?? "").trim();
      if (!inventoryItemId) return null;
      return {
        inventoryItemId,
        onHandQty: toFiniteInteger(record.onHandQty ?? record.on_hand_qty ?? record.inStock ?? 0),
        reservedQty: toFiniteInteger(record.reservedQty ?? record.reserved_qty ?? record.reserved ?? 0),
        revision: Math.max(1, toFiniteInteger(record.revision ?? 1)),
      };
    })
    .filter(Boolean);
}

function normalizeInventoryAdjustment(record) {
  if (!record || typeof record !== "object") return null;
  const inventoryItemId = String(record.inventoryItemId ?? record.inventory_item_id ?? "").trim();
  if (!inventoryItemId) return null;
  return {
    inventoryItemId,
    onHandQtyChange: toFiniteInteger(record.onHandQtyChange ?? record.on_hand_qty_change ?? 0),
    reservedQtyChange: toFiniteInteger(record.reservedQtyChange ?? record.reserved_qty_change ?? 0),
  };
}

function normalizePrintRecord(record, fallbackOperatorId = "") {
  if (!record || typeof record !== "object") return null;
  const printRecordId = String(record.printRecordId ?? record.id ?? "").trim();
  if (!printRecordId) return null;
  const status = String(record.status ?? "").trim() || "previewed";
  const printAction = String(record.printAction ?? record.print_action ?? "first_print").trim() || "first_print";
  const operatorId = String(record.operatorId ?? record.printedBy ?? record.printed_by ?? fallbackOperatorId ?? "").trim();
  const printDeviceSnapshot = normalizeObject(
    record.printDeviceSnapshot ?? record.printerDeviceSnapshot ?? record.printer_device_snapshot,
  );
  return {
    printRecordId,
    bizNo: String(record.bizNo ?? record.biz_no ?? printRecordId).trim() || printRecordId,
    targetType: String(record.targetType ?? record.target_type ?? "fulfillment").trim() || "fulfillment",
    targetId: String(record.targetId ?? record.target_id ?? "").trim(),
    templateId: String(record.templateId ?? record.template_id ?? "").trim(),
    documentType: String(record.documentType ?? record.document_type ?? "").trim(),
    printDeviceId: String(record.printDeviceId ?? record.printerDeviceId ?? record.printer_device_id ?? "").trim(),
    printDeviceName: String(record.printDeviceName ?? record.printerDeviceName ?? printDeviceSnapshot.name ?? "").trim(),
    printDeviceSnapshot,
    batchNo: String(record.batchNo ?? record.batch_no ?? "").trim(),
    status,
    printAction,
    fulfillmentRevision: optionalInteger(record.fulfillmentRevision ?? record.fulfillment_revision),
    packageSnapshot: normalizePackageSnapshot(record.packageSnapshot ?? record.package_snapshot_json),
    operatorId,
    printedBy: operatorId,
    printedAt: record.printedAt ?? record.printed_at ?? (["printed", "reprinted"].includes(status) ? new Date().toISOString() : ""),
    previousPrintRecordId: String(record.previousPrintRecordId ?? record.previous_print_record_id ?? "").trim(),
    reprintReason: String(record.reprintReason ?? record.reprint_reason ?? "").trim(),
    voidReason: String(record.voidReason ?? record.void_reason ?? "").trim(),
    relatedPrintRecordId: String(record.relatedPrintRecordId ?? record.replacedById ?? record.replaced_by_id ?? "").trim(),
    voidedBy: String(record.voidedBy ?? record.voided_by ?? "").trim(),
    voidedAt: record.voidedAt ?? record.voided_at ?? "",
    createdAt: record.createdAt ?? record.created_at ?? new Date().toISOString(),
  };
}

function normalizeFulfillmentException(record, fallbackOperatorId = "") {
  if (!record || typeof record !== "object") return null;
  const exceptionId = String(record.exceptionId ?? record.id ?? "").trim();
  if (!exceptionId) return null;
  const reasonCode = String(record.reasonCode ?? record.reason_code ?? "").trim();
  const reasonText = String(record.reasonText ?? record.reason ?? "").trim() || reasonCode || "other";
  return {
    exceptionId,
    fulfillmentId: String(record.fulfillmentId ?? record.fulfillment_id ?? "").trim(),
    exceptionType: String(record.exceptionType ?? record.exception_type ?? "quantity_mismatch").trim(),
    expectedQty: optionalInteger(record.expectedQty ?? record.expected_qty),
    actualQty: optionalInteger(record.actualQty ?? record.actual_qty),
    reasonCode: reasonCode || reasonText,
    reason: reasonText,
    status: String(record.status ?? "").trim() || "待办公室处理",
    todoId: String(record.todoId ?? record.todo_id ?? "").trim(),
    reportedBy: String(record.reportedBy ?? record.reported_by ?? fallbackOperatorId ?? "").trim(),
    occurredAt: record.occurredAt ?? record.occurred_at ?? record.createdAt ?? record.created_at ?? new Date().toISOString(),
    createdAt: record.createdAt ?? record.created_at ?? new Date().toISOString(),
  };
}

function normalizeStatementCandidate(candidate) {
  if (!candidate || typeof candidate !== "object") return null;
  const statement = normalizeStatement(candidate.statement);
  if (!statement) return null;
  return {
    statement,
    statementLine: normalizeStatementLine(candidate.statementLine),
    alreadyLinked: candidate.alreadyLinked === true,
  };
}

function normalizeStatement(record) {
  if (!record || typeof record !== "object") return null;
  const id = String(record.id ?? record.statementId ?? record.statement_id ?? "").trim();
  const customerId = String(record.customerId ?? record.customer_id ?? "").trim();
  if (!id || !customerId) return null;
  const period = String(record.period ?? "").trim();
  const periodDates = period.match(/(\d{4}-\d{2}-\d{2}|\d{2}-\d{2}).*?(\d{4}-\d{2}-\d{2}|\d{2}-\d{2})/);
  const createdAtMs = Date.parse(String(record.createdAt ?? record.created_at ?? ""));
  const fallbackYear = Number.isFinite(createdAtMs) ? new Date(createdAtMs).getUTCFullYear() : new Date().getUTCFullYear();
  const periodStart = normalizeStatementDate(record.periodStart ?? record.period_start ?? periodDates?.[1], fallbackYear);
  const periodEnd = normalizeStatementDate(record.periodEnd ?? record.period_end ?? periodDates?.[2], fallbackYear);
  return {
    ...record,
    id,
    statementId: id,
    bizNo: String(record.bizNo ?? record.biz_no ?? id).trim() || id,
    customerId,
    periodStart,
    periodEnd,
    period: period || `${periodStart} 至 ${periodEnd}`,
    status: String(record.status ?? "待生成").trim() || "待生成",
    receivable: toFiniteNumber(record.receivable ?? record.receivableAmount ?? record.receivable_amount, 0),
    received: toFiniteNumber(record.received ?? record.receivedAmount ?? record.received_amount, 0),
    variance: toFiniteNumber(record.variance ?? record.varianceAmount ?? record.variance_amount, 0),
    lineIds: Array.isArray(record.lineIds) ? [...record.lineIds] : [],
    sent: record.sent === true,
    createdBy: String(record.createdBy ?? record.created_by ?? "").trim(),
    createdAt: record.createdAt ?? record.created_at ?? new Date().toISOString(),
  };
}

function normalizeStatementLine(record) {
  if (!record || typeof record !== "object") return null;
  const id = String(record.id ?? record.statementLineId ?? record.statement_line_id ?? "").trim();
  const statementId = String(record.statementId ?? record.statement_id ?? "").trim();
  const orderLineId = String(record.orderLineId ?? record.order_line_id ?? "").trim();
  if (!id || !statementId || !orderLineId) return null;
  return {
    ...record,
    id,
    statementLineId: id,
    statementId,
    orderLineId,
    fulfillmentId: String(record.fulfillmentId ?? record.fulfillment_id ?? "").trim(),
    deliveredQty: toFiniteInteger(record.deliveredQty ?? record.delivered_qty, 0),
    chargeableQty: toFiniteInteger(record.chargeableQty ?? record.chargeable_qty, 0),
    freeQty: toFiniteInteger(record.freeQty ?? record.free_qty, 0),
    amount: toFiniteNumber(record.amount, 0),
    adjustmentAmount: toFiniteNumber(record.adjustmentAmount ?? record.adjustment_amount, 0),
    finalAmount: toFiniteNumber(record.finalAmount ?? record.final_amount ?? record.amount, 0),
    createdAt: record.createdAt ?? record.created_at ?? new Date().toISOString(),
  };
}

function normalizeStatementDate(value, fallbackYear) {
  const text = String(value ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  if (/^\d{2}-\d{2}$/.test(text)) return `${fallbackYear}-${text}`;
  return `${fallbackYear}-01-01`;
}

function normalizeTodoForPersistence(todo, fallbackOperatorId = "") {
  if (!todo || typeof todo !== "object") return null;
  const id = String(todo.id ?? "").trim();
  if (!id) return null;
  return {
    id,
    bizNo: String(todo.bizNo ?? todo.biz_no ?? id).trim() || id,
    type: String(todo.type ?? "").trim(),
    refType: String(todo.refType ?? todo.ref_type ?? inferTodoRefType(todo)).trim(),
    refId: String(todo.refId ?? todo.ref_id ?? todo.ref ?? "").trim(),
    priority: mapTodoPriority(todo.priority ?? todo.urgency),
    status: String(todo.status ?? "未处理").trim() || "未处理",
    summary: String(todo.summary ?? "").trim(),
    dueAt: todo.dueAt ?? todo.due_at ?? todo.latest ?? "",
    remindAt: todo.remindAt ?? todo.remind_at ?? "",
    handledBy: String(todo.handledBy ?? todo.handled_by ?? "").trim(),
    handledAt: todo.handledAt ?? todo.handled_at ?? "",
    handlingResult: String(todo.handlingResult ?? todo.handling_result ?? "").trim(),
    createdBy: String(todo.createdBy ?? todo.created_by ?? fallbackOperatorId ?? "").trim(),
    createdAt: todo.createdAt ?? todo.created_at ?? new Date().toISOString(),
  };
}

function normalizeOperationLogForPersistence(operationLog) {
  if (!operationLog || typeof operationLog !== "object") return null;
  const id = String(operationLog.id ?? "").trim();
  if (!id) return null;
  return {
    id,
    targetType: String(operationLog.targetType ?? operationLog.target_type ?? "").trim(),
    targetId: String(operationLog.targetId ?? operationLog.target_id ?? "").trim(),
    action: String(operationLog.action ?? "").trim(),
    before: operationLog.before ?? null,
    after: operationLog.after ?? null,
    reason: String(operationLog.reason ?? "").trim(),
    operatorId: String(operationLog.operatorId ?? operationLog.operator_id ?? "").trim(),
    pageKey: String(operationLog.pageKey ?? operationLog.page_key ?? "api").trim() || "api",
    occurredAt: operationLog.occurredAt ?? new Date().toISOString(),
    createdAt: operationLog.createdAt ?? new Date().toISOString(),
  };
}

function normalizePrintJobWriteMode(value, printJob) {
  if (!printJob) return "none";
  const mode = String(value ?? "create").trim().toLowerCase();
  if (mode === "create" || mode === "update") return mode;
  throw new Error("Print job write mode must be create or update");
}

function buildPackageUpdatesSql(records, parameters) {
  if (records.length === 0) {
    return "SELECT NULL::text AS id, 0::integer AS expected_revision, NULL::text AS label_print_record_id, NULL::text AS status WHERE false";
  }
  const values = records
    .map(
      (record) =>
        `(${parameters.text(record.packageId)}, ${parameters.integer(record.revision - 1)}, ${parameters.nullableText(
          record.labelPrintRecordId,
        )}, ${parameters.text(record.status)})`,
    )
    .join(",\n");
  return `SELECT id, expected_revision, label_print_record_id, status
FROM (VALUES
${values}
) AS updates(id, expected_revision, label_print_record_id, status)`;
}

function buildUpdatePackagesSql(records) {
  if (records.length === 0) return "SELECT NULL::json AS result WHERE false";
  return `UPDATE packages AS package
SET
  label_print_record_id = updates.label_print_record_id,
  status = updates.status,
  revision = package.revision + 1,
  updated_at = now()
FROM package_updates AS updates, locked_packages AS locked, package_write_guard AS guard
WHERE package.id = updates.id
  AND locked.id = package.id
  AND guard.ok
RETURNING ${packageJsonExpression("package")} AS result`;
}

function buildUpdateInventoryReservationsSql(records) {
  if (records.length === 0) return "SELECT NULL::json AS result WHERE false";
  return `UPDATE inventory_reservations AS reservation
SET
  reserved_qty = updates.reserved_qty,
  status = updates.status,
  updated_at = now()
FROM reservation_updates AS updates, reservation_write_guard AS guard
WHERE reservation.id = updates.id AND guard.ok
RETURNING ${inventoryReservationJsonExpression("reservation")} AS result`;
}

function buildUpdateInventoryItemsSql(records) {
  if (records.length === 0) return "SELECT NULL::json AS result WHERE false";
  return `UPDATE inventory_items AS item
SET
  on_hand_qty = item.on_hand_qty + delta.on_hand_qty_change,
  reserved_qty = item.reserved_qty + delta.reserved_qty_change,
  revision = item.revision + 1,
  updated_at = now()
FROM inventory_deltas AS delta, inventory_write_guard AS guard
WHERE item.id = delta.inventory_item_id AND guard.ok
RETURNING json_build_object(
  'inventoryItemId', item.id,
  'onHandQty', item.on_hand_qty,
  'reservedQty', item.reserved_qty,
  'revision', item.revision
) AS result`;
}

function buildInventoryReservationUpdatesSql(records, parameters) {
  if (records.length === 0) {
    return "SELECT NULL::text AS id, 0::integer AS reserved_qty, NULL::text AS status, NULL::text AS order_line_id, NULL::text AS inventory_item_id WHERE false";
  }
  const values = records
    .map(
      (record) => `(${parameters.text(record.reservationId)}, ${parameters.integer(record.reservedQty)}, ${parameters.text(record.status)}, ${parameters.text(record.orderLineId)}, ${parameters.text(record.inventoryItemId)})`,
    )
    .join(",\n");
  return `SELECT id, reserved_qty, status, order_line_id, inventory_item_id
FROM (VALUES
${values}
) AS updates(id, reserved_qty, status, order_line_id, inventory_item_id)`;
}

function buildInventoryAdjustmentDeltasSql(records, parameters) {
  if (records.length === 0) {
    return "SELECT NULL::text AS inventory_item_id, 0::integer AS on_hand_qty_change, 0::integer AS reserved_qty_change WHERE false";
  }
  const values = records
    .map(
      (record) =>
        `(${parameters.text(record.inventoryItemId)}, ${parameters.integer(record.onHandQtyChange)}, ${parameters.integer(record.reservedQtyChange)})`,
    )
    .join(",\n");
  return `SELECT
  inventory_item_id,
  SUM(on_hand_qty_change)::integer AS on_hand_qty_change,
  SUM(reserved_qty_change)::integer AS reserved_qty_change
FROM (VALUES
${values}
) AS raw(inventory_item_id, on_hand_qty_change, reserved_qty_change)
GROUP BY inventory_item_id`;
}

function buildInsertInventoryLedgerEntriesSql(records, parameters) {
  if (records.length === 0) return "SELECT NULL::json AS result WHERE false";
  const values = records
    .map(
      (record) => `(
    ${parameters.text(record.ledgerId)},
    ${parameters.text(record.inventoryItemId)},
    ${parameters.text(record.changeType)},
    ${parameters.integer(record.qtyBefore)},
    ${parameters.integer(record.qtyChange)},
    ${parameters.integer(record.qtyAfter)},
    ${parameters.text(record.sourceType)},
    ${parameters.text(record.sourceId)},
    ${parameters.nullableText(record.operatorId)},
    ${parameters.nullableText(record.confirmedBy)},
    ${parameters.timestamp(record.occurredAt)},
    ${parameters.timestamp(record.createdAt)},
    ${parameters.nullableText(record.reason)},
    ${parameters.nullableText(record.remark)}
  )`,
    )
    .join(",\n");
  return `INSERT INTO inventory_ledger_entries (
  id,
  inventory_item_id,
  change_type,
  qty_before,
  qty_change,
  qty_after,
  source_type,
  source_id,
  operator_id,
  confirmed_by,
  occurred_at,
  created_at,
  reason,
  remark
) VALUES
${values}
ON CONFLICT (id) DO UPDATE SET
  inventory_item_id = EXCLUDED.inventory_item_id,
  change_type = EXCLUDED.change_type,
  qty_before = EXCLUDED.qty_before,
  qty_change = EXCLUDED.qty_change,
  qty_after = EXCLUDED.qty_after,
  source_type = EXCLUDED.source_type,
  source_id = EXCLUDED.source_id,
  reason = EXCLUDED.reason,
  remark = EXCLUDED.remark
RETURNING ${inventoryLedgerJsonExpression("inventory_ledger_entries")} AS result`;
}

function buildInsertPrintRecordSql(printRecord, parameters) {
  if (!printRecord) return "SELECT NULL::json AS result WHERE false";
  return `INSERT INTO print_records (
  id,
  biz_no,
  target_type,
  target_id,
  template_id,
  printer_device_id,
  printer_device_snapshot,
  batch_no,
  print_action,
  status,
  fulfillment_revision,
  document_type,
  package_snapshot_json,
  void_reason,
  replaced_by_id,
  printed_by,
  printed_at,
  created_at
) VALUES (
  ${parameters.text(printRecord.printRecordId)},
  ${parameters.text(printRecord.bizNo)},
  ${parameters.text(printRecord.targetType)},
  ${parameters.text(printRecord.targetId)},
  ${parameters.nullableText(printRecord.templateId)},
  ${parameters.nullableText(printRecord.printDeviceId)},
  ${parameters.json(printRecord.printDeviceSnapshot)},
  ${parameters.nullableText(printRecord.batchNo)},
  ${parameters.text(printRecord.printAction)},
  ${parameters.text(printRecord.status)},
  ${parameters.nullableInteger(printRecord.fulfillmentRevision)},
  ${parameters.text(printRecord.documentType)},
  ${parameters.json(printRecord.packageSnapshot)},
  ${parameters.nullableText(printRecord.voidReason)},
  ${parameters.nullableText(printRecord.relatedPrintRecordId)},
  ${parameters.nullableText(printRecord.printedBy)},
  ${parameters.nullableTimestamp(printRecord.printedAt)},
  ${parameters.timestamp(printRecord.createdAt)}
)
ON CONFLICT (id) DO UPDATE SET
  target_type = EXCLUDED.target_type,
  target_id = EXCLUDED.target_id,
  template_id = EXCLUDED.template_id,
  printer_device_id = EXCLUDED.printer_device_id,
  printer_device_snapshot = EXCLUDED.printer_device_snapshot,
  batch_no = EXCLUDED.batch_no,
  print_action = EXCLUDED.print_action,
  status = EXCLUDED.status,
  fulfillment_revision = EXCLUDED.fulfillment_revision,
  document_type = EXCLUDED.document_type,
  package_snapshot_json = EXCLUDED.package_snapshot_json,
  void_reason = EXCLUDED.void_reason,
  replaced_by_id = EXCLUDED.replaced_by_id,
  printed_by = EXCLUDED.printed_by,
  printed_at = EXCLUDED.printed_at
RETURNING ${printRecordJsonExpression("print_records")} AS result`;
}

function carrierBusinessDate(input) {
  return new Date(Date.parse(input.finalDeliveryTimeEvidence.actualHandoffAt) + 8 * 3600000).toISOString().slice(0, 10);
}

function buildLockedCarrierStatementsSql(input, parameters) {
  if (!input.finalDeliveryTimeEvidence) return "SELECT NULL::text AS id, NULL::integer AS revision, NULL::text AS status, NULL::timestamptz AS last_sent_at WHERE false";
  const date = carrierBusinessDate(input);
  const orderId = input.statementCandidate?.periodEvidence?.orderId;
  const scope = orderId ? orderBillFilterSql(orderId, parameters)
    : `period_start <= ${parameters.text(date)}::date AND period_end >= ${parameters.text(date)}::date`;
  return `SELECT id, revision, status, last_sent_at FROM statements
    WHERE customer_id = ${parameters.text(input.finalDeliveryTimeEvidence.customerId)}
      AND ${scope}
    ORDER BY id FOR UPDATE`;
}

function buildCarrierHandoffTimeGuardSql(input, fulfillment, parameters) {
  const evidence = input.finalDeliveryTimeEvidence;
  if (!evidence) return "TRUE";
  const prior = (input.workspace?.statements ?? []).find(row => row.id === input.statementCandidate?.statement?.id);
  const statementGuard = prior
    ? `(SELECT COUNT(*) FROM locked_carrier_statements) = 1 AND EXISTS (SELECT 1 FROM locked_carrier_statements WHERE id = ${parameters.text(prior.id)} AND revision = ${parameters.integer(prior.revision ?? 1)} AND status IN ('待生成','待发送','本期待对账') AND last_sent_at IS NULL)`
    : `(SELECT COUNT(*) FROM locked_carrier_statements) = 0`;
  return `EXISTS (SELECT 1 FROM locked_fulfillment WHERE physical_outbound_at = ${parameters.timestamp(evidence.physicalOutboundAt)}
    AND final_delivery_at IS NULL AND delivered_at IS NULL
    AND ${parameters.timestamp(evidence.actualHandoffAt)} >= physical_outbound_at
    AND ${parameters.timestamp(evidence.actualHandoffAt)} <= ${parameters.timestamp(evidence.confirmedAt)}
    AND ${parameters.timestamp(evidence.actualHandoffAt)} <= CURRENT_TIMESTAMP)
    AND ${parameters.timestamp(fulfillment.finalDeliveryAt)} = ${parameters.timestamp(evidence.actualHandoffAt)}
    AND ${parameters.timestamp(fulfillment.confirmedAt)} = ${parameters.timestamp(evidence.confirmedAt)}
    AND (${statementGuard})`;
}

function statementDateContains(statement, date) {
  const [start, end] = String(statement.period ?? "").split(" 至 ");
  return (statement.periodStart ?? statement.period_start ?? start) <= date && (statement.periodEnd ?? statement.period_end ?? end) >= date;
}

function buildLockedWarehouseExecutionPaperDocumentSql(execution, parameters) {
  if (!execution) return "SELECT NULL::text AS id, NULL::integer AS revision, NULL::text AS status, NULL::integer AS document_version WHERE false";
  return `SELECT document.id, document.revision, document.status, document.document_version, document.fulfillment_id,document.instruction_qty,document.instruction_resolution_id,document.instruction_decision_id,document.created_at, record.status AS print_status
FROM paper_outbound_documents AS document JOIN print_records AS record ON record.id = document.print_record_id
WHERE document.id = ${parameters.text(execution.paperOutboundDocumentId)}
  AND document.fulfillment_id = ${parameters.text(execution.fulfillmentId)}
  AND NOT EXISTS (SELECT 1 FROM paper_outbound_documents AS newer WHERE newer.fulfillment_id = document.fulfillment_id
    AND (newer.document_version > document.document_version OR (newer.document_version = document.document_version AND newer.created_at > document.created_at)))
FOR UPDATE OF document, record`;
}

function buildWarehouseExecutionGuardSql(execution, parameters) {
  if (!execution) return "true";
  const paperStatus = "(SELECT status FROM locked_execution_paper_document)";
  const validPaperStage = execution.result === "已备货"
    ? `${paperStatus} NOT IN ('已作废', 'voided')`
    : execution.result === "数量不符"
      ? `(${paperStatus} = '已交库房' OR (${paperStatus} NOT IN ('已作废', 'voided') AND EXISTS (
        SELECT 1 FROM locked_fulfillment f WHERE f.stock_deducted_at IS NOT NULL
          AND f.physical_outbound_at IS NULL AND f.loaded_at IS NULL AND f.final_delivery_at IS NULL AND f.delivered_at IS NULL
          AND f.status NOT IN ('已取消','已作废','已送达','已交付','已提货','已拉走','已完成')
          AND EXISTS (SELECT 1 FROM inventory_ledger_entries l WHERE l.source_id=f.id AND l.source_type='fulfillment_note_print' AND l.qty_change<0)
      )))`
      : `${paperStatus} = '已交库房'`;
  return `(SELECT COUNT(*) FROM locked_execution_paper_document) = 1
    AND (SELECT status FROM locked_fulfillment) NOT IN ('已取消', '已作废')
    AND (SELECT revision FROM locked_execution_paper_document) = ${parameters.integer(execution.paperDocumentRevision)}
    AND (SELECT print_status FROM locked_execution_paper_document) IN ('printed', 'reprinted')
    AND ${validPaperStage}
    AND (SELECT document_version FROM locked_execution_paper_document) = ${parameters.integer(execution.paperDocumentVersion)}
    ${execution.result === "实物已出库" ? `AND (SELECT COALESCE(p.instruction_qty,f.expected_qty) FROM locked_execution_paper_document p CROSS JOIN locked_fulfillment f)=${parameters.integer(execution.actualQty)}
    AND (NOT EXISTS(SELECT 1 FROM locked_execution_paper_document WHERE instruction_resolution_id IS NOT NULL OR instruction_decision_id IS NOT NULL)
      AND (SELECT expected_qty FROM locked_fulfillment)=${parameters.integer(execution.actualQty)}
      AND (SELECT COALESCE(actual_qty,expected_qty)=expected_qty AND status NOT IN ('数量差异待处理','待补货','无法出库','送货异常') FROM locked_fulfillment)
      AND NOT EXISTS(SELECT 1 FROM fulfillment_exceptions e WHERE e.fulfillment_id=(SELECT id FROM locked_fulfillment) AND e.exception_type='quantity_mismatch' AND e.status NOT IN('已解决','已作废'))
      OR EXISTS(SELECT 1 FROM locked_execution_paper_document p JOIN fulfillment_quantity_variance_resolutions r ON r.id=p.instruction_resolution_id JOIN business_decision_records d ON d.id=p.instruction_decision_id CROSS JOIN locked_fulfillment f
       WHERE f.status NOT IN ('数量差异待处理','待补货','无法出库','送货异常') AND r.fulfillment_id=f.id AND r.business_decision_id=d.id AND r.expected_qty=f.expected_qty AND r.actual_qty=f.actual_qty AND r.actual_qty=${parameters.integer(execution.actualQty)} AND r.resolution_result IN('按实际数量出库','赠送数量')
       AND r.created_at<=p.created_at AND d.business_type='fulfillment' AND d.business_id=f.id AND d.decision_scope='fulfillment_quantity_variance' AND d.status='active'
       AND NOT EXISTS(SELECT 1 FROM fulfillment_quantity_variance_resolutions newer WHERE newer.fulfillment_id=f.id AND (newer.created_at>r.created_at OR (newer.created_at=r.created_at AND newer.id>r.id)))
       AND NOT EXISTS(SELECT 1 FROM fulfillment_exceptions e WHERE e.fulfillment_id=f.id AND e.exception_type='quantity_mismatch' AND e.status NOT IN('已解决','已作废'))
       FOR SHARE OF r,d)
      OR (NOT EXISTS(SELECT 1 FROM locked_execution_paper_document WHERE instruction_resolution_id IS NOT NULL OR instruction_decision_id IS NOT NULL)
       AND EXISTS(SELECT 1 FROM locked_fulfillment f JOIN order_lines l ON l.id=f.order_line_id
         WHERE f.actual_qty=${parameters.integer(execution.actualQty)}
           AND f.status NOT IN ('数量差异待处理','待补货','无法出库','送货异常')
           AND ((f.expected_qty>0 AND f.actual_qty<>f.expected_qty
             AND abs(f.actual_qty-f.expected_qty)<=floor(f.expected_qty*${AUTO_QUANTITY_TOLERANCE_RATE})
             AND l.order_type=ANY(${parameters.textArray(PRODUCTION_MADE_ORDER_TYPE_ALIASES)}) AND COALESCE(l.qty_basis,'pieces')='pieces')
           OR (${verifiedRollBatchSql(parameters)}
             AND NOT EXISTS(SELECT 1 FROM fulfillment_quantity_variance_resolutions rv WHERE rv.fulfillment_id=f.id))))
       AND NOT EXISTS(SELECT 1 FROM fulfillment_exceptions e WHERE e.fulfillment_id=(SELECT id FROM locked_fulfillment) AND e.exception_type='quantity_mismatch' AND e.status NOT IN('已解决','已作废'))))` : ""}`;
}

function outboundPackageEvidenceQuantity(input, fulfillment, execution) {
  if (execution?.result === "实物已出库") return execution.actualQty;
  if (["confirm_fulfillment_print_from_driver", "driver_complete_delivery"].includes(input.operationLog?.action)
    && (input.inventoryAdjustments ?? []).some(row => row.onHandQtyChange < 0)) return fulfillment.actualQty ?? fulfillment.expectedQty;
  return null;
}

function buildOutboundPackageEvidenceCtes(quantity, parameters) {
  if (quantity === null) return "";
  return `outbound_package_lookup AS MATERIALIZED (
    SELECT id, order_line_id, COALESCE(NULLIF(packing_group_anchor_id,''),id) AS label_target,
      (COALESCE(packing_group_anchor_id,'')<>'' OR method=ANY(${parameters.textArray(deliveryMethods)})) AS required
    FROM locked_fulfillment
  ),
  locked_outbound_packages AS MATERIALIZED (
    SELECT p.id, p.order_line_id, p.status, p.label_print_record_id, p.packed_qty, p.contents_json
    FROM packages p JOIN outbound_package_lookup f ON p.fulfillment_id=f.label_target
    WHERE f.required AND p.status <> ALL(${parameters.textArray(invalidPackageStatuses)})
    ORDER BY p.id FOR SHARE OF p
  ),
  locked_outbound_labels AS MATERIALIZED (
    SELECT r.id FROM print_records r JOIN outbound_package_lookup f ON r.target_id=f.label_target
    WHERE r.id IN (SELECT label_print_record_id FROM locked_outbound_packages)
      AND r.target_type='fulfillment' AND r.status IN ('printed','reprinted')
      AND r.document_type=ANY(${parameters.textArray(outboundPackageLabels)})
    ORDER BY r.id FOR SHARE OF r
  ),`;
}

function buildOutboundPackageEvidenceGuard(quantity, parameters) {
  return `(NOT COALESCE((SELECT required FROM outbound_package_lookup),false) OR (
    EXISTS (SELECT 1 FROM locked_outbound_packages)
    AND NOT EXISTS (
      SELECT 1 FROM locked_outbound_packages p LEFT JOIN locked_outbound_labels r ON r.id=p.label_print_record_id
      WHERE p.status<>'已打印标签' OR r.id IS NULL
    )
    AND ((SELECT CASE WHEN COUNT(*) FILTER (WHERE COALESCE(item->>'packedQty','') !~ '^[1-9][0-9]{0,9}$'
      OR item->>'orderLineId' IS DISTINCT FROM f.order_line_id)=0
      THEN SUM(CASE WHEN item->>'packedQty' ~ '^[1-9][0-9]{0,9}$' THEN (item->>'packedQty')::bigint END) END
      FROM locked_outbound_packages p CROSS JOIN outbound_package_lookup f
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_array_length(p.contents_json)>0 THEN p.contents_json
        ELSE jsonb_build_array(jsonb_build_object('fulfillmentId',f.label_target,'orderLineId',p.order_line_id,'packedQty',p.packed_qty)) END) item
      WHERE item->>'fulfillmentId'=f.id)=${parameters.integer(quantity)}) IS TRUE
  ))`;
}

function buildWritePaperOutboundDocumentSql(document, parameters) {
  if (!document) return "SELECT NULL::json AS result WHERE false";
  return `INSERT INTO paper_outbound_documents (
  id,
  fulfillment_id,
  print_record_id,
  document_type,
  document_version,
  instruction_qty,
  instruction_resolution_id,
  instruction_decision_id,
  status,
  printed_by,
  printed_at,
  handed_to_warehouse_by,
  handed_to_warehouse_at,
  handover_note,
  voided_by,
  voided_at,
  void_reason,
  revision,
  created_at,
  updated_at
) VALUES (
  ${parameters.text(document.paperOutboundDocumentId)},
  ${parameters.text(document.fulfillmentId)},
  ${parameters.text(document.printRecordId)},
  ${parameters.text(document.documentType)},
  ${parameters.integer(document.documentVersion)},
  ${parameters.nullableInteger(document.instructionQty)},
  ${parameters.nullableText(document.instructionResolutionId)},
  ${parameters.nullableText(document.instructionDecisionId)},
  ${parameters.text(document.status)},
  ${parameters.nullableText(document.printedBy)},
  ${parameters.nullableTimestamp(document.printedAt)},
  ${parameters.nullableText(document.handedToWarehouseBy)},
  ${parameters.nullableTimestamp(document.handedToWarehouseAt)},
  ${parameters.text(document.handoverNote)},
  ${parameters.nullableText(document.voidedBy)},
  ${parameters.nullableTimestamp(document.voidedAt)},
  ${parameters.text(document.voidReason)},
  ${parameters.integer(document.revision)},
  ${parameters.timestamp(document.createdAt)},
  ${parameters.timestamp(document.updatedAt)}
)
ON CONFLICT (id) DO UPDATE SET
  status = EXCLUDED.status,
  printed_by = EXCLUDED.printed_by,
  printed_at = EXCLUDED.printed_at,
  handed_to_warehouse_by = EXCLUDED.handed_to_warehouse_by,
  handed_to_warehouse_at = EXCLUDED.handed_to_warehouse_at,
  handover_note = EXCLUDED.handover_note,
  voided_by = EXCLUDED.voided_by,
  voided_at = EXCLUDED.voided_at,
  void_reason = EXCLUDED.void_reason,
  revision = EXCLUDED.revision,
  updated_at = EXCLUDED.updated_at
WHERE paper_outbound_documents.revision = EXCLUDED.revision - 1
RETURNING ${paperOutboundDocumentJsonExpression("paper_outbound_documents")} AS result`;
}

function buildInsertWarehouseOutboundExecutionSql(execution, parameters) {
  if (!execution) return "SELECT NULL::json AS result WHERE false";
  return `INSERT INTO warehouse_outbound_executions (
  id,
  fulfillment_id,
  paper_outbound_document_id,
  paper_document_version,
  result,
  expected_qty,
  actual_qty,
  physical_executor_employee_id,
  feedback_channel,
  executed_at,
  note,
  authenticated_operator_id,
  recorded_at,
  revision,
  created_at,
  updated_at
) VALUES (
  ${parameters.text(execution.warehouseOutboundExecutionId)},
  ${parameters.text(execution.fulfillmentId)},
  ${parameters.text(execution.paperOutboundDocumentId)},
  ${parameters.integer(execution.paperDocumentVersion)},
  ${parameters.text(execution.result)},
  ${parameters.integer(execution.expectedQty)},
  ${parameters.nullableInteger(execution.actualQty)},
  ${parameters.text(execution.physicalExecutorEmployeeId)},
  ${parameters.text(execution.feedbackChannel)},
  ${parameters.timestamp(execution.executedAt)},
  ${parameters.text(execution.note)},
  ${parameters.text(execution.authenticatedOperatorId)},
  ${parameters.timestamp(execution.recordedAt)},
  ${parameters.integer(execution.revision)},
  ${parameters.timestamp(execution.createdAt)},
  ${parameters.timestamp(execution.updatedAt)}
)
ON CONFLICT (id) DO NOTHING
RETURNING ${warehouseOutboundExecutionJsonExpression("warehouse_outbound_executions")} AS result`;
}

function buildInsertPrintJobSql(printJob, parameters) {
  if (!printJob) return "SELECT NULL::json AS result WHERE false";
  const operationLogId = `COALESCE(
    (SELECT id FROM inserted_print_job_operation_log),
    ${parameters.nullableText(printJob.operationLogId)}
  )`;
  return `INSERT INTO print_jobs (
  id,
  biz_no,
  print_record_id,
  target_type,
  target_id,
  document_type,
  template_id,
  printer_device_id,
  printer_device_snapshot,
  driver_mode,
  job_status,
  attempt_no,
  source_print_job_id,
  requested_by,
  queued_at,
  sent_at,
  finished_at,
  error_code,
  error_message,
  payload_json,
  metadata_json,
  operation_log_id,
  revision,
  created_at,
  updated_at
)
SELECT
  ${parameters.text(printJob.printJobId)},
  ${parameters.text(printJob.bizNo)},
  ${parameters.nullableText(printJob.printRecordId)},
  ${parameters.text(printJob.targetType)},
  ${parameters.text(printJob.targetId)},
  ${parameters.text(printJob.documentType)},
  ${parameters.nullableText(printJob.templateId)},
  ${parameters.nullableText(printJob.printDeviceId)},
  ${parameters.json(printJob.printDeviceSnapshot)},
  ${parameters.text(printJob.driverMode)},
  ${parameters.text(printJob.jobStatus)},
  ${parameters.integer(printJob.attemptNo)},
  ${parameters.nullableText(printJob.sourcePrintJobId)},
  ${parameters.nullableText(printJob.requestedBy)},
  ${parameters.nullableTimestamp(printJob.queuedAt)},
  ${parameters.nullableTimestamp(printJob.sentAt)},
  ${parameters.nullableTimestamp(printJob.finishedAt)},
  ${parameters.nullableText(printJob.errorCode)},
  ${parameters.nullableText(printJob.errorMessage)},
  ${parameters.json(printJob.payload)},
  ${parameters.json(printJob.metadata)},
  ${operationLogId},
  1,
  ${parameters.timestamp(printJob.createdAt)},
  ${parameters.timestamp(printJob.updatedAt)}
FROM inserted_print_record AS inserted_record
WHERE inserted_record.result->>'printRecordId' = ${parameters.text(printJob.printRecordId)}
ON CONFLICT (id) DO NOTHING
RETURNING ${printJobJsonExpression("print_jobs")} AS result`;
}

function buildLockedPrintJobSql(printJob, printJobWriteMode, parameters) {
  if (!printJob || printJobWriteMode !== "update") {
    return "SELECT NULL::text AS id, NULL::integer AS revision WHERE false";
  }
  return `SELECT id, revision
FROM print_jobs
WHERE id = ${parameters.text(printJob.printJobId)}
FOR UPDATE`;
}

function buildWritePrintJobSql(printJob, printJobWriteMode, parameters) {
  if (!printJob) return "SELECT NULL::json AS result WHERE false";
  if (printJobWriteMode === "create") return buildInsertPrintJobSql(printJob, parameters);
  const expectedRevision = Math.max(1, Number(printJob.revision) || 1);
  const operationLogId = `COALESCE(
    (SELECT id FROM inserted_print_job_operation_log),
    ${parameters.nullableText(printJob.operationLogId)}
  )`;
  return `UPDATE print_jobs
SET
  job_status = ${parameters.text(printJob.jobStatus)},
  sent_at = ${parameters.nullableTimestamp(printJob.sentAt)},
  finished_at = ${parameters.nullableTimestamp(printJob.finishedAt)},
  error_code = ${parameters.nullableText(printJob.errorCode)},
  error_message = ${parameters.nullableText(printJob.errorMessage)},
  metadata_json = ${parameters.json(printJob.metadata)},
  operation_log_id = ${operationLogId},
  revision = print_jobs.revision + 1,
  updated_at = ${parameters.timestamp(printJob.updatedAt)}
FROM locked_print_job AS locked
WHERE print_jobs.id = locked.id
  AND locked.revision = ${parameters.integer(expectedRevision)}
RETURNING ${printJobJsonExpression("print_jobs")} AS result`;
}

function buildInsertFulfillmentExceptionSql(fulfillmentException, parameters) {
  if (!fulfillmentException) return "SELECT NULL::json AS result WHERE false";
  return `INSERT INTO fulfillment_exceptions (
  id,
  fulfillment_id,
  exception_type,
  expected_qty,
  actual_qty,
  reason_code,
  reason,
  status,
  todo_id,
  reported_by,
  occurred_at,
  created_at,
  updated_at
) VALUES (
  ${parameters.text(fulfillmentException.exceptionId)},
  ${parameters.text(fulfillmentException.fulfillmentId)},
  ${parameters.text(fulfillmentException.exceptionType)},
  ${parameters.nullableInteger(fulfillmentException.expectedQty)},
  ${parameters.nullableInteger(fulfillmentException.actualQty)},
  ${parameters.text(fulfillmentException.reasonCode)},
  ${parameters.text(fulfillmentException.reason)},
  ${parameters.text(fulfillmentException.status)},
  ${parameters.nullableText(fulfillmentException.todoId)},
  ${parameters.nullableText(fulfillmentException.reportedBy)},
  ${parameters.timestamp(fulfillmentException.occurredAt)},
  ${parameters.timestamp(fulfillmentException.createdAt)},
  now()
)
ON CONFLICT (id) DO UPDATE SET
  exception_type = EXCLUDED.exception_type,
  expected_qty = EXCLUDED.expected_qty,
  actual_qty = EXCLUDED.actual_qty,
  reason_code = EXCLUDED.reason_code,
  reason = EXCLUDED.reason,
  status = EXCLUDED.status,
  todo_id = EXCLUDED.todo_id,
  reported_by = EXCLUDED.reported_by,
  occurred_at = EXCLUDED.occurred_at,
  updated_at = now()
RETURNING ${fulfillmentExceptionJsonExpression("fulfillment_exceptions")} AS result`;
}

function buildInsertTodoSql(todo, parameters) {
  if (!todo) return "SELECT NULL::json AS result WHERE false";
  return `INSERT INTO todos (
  id,
  biz_no,
  type,
  ref_type,
  ref_id,
  priority,
  status,
  summary,
  due_at,
  remind_at,
  handled_by,
  handled_at,
  handling_result,
  created_by,
  created_at,
  updated_at
) VALUES (
  ${parameters.text(todo.id)},
  ${parameters.text(todo.bizNo)},
  ${parameters.text(todo.type)},
  ${parameters.text(todo.refType)},
  ${parameters.text(todo.refId)},
  ${parameters.text(todo.priority)},
  ${parameters.text(todo.status)},
  ${parameters.text(todo.summary)},
  ${parameters.nullableTimestamp(todo.dueAt)},
  ${parameters.nullableTimestamp(todo.remindAt)},
  ${parameters.nullableText(todo.handledBy)},
  ${parameters.nullableTimestamp(todo.handledAt)},
  ${parameters.nullableText(todo.handlingResult)},
  ${parameters.nullableText(todo.createdBy)},
  ${parameters.timestamp(todo.createdAt)},
  now()
)
ON CONFLICT (id) DO UPDATE SET
  type = EXCLUDED.type,
  ref_type = EXCLUDED.ref_type,
  ref_id = EXCLUDED.ref_id,
  priority = EXCLUDED.priority,
  status = EXCLUDED.status,
  summary = EXCLUDED.summary,
  due_at = EXCLUDED.due_at,
  remind_at = EXCLUDED.remind_at,
  handled_by = EXCLUDED.handled_by,
  handled_at = EXCLUDED.handled_at,
  handling_result = EXCLUDED.handling_result,
  updated_at = now()
RETURNING ${todoJsonExpression("todos")} AS result`;
}

function buildUpsertStatementSql(statement, statementLine, parameters, orderId) {
  if (!statement) return "SELECT NULL::text AS id, NULL::json AS result WHERE false";
  const receivableIncrement = statementLine
    ? `CASE WHEN EXISTS (
      SELECT 1 FROM statement_lines WHERE fulfillment_id = ${parameters.text(statementLine.fulfillmentId)} OR id = ${parameters.text(statementLine.id)}
    ) THEN 0 ELSE ${parameters.number(statementLine.finalAmount)} END`
    : "0";
  return `INSERT INTO statements (
  id,
  biz_no,
  customer_id,
  period_start,
  period_end,
  status,
  receivable_amount,
  received_amount,
  variance_amount,
  created_by,
  created_at,
  updated_at
) VALUES (
  ${parameters.text(statement.id)},
  ${parameters.text(statement.bizNo)},
  ${parameters.text(statement.customerId)},
  ${parameters.text(statement.periodStart)}::date,
  ${parameters.text(statement.periodEnd)}::date,
  ${parameters.text(statement.status)},
  ${receivableIncrement},
  ${parameters.number(statement.received)},
  ${parameters.number(statement.variance)},
  ${parameters.nullableText(statement.createdBy)},
  ${parameters.timestamp(statement.createdAt)},
  now()
)
ON CONFLICT (id) DO UPDATE SET
  ${orderId ? `period_start = LEAST(statements.period_start, EXCLUDED.period_start),
  period_end = GREATEST(statements.period_end, EXCLUDED.period_end),` : ""}
  receivable_amount = statements.receivable_amount + EXCLUDED.receivable_amount,
  variance_amount = CASE WHEN EXCLUDED.receivable_amount <> 0
    THEN GREATEST(0, statements.receivable_amount + EXCLUDED.receivable_amount - statements.received_amount)
    ELSE statements.variance_amount END,
  revision = statements.revision + CASE WHEN EXCLUDED.receivable_amount <> 0 THEN 1 ELSE 0 END,
  updated_at = CASE WHEN EXCLUDED.receivable_amount <> 0 THEN now() ELSE statements.updated_at END
RETURNING id, ${statementJsonExpression("statements")} AS result`;
}

function buildInsertStatementLineSql(statementLine, parameters) {
  if (!statementLine) return "SELECT NULL::json AS result WHERE false";
  return `INSERT INTO statement_lines (
  id,
  statement_id,
  order_line_id,
  fulfillment_id,
  delivered_qty,
  chargeable_qty,
  free_qty,
  amount,
  adjustment_amount,
  final_amount,
  created_at
)
SELECT
  ${parameters.text(statementLine.id)},
  upserted_statement.id,
  ${parameters.text(statementLine.orderLineId)},
  ${parameters.nullableText(statementLine.fulfillmentId)},
  ${parameters.integer(statementLine.deliveredQty)},
  ${parameters.integer(statementLine.chargeableQty)},
  ${parameters.integer(statementLine.freeQty)},
  ${parameters.number(statementLine.amount)},
  ${parameters.number(statementLine.adjustmentAmount)},
  ${parameters.number(statementLine.finalAmount)},
  ${parameters.timestamp(statementLine.createdAt)}
FROM upserted_statement
WHERE NOT EXISTS (
  SELECT 1 FROM statement_lines WHERE fulfillment_id = ${parameters.text(statementLine.fulfillmentId)} OR id = ${parameters.text(statementLine.id)}
)
RETURNING ${statementLineJsonExpression("statement_lines")} AS result`;
}

function buildInsertOperationLogSql(operationLog, parameters, immutable = false) {
  if (!operationLog) return "SELECT NULL::text AS id WHERE false";
  return `INSERT INTO operation_logs (
  id,
  target_type,
  target_id,
  action,
  before_json,
  after_json,
  reason,
  operator_id,
  page_key,
  occurred_at,
  created_at
) VALUES (
  ${parameters.text(operationLog.id)},
  ${parameters.text(operationLog.targetType)},
  ${parameters.text(operationLog.targetId)},
  ${parameters.text(operationLog.action)},
  ${parameters.json(operationLog.before)},
  ${parameters.json(operationLog.after)},
  ${parameters.text(operationLog.reason)},
  ${parameters.nullableText(operationLog.operatorId)},
  ${parameters.text(operationLog.pageKey)},
  ${parameters.timestamp(operationLog.occurredAt)},
  ${parameters.timestamp(operationLog.createdAt)}
)
${immutable ? "" : `ON CONFLICT (id) DO UPDATE SET
  target_type = EXCLUDED.target_type,
  target_id = EXCLUDED.target_id,
  action = EXCLUDED.action,
  before_json = EXCLUDED.before_json,
  after_json = EXCLUDED.after_json,
  reason = EXCLUDED.reason,
  operator_id = EXCLUDED.operator_id,
  page_key = EXCLUDED.page_key`}
RETURNING id`;
}

function fulfillmentJsonExpression(alias) {
  return `(jsonb_build_object(
    'fulfillmentId', ${alias}.id,
    'bizNo', ${alias}.biz_no,
    'orderLineId', ${alias}.order_line_id,
    'customerId', ${alias}.customer_id,
    'customerSnapshot', ${alias}.customer_snapshot,
    'method', ${alias}.method,
    'expectedQty', ${alias}.expected_qty,
    'actualQty', ${alias}.actual_qty,
    'status', ${alias}.status,
    'latestNeededAt', ${alias}.latest_needed_at,
    'deliveredAt', ${alias}.delivered_at,
    'confirmedAt', ${alias}.confirmed_at,
    'confirmedBy', ${alias}.confirmed_by,
    'loadedAt', ${alias}.loaded_at,
    'loadedBy', ${alias}.loaded_by,
    'driverRemark', ${alias}.driver_remark,
    'receiverName', ${alias}.receiver_name,
    'paperNoteStatus', ${alias}.paper_note_status,
    'paperOutboundStatus', ${alias}.paper_outbound_status,
    'paperOutboundDocumentId', ${alias}.paper_outbound_document_id,
    'physicalOutboundAt', ${alias}.physical_outbound_at,
    'stockDeductedAt', ${alias}.stock_deducted_at,
    'stockDeductionNote', ${alias}.stock_deduction_note,
    'physicalExecutorEmployeeId', ${alias}.physical_executor_employee_id,
    'physicalOutboundDocumentId', ${alias}.physical_outbound_document_id,
    'physicalOutboundDocumentVersion', ${alias}.physical_outbound_document_version,
    'finalDeliveryStatus', ${alias}.final_delivery_status,
    'finalDeliveryAt', ${alias}.final_delivery_at,
    'legacyStateReviewRequired', ${alias}.legacy_state_review_required,
    'watermarkedPhotoAttached', ${alias}.watermarked_photo_attached,
    'watermarkedPhotoAttachmentId', ${alias}.watermarked_photo_attachment_id,
    'watermarkedPhotoUrl', ${alias}.watermarked_photo_url,
    'watermarkId', ${alias}.watermark_id,
    'watermarkText', ${alias}.watermark_text,
    'watermarkCapturedAt', ${alias}.watermark_captured_at,
    'watermarkLocationLabel', ${alias}.watermark_location_label,
    'watermarkGeoPoint', ${alias}.watermark_geo_point,
    'watermarkAddress', ${alias}.watermark_address,
    'watermarkOperatorId', ${alias}.watermark_operator_id,
    'watermarkOperatorName', ${alias}.watermark_operator_name
  ) || jsonb_build_object(
    'packingGroupAnchorId', ${alias}.packing_group_anchor_id,
    'packingGroupRevision', ${alias}.packing_group_revision,
    'signatureStatus', ${alias}.signature_status,
    'unsignedReason', ${alias}.unsigned_reason,
    'signaturePhotoAttached', ${alias}.signature_photo_attached,
    'signaturePhotoAttachmentId', ${alias}.signature_photo_attachment_id,
    'deliveryEvidenceReviewStatus', ${alias}.delivery_evidence_review_status,
    'deliveryEvidenceReviewedAt', ${alias}.delivery_evidence_reviewed_at,
    'deliveryEvidenceReviewedBy', ${alias}.delivery_evidence_reviewed_by,
    'deliveryEvidenceReviewedByUserId', ${alias}.delivery_evidence_reviewed_by_user_id,
    'deliveryEvidenceIssueReason', ${alias}.delivery_evidence_issue_reason,
    'deliveryEvidenceReviewRemark', ${alias}.delivery_evidence_review_remark,
    'deliveryEvidenceReviewUpdatedAt', ${alias}.delivery_evidence_review_updated_at,
    'revision', ${alias}.revision,
    'createdBy', ${alias}.created_by,
    'createdAt', ${alias}.created_at
  ))::json`;
}

function printRecordJsonExpression(alias) {
  return `json_build_object(
    'printRecordId', ${alias}.id,
    'bizNo', ${alias}.biz_no,
    'targetType', ${alias}.target_type,
    'targetId', ${alias}.target_id,
    'templateId', ${alias}.template_id,
    'printDeviceId', ${alias}.printer_device_id,
    'printDeviceSnapshot', ${alias}.printer_device_snapshot,
    'batchNo', ${alias}.batch_no,
    'status', ${alias}.status,
    'printAction', ${alias}.print_action,
    'documentType', ${alias}.document_type,
    'fulfillmentRevision', ${alias}.fulfillment_revision,
    'packageSnapshot', ${alias}.package_snapshot_json,
    'operatorId', ${alias}.printed_by,
    'printedAt', ${alias}.printed_at,
    'voidReason', ${alias}.void_reason,
    'relatedPrintRecordId', ${alias}.replaced_by_id,
    'createdAt', ${alias}.created_at
  )`;
}

function paperOutboundDocumentJsonExpression(alias) {
  return `json_build_object(
    'paperOutboundDocumentId', ${alias}.id,
    'fulfillmentId', ${alias}.fulfillment_id,
    'printRecordId', ${alias}.print_record_id,
    'documentType', ${alias}.document_type,
    'instructionQty', ${alias}.instruction_qty,
    'instructionResolutionId', ${alias}.instruction_resolution_id,
    'instructionDecisionId', ${alias}.instruction_decision_id,
    'documentVersion', ${alias}.document_version,
    'status', ${alias}.status,
    'printedBy', ${alias}.printed_by,
    'printedAt', ${alias}.printed_at,
    'handedToWarehouseBy', ${alias}.handed_to_warehouse_by,
    'handedToWarehouseAt', ${alias}.handed_to_warehouse_at,
    'handoverNote', ${alias}.handover_note,
    'voidedBy', ${alias}.voided_by,
    'voidedAt', ${alias}.voided_at,
    'voidReason', ${alias}.void_reason,
    'revision', ${alias}.revision,
    'createdAt', ${alias}.created_at,
    'updatedAt', ${alias}.updated_at
  )`;
}

function warehouseOutboundExecutionJsonExpression(alias) {
  return `json_build_object(
    'warehouseOutboundExecutionId', ${alias}.id,
    'fulfillmentId', ${alias}.fulfillment_id,
    'paperOutboundDocumentId', ${alias}.paper_outbound_document_id,
    'paperDocumentVersion', ${alias}.paper_document_version,
    'result', ${alias}.result,
    'expectedQty', ${alias}.expected_qty,
    'actualQty', ${alias}.actual_qty,
    'physicalExecutorEmployeeId', ${alias}.physical_executor_employee_id,
    'feedbackChannel', ${alias}.feedback_channel,
    'executedAt', ${alias}.executed_at,
    'note', ${alias}.note,
    'authenticatedOperatorId', ${alias}.authenticated_operator_id,
    'recordedAt', ${alias}.recorded_at,
    'revision', ${alias}.revision,
    'createdAt', ${alias}.created_at,
    'updatedAt', ${alias}.updated_at
  )`;
}

function packageJsonExpression(alias) {
  return `json_build_object(
    'packageId', ${alias}.id,
    'bizNo', ${alias}.biz_no,
    'orderLineId', ${alias}.order_line_id,
    'fulfillmentId', ${alias}.fulfillment_id,
    'contents', ${alias}.contents_json,
    'packingRevision', ${alias}.packing_revision,
    'supersededByBatchId', ${alias}.superseded_by_batch_id,
    'packageSeq', ${alias}.package_seq,
    'packageCount', ${alias}.package_count,
    'packedQty', ${alias}.packed_qty,
    'labelPrintRecordId', ${alias}.label_print_record_id,
    'status', ${alias}.status,
    'revision', ${alias}.revision,
    'createdBy', ${alias}.created_by,
    'createdAt', ${alias}.created_at
  )`;
}

function fulfillmentExceptionJsonExpression(alias) {
  return `json_build_object(
    'exceptionId', ${alias}.id,
    'fulfillmentId', ${alias}.fulfillment_id,
    'exceptionType', ${alias}.exception_type,
    'expectedQty', ${alias}.expected_qty,
    'actualQty', ${alias}.actual_qty,
    'reasonCode', ${alias}.reason_code,
    'reason', ${alias}.reason,
    'status', ${alias}.status,
    'todoId', ${alias}.todo_id,
    'reportedBy', ${alias}.reported_by,
    'occurredAt', ${alias}.occurred_at,
    'createdAt', ${alias}.created_at
  )`;
}

function inventoryReservationJsonExpression(alias) {
  return `json_build_object(
    'reservationId', ${alias}.id,
    'orderLineId', ${alias}.order_line_id,
    'inventoryItemId', ${alias}.inventory_item_id,
    'reservedQty', ${alias}.reserved_qty,
    'reservationType', ${alias}.reservation_type,
    'status', ${alias}.status,
    'expiresAt', ${alias}.expires_at,
    'createdBy', ${alias}.created_by,
    'createdAt', ${alias}.created_at
  )`;
}

function inventoryLedgerJsonExpression(alias) {
  return `json_build_object(
    'ledgerId', ${alias}.id,
    'inventoryItemId', ${alias}.inventory_item_id,
    'changeType', ${alias}.change_type,
    'qtyBefore', ${alias}.qty_before,
    'qtyChange', ${alias}.qty_change,
    'qtyAfter', ${alias}.qty_after,
    'sourceType', ${alias}.source_type,
    'sourceId', ${alias}.source_id,
    'operatorId', ${alias}.operator_id,
    'confirmedBy', ${alias}.confirmed_by,
    'occurredAt', ${alias}.occurred_at,
    'createdAt', ${alias}.created_at,
    'reason', ${alias}.reason,
    'remark', ${alias}.remark
  )`;
}

function todoJsonExpression(alias) {
  return `json_build_object(
    'id', ${alias}.id,
    'bizNo', ${alias}.biz_no,
    'type', ${alias}.type,
    'refType', ${alias}.ref_type,
    'refId', ${alias}.ref_id,
    'priority', ${alias}.priority,
    'status', ${alias}.status,
    'summary', ${alias}.summary,
    'dueAt', ${alias}.due_at,
    'remindAt', ${alias}.remind_at,
    'handledBy', ${alias}.handled_by,
    'handledAt', ${alias}.handled_at,
    'handlingResult', ${alias}.handling_result,
    'createdBy', ${alias}.created_by,
    'createdAt', ${alias}.created_at
  )`;
}

function statementJsonExpression(alias) {
  return `json_build_object(
    'id', ${alias}.id,
    'statementId', ${alias}.id,
    'customerId', ${alias}.customer_id,
    'periodStart', ${alias}.period_start,
    'periodEnd', ${alias}.period_end,
    'period', CONCAT(${alias}.period_start::text, ' 至 ', ${alias}.period_end::text),
    'status', ${alias}.status,
    'receivable', ${alias}.receivable_amount,
    'received', ${alias}.received_amount,
    'variance', ${alias}.variance_amount,
    'revision', ${alias}.revision,
    'lineIds', (SELECT COALESCE(json_agg(line.order_line_id ORDER BY line.created_at, line.id), '[]'::json) FROM statement_lines AS line WHERE line.statement_id = ${alias}.id),
    'createdBy', ${alias}.created_by,
    'createdAt', ${alias}.created_at
  )`;
}

function statementLineJsonExpression(alias) {
  return `json_build_object(
    'id', ${alias}.id,
    'statementLineId', ${alias}.id,
    'statementId', ${alias}.statement_id,
    'orderLineId', ${alias}.order_line_id,
    'fulfillmentId', ${alias}.fulfillment_id,
    'deliveredQty', ${alias}.delivered_qty,
    'chargeableQty', ${alias}.chargeable_qty,
    'freeQty', ${alias}.free_qty,
    'amount', ${alias}.amount,
    'adjustmentAmount', ${alias}.adjustment_amount,
    'finalAmount', ${alias}.final_amount,
    'createdAt', ${alias}.created_at
  )`;
}


function normalizeObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value;
}

function getPrintRecordId(value) {
  return value?.printRecordId ?? value?.id;
}

function getPrintJobId(value) {
  return value?.printJobId ?? value?.id;
}

function getPaperOutboundDocumentId(value) {
  return value?.paperOutboundDocumentId ?? value?.id;
}

function getWarehouseOutboundExecutionId(value) {
  return value?.warehouseOutboundExecutionId ?? value?.id;
}

function getPackageId(value) {
  return value?.packageId ?? value?.id;
}

function inferTodoRefType(todo) {
  const ref = String(todo.ref ?? todo.refId ?? todo.ref_id ?? "").trim();
  if (ref.startsWith("ST-")) return "statement";
  if (ref.startsWith("DRAFT")) return "order_draft";
  if (ref.startsWith("F")) return "fulfillment";
  return "order_line";
}

function mapTodoPriority(value) {
  const map = {
    急: "urgent",
    今天: "urgent",
    异常: "exception",
    关注: "management_watch",
    普通: "normal",
  };
  return map[String(value ?? "").trim()] ?? String(value ?? "normal").trim() ?? "normal";
}

function optionalInteger(value) {
  if (value === null || value === undefined || value === "") return null;
  return toFiniteInteger(value);
}

function toFiniteInteger(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.trunc(number);
}

function toFiniteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function assertLocalPrintPricingSnapshot(input) {
  const snapshot = input.statementCandidate?.billingSnapshot ?? input.printBillingSnapshot;
  if (snapshot && (snapshot.orderLineId !== (input.fulfillment?.orderLineId ?? input.fulfillment?.lineId) || JSON.stringify(captureFulfillmentBillingSnapshot(input.workspace, snapshot.orderLineId)) !== JSON.stringify(snapshot))) throw fulfillmentConflict(input.fulfillment?.revision);
  if (input.legacyPrintOrderPrice) {
    const line = (input.workspace.orderLines ?? []).find(row => (row.id ?? row.orderLineId) === input.legacyPrintOrderPrice.id);
    if (JSON.stringify(captureLegacyPrintOrderPrice(line)) !== JSON.stringify(input.legacyPrintOrderPrice)) throw fulfillmentConflict(input.fulfillment?.revision);
  }
}

function fulfillmentOperationalBoundsSql(action,fulfillment,parameters) {
 const base="SELECT 1 FROM locked_fulfillment WHERE ";
 if(action === "resolve_driver_delivery_exception")return "EXISTS ("+base+"status='送货异常' AND final_delivery_at IS NULL AND delivered_at IS NULL AND COALESCE(actual_qty,expected_qty)="+parameters.integer(fulfillment.actualQty)+" AND expected_qty="+parameters.integer(fulfillment.expectedQty)+")";
 if (["cancel_fulfillment","record_warehouse_outbound_execution","resolve_fulfillment_quantity_variance"].includes(action)) return "EXISTS ("+base+"physical_outbound_at IS NULL AND loaded_at IS NULL AND final_delivery_at IS NULL AND status NOT IN ('已交付','已完成','已取消'))";
 if(action==="driver_resubmit_delivery_evidence") return "EXISTS ("+base+"COALESCE(actual_qty,expected_qty) = "+parameters.integer(fulfillment.actualQty)+" AND (delivered_at IS NULL OR delivered_at = "+parameters.nullableTimestamp(fulfillment.deliveredAt)+") AND (final_delivery_at IS NULL OR final_delivery_at = "+parameters.nullableTimestamp(fulfillment.finalDeliveryAt)+"))";
 if (["driver_complete_delivery","driver_resubmit_delivery_evidence","driver_report_delivery_exception"].includes(action)) return "EXISTS ("+base+"COALESCE(actual_qty,expected_qty) = "+parameters.integer(fulfillment.actualQty)+")";
 return "TRUE";
}
function assertLocalFulfillmentOperationalBounds(input) {
 const next=input.fulfillment??{},id=next.fulfillmentId??next.id;
 const current=(input.workspace.fulfillments??[]).find(row=>(row.fulfillmentId??row.id)===id);
 if(!current || (current.orderLineId??current.lineId)!==(next.orderLineId??next.lineId)) throw fulfillmentConflict(next.revision);
 const action=input.operationLog?.action;
 if (["print_fulfillment", "confirm_fulfillment_print_from_driver"].includes(action) && noteDocumentTypes.includes(input.printRecord?.documentType)) {
   const lineId = current.orderLineId ?? current.lineId;
   const line = (input.workspace.orderLines ?? []).find(row => (row.orderLineId ?? row.id) === lineId);
   const confirming = action === "confirm_fulfillment_print_from_driver";
   const job = input.confirmingNoteJob ?? input.printJob;
   const record = input.printRecord;
   const historicalReprint = hasVoidedNoteSource(input.workspace, record, confirming ? job : undefined);
   const readiness = fulfillmentNoteReadiness(input.workspace, current, line, {
     historicalReprint,
     requiredStockQty: captureWarehouseInstruction(input.workspace, current).instructionQty,
     operationalNetDeduction: operationalPaperNetDeduction(input.workspace, current),
     ...(confirming ? { printedQty: job?.payload?.printTemplate?.fields?.totalQuantity } : {}),
     onSitePickup: record.documentType === "pickup_note" && record.printAction === "first_print" && !!job?.payload?.request?.onSitePickup?.employeeId,
   });
   if (!readiness.ready || (current.actualQty ?? null) !== (next.actualQty ?? null)) throw fulfillmentConflict(current.revision);
 }

  if (input.warehouseOutboundExecution) {
    if (["已取消", "已作废"].includes(current.status)) throw fulfillmentConflict(current.revision);
    const execution = input.warehouseOutboundExecution;
    const documents = (input.workspace.paperOutboundDocuments ?? []).filter(row => row.fulfillmentId === id)
      .sort((left, right) => Number(right.documentVersion) - Number(left.documentVersion) || String(right.createdAt).localeCompare(String(left.createdAt)));
    const paper = documents[0];
    const print = (input.workspace.printRecords ?? []).find(row => (row.printRecordId ?? row.id) === paper?.printRecordId);
    if (!paper || (paper.paperOutboundDocumentId ?? paper.id) !== execution.paperOutboundDocumentId || Number(paper.revision) !== Number(execution.paperDocumentRevision)
      || Number(paper.documentVersion) !== Number(execution.paperDocumentVersion) || !hasTrustedWarehousePaper(paper, print, id)
      || (execution.result !== "已备货" && paper.status !== "已交库房"
        && !mayReportDeductedPaperMismatchBeforeHandoff(input.workspace, current, execution.result))) throw fulfillmentConflict(current.revision);
    if (execution.result === "实物已出库" && resolveWarehouseInstructionQuantity(input.workspace, current, paper) !== Number(execution.actualQty)) throw fulfillmentConflict(current.revision);
  }
  const packageEvidenceQty = outboundPackageEvidenceQuantity(input, next, input.warehouseOutboundExecution);
  if (packageEvidenceQty !== null && !outboundPackageEvidence(input.workspace, current, packageEvidenceQty).ready) throw fulfillmentConflict(current.revision);
  if (input.finalDeliveryTimeEvidence) {
    const evidence = input.finalDeliveryTimeEvidence;
    const actual = Date.parse(evidence.actualHandoffAt), recorded = Date.parse(evidence.confirmedAt), physical = Date.parse(current.physicalOutboundAt);
    if (!Number.isFinite(actual) || !Number.isFinite(recorded) || !Number.isFinite(physical) || actual < physical || actual > recorded
      || physical !== Date.parse(evidence.physicalOutboundAt) || current.finalDeliveryAt || current.deliveredAt) throw fulfillmentConflict(current.revision);
    // For per-order bills matchesDeliveryPeriod checks every linked line, including
    // closed bills for this order. Other orders on the same day are independent.
    if (input.statementCandidate?.periodEvidence?.orderId) {
      if (input.statementCandidate.periodEvidence.customerId !== evidence.customerId) throw fulfillmentConflict(current.revision);
    } else {
      const date = new Date(actual + 8 * 3600000).toISOString().slice(0, 10);
      const matching = (input.workspace.statements ?? []).filter(row => row.customerId === evidence.customerId && statementDateContains(row, date));
      if (matching.length > 1 || matching.some(row => row.sent || !["待生成", "待发送", "本期待对账"].includes(row.status)
        || row.id !== input.statementCandidate?.statement?.id)) throw fulfillmentConflict(current.revision);
    }
  }
  if (action === "resolve_driver_delivery_exception") {
    const priorTodo = input.driverExceptionTodoBefore;
    const currentTodo = (input.workspace.todos ?? []).find((item) => item.id === priorTodo?.id);
    if (!currentTodo || JSON.stringify(driverTodoSnapshot(currentTodo)) !== JSON.stringify(driverTodoSnapshot(priorTodo))) throw fulfillmentConflict(current.revision);
    const beforeException = input.driverExceptionBefore;
    const exception = (input.workspace.fulfillmentExceptions ?? []).find((item) => (item.exceptionId ?? item.id) === (beforeException?.exceptionId ?? beforeException?.id));
    if (!exception || exception.fulfillmentId !== (next.fulfillmentId ?? next.id) || exception.exceptionType !== "delivery_exception" || exception.status !== beforeException.status || ["已解决", "已作废"].includes(exception.status) || current.status !== "送货异常" || current.deliveredAt || current.finalDeliveryAt || Number(next.actualQty) !== Number(current.actualQty ?? current.expectedQty ?? current.qty) || Number(next.expectedQty) !== Number(current.expectedQty ?? current.qty)) throw fulfillmentConflict(current.revision);
    const remaining = input.workspace.fulfillmentExceptions.filter((item) => item !== exception && item.fulfillmentId === exception.fulfillmentId && item.exceptionType === "delivery_exception" && !["已解决", "已作废"].includes(item.status));
    const expectedStatus = remaining.length ? "送货异常" : current.loadedAt ? "配送中" : "待送货";
    if (next.status !== expectedStatus) throw fulfillmentConflict(current.revision);
  }

 if(input.deliveryEvidenceSnapshot && !matchesDeliveryEvidenceSnapshot(input.deliveryEvidenceSnapshot,current)) throw fulfillmentConflict(current.revision);
 if(action==="driver_resubmit_delivery_evidence" && ["deliveredAt","finalDeliveryAt"].some(key=>current[key]&&Date.parse(current[key])!==Date.parse(next[key]))) throw fulfillmentConflict(current.revision);
 if(["cancel_fulfillment","record_warehouse_outbound_execution","resolve_fulfillment_quantity_variance"].includes(action) && (current.physicalOutboundAt||current.loadedAt||current.finalDeliveryAt||["已交付","已完成","已取消"].includes(current.status))) throw fulfillmentConflict(current.revision);
 if(["driver_complete_delivery","driver_resubmit_delivery_evidence","driver_report_delivery_exception"].includes(action) && Number(next.actualQty)!==Number(current.actualQty??current.expectedQty??current.qty)) throw fulfillmentConflict(current.revision);
}

function resolveDriverResolutionReplay(existing, body, operatorId) {
  if (!existing) return null;
  if (existing.requestHash !== buildIdempotencyRequestHash({ ...body, operatorId })) {
    const error = new Error("同一提交标识不能用于不同的异常处理内容。");
    error.statusCode = 409; error.code = "IDEMPOTENCY_KEY_REUSED"; throw error;
  }
  return { ...cloneJson(existing.response), replayed: true };
}

function driverTodoSnapshot(value) {
  const todo = normalizeTodoForPersistence(value);
  return todo && [todo.id, todo.type, todo.refId, todo.status, todo.handledBy, todo.handledAt ? new Date(todo.handledAt).toISOString() : "", todo.handlingResult];
}
function buildDriverExceptionTodoGuardSql(input, parameters) {
  const todo = normalizeTodoForPersistence(input.driverExceptionTodoBefore);
  if (!todo) return 'FALSE';
  return `EXISTS (SELECT 1 FROM locked_driver_exception_todo WHERE id = ${parameters.text(todo.id)} AND type = ${parameters.text(todo.type)} AND ref_id = ${parameters.text(todo.refId)} AND status = ${parameters.text(todo.status)} AND handled_by IS NOT DISTINCT FROM ${parameters.nullableText(todo.handledBy)} AND handled_at IS NOT DISTINCT FROM ${parameters.nullableTimestamp(todo.handledAt)} AND handling_result IS NOT DISTINCT FROM ${parameters.nullableText(todo.handlingResult)})`;
}

function assertDriverResolutionInput(input) {
 if(input.operationLog?.action !== "resolve_driver_delivery_exception")return;
 if(!input.driverExceptionTodoBefore || input.driverExceptionTodoBefore.id !== input.todo?.id || input.driverExceptionBefore?.todoId !== input.todo?.id || !input.driverExceptionBefore || (input.driverExceptionBefore.exceptionId ?? input.driverExceptionBefore.id)!==(input.fulfillmentException?.exceptionId ?? input.fulfillmentException?.id) || input.driverExceptionBefore.fulfillmentId !== (input.fulfillment?.fulfillmentId ?? input.fulfillment?.id) || input.driverExceptionBefore.exceptionType !== "delivery_exception" || ["已解决","已作废"].includes(input.driverExceptionBefore.status) || input.fulfillmentException?.status !== "已解决" || [input.inventoryReservations,input.inventoryAdjustments,input.inventoryLedgerEntries,input.packages].some(items=>items?.length) || input.statementCandidate || input.paperOutboundDocument || input.warehouseOutboundExecution || input.printRecord || input.printJob)throw new Error("Driver exception resolution must preserve inventory, accounting, packages and outbound evidence.");
 if((input.workspace?.operationLogs ?? []).some(log=>log.id===input.operationLog.id))throw fulfillmentConflict(input.fulfillment.revision);
}


function checksOutboundInventory(input) {
  return input.operationLog?.action === "driver_complete_delivery"
    || (input.operationLog?.action === "confirm_fulfillment_print_from_driver"
      && Boolean(input.inventoryAdjustments?.length || input.inventoryReservations?.length || input.inventoryLedgerEntries?.length))
    || (input.operationLog?.action === "record_warehouse_outbound_execution"
      && input.warehouseOutboundExecution?.result === "实物已出库");
}

function deductionQuantity(input, fulfillment) {
  // 常规现货打单时尚未交货，实交数可以为空。其他出库动作仍必须给出实数。
  return input.operationLog?.action === "confirm_fulfillment_print_from_driver"
    ? fulfillment.actualQty ?? fulfillment.expectedQty ?? fulfillment.qty
    : fulfillment.actualQty;
}

function assertLocalOutboundInventoryConservation(input) {
  if (!checksOutboundInventory(input)) return;
  const fail = () => {
    const error = new Error("实出数量、库存扣减、占用或库存流水已变化，请刷新后核对。");
    error.code = "ERP_FULFILLMENT_INVENTORY_CONSERVATION_CONFLICT";
    error.statusCode = 409;
    throw error;
  };
  const integer = (value) => {
    if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "" || !Number.isSafeInteger(Number(value))) fail();
    return Number(value);
  };
  const { workspace, fulfillment } = input;
  const fulfillmentId = fulfillment.fulfillmentId ?? fulfillment.id;
  const lineId = fulfillment.orderLineId ?? fulfillment.lineId;
  const adjustments = input.inventoryAdjustments ?? [];
  const reservations = input.inventoryReservations ?? [];
  const ledgers = input.inventoryLedgerEntries ?? [];
  const noMovements = !adjustments.length && !reservations.length && !ledgers.length;
  const current = workspace.fulfillments.find(row => (row.fulfillmentId ?? row.id) === fulfillmentId);
  if (input.operationLog.action === "driver_complete_delivery" && current?.physicalOutboundAt) {
    if (!noMovements) fail();
    return;
  }
  const actual = integer(deductionQuantity(input, fulfillment));
  if (actual <= 0) fail();
  if (current?.stockDeductedAt) {
    const netDeducted = netDeductedFulfillmentQuantity(workspace, fulfillmentId);
    if (!noMovements || (netDeducted > 0 && netDeducted !== actual)) fail();
    return;
  }
  if (noMovements) {
    const line = (workspace.orderLines ?? []).find(row => (row.orderLineId ?? row.id) === lineId);
    if (!isDirectProductionOrderType(line?.orderType) || (workspace.inventoryReservations ?? []).some(row =>
      (row.orderLineId ?? row.order_line_id) === lineId && isReleasableInventoryReservation(row))) fail();
    return;
  }
  const deltas = new Map();
  if (!reservations.length && (workspace.inventoryReservations ?? []).some(row =>
    (row.orderLineId ?? row.order_line_id) === lineId && isReleasableInventoryReservation(row))) fail();
  for (const adjustment of adjustments) {
    const itemId = adjustment.inventoryItemId ?? adjustment.inventory_item_id;
    if (!itemId) fail();
    const delta = deltas.get(itemId) ?? { onHand: 0, reserved: 0 };
    delta.onHand += integer(adjustment.onHandQtyChange ?? adjustment.on_hand_qty_change ?? 0);
    delta.reserved += integer(adjustment.reservedQtyChange ?? adjustment.reserved_qty_change ?? 0);
    if (!Number.isSafeInteger(delta.onHand) || !Number.isSafeInteger(delta.reserved)) fail();
    deltas.set(itemId, delta);
  }
  const holds = new Map(), seenReservations = new Set();
  for (const update of reservations) {
    const id = update.reservationId ?? update.id;
    const currentHold = (workspace.inventoryReservations ?? []).find(row => (row.reservationId ?? row.id) === id);
    if (!id || seenReservations.has(id) || !currentHold) fail();
    seenReservations.add(id);
    const itemId = currentHold.inventoryItemId ?? currentHold.inventory_item_id;
    const qty = integer(currentHold.reservedQty ?? currentHold.reserved_qty ?? currentHold.qty);
    if ((currentHold.orderLineId ?? currentHold.order_line_id) !== lineId
      || (update.orderLineId ?? update.order_line_id) !== lineId
      || itemId !== (update.inventoryItemId ?? update.inventory_item_id)
      || !["生效", "active", "reserved", "部分释放", "partially_released"].includes(currentHold.status)
      || qty <= 0 || qty !== integer(update.reservedQty ?? update.reserved_qty ?? update.qty)
      || update.status !== "已出库" || !deltas.has(itemId)) fail();
    holds.set(itemId, (holds.get(itemId) ?? 0) + qty);
  }
  const ledgerByItem = new Map();
  for (const ledger of ledgers) {
    const itemId = ledger.inventoryItemId ?? ledger.inventory_item_id;
    const before = integer(ledger.qtyBefore ?? ledger.qty_before);
    const change = integer(ledger.qtyChange ?? ledger.qty_change);
    const after = integer(ledger.qtyAfter ?? ledger.qty_after);
    if (!deltas.has(itemId) || change > 0 || after !== before + change || (ledger.sourceId ?? ledger.source_id) !== fulfillmentId) fail();
    const aggregate = ledgerByItem.get(itemId) ?? { change: 0, before, after };
    aggregate.change += change;
    aggregate.before = Math.max(aggregate.before, before);
    aggregate.after = Math.min(aggregate.after, after);
    ledgerByItem.set(itemId, aggregate);
  }
  const handleKey = finishedHandleKey((workspace.orderLines ?? []).find(row => (row.orderLineId ?? row.id) === lineId));
  let totalDeducted = 0;
  for (const [itemId, delta] of deltas) {
    const item = (workspace.inventories ?? []).find(row => (row.inventoryItemId ?? row.id) === itemId);
    if (!item || item.handleColorReviewRequired || handleKey === null || finishedHandleKey(item) !== handleKey) fail();
    const onHand = integer(item.inStock ?? item.onHandQty ?? item.onHand ?? item.on_hand_qty);
    const reserved = integer(item.reserved ?? item.reservedQty ?? item.reserved_qty);
    const ledger = ledgerByItem.get(itemId);
    if (delta.onHand > 0 || delta.reserved > 0 || onHand + delta.onHand < 0 || reserved + delta.reserved < 0
      || delta.onHand !== (ledger?.change ?? 0)
      || (delta.onHand < 0 && (ledger?.before !== onHand || ledger?.after !== onHand + delta.onHand))
      || (reservations.length && (delta.reserved !== -(holds.get(itemId) ?? 0) || -delta.onHand > (holds.get(itemId) ?? 0)))
      || (!reservations.length && (delta.reserved !== 0 || !isEligibleFinishedGoods(item)
        || integer(availableFinishedGoodsQty(item)) < -delta.onHand))) fail();
    totalDeducted -= delta.onHand;
  }
  if (!Number.isSafeInteger(totalDeducted) || totalDeducted !== actual) fail();
}

function buildOutboundLedgerDeltasSql(records, fulfillmentId, parameters) {
  if (!records.length) return "SELECT NULL::text AS inventory_item_id, 0::bigint AS qty_change, 0::integer AS qty_before, 0::integer AS qty_after, TRUE AS valid_rows WHERE false";
  const values = records.map(record => `(${parameters.text(record.inventoryItemId)}, ${parameters.integer(record.qtyChange)}, ${parameters.integer(record.qtyBefore)}, ${parameters.integer(record.qtyAfter)}, ${parameters.text(record.sourceId)})`).join(",\n");
  return `SELECT inventory_item_id, SUM(qty_change)::bigint AS qty_change,
    MAX(qty_before) AS qty_before, MIN(qty_after) AS qty_after,
    bool_and(qty_change <= 0 AND qty_after = qty_before + qty_change AND source_id = ${parameters.text(fulfillmentId)}) AS valid_rows
  FROM (VALUES ${values}) AS entries(inventory_item_id,qty_change,qty_before,qty_after,source_id)
  GROUP BY inventory_item_id`;
}

function buildOutboundInventoryConservationSql(input, fulfillment, parameters) {
  if (!checksOutboundInventory(input)) return "TRUE";
  const noMovements = "NOT EXISTS (SELECT 1 FROM inventory_deltas) AND NOT EXISTS (SELECT 1 FROM reservation_updates) AND NOT EXISTS (SELECT 1 FROM inventory_ledger_deltas)";
  const required = parameters.integer(deductionQuantity(input, fulfillment));
  const netDeducted = netDeductedFulfillmentQuantitySql("(SELECT id FROM locked_fulfillment)", parameters);
  // 负责人 2026-11-08：打送货单 / 自提单时已经扣过库存的，出库、送达时不能再扣。
  return `CASE WHEN ${input.operationLog?.action === "driver_complete_delivery" ? "EXISTS (SELECT 1 FROM locked_fulfillment WHERE physical_outbound_at IS NOT NULL)" : "FALSE"}
    THEN (${noMovements})
    WHEN EXISTS (SELECT 1 FROM locked_fulfillment WHERE stock_deducted_at IS NOT NULL)
    THEN (${noMovements}) AND ${required} > 0 AND GREATEST(${netDeducted}, 0) IN (0, ${required})
    ELSE EXISTS (SELECT 1 FROM locked_inventory_order_line)
      AND (${required} > 0)
      AND (((${noMovements}) AND NOT EXISTS (
        SELECT 1 FROM inventory_reservations AS reservation
        WHERE reservation.order_line_id = (SELECT id FROM locked_inventory_order_line)
          AND reservation.status = ANY(${parameters.textArray(releasableInventoryReservationStatuses)})
        FOR UPDATE OF reservation
      )
        AND EXISTS (SELECT 1 FROM locked_inventory_order_line WHERE order_type = ANY(${parameters.textArray(PRODUCTION_MADE_ORDER_TYPE_ALIASES)})))
        OR ((SELECT COALESCE(-SUM(on_hand_qty_change),0) FROM inventory_deltas) = ${required}
          AND (EXISTS (SELECT 1 FROM reservation_updates) OR NOT EXISTS (
            SELECT 1 FROM inventory_reservations r WHERE r.order_line_id=(SELECT id FROM locked_inventory_order_line)
              AND r.status = ANY(${parameters.textArray(releasableInventoryReservationStatuses)}) FOR UPDATE OF r))
          AND NOT EXISTS (SELECT 1 FROM inventory_deltas WHERE on_hand_qty_change > 0 OR reserved_qty_change > 0)
          AND NOT EXISTS (
            SELECT 1 FROM locked_inventory_reservations AS locked JOIN reservation_updates AS updates ON updates.id=locked.id
            WHERE locked.status NOT IN ('生效','active','reserved','部分释放','partially_released')
               OR locked.reserved_qty <= 0 OR locked.reserved_qty <> updates.reserved_qty OR updates.status <> '已出库'
          )
          AND NOT EXISTS (
            SELECT 1 FROM inventory_deltas AS delta
            LEFT JOIN inventory_ledger_deltas AS ledger ON ledger.inventory_item_id=delta.inventory_item_id
            JOIN locked_inventory_items AS item ON item.id=delta.inventory_item_id
            WHERE item.handle_color_review_required
               OR item.handle_color IS DISTINCT FROM (SELECT erp_goods_handle_key(bag_color, handle_color) FROM locked_inventory_order_line)
               OR delta.on_hand_qty_change <> COALESCE(ledger.qty_change,0)
               OR (delta.on_hand_qty_change < 0 AND (ledger.valid_rows IS NOT TRUE OR ledger.qty_before <> item.on_hand_qty OR ledger.qty_after <> item.on_hand_qty + delta.on_hand_qty_change))
               OR (EXISTS (SELECT 1 FROM reservation_updates) AND delta.reserved_qty_change <> -(SELECT COALESCE(SUM(reserved_qty),0) FROM locked_inventory_reservations WHERE inventory_item_id=delta.inventory_item_id))
               OR (EXISTS (SELECT 1 FROM reservation_updates) AND -delta.on_hand_qty_change > (SELECT COALESCE(SUM(reserved_qty),0) FROM locked_inventory_reservations WHERE inventory_item_id=delta.inventory_item_id))
               OR (NOT EXISTS (SELECT 1 FROM reservation_updates) AND (
                    delta.reserved_qty_change <> 0
                    OR NOT ${eligibleFinishedGoodsSql("item")}
                    OR item.on_hand_qty::bigint - item.reserved_qty - item.waiting_pickup_locked_qty - item.pending_handling_qty
                      < -delta.on_hand_qty_change))
          )
          AND NOT EXISTS (SELECT 1 FROM locked_inventory_reservations WHERE inventory_item_id NOT IN (SELECT inventory_item_id FROM inventory_deltas))
          AND NOT EXISTS (SELECT 1 FROM inventory_ledger_deltas WHERE inventory_item_id NOT IN (SELECT inventory_item_id FROM inventory_deltas))
        )) END`;
}
