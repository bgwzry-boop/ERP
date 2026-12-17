import { normalizeOrderType } from "../../shared/orderRouting.js";
import { isProductionPlanQuantityValid } from "../../shared/productionTaskPolicy.js";

export function createProductionSchedulingCommandService({
  businessDecisionEvidenceService,
  buildMachineQueueResponse,
  buildOperationLog,
  buildProductionTaskFromBody,
  findOrderLine,
  findProductionTask,
  inferProductionMachineIdFromTaskType,
  inferProductionTaskTypeFromOrderLine,
  isProductionTaskCompletedStatus,
  resolvePersistableCreatedBy,
  resolvePublishedProductionLineStatus,
  resolvePublishedProductionTaskStatus,
  summarizeOrderLineForChange,
  now = () => new Date(),
} = {}) {
  if (typeof businessDecisionEvidenceService?.prepareDecision !== "function") {
    throw new TypeError("businessDecisionEvidenceService.prepareDecision must be a function");
  }
  const dependencies = {
    buildMachineQueueResponse,
    buildOperationLog,
    buildProductionTaskFromBody,
    findOrderLine,
    findProductionTask,
    inferProductionMachineIdFromTaskType,
    inferProductionTaskTypeFromOrderLine,
    isProductionTaskCompletedStatus,
    resolvePersistableCreatedBy,
    resolvePublishedProductionLineStatus,
    resolvePublishedProductionTaskStatus,
    summarizeOrderLineForChange,
  };
  for (const [name, value] of Object.entries(dependencies)) requireFunction(value, name);

  return {
    async publishSchedule({ workspace, productionTaskId, body = {}, operatorId, actionPermissions = [] }) {
      const beforeTask =
        findProductionTask(workspace, productionTaskId) ??
        buildProductionTaskFromBody(workspace, productionTaskId, body);
      if (!beforeTask) return notFound("PRODUCTION_TASK_NOT_FOUND");
      if (body.productionTaskId && body.productionTaskId !== productionTaskId) {
        return businessError(422, "VALIDATION_ERROR", "productionTaskId in path and body must match");
      }
      if (isProductionTaskCompletedStatus(beforeTask.taskStatus ?? beforeTask.status)) {
        return businessError(
          409,
          "PRODUCTION_TASK_ALREADY_COMPLETED",
          "Completed production tasks cannot be published again.",
        );
      }

      // P2-02: a printer's own claim must be released (by them or the office) before the office re-schedules it.
      if (cleanText(beforeTask.claimedByUserId)) {
        return businessError(409, "SILK_SCREEN_TASK_CLAIMED", `这个任务已被${cleanText(beforeTask.claimedByName) || "丝印工"}领取，请先释放再排产。`);
      }
      if ((body.orderLineId && body.orderLineId !== (beforeTask.orderLineId ?? beforeTask.lineId)) || (body.processType && body.processType !== beforeTask.taskType)) return businessError(409, "PRODUCTION_TASK_BINDING_MISMATCH", "排产不能改变生产任务的订单或工序。");
      const orderLineId = cleanText(beforeTask.orderLineId ?? beforeTask.lineId);
      const beforeOrderLine = findOrderLine(workspace, orderLineId);
      if (!beforeOrderLine) return notFound("ORDER_LINE_NOT_FOUND");
      // Owner 2026-11-03: peers' cloth is printed on our own silk-screen machines; only printing applies.
      if (normalizeOrderType(beforeOrderLine.orderType) === "external_print" && cleanText(body.processType ?? beforeTask.taskType) !== "丝印") {
        return businessError(409, "PRODUCTION_EXTERNAL_PRINT_PROCESS_INVALID", "外加工印刷只排丝印机，不排制袋。");
      }

      const expectedRevision = requirePositiveExpectedRevision(body.expectedRevision);
      if (expectedRevision.error) return expectedRevision.error;
      const publishedAt = nowIso(now);
      const taskType =
        cleanText(body.processType ?? beforeTask.taskType) || inferProductionTaskTypeFromOrderLine(beforeOrderLine);
      const machineId =
        cleanText(body.machineId ?? beforeTask.machineId) || inferProductionMachineIdFromTaskType(taskType);
      const plannedQty = Number(body.plannedQty ?? beforeTask.plannedQty ?? beforeTask.qty ?? beforeOrderLine.qty ?? beforeOrderLine.originalQty ?? 0);
      if (!machineId) {
        return businessError(422, "VALIDATION_ERROR", "machineId is required when publishing a production schedule.");
      }
      const machineError = validateSchedulingMachine(workspace, machineId, taskType);
      if (machineError) return machineError;
      if (!isProductionPlanQuantityValid(beforeOrderLine, plannedQty)) {
        return businessError(422, "VALIDATION_ERROR", "按件排产须填写正整数。按卷外加工请核对来料卷数，印完再报实际件数。");
      }

      const publishedScheduleId =
        cleanText(body.publishedScheduleId) ||
        cleanText(beforeTask.publishedScheduleId) ||
        nextPlainId("SCH", `${machineId}-${productionTaskId}-${compactTimestamp(publishedAt)}`);
      const taskStatus = resolvePublishedProductionTaskStatus({ taskType, beforeTask, beforeOrderLine });
      const lineStatus = resolvePublishedProductionLineStatus({ taskType, beforeOrderLine, taskStatus });
      if ((body.taskStatus != null && cleanText(body.taskStatus) !== taskStatus)
        || (body.lineStatus != null && cleanText(body.lineStatus) !== lineStatus)) {
        return businessError(
          409,
          "PRODUCTION_SCHEDULE_STATUS_CONFLICT",
          "排产状态由服务器按当前工序确定，不能通过排产请求改为其他生产或交付状态。请刷新后重试。",
        );
      }
      const productionTask = {
        ...beforeTask,
        id: productionTaskId,
        productionTaskId,
        bizNo: beforeTask.bizNo ?? productionTaskId,
        orderLineId,
        lineId: orderLineId,
        taskType,
        machineId,
        plannedQty,
        qty: plannedQty,
        taskStatus,
        status: taskStatus,
        publishedScheduleId,
        revision: expectedRevision.value,
        createdBy: resolvePersistableCreatedBy(workspace, beforeTask.createdBy, operatorId),
        createdAt: beforeTask.createdAt ?? publishedAt,
        updatedAt: publishedAt,
      };
      const orderLine = {
        ...beforeOrderLine,
        orderLineId: beforeOrderLine.orderLineId ?? beforeOrderLine.id,
        lineStatus,
        status: lineStatus,
        exceptionTags: beforeOrderLine.exceptionTags ?? beforeOrderLine.exceptions ?? [],
      };
      const operationLog = buildOperationLog(workspace, {
        targetType: "production_task",
        targetId: productionTaskId,
        action: "publish_production_schedule",
        operatorId,
        before: {
          productionTask: beforeTask,
          orderLine: summarizeOrderLineForChange(beforeOrderLine),
        },
        after: {
          productionTask,
          orderLine: summarizeOrderLineForChange(orderLine),
          inventoryCreated: false,
          reservationCreated: false,
          packingTaskCreated: false,
        },
        reason: body.remark ?? "办公室发布排产到车间任务池",
      });
      const productionScheduleRecord = {
        id: `SQR-${safeRecordPart(machineId)}-${safeRecordPart(publishedScheduleId || productionTaskId)}`,
        scheduleRecordId: `SQR-${safeRecordPart(machineId)}-${safeRecordPart(publishedScheduleId || productionTaskId)}`,
        productionTaskId,
        orderLineId,
        publishedScheduleId,
        machineId,
        queueSeq: 0,
        status: "active",
        sourceKind: "schedule_publish",
        revision: 1,
        sequenceUpdatedAt: publishedAt,
        sequenceUpdatedBy: operatorId,
        remark: cleanText(body.remark) || "办公室发布排产到车间任务池",
        createdBy: operatorId,
        createdAt: publishedAt,
        updatedAt: publishedAt,
      };
      const decision = prepareScheduleDecision({
        businessDecisionEvidenceService,
        workspace,
        businessType: "production_task",
        businessId: productionTaskId,
        operatorId,
        actionPermissions,
        body,
        operationLog,
      });
      if (decision.error) return decision;
      operationLog.after.businessDecisionId = decision.record.id;
      const transaction = await workspace.productionPackingTransactionRepository.publishProductionSchedule({
        workspace,
        productionTask,
        productionScheduleRecord,
        orderLine,
        operationLog,
        decisionRecord: decision.record,
        attachmentLinks: decision.attachmentLinks,
        idempotencyKey: body.idempotencyKey,
        idempotencyPayload: { ...body, operatorId },
      });

      return success({
        productionTaskId,
        orderLineId,
        publishedScheduleId: transaction.productionTask.publishedScheduleId,
        status: transaction.productionTask.taskStatus,
        taskStatus: transaction.productionTask.taskStatus,
        orderLineStatus: transaction.orderLine?.lineStatus ?? lineStatus,
        taskType: transaction.productionTask.taskType,
        machineId: transaction.productionTask.machineId,
        plannedQty: transaction.productionTask.plannedQty,
        publishedAt: transaction.productionTask.updatedAt || publishedAt,
        productionTask: transaction.productionTask,
        productionScheduleRecord: transaction.productionScheduleRecord,
        orderLine: transaction.orderLine,
        inventoryCreated: false,
        reservationCreated: false,
        packingTaskCreated: false,
        operationLogId: transaction.operationLogId,
        businessDecision: businessDecisionEvidenceService.toProjection(transaction.businessDecision ?? decision.record),
      });
    },

    async resequenceMachineQueue({ workspace, body = {}, operatorId, actionPermissions = [] }) {
      const machineId = cleanText(body.machineId);
      const orderedProductionTaskIds = normalizeStringArray(body.orderedProductionTaskIds ?? body.productionTaskIds);
      if (!machineId) {
        return businessError(422, "VALIDATION_ERROR", "machineId is required for production queue resequencing.");
      }
      if (orderedProductionTaskIds.length < 1) {
        return businessError(
          422,
          "VALIDATION_ERROR",
          "orderedProductionTaskIds must contain at least one production task.",
        );
      }
      if (new Set(orderedProductionTaskIds).size !== orderedProductionTaskIds.length) {
        return businessError(422, "VALIDATION_ERROR", "orderedProductionTaskIds must not contain duplicates.");
      }

      const beforeQueue = await buildMachineQueueResponse({ workspace, query: { machineId, status: "open" } });
      const machineQueueItems = beforeQueue.items.filter((item) => item.machineId === machineId);
      const queueByTaskId = new Map(machineQueueItems.map((item) => [item.productionTaskId, item]));
      const businessDecisionTargetId = cleanText(body.businessDecisionTargetId);
      if (businessDecisionTargetId && !queueByTaskId.has(businessDecisionTargetId)) {
        return businessError(
          422,
          "BUSINESS_DECISION_EVIDENCE_DRAFT_TARGET_MISMATCH",
          "经营决定与凭据必须绑定当前机台队列中的生产任务。",
        );
      }
      const unknownIds = orderedProductionTaskIds.filter((productionTaskId) => !queueByTaskId.has(productionTaskId));
      if (unknownIds.length) {
        return businessError(
          422,
          "PRODUCTION_SCHEDULE_QUEUE_ITEM_NOT_FOUND",
          `Production tasks are not in the active queue for ${machineId}: ${unknownIds.join(", ")}`,
        );
      }
      const missingIds = machineQueueItems
        .map((item) => item.productionTaskId)
        .filter((productionTaskId) => !orderedProductionTaskIds.includes(productionTaskId));
      if (missingIds.length) {
        return businessError(
          422,
          "PRODUCTION_SCHEDULE_QUEUE_SEQUENCE_INCOMPLETE",
          `The new sequence must include every active queue item for ${machineId}: ${missingIds.join(", ")}`,
        );
      }

      const expectedRevision = requireNonNegativeExpectedRevision(body.expectedRevision);
      if (expectedRevision.error) return expectedRevision.error;
      const affectedRevisions = normalizeAffectedRevisions(body.affectedRevisions);
      if (
        affectedRevisions.length !== machineQueueItems.length ||
        machineQueueItems.some((item) => !affectedRevisions.some(
          (affected) => affected.productionTaskId === item.productionTaskId,
        ))
      ) {
        return businessError(
          422,
          "PRODUCTION_SCHEDULE_AFFECTED_REVISIONS_REQUIRED",
          "重排机台队列必须提交全部受影响任务的版本集合。",
        );
      }
      const submittedQueueRevision = affectedRevisions.reduce((sum, item) => sum + item.revision, 0);
      if (submittedQueueRevision !== expectedRevision.value) {
        return businessError(
          422,
          "PRODUCTION_SCHEDULE_QUEUE_REVISION_MISMATCH",
          "expectedRevision 必须等于受影响任务版本集合之和。",
        );
      }
      const updatedAt = nowIso(now);
      const remark = cleanText(body.remark) || "办公室调整同机台排产队列顺序";
      const beforeRecords = cloneJson(workspace.productionScheduleRecords ?? []);
      const nextRecords = buildProductionScheduleRecordsForSequence({
        records: workspace.productionScheduleRecords ?? [],
        orderedItems: orderedProductionTaskIds.map((productionTaskId, index) => ({
          ...queueByTaskId.get(productionTaskId),
          queueSeq: index + 1,
        })),
        machineId,
        operatorId,
        updatedAt,
        remark,
      });
      const operationLog = buildOperationLog(workspace, {
        targetType: "production_schedule_queue",
        targetId: machineId,
        action: "resequence_production_schedule_queue",
        operatorId,
        before: {
          machineId,
          items: machineQueueItems.map(summarizeProductionScheduleQueueItem),
          records: beforeRecords.filter((record) => cleanText(record.machineId) === machineId),
        },
        after: {
          machineId,
          items: nextRecords.map(summarizeProductionScheduleQueueItem),
          inventoryCreated: false,
          reservationCreated: false,
          packingTaskCreated: false,
        },
        reason: remark,
      });
      const decision = prepareScheduleDecision({
        businessDecisionEvidenceService,
        workspace,
        businessType: businessDecisionTargetId ? "production_task" : "production_schedule_queue",
        businessId: businessDecisionTargetId || machineId,
        operatorId,
        actionPermissions,
        body,
        operationLog,
      });
      if (decision.error) return decision;
      operationLog.after.businessDecisionId = decision.record.id;
      const transaction = await workspace.productionScheduleRecordRepository.resequenceMachineQueue({
        workspace,
        records: nextRecords,
        expectedRecords: affectedRevisions.map((item) => ({ ...item, machineId })),
        expectedQueueRevision: expectedRevision.value,
        lockedMachineIds: [machineId],
        transactionContext: {
          machineId,
          updatedAt,
          updatedBy: operatorId,
          updatedCount: orderedProductionTaskIds.length,
        },
        operationLog,
        decisionRecord: decision.record,
        attachmentLinks: decision.attachmentLinks,
        idempotencyKey: body.idempotencyKey,
        idempotencyPayload: { ...body, operatorId },
      });
      const afterQueue = await buildMachineQueueResponse({ workspace, query: { machineId, status: "open" } });

      return success({
        machineId,
        updatedCount: Number(transaction.transactionContext.updatedCount ?? orderedProductionTaskIds.length),
        updatedAt: cleanText(transaction.transactionContext.updatedAt) || updatedAt,
        updatedBy: cleanText(transaction.transactionContext.updatedBy) || operatorId,
        operationLogId: transaction.operationLogId,
        businessDecision: businessDecisionEvidenceService.toProjection(transaction.businessDecision ?? decision.record),
        productionScheduleRecords: transaction.productionScheduleRecords,
        revision: calculateQueueRevision(transaction.productionScheduleRecords.filter((record) => cleanText(record.machineId) === machineId)),
        inventoryCreated: false,
        reservationCreated: false,
        packingTaskCreated: false,
        ...afterQueue,
      });
    },

    async moveMachineQueueItem({ workspace, body = {}, operatorId, actionPermissions = [] }) {
      const productionTaskId = cleanText(body.productionTaskId);
      const targetMachineId = cleanText(body.targetMachineId ?? body.machineId);
      if (!productionTaskId) {
        return businessError(422, "VALIDATION_ERROR", "productionTaskId is required for moving a production schedule item.");
      }
      if (!targetMachineId) {
        return businessError(422, "VALIDATION_ERROR", "targetMachineId is required for moving a production schedule item.");
      }

      const beforeQueue = await buildMachineQueueResponse({ workspace, query: { status: "open" } });
      const movingItem = beforeQueue.items.find((item) => item.productionTaskId === productionTaskId);
      if (!movingItem) {
        return businessError(
          404,
          "PRODUCTION_SCHEDULE_QUEUE_ITEM_NOT_FOUND",
          `Production task is not in the active machine queue: ${productionTaskId}`,
        );
      }
      const task = findProductionTask(workspace, productionTaskId);
      const machineError = validateSchedulingMachine(workspace, targetMachineId, task?.taskType);
      if (machineError) return machineError;
      const sourceMachineId = cleanText(movingItem.machineId);
      if (cleanText(task?.claimedByUserId) && sourceMachineId !== targetMachineId) {
        return businessError(409, "SILK_SCREEN_TASK_CLAIMED", `这个任务已被${cleanText(task.claimedByName) || "丝印工"}领取，不能换机台；请先释放。`);
      }
      const targetQueueBase = beforeQueue.items.filter(
        (item) => item.machineId === targetMachineId && item.productionTaskId !== productionTaskId,
      );
      const positionedTargetQueue = insertProductionScheduleQueueItem({
        items: targetQueueBase,
        item: {
          ...movingItem,
          machineId: targetMachineId,
          machineLabel: targetMachineId,
          scheduleRecordId: "",
        },
        body,
      });
      if (positionedTargetQueue.error) {
        return businessError(422, positionedTargetQueue.error.code, positionedTargetQueue.error.message);
      }

      const expectedRevision = requirePositiveExpectedRevision(body.expectedRevision);
      if (expectedRevision.error) return expectedRevision.error;
      const updatedAt = nowIso(now);
      const remark =
        cleanText(body.remark) ||
        (sourceMachineId === targetMachineId
          ? "办公室插入调整机台排产队列顺序"
          : `办公室将生产任务从 ${sourceMachineId} 调整到 ${targetMachineId}`);
      const beforeRecords = cloneJson(workspace.productionScheduleRecords ?? []);
      const nextRecords = [];

      if (sourceMachineId !== targetMachineId) {
        const sourceQueueAfterMove = beforeQueue.items
          .filter((item) => item.machineId === sourceMachineId && item.productionTaskId !== productionTaskId)
          .map((item, index) => ({ ...item, queueSeq: index + 1 }));
        nextRecords.push(
          ...buildProductionScheduleRecordsForSequence({
            records: workspace.productionScheduleRecords ?? [],
            orderedItems: sourceQueueAfterMove,
            machineId: sourceMachineId,
            operatorId,
            updatedAt,
            remark,
            sourceKind: "machine_reassignment",
            reuseItemScheduleRecordId: true,
          }),
        );
        nextRecords.push(
          buildMovedProductionScheduleRecord({
            records: workspace.productionScheduleRecords ?? [],
            item: movingItem,
            sourceMachineId,
            operatorId,
            updatedAt,
            remark,
          }),
        );
      }

      const targetQueueAfterMove = positionedTargetQueue.items.map((item, index) => ({ ...item, queueSeq: index + 1 }));
      nextRecords.push(
        ...buildProductionScheduleRecordsForSequence({
          records: workspace.productionScheduleRecords ?? [],
          orderedItems: targetQueueAfterMove,
          machineId: targetMachineId,
          operatorId,
          updatedAt,
          remark,
          sourceKind: sourceMachineId === targetMachineId ? "queue_insert" : "machine_reassignment",
          reuseItemScheduleRecordId: false,
        }),
      );

      const beforeTask = findProductionTask(workspace, productionTaskId);
      if (!beforeTask) return notFound("PRODUCTION_TASK_NOT_FOUND");
      const productionTask = {
        ...beforeTask,
        id: productionTaskId,
        productionTaskId,
        machineId: targetMachineId,
        revision: expectedRevision.value,
        updatedAt,
      };
      const movedTargetItem = targetQueueAfterMove.find((item) => item.productionTaskId === productionTaskId);
      const operationLog = buildOperationLog(workspace, {
        targetType: "production_schedule_queue",
        targetId: productionTaskId,
        action:
          sourceMachineId === targetMachineId
            ? "insert_production_schedule_queue_item"
            : "move_production_schedule_queue_item",
        operatorId,
        before: {
          productionTask: beforeTask,
          sourceMachineId,
          targetMachineId,
          sourceItems: beforeQueue.items
            .filter((item) => item.machineId === sourceMachineId)
            .map(summarizeProductionScheduleQueueItem),
          targetItems: beforeQueue.items
            .filter((item) => item.machineId === targetMachineId)
            .map(summarizeProductionScheduleQueueItem),
          records: beforeRecords.filter((record) => cleanText(record.productionTaskId) === productionTaskId),
        },
        after: {
          productionTask,
          sourceMachineId,
          targetMachineId,
          targetQueueSeq: movedTargetItem?.queueSeq ?? 0,
          records: nextRecords.map(summarizeProductionScheduleRecord),
          inventoryCreated: false,
          reservationCreated: false,
          packingTaskCreated: false,
        },
        reason: remark,
      });
      const decision = prepareScheduleDecision({
        businessDecisionEvidenceService,
        workspace,
        businessType: "production_task",
        businessId: productionTaskId,
        operatorId,
        actionPermissions,
        body,
        operationLog,
      });
      if (decision.error) return decision;
      operationLog.after.businessDecisionId = decision.record.id;
      const transaction = await workspace.productionScheduleRecordRepository.moveMachineQueueItem({
        workspace,
        productionTask,
        records: nextRecords,
        expectedRecords: beforeRecords.filter((record) =>
          [sourceMachineId, targetMachineId].includes(cleanText(record.machineId)) &&
          cleanText(record.status ?? record.scheduleStatus) === "active",
        ),
        lockedMachineIds: [sourceMachineId, targetMachineId],
        transactionContext: {
          productionTaskId,
          sourceMachineId,
          targetMachineId,
          targetQueueSeq: movedTargetItem?.queueSeq ?? 0,
          updatedCount: nextRecords.length,
          updatedAt,
          updatedBy: operatorId,
        },
        operationLog,
        decisionRecord: decision.record,
        attachmentLinks: decision.attachmentLinks,
        idempotencyKey: body.idempotencyKey,
        idempotencyPayload: { ...body, operatorId },
      });
      const afterQueue = await buildMachineQueueResponse({ workspace, query: { status: "open" } });

      return success({
        productionTaskId,
        sourceMachineId: cleanText(transaction.transactionContext.sourceMachineId) || sourceMachineId,
        targetMachineId: cleanText(transaction.transactionContext.targetMachineId) || targetMachineId,
        targetQueueSeq: Number(transaction.transactionContext.targetQueueSeq ?? movedTargetItem?.queueSeq ?? 0),
        updatedCount: Number(transaction.transactionContext.updatedCount ?? nextRecords.length),
        updatedAt: cleanText(transaction.transactionContext.updatedAt) || updatedAt,
        updatedBy: cleanText(transaction.transactionContext.updatedBy) || operatorId,
        operationLogId: transaction.operationLogId,
        businessDecision: businessDecisionEvidenceService.toProjection(transaction.businessDecision ?? decision.record),
        productionTask: transaction.productionTask,
        productionScheduleRecords: transaction.productionScheduleRecords,
        inventoryCreated: false,
        reservationCreated: false,
        packingTaskCreated: false,
        ...afterQueue,
      });
    },
  };
}

function prepareScheduleDecision({
  businessDecisionEvidenceService,
  workspace,
  businessType,
  businessId,
  operatorId,
  actionPermissions,
  body,
  operationLog,
}) {
  return businessDecisionEvidenceService.prepareDecision({
    workspace,
    businessType,
    businessId,
    decisionScope: "production_schedule",
    operatorId,
    actionPermissions,
    delegatedDecision: body.delegatedDecision,
    directDecisionContent: body.directDecisionContent,
    operationLogId: operationLog.id,
    supersedesDecisionId: cleanText(body.supersedesDecisionId),
    idempotencyKey: body.idempotencyKey,
  });
}

function buildProductionScheduleRecordsForSequence({
  records,
  orderedItems,
  machineId,
  operatorId,
  updatedAt,
  remark,
  sourceKind = "manual_resequence",
  status = "active",
  reuseItemScheduleRecordId = true,
}) {
  const nextByKey = new Map((records ?? []).map((record) => [getProductionScheduleRecordKey(record), { ...record }]));
  const nextRecords = [];
  for (const item of orderedItems) {
    const key = getProductionScheduleRecordKey(item);
    const current = nextByKey.get(key) ?? {};
    nextRecords.push({
      ...current,
      scheduleRecordId:
        cleanText(current.scheduleRecordId) ||
        (reuseItemScheduleRecordId ? cleanText(item.scheduleRecordId) : "") ||
        `SQR-${safeRecordPart(machineId)}-${safeRecordPart(item.publishedScheduleId || item.productionTaskId)}`,
      productionTaskId: item.productionTaskId,
      orderLineId: item.orderLineId,
      machineId,
      publishedScheduleId: item.publishedScheduleId,
      queueSeq: item.queueSeq,
      status,
      source: sourceKind,
      sourceKind,
      createdAt: cleanText(current.createdAt) || updatedAt,
      createdBy: cleanText(current.createdBy) || operatorId,
      updatedAt,
      updatedBy: operatorId,
      remark,
    });
  }
  return nextRecords.sort((left, right) => {
    const leftMachine = cleanText(left.machineId);
    const rightMachine = cleanText(right.machineId);
    if (leftMachine !== rightMachine) return leftMachine.localeCompare(rightMachine);
    return Math.max(0, Math.trunc(Number(left.queueSeq ?? 0))) - Math.max(0, Math.trunc(Number(right.queueSeq ?? 0)));
  });
}

function buildMovedProductionScheduleRecord({ records, item, sourceMachineId, operatorId, updatedAt, remark }) {
  const current =
    (records ?? []).find(
      (record) =>
        cleanText(record.machineId) === sourceMachineId &&
        cleanText(record.productionTaskId) === cleanText(item.productionTaskId),
    ) ?? {};
  return {
    ...current,
    scheduleRecordId:
      cleanText(current.scheduleRecordId) ||
      cleanText(item.scheduleRecordId) ||
      `SQR-${safeRecordPart(sourceMachineId)}-${safeRecordPart(item.publishedScheduleId || item.productionTaskId)}`,
    productionTaskId: item.productionTaskId,
    orderLineId: item.orderLineId,
    machineId: sourceMachineId,
    publishedScheduleId: item.publishedScheduleId,
    queueSeq: 0,
    status: "moved",
    source: "machine_reassignment",
    sourceKind: "machine_reassignment",
    createdAt: cleanText(current.createdAt) || updatedAt,
    createdBy: cleanText(current.createdBy) || operatorId,
    updatedAt,
    updatedBy: operatorId,
    remark,
  };
}

function insertProductionScheduleQueueItem({ items, item, body }) {
  const beforeProductionTaskId = cleanText(body.insertBeforeProductionTaskId ?? body.beforeProductionTaskId);
  const afterProductionTaskId = cleanText(body.insertAfterProductionTaskId ?? body.afterProductionTaskId);
  const requestedQueueSeq = Math.trunc(Number(body.targetQueueSeq ?? body.queueSeq ?? body.insertAtQueueSeq ?? 0));
  const next = [...items];
  let insertIndex = next.length;
  if (beforeProductionTaskId) {
    insertIndex = next.findIndex((candidate) => candidate.productionTaskId === beforeProductionTaskId);
    if (insertIndex < 0) {
      return {
        error: {
          code: "PRODUCTION_SCHEDULE_INSERT_TARGET_NOT_FOUND",
          message: `insertBeforeProductionTaskId is not in the target machine queue: ${beforeProductionTaskId}`,
        },
      };
    }
  } else if (afterProductionTaskId) {
    insertIndex = next.findIndex((candidate) => candidate.productionTaskId === afterProductionTaskId);
    if (insertIndex < 0) {
      return {
        error: {
          code: "PRODUCTION_SCHEDULE_INSERT_TARGET_NOT_FOUND",
          message: `insertAfterProductionTaskId is not in the target machine queue: ${afterProductionTaskId}`,
        },
      };
    }
    insertIndex += 1;
  } else if (requestedQueueSeq > 0) {
    insertIndex = Math.min(Math.max(requestedQueueSeq - 1, 0), next.length);
  }
  next.splice(insertIndex, 0, item);
  return {
    items: next.map((candidate, index) => ({
      ...candidate,
      queueSeq: index + 1,
    })),
  };
}

function getProductionScheduleRecordKey(record = {}) {
  return `${cleanText(record.machineId)}::${cleanText(record.productionTaskId) || cleanText(record.publishedScheduleId)}`;
}

function summarizeProductionScheduleQueueItem(item) {
  return {
    scheduleRecordId: cleanText(item.scheduleRecordId),
    queueSeq: Math.max(0, Math.trunc(Number(item.queueSeq ?? 0))),
    machineId: cleanText(item.machineId),
    publishedScheduleId: cleanText(item.publishedScheduleId),
    productionTaskId: cleanText(item.productionTaskId),
    orderLineId: cleanText(item.orderLineId),
    customerName: cleanText(item.customerName),
    productName: cleanText(item.productName),
    plannedQty: Math.max(0, Math.trunc(Number(item.plannedQty ?? 0))),
    remainingQty: Math.max(0, Math.trunc(Number(item.remainingQty ?? 0))),
    status: cleanText(item.status),
  };
}

function summarizeProductionScheduleRecord(record) {
  return {
    scheduleRecordId: cleanText(record.scheduleRecordId ?? record.id),
    productionTaskId: cleanText(record.productionTaskId),
    orderLineId: cleanText(record.orderLineId),
    publishedScheduleId: cleanText(record.publishedScheduleId),
    machineId: cleanText(record.machineId),
    queueSeq: Math.max(0, Math.trunc(Number(record.queueSeq ?? 0))),
    status: cleanText(record.status ?? record.scheduleStatus),
    sourceKind: cleanText(record.sourceKind ?? record.source),
    sequenceUpdatedAt: cleanText(record.sequenceUpdatedAt ?? record.updatedAt),
    sequenceUpdatedBy: cleanText(record.sequenceUpdatedBy ?? record.updatedBy),
    remark: cleanText(record.remark),
  };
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

function requirePositiveExpectedRevision(value) {
  const revision = Number(value);
  if (!Number.isInteger(revision) || revision < 1) {
    return { error: businessError(422, "EXPECTED_REVISION_REQUIRED", "expectedRevision 必须是当前记录的正整数版本号。") };
  }
  return { value: revision };
}

function requireNonNegativeExpectedRevision(value) {
  const revision = Number(value);
  if (!Number.isInteger(revision) || revision < 0) {
    return { error: businessError(422, "EXPECTED_REVISION_REQUIRED", "expectedRevision 必须是当前队列的非负整数版本号。") };
  }
  return { value: revision };
}

function calculateQueueRevision(records) {
  return (Array.isArray(records) ? records : []).reduce(
    (total, record) => total + Math.max(1, Math.trunc(Number(record?.revision ?? 1) || 1)),
    0,
  );
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => cleanText(item)).filter(Boolean);
}

function normalizeAffectedRevisions(value) {
  return (Array.isArray(value) ? value : [])
    .map((item) => ({
      productionTaskId: cleanText(item?.productionTaskId ?? item?.id),
      revision: Math.max(0, Math.trunc(Number(item?.revision ?? 0))),
    }))
    .filter((item) => item.productionTaskId && item.revision > 0);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

function nextPlainId(prefix, value) {
  return `${prefix}-${String(value).replace(/[^a-z0-9]+/gi, "-")}`;
}

function compactTimestamp(value) {
  return cleanText(value).replace(/[-:T.Z]/g, "").slice(0, 14) || "NOW";
}

function safeRecordPart(value) {
  return cleanText(value).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "TASK";
}

function nowIso(now) {
  return new Date(now()).toISOString();
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function requireFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} must be a function`);
}

function validateSchedulingMachine(workspace, machineId, processType) {
  const machine = (workspace.machines ?? []).find(row => (row.id ?? row.machineId) === machineId);
  if (!machine || machine.enabled !== true || machine.status !== "active") return businessError(409, "PRODUCTION_MACHINE_NOT_AVAILABLE", "请选择已启用、可用的机台。");
  const requiredType = processType === "制袋" ? "bag_making" : processType === "丝印" ? "screen_printing" : null;
  if (!requiredType || machine.machineType !== requiredType) return businessError(409, "PRODUCTION_MACHINE_PROCESS_MISMATCH", "机台类型与本次生产工序不一致。");
  return null;
}
