import { isDirectProductionOrderType, normalizeOrderType, isReplenishmentRow } from "../../shared/orderRouting.js";
import { incomingRollCountOf, isIncomingRollsLine } from "../../shared/externalPrintQuantity.js";
import { hasProductionAssignment, isProductionPlanQuantityValid } from "../../shared/productionTaskPolicy.js";
import { LARGE_MACHINE_PRINT_PRICE_VERSION, printUnitPriceFor, resolvePrintColorCount, resolvePrintMethod } from "../../shared/largeMachinePrintPricing.js";
import { getBlockingProductionExceptions } from "../../shared/productionExceptionPolicy.js";
import { resolveProductionInventory } from "./productionInventoryItem.mjs";
export function createProductionReportingCommandService({
  buildOperationLog,
  buildProductionTaskFromBody,
  buildTodo,
  findInventoryItem,
  findOrderLine,
  findProductionTask,
  isProductionTaskCompletedStatus,
  resolvePersistableCreatedBy,
  summarizeOrderLineForChange,
  now = () => new Date(),
} = {}) {
  const dependencies = {
    buildOperationLog,
    buildProductionTaskFromBody,
    buildTodo,
    findInventoryItem,
    findOrderLine,
    findProductionTask,
    isProductionTaskCompletedStatus,
    resolvePersistableCreatedBy,
    summarizeOrderLineForChange,
  };
  for (const [name, value] of Object.entries(dependencies)) requireFunction(value, name);

  return {
    async recordDailyProgress({ workspace, productionTaskId, body = {}, operatorId }) {
      const beforeTask = findProductionTask(workspace, productionTaskId);
      if (!beforeTask) return notFound("PRODUCTION_TASK_NOT_FOUND");
      if (body.productionTaskId && body.productionTaskId !== productionTaskId) {
        return businessError(422, "VALIDATION_ERROR", "productionTaskId in path and body must match");
      }
      if (body.idempotencyKey) {
        const replay = await workspace.productionPackingTransactionRepository.findDailyProgressIdempotentReplay?.({
          idempotencyKey: body.idempotencyKey, idempotencyPayload: { ...body, productionTaskId, operatorId },
        });
        if (replay) return dailyProgressResponse(replay);
      }
      if (isProductionTaskCompletedStatus(beforeTask.taskStatus ?? beforeTask.status)) {
        return businessError(
          409,
          "PRODUCTION_TASK_ALREADY_COMPLETED",
          "Completed production tasks cannot record daily progress.",
        );
      }
      if ((beforeTask.taskStatus ?? beforeTask.status) === "待完工确认") {
        return businessError(409, "PRODUCTION_COMPLETION_PENDING", "已达到计划数量，请核对累计和新增数量后提交完工。");
      }
      if (isProductionTaskExceptionPaused(beforeTask.taskStatus ?? beforeTask.status)) {
        return businessError(409, "PRODUCTION_TASK_EXCEPTION_PAUSED", "Paused production tasks require an explicit follow-up decision before daily progress.");
      }

      const bindingError = validateTaskBinding(beforeTask, body) ?? validateRecordBindings(workspace,beforeTask,body);
      if (bindingError) return bindingError;
      const orderLineId = beforeTask.orderLineId ?? beforeTask.lineId;
      if (body.orderLineId && body.orderLineId !== orderLineId) return businessError(409, "PRODUCTION_TASK_BINDING_MISMATCH", "生产任务不能改报到其他订单明细。");
      const beforeOrderLine = findOrderLine(workspace, orderLineId);
      if (!beforeOrderLine) return notFound("ORDER_LINE_NOT_FOUND");
      // 外加工印刷（同行送布料来，在本厂丝印车间印）只有丝印一道工序。
      if (normalizeOrderType(beforeOrderLine.orderType) === "external_print" && beforeTask.taskType !== "丝印") {
        return businessError(409, "PRODUCTION_EXTERNAL_PRINT_PROCESS_INVALID", "外加工印刷只有丝印工序，不能按其他工序报进度。");
      }

      const assignmentError = validateReportingAssignment(workspace, beforeTask, beforeOrderLine);
      if (assignmentError) return assignmentError;
      const dailyQualifiedQty = Number(body.dailyQualifiedQty ?? body.qualifiedQty ?? 0);
      if (!Number.isSafeInteger(dailyQualifiedQty) || dailyQualifiedQty <= 0) {
        return businessError(422, "VALIDATION_ERROR", "dailyQualifiedQty must be greater than 0.");
      }
      const reportedAt = body.reportedAt ?? body.completedAt ?? nowIso(now);
      const reportDate = normalizeDateInput(body.progressDate ?? reportedAt);
      const machineCount =
        body.machineCount === undefined || body.machineCount === null
          ? undefined
          : Math.trunc(Number(body.machineCount));
      const plannedQty = Number(beforeTask.plannedQty ?? beforeTask.qty ?? beforeOrderLine.qty ?? beforeOrderLine.originalQty);
      const previousQualifiedQty = sumProductionDailyProgressQty(workspace, {
        productionTaskId,
        orderLineId,
        excludeReportId: body.reportId,
      });
      const cumulativeQualifiedQty = previousQualifiedQty + dailyQualifiedQty;
      const remainingQty = isIncomingRollsLine(beforeOrderLine) ? null : Math.max(0, plannedQty - cumulativeQualifiedQty);
      const carryOver = remainingQty === null || remainingQty > 0;
      const nextWorkDate = body.nextWorkDate ?? (carryOver ? getNextDateText(reportDate) : "");
      const effectiveMachineId = cleanText(beforeTask.machineId);
      const productionTask = {
        ...beforeTask,
        productionTaskId,
        orderLineId,
        taskType: beforeTask.taskType ?? "制袋",
        machineId: effectiveMachineId,
        plannedQty,
        taskStatus: carryOver ? "跨日继续" : "待完工确认",
        createdBy: resolvePersistableCreatedBy(workspace, beforeTask.createdBy, operatorId),
      };
      const reportId =
        body.reportId ?? nextPlainId("WDP", `${productionTaskId}-${(workspace.workshopReports ?? []).length + 1}`);
      const workshopReport = {
        reportId,
        productionTaskId,
        orderLineId,
        processType: productionTask.taskType,
        machineId: effectiveMachineId,
        operatorId,
        qualifiedQty: dailyQualifiedQty,
        exceptionQty: Math.max(0, Math.trunc(Number(body.exceptionQty ?? 0))),
        machineCount,
        startedAt: body.startedAt ?? "",
        completedAt: reportedAt,
        remark: body.remark ?? "",
        evidence: {
          ...(body.evidence ?? {}),
          reportKind: "daily_progress",
          progressDate: reportDate,
          plannedQty,
          dailyQualifiedQty,
          previousQualifiedQty,
          cumulativeQualifiedQty,
          remainingQty,
          carryOver,
          nextWorkDate,
          inventoryCreated: false,
          reservationCreated: false,
          packingTaskCreated: false,
          machineCountAffectsInventory: false,
          machineCountLabel: machineCount === undefined ? "" : "机器计数/动作次数，非合格成品数量",
        },
        createdAt: reportedAt,
      };
      const operationLog = buildOperationLog(workspace, {
        targetType: "production_task",
        targetId: productionTaskId,
        action: "record_production_daily_progress",
        operatorId,
        before: beforeTask,
        after: {
          productionTask,
          workshopReport,
          orderLine: summarizeOrderLineForChange(beforeOrderLine),
          dailyQualifiedQty,
          previousQualifiedQty,
          cumulativeQualifiedQty,
          remainingQty,
          inventoryCreated: false,
          reservationCreated: false,
          packingTaskCreated: false,
          machineCount: machineCount ?? null,
        },
        reason: body.remark ?? "生产跨日当日报数",
      });
      const transaction = await workspace.productionPackingTransactionRepository.recordProductionDailyProgress({
        workspace,
        productionTask,
        workshopReport,
        orderLine: beforeOrderLine,
        operationLog,
        idempotencyKey: body.idempotencyKey,
        idempotencyPayload: { ...body, productionTaskId, operatorId },
      });
      return dailyProgressResponse(transaction);
    },

    async recordProductionException({ workspace, productionTaskId, body = {}, operatorId }) {
      const beforeTask = findProductionTask(workspace, productionTaskId);
      if (!beforeTask) return notFound("PRODUCTION_TASK_NOT_FOUND");
      if (body.productionTaskId && body.productionTaskId !== productionTaskId) {
        return businessError(422, "VALIDATION_ERROR", "productionTaskId in path and body must match");
      }
      if (isProductionTaskCompletedStatus(beforeTask.taskStatus ?? beforeTask.status)) {
        return businessError(409, "PRODUCTION_TASK_ALREADY_COMPLETED", "Completed production tasks cannot report a new exception.");
      }
      if (cleanText(beforeTask.taskStatus ?? beforeTask.status) === "已作废") {
        return businessError(409, "PRODUCTION_TASK_VOIDED", "Voided production tasks cannot report a new exception.");
      }

      const bindingError = validateTaskBinding(beforeTask, body) ?? validateRecordBindings(workspace,beforeTask,body);
      if (bindingError) return bindingError;
      const orderLineId = beforeTask.orderLineId ?? beforeTask.lineId;
      if (body.orderLineId && body.orderLineId !== orderLineId) return businessError(409, "PRODUCTION_TASK_BINDING_MISMATCH", "生产任务不能改报到其他订单明细。");
      const beforeOrderLine = findOrderLine(workspace, orderLineId);
      if (!beforeOrderLine) return notFound("ORDER_LINE_NOT_FOUND");
      const exceptionType = normalizeProductionExceptionType(body.exceptionType);
      if (!exceptionType) {
        return businessError(422, "VALIDATION_ERROR", "exceptionType must be one of the supported production exception types.");
      }
      const continuationMode = normalizeProductionExceptionContinuationMode(body.continuationMode);
      if (!continuationMode) {
        return businessError(422, "VALIDATION_ERROR", "continuationMode must be \"继续生产\" or \"暂停等确认\".");
      }
      const remark = cleanText(body.remark ?? body.reason);
      if (exceptionType === "其他" && !remark) {
        return businessError(422, "PRODUCTION_EXCEPTION_REMARK_REQUIRED", "Other production exceptions require a remark.");
      }
      const estimatedLossQty = Math.trunc(Number(body.estimatedLossQty ?? body.exceptionQty ?? 0));
      if (!Number.isFinite(estimatedLossQty) || estimatedLossQty < 0) {
        return businessError(422, "VALIDATION_ERROR", "estimatedLossQty must be greater than or equal to 0.");
      }

      const occurredAt = body.occurredAt ?? body.reportedAt ?? nowIso(now);
      const productionExceptionId =
        cleanText(body.productionExceptionId) ||
        nextPlainId("PEX", `${productionTaskId}-${(workspace.productionExceptions ?? []).length + 1}`);
      const paused = continuationMode === "暂停等确认";
      const productionTask = {
        ...beforeTask,
        productionTaskId,
        orderLineId,
        taskType: beforeTask.taskType ?? "制袋",
        machineId: cleanText(beforeTask.machineId ?? body.machineId),
        plannedQty: Number(beforeTask.plannedQty ?? beforeTask.qty ?? beforeOrderLine.qty ?? beforeOrderLine.originalQty ?? 0),
        taskStatus: paused ? "异常暂停" : beforeTask.taskStatus ?? beforeTask.status ?? "制袋中",
        createdBy: resolvePersistableCreatedBy(workspace, beforeTask.createdBy, operatorId),
      };
      const productionException = {
        productionExceptionId,
        bizNo: productionExceptionId,
        productionTaskId,
        orderLineId,
        processType: productionTask.taskType,
        machineId: productionTask.machineId,
        operatorId,
        exceptionType,
        continuationMode,
        status: paused ? "待生产确认" : "已记录待跟进",
        estimatedLossQty,
        affectsDelivery: body.affectsDelivery === true,
        remark,
        evidence: {
          ...(body.evidence ?? {}),
          taskStatusBeforePause: cleanText(beforeTask.taskStatus ?? beforeTask.status) || "制袋中",
          inventoryCreated: false,
          reservationCreated: false,
          packingTaskCreated: false,
          statementUpdated: false,
          reportedFrom: cleanText(body.entryLabel),
        },
        occurredAt,
        createdAt: occurredAt,
      };
      const todo = buildTodo(workspace, {
        id: `T-${productionExceptionId}`,
        bizNo: `T-${productionExceptionId}`,
        type: "生产异常",
        ref: productionTaskId,
        refType: "production_task",
        priority: paused || productionException.affectsDelivery ? "紧急" : "异常",
        status: "未处理",
        summary: `${exceptionType} / ${continuationMode}${remark ? ` / ${remark}` : ""}`,
        dueAt: productionException.affectsDelivery ? beforeOrderLine.latestNeededAt ?? beforeOrderLine.latest ?? "" : "",
        createdBy: operatorId,
        createdAt: occurredAt,
        updatedAt: occurredAt,
      });
      const todoEvent = {
        eventId: `TE-${productionExceptionId}`,
        todoId: todo.id,
        eventType: "todo_source:production_exception_reported",
        eventPayload: {
          productionExceptionId,
          productionTaskId,
          exceptionType,
          continuationMode,
          status: productionException.status,
          estimatedLossQty,
          affectsDelivery: productionException.affectsDelivery,
        },
        operatorId,
        occurredAt,
        createdAt: occurredAt,
      };
      const operationLog = buildOperationLog(workspace, {
        targetType: "production_task",
        targetId: productionTaskId,
        action: "record_production_exception",
        operatorId,
        before: beforeTask,
        after: {
          productionTask,
          productionException,
          todoId: todo.id,
          orderLine: summarizeOrderLineForChange(beforeOrderLine),
          inventoryCreated: false,
          reservationCreated: false,
          packingTaskCreated: false,
          statementUpdated: false,
        },
        reason: remark || exceptionType,
      });
      const transaction = await workspace.productionPackingTransactionRepository.recordProductionException({
        workspace,
        productionTask,
        productionException,
        orderLine: beforeOrderLine,
        todo,
        todoEvent,
        operationLog,
        idempotencyKey: body.idempotencyKey,
        idempotencyPayload: { ...body, productionTaskId, operatorId },
      });

      return success({
        productionTaskId,
        orderLineId,
        productionExceptionId: transaction.productionException.productionExceptionId,
        exceptionType: transaction.productionException.exceptionType,
        continuationMode: transaction.productionException.continuationMode,
        exceptionStatus: transaction.productionException.status,
        taskStatus: transaction.productionTask.taskStatus,
        status: transaction.productionTask.taskStatus,
        todoId: transaction.todo?.id ?? todo.id,
        estimatedLossQty: transaction.productionException.estimatedLossQty,
        affectsDelivery: transaction.productionException.affectsDelivery,
        inventoryCreated: false,
        reservationCreated: false,
        packingTaskCreated: false,
        statementUpdated: false,
        operationLogId: transaction.operationLogId,
      });
    },

    async resolveProductionException({ workspace, productionTaskId, body = {}, operatorId }) {
      const beforeTask = findProductionTask(workspace, productionTaskId);
      if (!beforeTask) return notFound("PRODUCTION_TASK_NOT_FOUND");
      if (body.productionTaskId && body.productionTaskId !== productionTaskId) {
        return businessError(422, "VALIDATION_ERROR", "productionTaskId in path and body must match");
      }
      const productionExceptionId = cleanText(body.productionExceptionId);
      if (!productionExceptionId) {
        return businessError(422, "VALIDATION_ERROR", "productionExceptionId is required when handling a production exception.");
      }
      if (body.resolutionConfirmed !== true) {
        return businessError(
          422,
          "PRODUCTION_EXCEPTION_RESOLUTION_CONFIRMATION_REQUIRED",
          "Production exception handling requires an explicit confirmation marker.",
        );
      }
      const beforeException = findProductionException(workspace, productionExceptionId);
      if (!beforeException || cleanText(beforeException.productionTaskId ?? beforeException.production_task_id) !== productionTaskId) {
        return notFound("PRODUCTION_EXCEPTION_NOT_FOUND");
      }
      if (isTerminalProductionExceptionStatus(beforeException.status) && !cleanText(body.idempotencyKey)) {
        return businessError(409, "PRODUCTION_EXCEPTION_ALREADY_RESOLVED", "This production exception has already reached a terminal decision.");
      }
      const resolutionCode = normalizeProductionExceptionResolutionCode(body.resolutionCode);
      if (!resolutionCode) {
        return businessError(422, "VALIDATION_ERROR", "resolutionCode must be one of the supported production exception follow-up decisions.");
      }
      const resolutionNote = cleanText(body.resolutionNote ?? body.remark);
      if (!resolutionNote) {
        return businessError(422, "PRODUCTION_EXCEPTION_RESOLUTION_NOTE_REQUIRED", "Production exception handling requires a resolution note.");
      }
      const beforeTodo = findProductionExceptionTodo(workspace, productionExceptionId);
      if (!beforeTodo) return businessError(409, "PRODUCTION_EXCEPTION_TODO_NOT_FOUND", "The production exception follow-up todo is missing.");

      const resolution = getProductionExceptionResolution(resolutionCode);
      const resolvedAt = nowIso(now);
      const remainingBlockers = getBlockingProductionExceptions(workspace.productionExceptions, productionTaskId, productionExceptionId);
      const taskStatus = remainingBlockers.length && resolutionCode === "继续生产" ? "异常暂停" : resolveProductionExceptionTaskStatus({ beforeTask, beforeException, resolutionCode });
      const resolutionEntry = {
        resolutionCode,
        resolutionLabel: resolution.label,
        resolutionNote,
        resolvedBy: operatorId,
        resolvedAt,
        taskStatus,
        remainingBlockingExceptionIds: remainingBlockers.map((item) => item.productionExceptionId ?? item.id),
      };
      const previousEvidence = asObject(beforeException.evidence ?? beforeException.evidence_json);
      const resolutionHistory = [...(Array.isArray(previousEvidence.resolutionHistory) ? previousEvidence.resolutionHistory : []), resolutionEntry].slice(-10);
      const productionException = {
        ...beforeException,
        productionExceptionId,
        status: resolution.exceptionStatus,
        resolutionCode,
        resolutionNote,
        resolvedBy: operatorId,
        resolvedAt,
        evidence: {
          ...previousEvidence,
          lastResolution: resolutionEntry,
          resolutionHistory,
          inventoryCreated: false,
          reservationCreated: false,
          packingTaskCreated: false,
          statementUpdated: false,
        },
      };
      const productionTask = {
        ...beforeTask,
        productionTaskId,
        orderLineId: beforeTask.orderLineId ?? beforeTask.lineId,
        taskStatus,
        status: taskStatus,
        createdBy: resolvePersistableCreatedBy(workspace, beforeTask.createdBy, operatorId),
        updatedAt: resolvedAt,
      };
      const todo = {
        ...beforeTodo,
        id: beforeTodo.id ?? beforeTodo.todoId,
        todoId: beforeTodo.todoId ?? beforeTodo.id,
        status: resolution.todoStatus,
        handled: resolution.todoStatus === "已处理",
        handledBy: resolution.todoStatus === "已处理" ? operatorId : "",
        handledAt: resolution.todoStatus === "已处理" ? resolvedAt : "",
        handlingResult: `${resolution.label}：${resolutionNote}`,
        summary: `${beforeException.exceptionType ?? "生产异常"} / ${resolution.label}${resolutionNote ? ` / ${resolutionNote}` : ""}`,
        updatedAt: resolvedAt,
      };
      const todoEvent = {
        eventId: nextPlainId("TE", `${productionExceptionId}-resolution-${resolutionCode}-${resolvedAt}`),
        todoId: todo.id,
        eventType: "todo_source:production_exception_resolved",
        eventPayload: {
          productionExceptionId,
          productionTaskId,
          ...resolutionEntry,
          exceptionStatus: productionException.status,
          todoStatus: todo.status,
          inventoryCreated: false,
          reservationCreated: false,
          packingTaskCreated: false,
          statementUpdated: false,
        },
        operatorId,
        occurredAt: resolvedAt,
        createdAt: resolvedAt,
      };
      const operationLog = buildOperationLog(workspace, {
        targetType: "production_exception",
        targetId: productionExceptionId,
        action: "resolve_production_exception",
        operatorId,
        before: { productionTask: beforeTask, productionException: beforeException, todo: beforeTodo },
        after: {
          productionTask,
          productionException,
          todo,
          inventoryCreated: false,
          reservationCreated: false,
          packingTaskCreated: false,
          statementUpdated: false,
        },
        reason: resolutionNote,
      });
      const transaction = await workspace.productionPackingTransactionRepository.resolveProductionException({
        workspace,
        productionTask,
        productionException,
        todo,
        todoEvent,
        operationLog,
        idempotencyKey: body.idempotencyKey,
        idempotencyPayload: { ...body, productionTaskId, operatorId },
      });

      return success({
        productionTaskId,
        orderLineId: cleanText(transaction.productionTask.orderLineId ?? beforeTask.orderLineId ?? beforeTask.lineId),
        productionExceptionId: transaction.productionException.productionExceptionId,
        exceptionStatus: transaction.productionException.status,
        resolutionCode: transaction.productionException.resolutionCode,
        resolutionLabel: resolution.label,
        resolutionNote: transaction.productionException.resolutionNote,
        resolvedBy: transaction.productionException.resolvedBy,
        resolvedAt: transaction.productionException.resolvedAt,
        taskStatus: transaction.productionTask.taskStatus,
        status: transaction.productionTask.taskStatus,
        todoId: transaction.todo?.id ?? todo.id,
        todoStatus: transaction.todo?.status ?? todo.status,
        inventoryCreated: false,
        reservationCreated: false,
        packingTaskCreated: false,
        statementUpdated: false,
        operationLogId: transaction.operationLogId,
      });
    },

    async completeProductionReport({ workspace, productionTaskId, body = {}, operatorId }) {
      const beforeTask = findProductionTask(workspace, productionTaskId);
      if (!beforeTask) return notFound("PRODUCTION_TASK_NOT_FOUND");
      if (body.productionTaskId && body.productionTaskId !== productionTaskId) {
        return businessError(422, "VALIDATION_ERROR", "productionTaskId in path and body must match");
      }
      const idempotencyPayload = { ...body, productionTaskId, operatorId };
      if (body.idempotencyKey) {
        const replay = await workspace.productionPackingTransactionRepository.findProductionReportIdempotentReplay?.({
          idempotencyKey: body.idempotencyKey,
          idempotencyPayload,
        });
        if (replay) return success(buildProductionReportResponse(replay, { productionTaskId }));
      }
      if (isProductionTaskCompletedStatus(beforeTask.taskStatus ?? beforeTask.status)) {
        return businessError(409, "PRODUCTION_TASK_ALREADY_COMPLETED", "Completed production tasks cannot submit another completion report.");
      }
      if (isProductionTaskExceptionPaused(beforeTask.taskStatus ?? beforeTask.status)) {
        return businessError(409, "PRODUCTION_TASK_EXCEPTION_PAUSED", "Paused production tasks require an explicit follow-up decision before completion reporting.");
      }
      const bindingError = validateTaskBinding(beforeTask, body) ?? validateRecordBindings(workspace,beforeTask,body);
      if (bindingError) return bindingError;
      const orderLineId = beforeTask.orderLineId ?? beforeTask.lineId;
      if (body.orderLineId && body.orderLineId !== orderLineId) return businessError(409, "PRODUCTION_TASK_BINDING_MISMATCH", "生产任务不能改报到其他订单明细。");
      const beforeOrderLine = findOrderLine(workspace, orderLineId);
      if (!beforeOrderLine) return notFound("ORDER_LINE_NOT_FOUND");
      // Owner 2026-11-03: peers' cloth is printed in our silk-screen workshop. Printing is the only
      // process: no bag-making task and no finished-goods stock. The good pieces go to packing and
      // delivery, and the customer is billed for what is delivered (unit price × actual good prints).
      const externalPrint = normalizeOrderType(beforeOrderLine.orderType) === "external_print";
      if (externalPrint && beforeTask.taskType !== "丝印") {
        return businessError(409, "PRODUCTION_EXTERNAL_PRINT_PROCESS_INVALID", "外加工印刷只有丝印工序，不能按制袋完工，也不会生成成品库存。");
      }
      if (externalPrint && cleanText(body.inventoryItemId)) {
        return businessError(409, "PRODUCTION_REPORT_EXTERNAL_PROCESSING_NOT_INVENTORY", "外加工印刷不建立本厂成品库存。");
      }
      const assignmentError = validateReportingAssignment(workspace, beforeTask, beforeOrderLine);
      if (assignmentError) return assignmentError;
      const qualifiedQty = Number(body.qualifiedQty ?? 0);
      if (!Number.isSafeInteger(qualifiedQty) || qualifiedQty <= 0) {
        return businessError(422, "VALIDATION_ERROR", "qualifiedQty must be greater than 0.");
      }
      const previousQualifiedQty = sumProductionDailyProgressQty(workspace, { productionTaskId, orderLineId });
      if (body.previousQualifiedQty !== undefined && body.previousQualifiedQty !== previousQualifiedQty) {
        return businessError(409, "PRODUCTION_PROGRESS_CHANGED", "已报累计数量已变动，请刷新后重新核对完工数。");
      }
      const additionalQualifiedQty = body.additionalQualifiedQty ?? (previousQualifiedQty > 0 ? 0 : qualifiedQty);
      if (!Number.isSafeInteger(additionalQualifiedQty) || additionalQualifiedQty < 0 ||
        !Number.isSafeInteger(previousQualifiedQty + additionalQualifiedQty)) {
        return businessError(422, "PRODUCTION_ADDITIONAL_QUANTITY_INVALID", "本次新增合格数必须为非负整数。");
      }
      const quantityCorrectionReason = typeof body.quantityCorrectionReason === "string" ? body.quantityCorrectionReason.trim() : "";
      const correctionQty = qualifiedQty - previousQualifiedQty - additionalQualifiedQty;
      if (correctionQty && !quantityCorrectionReason) {
        return businessError(422, "PRODUCTION_QUANTITY_CORRECTION_REQUIRED",
          `已报累计 ${previousQualifiedQty} 个、本次新增 ${additionalQualifiedQty} 个，完工数与合计不同，请填写校正原因。`);
      }
      const quantityEvidence = { previousQualifiedQty, additionalQualifiedQty, correctionQty, quantityCorrectionReason };
      if (beforeTask.taskType === "丝印" && !externalPrint) {
        const machineCount = Number(body.machineCount);
        if (!Number.isSafeInteger(machineCount) || machineCount < qualifiedQty) {
          return businessError(422, "PRODUCTION_MACHINE_COUNT_INVALID", "丝印机器动作数必须为整数且不小于预计合格数量。");
        }
        const calculatedExceptionQty = machineCount - qualifiedQty;
        const exceptionQty = Number(body.exceptionQty ?? calculatedExceptionQty);
        if (!Number.isSafeInteger(exceptionQty) || exceptionQty < 0) return businessError(422, "VALIDATION_ERROR", "exceptionQty must be a nonnegative integer.");
        const completedAt = nowIso(now);
        const nextTaskId = nextPlainId("PT", `${productionTaskId}-BAG`);
        if (findProductionTask(workspace, nextTaskId)) return businessError(409, "PRODUCTION_DOWNSTREAM_TASK_EXISTS", "下游制袋任务已存在，请刷新后核对。");
        const productionTask = {
          ...beforeTask,
          productionTaskId,
          orderLineId,
          taskStatus: "已完成",
          status: "已完成"
        };
        const downstreamProductionTask = {
          productionTaskId: nextTaskId,
          bizNo: nextTaskId,
          orderLineId,
          taskType: "制袋",
          machineId: "",
          plannedQty: qualifiedQty,
          taskStatus: "待排产",
          createdBy: operatorId,
          createdAt: completedAt
        };
        const differenceQty = qualifiedQty - Number(beforeTask.plannedQty ?? beforeOrderLine.qty);
        const orderLine = {
          ...beforeOrderLine,
          orderLineId,
          lineStatus: "待排产",
          status: "待排产",
          exceptionTags: [...new Set([...(beforeOrderLine.exceptionTags ?? beforeOrderLine.exceptions ?? []), ...(differenceQty ? ["数量差异待处理"] : [])])]
        };
        const reportId = nextPlainId("WR", `${productionTaskId}-COMPLETE`);
        const workshopReport = {
          reportId,
          productionTaskId,
          orderLineId,
          processType: "丝印",
          machineId: beforeTask.machineId,
          operatorId,
          qualifiedQty,
          exceptionQty,
          machineCount,
          startedAt: body.startedAt ?? "",
          completedAt,
          createdAt: completedAt,
          remark: body.remark ?? "",
          evidence: {
            ...quantityEvidence,
            calculatedExceptionQty,
            reportedExceptionQty: exceptionQty,
            exceptionQtyOverridden: exceptionQty !== calculatedExceptionQty,
            downstreamProductionTaskId: nextTaskId,
            differenceQty,
            inventoryCreated: false,
            reservationCreated: false,
            packingTaskCreated: false
          }
        };
        const todo = differenceQty ? buildTodo(workspace, {
          id: nextPlainId("T", `${productionTaskId}-QUANTITY`),
          type: "生产异常",
          ref: productionTaskId,
          refId: productionTaskId,
          refType: "production_task",
          summary: `丝印计划 ${beforeTask.plannedQty ?? beforeOrderLine.qty}，交给制袋 ${qualifiedQty}，差异 ${differenceQty}，请办公室跟进。`,
          status: "未处理",
          createdBy: operatorId,
          createdAt: completedAt,
          updatedAt: completedAt
        }) : null;
        const operationLog = buildOperationLog(workspace, {
          targetType: "production_task",
          targetId: productionTaskId,
          action: "complete_silk_screen_handoff",
          operatorId,
          before: beforeTask,
          after: {
            productionTask,
            downstreamProductionTask,
            workshopReport,
            orderLine,
            todoId: todo?.id ?? "",
            inventoryCreated: false
          },
          reason: body.remark || "确认印完，交给制袋"
        });
        const transaction = await workspace.productionPackingTransactionRepository.recordProductionReport({
          workspace,
          productionTask,
          downstreamProductionTask,
          workshopReport,
          orderLine,
          todo,
          operationLog,
          inventoryAdjustments: [],
          inventoryReservations: [],
          inventoryLedgerEntries: [],
          idempotencyKey: body.idempotencyKey,
          idempotencyPayload
        });
        return success(buildProductionReportResponse(transaction, {
          productionTaskId,
          orderLineId
        }));
      }
      if (beforeTask.taskType !== "制袋" && !externalPrint) return businessError(409, "PRODUCTION_PROCESS_COMPLETION_UNSUPPORTED", "该工序不能按制袋成品完成合同报工。");
      // The printer enters the final count after subtracting set-up test prints (owner 2026-11-03);
      // a machine count is optional evidence, but when given it cannot be below the good prints.
      if (externalPrint && body.machineCount !== undefined && body.machineCount !== null && body.machineCount !== "") {
        const reportedMachineCount = Number(body.machineCount);
        if (!Number.isSafeInteger(reportedMachineCount) || reportedMachineCount < qualifiedQty) {
          return businessError(422, "PRODUCTION_MACHINE_COUNT_INVALID", "丝印机器动作数必须为整数且不小于实际印好的数量。");
        }
      }
      const directProduction = isDirectProductionOrderType(beforeOrderLine.orderType);
      if (directProduction && cleanText(body.inventoryItemId)) return businessError(409, "PRODUCTION_CUSTOM_SIZE_MUST_NOT_USE_STOCK_INVENTORY", "这批货按客户订单生产，请直接报工并按订单打包。");
      const inventoryResolution = directProduction ? {} : resolveProductionInventory(workspace, beforeOrderLine, body.inventoryItemId);
      if (inventoryResolution.code) return businessError(inventoryResolution.statusCode, inventoryResolution.code, inventoryResolution.message);
      const { inventoryItem = null, newInventoryItem = null } = inventoryResolution;

      const completedAt = body.completedAt ?? nowIso(now);
      // 负责人 2026-11-08：补库单做好直接入本厂库存，不锁给任何客户、不打包发货，订单到「已入库」就结束。
      const replenishment = isReplenishmentRow(beforeOrderLine);
      const machineCount =
        body.machineCount === undefined || body.machineCount === null
          ? undefined
          : Math.trunc(Number(body.machineCount));
      const effectiveMachineId = cleanText(beforeTask.machineId);
      const productionTask = {
        ...beforeTask,
        productionTaskId,
        orderLineId,
        taskType: beforeTask.taskType ?? "制袋",
        machineId: effectiveMachineId,
        plannedQty: Number(beforeTask.plannedQty ?? beforeTask.qty ?? beforeOrderLine.qty ?? qualifiedQty),
        taskStatus: "已完成",
        createdBy: resolvePersistableCreatedBy(workspace, beforeTask.createdBy, operatorId),
      };
      const orderLine = {
        ...beforeOrderLine,
        orderLineId: beforeOrderLine.orderLineId ?? beforeOrderLine.id,
        lineStatus: replenishment ? "已入库" : body.createPackingTask === false ? "待出库" : "待打包",
        status: replenishment ? "已入库" : body.createPackingTask === false ? "待出库" : "待打包",
        exceptionTags: beforeOrderLine.exceptionTags ?? beforeOrderLine.exceptions ?? [],
      };
      const reportId =
        body.reportId ?? nextPlainId("WR", `${productionTaskId}-${(workspace.workshopReports ?? []).length + 1}`);
      const workshopReport = {
        reportId,
        productionTaskId,
        orderLineId,
        processType: productionTask.taskType,
        machineId: effectiveMachineId,
        operatorId,
        qualifiedQty,
        exceptionQty: Math.max(0, Math.trunc(Number(body.exceptionQty ?? 0))),
        machineCount,
        startedAt: body.startedAt ?? "",
        completedAt,
        remark: body.remark ?? "",
        evidence: {
          ...(body.evidence ?? {}),
          ...quantityEvidence,
          reportKind: "completion",
          machineCountLabel: machineCount === undefined ? "" : "机器计数/动作次数，非合格成品数量",
        },
        createdAt: completedAt,
      };
      const machineCapacityBaseline = externalPrint ? null : buildProductionMachineCapacityBaseline({
        productionTask,
        workshopReport,
        orderLine: beforeOrderLine,
        inventoryItem,
        operatorId,
        completedAt,
      });
      const packingTask =
        body.createPackingTask === false || replenishment
          ? null
          : {
              packingTaskId: body.packingTaskId ?? nextPlainId("PKT", orderLineId),
              bizNo: body.packingTaskBizNo ?? body.packingTaskId ?? nextPlainId("PKT", orderLineId),
              orderLineId,
              plannedQty: qualifiedQty,
              actualPackedQty: 0,
              status: "待打包",
              createdBy: operatorId,
              createdAt: completedAt,
            };
      const onHandBefore = Number(inventoryItem?.inStock ?? inventoryItem?.onHandQty ?? inventoryItem?.onHand ?? 0);
      const reservedBefore = Number(inventoryItem?.reserved ?? inventoryItem?.reservedQty ?? 0);
      const reservation = inventoryItem && !replenishment ? {
        reservationId: body.reservationId ?? nextPlainId("RSV", `${productionTaskId}-PROD`),
        orderLineId,
        inventoryItemId: inventoryItem.id,
        reservedQty: qualifiedQty,
        reservationType: "生产完成待出库占用",
        status: "生效",
        createdBy: operatorId,
        createdAt: completedAt,
      } : null;
      workshopReport.evidence = { ...workshopReport.evidence, inventoryCreated: Boolean(inventoryItem), inventoryItemCreated: Boolean(newInventoryItem), reservationCreated: Boolean(reservation), packingTaskCreated: Boolean(packingTask),
        ...(externalPrint ? { externalPrint: true, actualPrintedQty: qualifiedQty, orderedQty: Number(beforeOrderLine.qty ?? beforeOrderLine.originalQty ?? 0),
          exceptionQty: Math.max(0, Math.trunc(Number(body.exceptionQty ?? (Number(body.machineCount) - qualifiedQty)) || 0)),
          billingBasis: "按实际印好、交付的数量计费；单价档位按下单数量" } : {}) };
      const inventoryLedgerEntries = inventoryItem ? [
        {
          ledgerId: body.inboundLedgerId ?? nextPlainId("LEDGER", `${reportId}-IN`),
          inventoryItemId: inventoryItem.id,
          changeType: "生产入库",
          qtyBefore: onHandBefore,
          qtyChange: qualifiedQty,
          qtyAfter: onHandBefore + qualifiedQty,
          sourceType: "production_report",
          sourceId: reportId,
          operatorId,
          confirmedBy: operatorId,
          occurredAt: completedAt,
          createdAt: completedAt,
          reason: replenishment ? "补库生产入库（不锁给客户）" : "车间合格报工入库",
          remark: `合格数量 ${qualifiedQty}；机器计数 ${machineCount ?? "未填"} 不参与库存`,
        },
        {
          ledgerId: body.reserveLedgerId ?? nextPlainId("LEDGER", `${reportId}-RESERVE`),
          inventoryItemId: inventoryItem.id,
          changeType: "生产完成占用",
          qtyBefore: reservedBefore,
          qtyChange: qualifiedQty,
          qtyAfter: reservedBefore + qualifiedQty,
          sourceType: "production_report_reservation",
          sourceId: reportId,
          operatorId,
          confirmedBy: operatorId,
          occurredAt: completedAt,
          createdAt: completedAt,
          reason: "生产完成后锁定给订单明细",
          remark: `订单明细 ${orderLineId} 生产完成占用 ${qualifiedQty}`,
        },
      ].filter((entry) => !replenishment || entry.sourceType !== "production_report_reservation") : [];
      const operationLog = buildOperationLog(workspace, {
        targetType: "production_task",
        targetId: productionTaskId,
        action: externalPrint ? "complete_external_print_report" : "complete_production_report",
        operatorId,
        before: beforeTask,
        after: {
          productionTask,
          workshopReport,
          orderLine: summarizeOrderLineForChange(orderLine),
          packingTaskId: packingTask?.packingTaskId ?? "",
          inventoryItemId: inventoryItem?.id ?? "",
          qualifiedQty,
          machineCount: machineCount ?? null,
          capacityBaselineId: machineCapacityBaseline?.capacityBaselineId ?? "",
        },
        reason: body.remark ?? "生产报工完成",
      });
      // 按来料卷数下单的外加工：印完才有数量，按实际印好数量定档并生成计价快照（负责人 2026-11-03）。
      const actualPrintPriceSnapshot = externalPrint && isIncomingRollsLine(beforeOrderLine)
        ? buildActualPrintPriceSnapshot(workspace, beforeOrderLine, orderLineId, qualifiedQty, operatorId, completedAt, reportId)
        : null;
      if (actualPrintPriceSnapshot?.error) return actualPrintPriceSnapshot.error;
      if (actualPrintPriceSnapshot) workshopReport.evidence = { ...workshopReport.evidence, pricedOnActualPrints: true,
        incomingRollCount: incomingRollCountOf(beforeOrderLine), actualPrintPriceSnapshotId: actualPrintPriceSnapshot.priceSnapshotId,
        actualPrintUnitPrice: actualPrintPriceSnapshot.printPrice, actualPrintAmount: actualPrintPriceSnapshot.finalAmount };
      const transaction = await workspace.productionPackingTransactionRepository.recordProductionReport({
        workspace,
        productionTask,
        workshopReport,
        orderLine,
        packingTask,
        machineCapacityBaseline,
        priceSnapshots: actualPrintPriceSnapshot ? [actualPrintPriceSnapshot] : [],
        inventoryReservations: reservation ? [reservation] : [],
        newInventoryItem: newInventoryItem ? { ...newInventoryItem, onHandQty: qualifiedQty, reservedQty: replenishment ? 0 : qualifiedQty, waitingPickupLockedQty: 0, pendingHandlingQty: 0 } : null,
        inventoryAdjustments: inventoryItem && !newInventoryItem ? [
          {
            inventoryItemId: inventoryItem.id,
            onHandQtyChange: qualifiedQty,
            reservedQtyChange: replenishment ? 0 : qualifiedQty,
            expectedRevision: Number(inventoryItem.revision ?? 1),
            expectedOnHandQty: onHandBefore,
            expectedReservedQty: reservedBefore,
          },
        ] : [],
        inventoryLedgerEntries,
        operationLog,
        idempotencyKey: body.idempotencyKey,
        idempotencyPayload,
      });

      return success(buildProductionReportResponse(transaction, { productionTaskId, orderLineId, inventoryItemId: inventoryItem?.id ?? "" }));
    },
  };
}

function buildActualPrintPriceSnapshot(workspace, orderLine, orderLineId, actualQty, operatorId, createdAt, reportId) {
  const baseEvidence = (row) => {
    const source = row?.sourceEvidence ?? row?.source_evidence_json;
    return source?.kind === "office_price_quote" ? source.base : source;
  };
  const confirmSnapshot = (workspace.priceSnapshots ?? []).find((row) => String(row.orderLineId ?? row.order_line_id ?? "") === orderLineId
    && baseEvidence(row)?.pricedOnActualPrints === true);
  const evidence = baseEvidence(confirmSnapshot) ?? {};
  const colorCount = Number(evidence.colorCount) || resolvePrintColorCount(orderLine);
  if (!colorCount) return { error: { error: true, statusCode: 409, code: "PRODUCTION_EXTERNAL_PRINT_PRICE_UNKNOWN", message: "外加工印刷颜色数不清楚，不能按实际数量定价；请办公室先核对订单。" } };
  const printSide = evidence.printSide ?? orderLine.printSide ?? "";
  const method = evidence.printMethod ?? resolvePrintMethod({}, actualQty);
  const printPrice = printUnitPriceFor({ orderedQty: actualQty, colorCount, method, printSide });
  if (!(printPrice > 0)) return { error: { error: true, statusCode: 409, code: "PRODUCTION_EXTERNAL_PRINT_PRICE_UNKNOWN", message: "外加工印刷没有可用的阶梯价，请办公室先核对。" } };
  const priceSnapshotId = `PS-ACTUAL-${orderLineId}`;
  return {
    priceSnapshotId,
    id: priceSnapshotId,
    orderLineId,
    snapshotType: "actual_print_quantity",
    versionNo: 1,
    bagPrice: 0,
    printPrice,
    otherFee: 0,
    adjustmentAmount: 0,
    chargeableQty: actualQty,
    finalAmount: Math.round((printPrice * actualQty + Number.EPSILON) * 100) / 100,
    overrideReason: null,
    createdBy: operatorId,
    createdAt,
    sourceEvidence: { kind: "external_print_actual_quantity", priceVersion: LARGE_MACHINE_PRINT_PRICE_VERSION, workshopReportId: reportId,
      confirmPriceSnapshotId: confirmSnapshot?.priceSnapshotId ?? confirmSnapshot?.id ?? "", actualPrintedQty: actualQty, colorCount,
      printMethod: method, printSide, billingBasis: "按实际印好数量定档并计费" },
  };
}

function buildProductionReportResponse(transaction, fallbacks = {}) {
  const productionTask = transaction.productionTask ?? {};
  const workshopReport = transaction.workshopReport ?? {};
  const orderLine = transaction.orderLine ?? {};
  const capacityBaseline = transaction.machineCapacityBaseline ?? null;
  const inventoryItemId =
    fallbacks.inventoryItemId ??
    transaction.inventoryItems?.[0]?.id ??
    transaction.inventoryLedgerEntries?.[0]?.inventoryItemId ??
    "";
  return {
    productionTaskId: productionTask.productionTaskId ?? productionTask.id ?? fallbacks.productionTaskId ?? "",
    reportId: workshopReport.reportId ?? "",
    orderLineId: workshopReport.orderLineId ?? productionTask.orderLineId ?? orderLine.orderLineId ?? orderLine.id ?? fallbacks.orderLineId ?? "",
    status: productionTask.taskStatus ?? productionTask.status ?? "",
    orderLineStatus: orderLine.lineStatus ?? orderLine.status ?? "",
    qualifiedQty: workshopReport.qualifiedQty ?? 0,
    machineCount: workshopReport.machineCount ?? null,
    machineCountAffectsInventory: false,
    capacityCalibrationCreated: Boolean(capacityBaseline?.capacityBaselineId),
    capacityBaselineId: capacityBaseline?.capacityBaselineId ?? "",
    capacityCalibration: capacityBaseline
      ? {
          capacityBaselineId: capacityBaseline.capacityBaselineId,
          machineId: capacityBaseline.machineId,
          sizeKey: capacityBaseline.sizeKey,
          dailyCapacityQty: capacityBaseline.dailyCapacityQty,
          sourceKind: capacityBaseline.sourceKind,
          confidence: capacityBaseline.confidence,
          effectiveFrom: capacityBaseline.effectiveFrom,
        }
      : null,
    inventoryItemId,
    reservationId: transaction.inventoryReservations?.[0]?.reservationId ?? "",
    packingTaskId: transaction.packingTask?.packingTaskId ?? "",
    downstreamProductionTaskId: transaction.downstreamProductionTask?.productionTaskId ?? "",
    todoId: transaction.todo?.id ?? "",
    inventoryLedgerIds: (transaction.inventoryLedgerEntries ?? []).map((entry) => entry.ledgerId),
    operationLogId: transaction.operationLogId ?? "",
  };
}

function buildProductionMachineCapacityBaseline({
  productionTask,
  workshopReport,
  orderLine,
  inventoryItem,
  operatorId,
  completedAt,
}) {
  const machineId = cleanText(workshopReport?.machineId ?? productionTask?.machineId);
  const sizeKey = buildProductionCapacitySizeKey(orderLine, inventoryItem);
  const qualifiedQty = Math.trunc(Number(workshopReport?.qualifiedQty ?? 0));
  const effectiveFrom = normalizeDateInput(completedAt);
  if (!machineId || !sizeKey || !Number.isFinite(qualifiedQty) || qualifiedQty <= 0 || !effectiveFrom) return null;
  return {
    capacityBaselineId: nextPlainId("MCB", `${machineId}-${sizeKey}-production-report-${effectiveFrom}`),
    machineId,
    sizeKey,
    dailyCapacityQty: qualifiedQty,
    hourlyCapacityQty: null,
    sourceKind: "production_report",
    confidence: "medium",
    effectiveFrom,
    remark: `生产报工 ${workshopReport.reportId} 合格 ${qualifiedQty}；机器计数仅作动作证据，不参与产能数量`,
    createdBy: operatorId,
    createdAt: completedAt,
  };
}

function dailyProgressResponse(transaction) {
  const { productionTask, workshopReport } = transaction;
  const evidence = workshopReport.evidence ?? {};
  return success({
    productionTaskId: workshopReport.productionTaskId,
    reportId: workshopReport.reportId,
    orderLineId: workshopReport.orderLineId,
    status: productionTask.taskStatus,
    taskStatus: productionTask.taskStatus,
    plannedQty: Number(evidence.plannedQty),
    progressDate: evidence.progressDate,
    dailyQualifiedQty: workshopReport.qualifiedQty,
    previousQualifiedQty: Number(evidence.previousQualifiedQty),
    cumulativeQualifiedQty: Number(evidence.cumulativeQualifiedQty),
    remainingQty: evidence.remainingQty === null ? null : Number(evidence.remainingQty),
    carryOver: evidence.carryOver,
    nextWorkDate: evidence.nextWorkDate,
    machineCount: workshopReport.machineCount ?? null,
    machineCountAffectsInventory: false,
    inventoryCreated: false,
    reservationCreated: false,
    packingTaskCreated: false,
    operationLogId: transaction.operationLogId,
  });
}

function sumProductionDailyProgressQty(workspace, input = {}) {
  const productionTaskId = cleanText(input.productionTaskId);
  const orderLineId = cleanText(input.orderLineId);
  const excludeReportId = cleanText(input.excludeReportId);
  return (workspace.workshopReports ?? []).reduce((total, report) => {
    const reportId = cleanText(report?.reportId ?? report?.id);
    if (excludeReportId && reportId === excludeReportId) return total;
    const matchesTask =
      productionTaskId && cleanText(report?.productionTaskId ?? report?.production_task_id) === productionTaskId;
    const matchesLine = orderLineId && cleanText(report?.orderLineId ?? report?.order_line_id) === orderLineId;
    const evidence = report?.evidence ?? report?.evidence_json ?? {};
    if (!(productionTaskId ? matchesTask : matchesLine) || evidence?.reportKind !== "daily_progress") return total;
    return total + Math.max(0, Math.trunc(Number(report.qualifiedQty ?? report.qualified_qty ?? 0)));
  }, 0);
}

function getNextDateText(value) {
  const dateText = normalizeDateInput(value);
  if (!dateText) return "";
  const [year, month, day] = dateText.split("-").map((item) => Number(item));
  if (!year || !month || !day) return "";
  const date = new Date(Date.UTC(year, month - 1, day + 1));
  return date.toISOString().slice(0, 10);
}

function buildProductionCapacitySizeKey(orderLine, inventoryItem) {
  const sizeText = cleanText(
    orderLine?.size ??
      orderLine?.productSize ??
      orderLine?.specSize ??
      orderLine?.standardSize ??
      inventoryItem?.size ??
      inventoryItem?.model,
  );
  return sizeText.replace(/\s+/g, "");
}

const productionExceptionTypes = new Set([
  "印刷问题",
  "材料问题",
  "机器问题",
  "尺寸/模具问题",
  "数量异常",
  "客户/订单信息不清",
  "其他",
]);

function normalizeProductionExceptionType(value) {
  const type = cleanText(value);
  return productionExceptionTypes.has(type) ? type : "";
}

function normalizeProductionExceptionContinuationMode(value) {
  const mode = cleanText(value);
  return mode === "继续生产" || mode === "暂停等确认" ? mode : "";
}

const productionExceptionResolutions = Object.freeze({
  继续生产: { label: "继续生产", exceptionStatus: "已恢复生产", todoStatus: "已处理" },
  改任务顺序: { label: "待调序", exceptionStatus: "待调序", todoStatus: "处理中" },
  "等待材料/维修": { label: "等待材料/维修", exceptionStatus: "等待材料/维修", todoStatus: "处理中" },
  转数量差异处理: { label: "已转数量差异处理", exceptionStatus: "已转数量差异处理", todoStatus: "处理中" },
  "转售后/质量问题": { label: "已转售后/质量问题", exceptionStatus: "已转售后/质量问题", todoStatus: "处理中" },
  "取消/作废任务": { label: "已作废任务", exceptionStatus: "已作废", todoStatus: "已处理" },
});

function normalizeProductionExceptionResolutionCode(value) {
  const code = cleanText(value);
  return productionExceptionResolutions[code] ? code : "";
}

function getProductionExceptionResolution(code) {
  return productionExceptionResolutions[code];
}

function resolveProductionExceptionTaskStatus({ beforeTask, beforeException, resolutionCode }) {
  if (resolutionCode === "取消/作废任务") return "已作废";
  if (resolutionCode === "转数量差异处理") return "数量差异待处理";
  if (resolutionCode !== "继续生产") return "异常暂停";
  const statusBeforePause = cleanText(
    asObject(beforeException.evidence ?? beforeException.evidence_json).taskStatusBeforePause ??
      beforeTask.taskStatus ??
      beforeTask.status,
  );
  return ["", "异常暂停", "数量差异待处理", "已完成", "已作废", "待完工确认"].includes(statusBeforePause)
    ? cleanText(beforeTask.machineId) ? `${beforeTask.taskType === "丝印" ? "丝印" : "制袋"}中` : "待排产"
    : statusBeforePause;
}

function isTerminalProductionExceptionStatus(value) {
  return ["已恢复生产", "已作废"].includes(cleanText(value));
}

function findProductionException(workspace, productionExceptionId) {
  return (workspace.productionExceptions ?? []).find(
    (record) => cleanText(record.productionExceptionId ?? record.id) === productionExceptionId,
  ) ?? null;
}

function findProductionExceptionTodo(workspace, productionExceptionId) {
  const expectedTodoId = `T-${productionExceptionId}`;
  return (workspace.todos ?? []).find(
    (todo) => cleanText(todo.id ?? todo.todoId) === expectedTodoId,
  ) ?? null;
}

function isProductionTaskExceptionPaused(value) {
  return ["异常暂停", "数量差异待处理", "已作废"].includes(cleanText(value));
}

function normalizeDateInput(value) {
  const text = cleanText(value);
  if (!text) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(Date.parse(`${text}T00:00:00.000Z`))) return text;
  if (!Number.isFinite(Date.parse(text))) return "";
  return new Date(text).toISOString().slice(0, 10);
}

function success(response) {
  return { response };
}

function notFound(code) {
  return { notFound: true, code };
}

function businessError(statusCode, code, message) {
  return { error: true, statusCode, code, message };
}

function nextPlainId(prefix, value) {
  return `${prefix}-${String(value).replace(/[^a-z0-9]+/gi, "-")}`;
}

function nowIso(now) {
  return new Date(now()).toISOString();
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function requireFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} must be a function`);
}

function validateReportingAssignment(workspace, task, line) {
  const priorProgress = !cleanText(task.publishedScheduleId) && (workspace.workshopReports ?? []).some(report =>
    report.productionTaskId === (task.productionTaskId ?? task.id)
    && report.orderLineId === (task.orderLineId ?? task.lineId)
    && report.machineId === task.machineId && report.processType === task.taskType
    && report.evidence?.reportKind === "daily_progress" && report.qualifiedQty > 0);
  if (!hasProductionAssignment(task, priorProgress)) {
    return businessError(409, "PRODUCTION_MACHINE_ASSIGNMENT_REQUIRED", "请先排定机台并发布排产，或由丝印工领取任务，再报数量或完工。");
  }
  if (!isProductionPlanQuantityValid(line, Number(task.plannedQty ?? task.qty ?? line.qty ?? line.originalQty))) {
    return businessError(409, "PRODUCTION_PLAN_QUANTITY_INVALID", "排产数量或来料卷数有误，请办公室核对后再报工。");
  }
  return null;
}

function validateTaskBinding(task, body) {
  if (body.orderLineId != null && body.orderLineId !== (task.orderLineId ?? task.lineId) || body.processType != null && body.processType !== task.taskType || body.machineId != null && task.machineId && body.machineId !== task.machineId) {
    return businessError(409, "PRODUCTION_TASK_BINDING_MISMATCH", "既有生产任务的订单、工序和机台归属不能通过报工请求修改。");
  }
  return null;
}

function validateRecordBindings(workspace, task, body) {
  const taskId = task.productionTaskId ?? task.id;
  const lineId = task.orderLineId ?? task.lineId;
  const records = [[workspace.workshopReports, body.reportId, "reportId", true], [workspace.productionExceptions, body.productionExceptionId, "productionExceptionId", true], [workspace.packingTasks, body.packingTaskId, "packingTaskId", false], [workspace.inventoryReservations, body.reservationId, "reservationId", false]];
  for (const [rows, requestedId, key, taskBound] of records) {
    if (!requestedId) continue;
    const existing = (rows ?? []).find(row => (row[key] ?? row.id) === requestedId);
    if (existing && ((existing.orderLineId ?? existing.lineId) !== lineId || taskBound && existing.productionTaskId !== taskId || key === "reservationId" && body.inventoryItemId && existing.inventoryItemId !== body.inventoryItemId)) {
      return businessError(409, "PRODUCTION_RECORD_BINDING_MISMATCH", "报工、异常、打包或库存占用编号已属于其他业务记录。");
    }
  }
  for (const id of [body.inboundLedgerId, body.reserveLedgerId].filter(Boolean)) {
    if ((workspace.inventoryLedgers ?? []).some(row => (row.ledgerId ?? row.id) === id)) return businessError(409, "PRODUCTION_LEDGER_ALREADY_EXISTS", "库存流水编号已使用，请刷新后重试。");
  }
  return null;
}
