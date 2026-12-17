import { deliveryEvidenceSnapshot } from "../../shared/deliveryEvidenceSnapshot.js";
import { normalizeInventoryHoldTimestamp } from "../../shared/inventoryHoldTime.js";
import { isOfficeApiServerRequired } from "./officeAuthService.js";
import {
  buildOfficeServerRequiredWriteError as buildServerRequiredWriteError,
  readOfficeApiJson as readJson,
  requestOfficeApi as requestFulfillmentApi,
  toOfficeApiError as toApiError,
} from "./officeApiClientCore.js";
import { getFulfillmentMethodValue } from "../shared/labels.js";
import {
  getFulfillmentDocumentType,
  getFulfillmentPrintAction,
  isSupportedFulfillmentPrintAction,
  mapApiFulfillmentToLocal,
  mapFulfillmentExceptionReason,
  mapPrintVoidReason,
} from "./officeFulfillmentSelectors.js";

export {
  getFulfillmentDocumentType,
  getFulfillmentPrintAction,
  isFulfillmentPrintActionLabel,
  isSupportedFulfillmentPrintAction,
  mapApiFulfillmentToLocal,
  mapFulfillmentExceptionReason,
  mapPrintVoidReason,
} from "./officeFulfillmentSelectors.js";

const defaultFulfillmentPageSize = 200;

export async function listOfficeFulfillments(input = {}, options = {}) {
  const { authState, operatorId, localFulfillments = [], page = 1, pageSize = defaultFulfillmentPageSize, filters = {} } = input;
  try {
    const response = await requestFulfillmentApi(`/fulfillments${buildFulfillmentListQuery({ page, pageSize, filters })}`, {
      ...options,
      authState,
      operatorId,
    });
    const json = await readJson(response);
    if (!response.ok) {
      return {
        source: "api_error",
        blocked: true,
        error: toApiError(json, response.status, "出库交付列表 API 返回错误。"),
        items: [],
        total: 0,
      };
    }
    const items = Array.isArray(json?.items) ? json.items.map(mapApiFulfillmentToLocal).filter(Boolean) : [];
    return {
      source: "api",
      items,
      total: toNumber(json?.total, items.length),
      metrics: json?.metrics ?? {},
    };
  } catch (error) {
    return {
      source: "local_fallback",
      error: {
        code: "FULFILLMENT_LIST_API_UNAVAILABLE",
        message: error?.message ?? String(error),
      },
      items: localFulfillments.map(mapApiFulfillmentToLocal).filter(Boolean),
      total: localFulfillments.length,
      metrics: {},
    };
  }
}

// Detail reads remain server-authoritative, including photo identity and revision.
export async function getOfficeFulfillment(input = {}, options = {}) {
  const fulfillmentId = cleanText(input.fulfillmentId);
  if (!fulfillmentId) return { source: "ui_error", blocked: true, fulfillment: null, error: { code: "FULFILLMENT_ID_REQUIRED", message: "请选择需要查看的出库记录。" } };
  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillmentId)}`, { ...options, authState: input.authState, operatorId: input.operatorId });
    const json = await readJson(response);
    if (!response.ok) return { source: "api_error", blocked: true, fulfillment: null, error: toApiError(json, response.status, "读取出库记录失败，请重试。") };
    const fulfillment = mapApiFulfillmentToLocal(json);
    if (fulfillment?.id !== fulfillmentId) return { source: "api_error", blocked: true, fulfillment: null, error: { code: "FULFILLMENT_DETAIL_IDENTITY_MISMATCH", message: "返回的出库记录不一致，请重新读取。" } };
    return { source: "api", fulfillment: { ...json, ...fulfillment } };
  } catch (error) {
    return { source: "api_error", blocked: true, fulfillment: null, error: { code: "FULFILLMENT_DETAIL_UNAVAILABLE", message: error?.message || "读取出库记录失败，请重试。" } };
  }
}

// 负责人 2026-11-04：给客户开自提单时，列出以前来拿过货的人（最近的在前）供选择。
export async function getOfficeFulfillmentPickerSuggestions({ authState, operatorId, customerId } = {}, options = {}) {
  try {
    const response = await requestFulfillmentApi(`/fulfillments/picker-suggestions?customerId=${encodeURIComponent(cleanText(customerId))}`, { ...options, authState, operatorId, method: "GET" });
    const json = await readJson(response);
    if (!response.ok) return { blocked: true, items: [], error: toApiError(json, response.status, "常用拿货人读取失败。") };
    return { items: (Array.isArray(json?.items) ? json.items : []).map(item => cleanText(item?.name)).filter(Boolean) };
  } catch (error) {
    return { blocked: true, items: [], error: { code: "FULFILLMENT_PICKER_SUGGESTIONS_UNAVAILABLE", message: error?.message ?? String(error) } };
  }
}

export async function printOfficeFulfillment(input, options = {}) {
  const { authState, fulfillment, action = "打印预览", operatorId, printAction } = input;
  const resolvedPrintAction = cleanText(printAction) || getFulfillmentPrintAction(action);
  if (!isSupportedFulfillmentPrintAction(resolvedPrintAction)) {
    return {
      source: "ui_error",
      blocked: true,
      error: {
        code: "FULFILLMENT_PRINT_ACTION_UNSUPPORTED",
        message: "不支持的出库打印动作，未创建打印记录。",
      },
    };
  }
  const previousPrintRecordId =
    input.previousPrintRecordId ??
    fulfillment?.activePrintRecordId ??
    fulfillment?.printRecordId ??
    fulfillment?.lastPrintRecordId ??
    "";
  const reprintReason = input.reprintReason ?? mapPrintVoidReason(input.reason ?? "信息变更需重打");

  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/print`, {
      ...options,
      authState,
      method: "POST",
      operatorId,
      idempotencyKey: input.idempotencyKey,
      body: {
        idempotencyKey: input.idempotencyKey,
        ...(input.documentType === "package_label" ? { documentType: "package_label" } : {
          templateId: getFulfillmentTemplateId(fulfillment, action),
          documentType: getFulfillmentDocumentType(fulfillment, action),
        }),
        printAction: resolvedPrintAction,
        ...(resolvedPrintAction === "reprint" ? { previousPrintRecordId, reprintReason } : {}),
        ...(cleanText(input.pickerName) ? { pickerName: cleanText(input.pickerName) } : {}),
        ...(cleanText(input.onSitePickupEmployeeId) ? { onSitePickupEmployeeId: cleanText(input.onSitePickupEmployeeId) } : {}),
        // 负责人 2026-11-08：线上库存不够时，出库工看过实物确认有货才能打。
        ...(cleanText(input.warehouseStockConfirmation?.confirmedBy) ? { warehouseStockConfirmation: { confirmedBy: cleanText(input.warehouseStockConfirmation.confirmedBy) } } : {}),
        operatorId,
      },
    });
    const json = await readJson(response);

    if (!response.ok) {
      return {
        source: "api_error",
        blocked: true,
        error: toApiError(json, response.status, "出库打印 API 返回错误。"),
      };
    }

    return {
      source: "api",
      fulfillmentId: json.fulfillmentId,
      nextStatus: json.nextStatus,
      printRecord: json.printRecord,
      printTemplate: json.printTemplate,
      printJob: json.printJob,
      printJobId: json.printJobId,
      printJobOperationLogId: json.printJobOperationLogId,
      operationLogId: json.operationLogId,
      physicalPrintConfirmed: json.physicalPrintConfirmed === true,
    };
  } catch (error) {
    if (isOfficeApiServerRequired(options)) {
      return buildServerRequiredWriteError("FULFILLMENT_PRINT_API_UNAVAILABLE", error);
    }
    return {
      source: "local_fallback",
      error: {
        code: "FULFILLMENT_PRINT_API_UNAVAILABLE",
        message: error?.message ?? String(error),
      },
    };
  }
}

export async function voidOfficePrintRecord(input, options = {}) {
  const { authState, printRecordId, operatorId, reason = "信息变更需重打", relatedPrintRecordId = "" } = input;

  try {
    const response = await requestFulfillmentApi(`/print-records/${encodeURIComponent(printRecordId)}/void`, {
      ...options,
      authState,
      method: "POST",
      operatorId,
      idempotencyKey: input.idempotencyKey,
      body: {
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        voidReason: mapPrintVoidReason(reason),
        relatedPrintRecordId,
        operatorId,
      },
    });
    const json = await readJson(response);

    if (!response.ok) {
      return {
        source: "api_error",
        blocked: true,
        error: toApiError(json, response.status, "打印记录作废 API 返回错误。"),
      };
    }

    return {
      source: "api",
      printRecord: json.printRecord,
      nextStatus: json.nextStatus,
      operationLogId: json.operationLogId,
    };
  } catch (error) {
    if (isOfficeApiServerRequired(options)) {
      return buildServerRequiredWriteError("PRINT_RECORD_VOID_API_UNAVAILABLE", error);
    }
    return {
      source: "local_fallback",
      error: {
        code: "PRINT_RECORD_VOID_API_UNAVAILABLE",
        message: error?.message ?? String(error),
      },
    };
  }
}

export async function handoffOfficePaperOutbound(input, options = {}) {
  const { authState, fulfillment, paperOutboundDocument, operatorId, note = "" } = input;
  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/paper-handoff`, {
      ...options,
      authState,
      method: "POST",
      operatorId,
      idempotencyKey: input.idempotencyKey,
      body: {
        fulfillmentId: fulfillment.id,
        idempotencyKey: input.idempotencyKey,
        expectedRevision: Number(fulfillment.revision ?? 0),
        paperOutboundDocumentId: paperOutboundDocument.paperOutboundDocumentId ?? paperOutboundDocument.id,
        paperDocumentVersion: Number(paperOutboundDocument.documentVersion ?? 0),
        paperDocumentRevision: Number(paperOutboundDocument.revision ?? 0),
        note,
      },
    });
    const json = await readJson(response);
    if (!response.ok) {
      return { source: "api_error", blocked: true, error: toApiError(json, response.status, "纸单交库房 API 返回错误。") };
    }
    return {
      source: "api",
      fulfillmentId: json.fulfillmentId,
      status: json.status,
      paperOutboundDocument: json.paperOutboundDocument,
      operationLogId: json.operationLogId,
    };
  } catch (error) {
    return isOfficeApiServerRequired(options)
      ? buildServerRequiredWriteError("PAPER_OUTBOUND_HANDOFF_API_UNAVAILABLE", error)
      : { source: "local_fallback", error: { code: "PAPER_OUTBOUND_HANDOFF_API_UNAVAILABLE", message: error?.message ?? String(error) } };
  }
}

export async function recordOfficeStockPreparation(input, options = {}) {
  const { authState, operatorId, fulfillment, employeeId, preparedQty, location, note, idempotencyKey } = input;
  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/stock-preparation`, {
      ...options, authState, operatorId, idempotencyKey, method: "POST",
      body: { expectedRevision: Number(fulfillment.revision), employeeId, preparedQty, location, note, idempotencyKey },
    });
    const json = await readJson(response);
    if (!response.ok) return { source: "api_error", blocked: true, error: toApiError(json, response.status, "备货登记没有保存。") };
    return { source: "api", fulfillmentId: json.fulfillmentId, status: json.status, operationLogId: json.operationLogId };
  } catch (error) {
    return buildServerRequiredWriteError("STOCK_PREPARATION_API_UNAVAILABLE", error);
  }
}

export async function recordOfficeWarehouseOutboundExecution(input, options = {}) {
  const {
    authState,
    fulfillment,
    paperOutboundDocument,
    operatorId,
    result,
    actualQty,
    physicalExecutorEmployeeId,
    feedbackChannel,
    executedAt,
    note = "",
  } = input;
  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/warehouse-execution`, {
      ...options,
      authState,
      method: "POST",
      operatorId,
      idempotencyKey: input.idempotencyKey,
      body: {
        fulfillmentId: fulfillment.id,
        idempotencyKey: input.idempotencyKey,
        expectedRevision: Number(fulfillment.revision ?? 0),
        paperOutboundDocumentId: paperOutboundDocument.paperOutboundDocumentId ?? paperOutboundDocument.id,
        paperDocumentVersion: Number(paperOutboundDocument.documentVersion ?? 0),
        paperDocumentRevision: Number(paperOutboundDocument.revision ?? 0),
        result,
        actualQty: actualQty === "" || actualQty === undefined ? undefined : Number(actualQty),
        physicalExecutorEmployeeId,
        feedbackChannel,
        executedAt: normalizeInventoryHoldTimestamp(executedAt),
        note,
      },
    });
    const json = await readJson(response);
    if (!response.ok) {
      return { source: "api_error", blocked: true, error: toApiError(json, response.status, "库房回录 API 返回错误。") };
    }
    const { hasWarehouseExecutionReceipt } = await import("../../shared/warehouseExecutionReceipt.js");
    if (!hasWarehouseExecutionReceipt(json, input)) return { source: "api_error", blocked: true,
      error: { code: "WAREHOUSE_EXECUTION_UNCONFIRMED", message: "库房回执不完整或不属于本次任务与纸单，请用原内容重试核对。" } };
    return {
      source: "api",
      fulfillmentId: json.fulfillmentId,
      status: json.status,
      warehouseOutboundExecution: json.warehouseOutboundExecution,
      statementCandidate: json.statementCandidate === true,
      statementId: cleanText(json.statementId),
      todoId: cleanText(json.todoId),
      inventoryDeductionMode: cleanText(json.inventoryDeductionMode),
      operationLogId: json.operationLogId,
    };
  } catch (error) {
    return isOfficeApiServerRequired(options)
      ? buildServerRequiredWriteError("WAREHOUSE_OUTBOUND_EXECUTION_API_UNAVAILABLE", error)
      : { source: "local_fallback", error: { code: "WAREHOUSE_OUTBOUND_EXECUTION_API_UNAVAILABLE", message: error?.message ?? String(error) } };
  }
}

export async function resolveOfficeFulfillmentQuantityVariance(input, options = {}) {
  const {
    authState,
    fulfillment,
    operatorId,
    resolutionResult,
    reason = "",
    delegatedDecision,
    directDecisionContent,
    expectedRevision = fulfillment?.revision,
    idempotencyKey,
  } = input;
  try {
    const response = await requestFulfillmentApi(
      `/fulfillments/${encodeURIComponent(fulfillment.id)}/quantity-variance-resolution`,
      {
        ...options,
        authState,
        method: "POST",
        operatorId,
        idempotencyKey,
        body: {
          expectedRevision: Number(expectedRevision ?? 0),
          idempotencyKey,
          resolutionResult,
          reason,
          delegatedDecision,
          directDecisionContent,
        },
      },
    );
    const json = await readJson(response);
    if (!response.ok) return { source: "api_error", blocked: true, error: toApiError(json, response.status, "数量差异处理失败。") };
    return {
      source: "api",
      fulfillment: json.fulfillment,
      quantityVarianceResolution: json.quantityVarianceResolution,
      businessDecision: json.businessDecision,
      todo: json.todo,
      operationLogId: json.operationLogId,
    };
  } catch (error) {
    return isOfficeApiServerRequired(options)
      ? buildServerRequiredWriteError("FULFILLMENT_QUANTITY_VARIANCE_API_UNAVAILABLE", error)
      : { source: "local_fallback", blocked: true, error: { code: "FULFILLMENT_QUANTITY_VARIANCE_API_UNAVAILABLE", message: error?.message ?? String(error) } };
  }
}

export async function completeOfficeFulfillment(input, options = {}) {
  const {
    authState,
    fulfillment,
    operatorId,
    actualQty = fulfillment?.qty ?? 0,
    expectedRevision = fulfillment?.revision,
    idempotencyKey,
    confirmedFinalDelivery = false,
    remark = "",
  } = input;

  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/complete`, {
      ...options,
      authState,
      method: "POST",
      operatorId,
      idempotencyKey,
      body: {
        fulfillmentId: fulfillment.id,
        expectedRevision: Number(expectedRevision ?? 0),
        idempotencyKey,
        confirmedFinalDelivery,
        actualQty: Number(actualQty ?? 0),
        handoverEvidence: [],
        operatorId,
        remark,
      },
    });
    const json = await readJson(response);

    if (!response.ok) {
      return {
        source: "api_error",
        blocked: true,
        error: toApiError(json, response.status, "出库完成 API 返回错误。"),
      };
    }

    return {
      source: "api",
      fulfillmentId: json.fulfillmentId,
      status: json.status,
      finalDeliveryStatus: json.finalDeliveryStatus,
      finalDeliveryAt: json.finalDeliveryAt,
      statementCandidate: json.statementCandidate,
      statementId: json.statementId,
      inventoryDeductionMode: json.inventoryDeductionMode,
      operationLogId: json.operationLogId,
    };
  } catch (error) {
    if (isOfficeApiServerRequired(options)) {
      return buildServerRequiredWriteError("FULFILLMENT_COMPLETE_API_UNAVAILABLE", error);
    }
    return {
      source: "local_fallback",
      error: {
        code: "FULFILLMENT_COMPLETE_API_UNAVAILABLE",
        message: error?.message ?? String(error),
      },
    };
  }
}

export async function markOfficeFulfillmentPrepared(input, options = {}) {
  const { authState, fulfillment, operatorId, remark = "" } = input;
  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/prepared`, {
      ...options,
      authState,
      method: "POST",
      operatorId,
      body: {
        fulfillmentId: fulfillment.id,
        operatorId,
        preparedAt: new Date().toISOString(),
        remark,
      },
    });
    const json = await readJson(response);
    if (!response.ok) {
      return {
        source: "api_error",
        blocked: true,
        error: toApiError(json, response.status, "标记备货 API 返回错误。"),
      };
    }
    return {
      source: "api",
      fulfillmentId: json.fulfillmentId,
      status: json.status,
      operationLogId: json.operationLogId,
    };
  } catch (error) {
    if (isOfficeApiServerRequired(options)) {
      return buildServerRequiredWriteError("FULFILLMENT_PREPARED_API_UNAVAILABLE", error);
    }
    return {
      source: "local_fallback",
      error: { code: "FULFILLMENT_PREPARED_API_UNAVAILABLE", message: error?.message ?? String(error) },
      fulfillmentId: fulfillment?.id ?? "",
      status: "已备货",
    };
  }
}

export async function confirmOfficeFulfillmentPickup(input, options = {}) {
  const {
    authState,
    fulfillment,
    operatorId,
    expectedRevision = fulfillment?.revision,
    idempotencyKey,
    confirmedFinalDelivery = false,
    actualHandoffAt,
    remark = "",
  } = input;

  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/pickup-confirm`, {
      ...options,
      authState,
      method: "POST",
      operatorId,
      idempotencyKey,
      body: {
        fulfillmentId: fulfillment.id,
        expectedRevision: Number(expectedRevision ?? 0),
        idempotencyKey,
        confirmedFinalDelivery,
        operatorId,
        pickupBatchNo: `P0-${fulfillment.id}`,
        actualHandoffAt,
        remark,
      },
    });
    const json = await readJson(response);

    if (!response.ok) {
      return {
        source: "api_error",
        blocked: true,
        error: toApiError(json, response.status, "快递/快运拉走确认 API 返回错误。"),
      };
    }

    const { readCarrierHandoffReceipt } = await import("../../shared/carrierHandoffReceipt.js");
    return readCarrierHandoffReceipt(json, input);
  } catch (error) {
    if (isOfficeApiServerRequired(options)) {
      return buildServerRequiredWriteError("FULFILLMENT_PICKUP_API_UNAVAILABLE", error);
    }
    return {
      source: "local_fallback",
      error: {
        code: "FULFILLMENT_PICKUP_API_UNAVAILABLE",
        message: error?.message ?? String(error),
      },
    };
  }
}

export async function createOfficeFulfillmentException(input, options = {}) {
  const { authState, fulfillment, modalType, actualQty, reason, operatorId, remark = "" } = input;
  const exceptionType = modalType === "unable" ? "unable_to_outbound" : "quantity_mismatch";

  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/exception`, {
      ...options,
      authState,
      method: "POST",
      operatorId,
      body: {
        fulfillmentId: fulfillment.id,
        orderLineId: fulfillment.lineId,
        exceptionType,
        expectedQty: Number(fulfillment.qty ?? 0),
        actualQty: modalType === "unable" ? 0 : Number(actualQty ?? 0),
        reasonCode: mapFulfillmentExceptionReason(reason),
        remark: remark || reason || "",
        attachmentIds: [],
        operatorId,
        occurredAt: new Date().toISOString(),
      },
    });
    const json = await readJson(response);

    if (!response.ok) {
      return {
        source: "api_error",
        blocked: true,
        error: toApiError(json, response.status, "出库异常 API 返回错误。"),
      };
    }

    return {
      source: "api",
      fulfillmentId: json.fulfillmentId,
      status: json.status,
      todoId: json.todoId,
      todoType: json.todoType,
      inventoryHoldStatus: json.inventoryHoldStatus,
      operationLogId: json.operationLogId,
    };
  } catch (error) {
    if (isOfficeApiServerRequired(options)) {
      return buildServerRequiredWriteError("FULFILLMENT_EXCEPTION_API_UNAVAILABLE", error);
    }
    return {
      source: "local_fallback",
      error: {
        code: "FULFILLMENT_EXCEPTION_API_UNAVAILABLE",
        message: error?.message ?? String(error),
      },
    };
  }
}

export async function updateOfficeFulfillmentDispatch(input, options = {}) {
  const {
    authState,
    fulfillment,
    operatorId,
    driverId,
    routeDate,
    routeNo,
    routeSequence,
    plannedDepartureAt = "",
    remark = "",
  } = input;

  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/dispatch`, {
      ...options,
      authState,
      method: "POST",
      operatorId,
      idempotencyKey: input.idempotencyKey,
      body: {
        fulfillmentId: fulfillment.id,
        idempotencyKey: input.idempotencyKey,
        dispatchId: input.dispatchId ?? fulfillment.dispatchId ?? "",
        expectedRevision: input.expectedRevision ?? fulfillment.dispatchRevision ?? 0,
        driverId,
        routeDate,
        routeNo,
        routeSequence: Number(routeSequence ?? 0),
        plannedDepartureAt,
        remark,
        operatorId,
      },
    });
    const json = await readJson(response);

    if (!response.ok) {
      return {
        source: "api_error",
        blocked: true,
        error: toApiError(json, response.status, "司机派单 API 返回错误。"),
      };
    }

    const savedDispatchId=json.dispatch?.dispatchId ?? json.dispatch?.id;
    const requestedId=input.dispatchId ?? fulfillment.dispatchId ?? "";
    if(json.fulfillmentId !== fulfillment.id || json.dispatch?.fulfillmentId !== fulfillment.id || !savedDispatchId || (requestedId && savedDispatchId !== requestedId) || !Number.isSafeInteger(json.dispatch?.revision) || json.dispatch.revision <= 0 || !json.operationLogId) return {source:"api_error",blocked:true,error:{code:"FULFILLMENT_DISPATCH_SAVE_UNCONFIRMED",message:"未收到完整派车保存凭据，请保留原内容重试，或刷新核对。"}};
    return {
      source: "api",
      fulfillmentId: json.fulfillmentId,
      dispatch: json.dispatch,
      task: json.task,
      operationLogId: json.operationLogId,
    };
  } catch (error) {
    if (isOfficeApiServerRequired(options)) {
      return buildServerRequiredWriteError("FULFILLMENT_DISPATCH_API_UNAVAILABLE", error);
    }
    return {
      source: "api_error", blocked: true,
      error: {
        code: "FULFILLMENT_DISPATCH_API_UNAVAILABLE",
        message: error?.message ?? String(error),
      },
    };
  }
}

export async function cancelOfficeFulfillment(input, options = {}) {
  const { authState, fulfillment, operatorId, reason = "office_correction", reasonText = "" } = input;

  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/cancel`, {
      ...options,
      authState,
      method: "POST",
      operatorId,
      body: {
        fulfillmentId: fulfillment.id,
        reason,
        reasonText,
        operatorId,
        canceledAt: new Date().toISOString(),
      },
    });
    const json = await readJson(response);

    if (!response.ok) {
      return {
        source: "api_error",
        blocked: true,
        error: toApiError(json, response.status, "取消出库 API 返回错误。"),
      };
    }

    return {
      source: "api",
      fulfillmentId: json.fulfillmentId,
      orderLineId: json.orderLineId,
      status: json.status,
      releasedReservations: json.releasedReservations ?? [],
      inventoryLedgerIds: json.inventoryLedgerIds ?? [],
      operationLogId: json.operationLogId,
    };
  } catch (error) {
    if (isOfficeApiServerRequired(options)) {
      return buildServerRequiredWriteError("FULFILLMENT_CANCEL_API_UNAVAILABLE", error);
    }
    return {
      source: "local_fallback",
      error: {
        code: "FULFILLMENT_CANCEL_API_UNAVAILABLE",
        message: error?.message ?? String(error),
      },
    };
  }
}

export async function reviewOfficeDeliveryEvidence(input, options = {}) {
  const {
    authState,
    fulfillment,
    operatorId,
    reviewerName = "",
    reviewStatus,
    reason = "",
    remark = "",
  } = input;

  try {
    const response = await requestFulfillmentApi(
      `/fulfillments/${encodeURIComponent(fulfillment.id)}/delivery-evidence-review`,
      {
        ...options,
        authState,
        method: "POST",
        operatorId,
        body: {
          fulfillmentId: fulfillment.id,
          expectedEvidence: input.expectedEvidence ?? deliveryEvidenceSnapshot(fulfillment),
          reviewStatus,
          reason,
          remark,
          operatorId,
          reviewerName,
          reviewedAt: new Date().toISOString(),
        },
      },
    );
    const json = await readJson(response);

    if (!response.ok) {
      return {
        source: "api_error",
        blocked: true,
        error: toApiError(json, response.status, "送达证据复核 API 返回错误。"),
      };
    }

    return {
      source: "api",
      fulfillmentId: json.fulfillmentId,
      reviewStatus: json.reviewStatus,
      reviewedAt: json.reviewedAt,
      reviewedBy: json.reviewedBy,
      reviewedByUserId: json.reviewedByUserId,
      issueReason: json.issueReason,
      todoId: json.todoId,
      todoType: json.todoType,
      operationLogId: json.operationLogId,
    };
  } catch (error) {
    if (isOfficeApiServerRequired(options)) {
      return buildServerRequiredWriteError("DELIVERY_EVIDENCE_REVIEW_API_UNAVAILABLE", error);
    }
    return {
      source: "local_fallback",
      error: {
        code: "DELIVERY_EVIDENCE_REVIEW_API_UNAVAILABLE",
        message: error?.message ?? String(error),
      },
    };
  }
}

function buildFulfillmentListQuery({ page, pageSize, filters = {} }) {
  const params = new URLSearchParams();
  params.set("page", String(Math.max(1, toNumber(page, 1))));
  params.set("pageSize", String(Math.max(1, Math.min(defaultFulfillmentPageSize, toNumber(pageSize, defaultFulfillmentPageSize)))));
  if (cleanText(filters.method) && cleanText(filters.method) !== "全部") {
    params.set("method", getFulfillmentMethodValue(filters.method, cleanText(filters.method)));
  }
  if (cleanText(filters.status) && cleanText(filters.status) !== "全部") params.set("status", cleanText(filters.status));
  if (cleanText(filters.keyword)) params.set("keyword", cleanText(filters.keyword));
  const query = params.toString();
  return query ? `?${query}` : "";
}

function getFulfillmentTemplateId(fulfillment, action = "") {
  if (fulfillment?.method === "快递快运" && ["打印出库单", "重打出库单"].includes(cleanText(action))) return "tpl-p0-pickup-note";
  if (fulfillment?.method === "快递快运") return "tpl-p0-express-ltl-label";
  if (fulfillment?.method === "送货") return "tpl-p0-delivery-note";
  return "tpl-p0-pickup-note";
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function toNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export async function getOfficeFulfillmentOperatorCandidates(input = {}, options = {}) {
  try {
    const response = await requestFulfillmentApi("/fulfillments/operator-candidates", { ...options, authState: input.authState, operatorId: input.operatorId });
    const json = await readJson(response);
    if (!response.ok) return { source: "api_error", blocked: true, error: toApiError(json, response.status, "无法读取出库办理人员。") };
    return { source: "api", warehouseExecutors: Array.isArray(json?.warehouseExecutors) ? json.warehouseExecutors : [], drivers: Array.isArray(json?.drivers) ? json.drivers : [] };
  } catch (error) {
    return buildServerRequiredWriteError("FULFILLMENT_OPERATOR_CANDIDATES_UNAVAILABLE", error);
  }
}

export async function readOfficeDeliveryExceptionContext({ authState, fulfillmentId }, options = {}) {
  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillmentId)}`, { ...options, authState, method: "GET" });
    const value = await readJson(response);
    return response.ok && (value?.fulfillmentId ?? value?.id) === fulfillmentId ? { item: value, blocked: false } : { blocked: true, error: toApiError(value, response.status) };
  } catch (error) { return { blocked: true, error: { message: error.message || "异常资料读取失败，请重试。" } }; }
}

export async function resolveOfficeDriverDeliveryException({ authState, fulfillmentId, ...body }, options = {}) {
  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillmentId)}/delivery-exception-resolution`, { ...options, authState, method: "POST", idempotencyKey: body.idempotencyKey, body: { ...body, fulfillmentId } });
    const value = await readJson(response);
    if(response.ok && (value.fulfillmentId!==fulfillmentId || !value.operationLogId || !["配送中","待送货","送货异常"].includes(value.status)))return {blocked:true,error:{code:"DRIVER_EXCEPTION_RESOLUTION_UNCONFIRMED",message:"未收到完整处理回执，请重试原请求。"}};
    return response.ok ? { ...value, source:"api", blocked: false } : { blocked: true, error: toApiError(value, response.status) };
  } catch (error) { return { blocked: true, error: { message: error.message || "提交失败，请保留原内容重试。" } }; }
}

// 负责人 2026-11-12「作废重打」：送货单 / 自提单打出来以后发现错了（数量、单价、地址提货人，或整张不要），
// 先作废并改对，再按正常流程重打。
export async function correctOfficeFulfillmentNote(input, options = {}) {
  const { authState, fulfillment, operatorId } = input;
  const body = {
    fulfillmentId: fulfillment.id,
    idempotencyKey: input.idempotencyKey,
    expectedRevision: Number(fulfillment.revision ?? 0),
    reason: cleanText(input.reason),
    ...(input.voidWhole === true ? { voidWhole: true } : {}),
    ...(input.clearPickerName === true ? { clearPickerName: true } : {}),
    ...(cleanText(input.correctedQty) ? { correctedQty: Number(input.correctedQty) } : {}),
    ...(cleanText(input.correctedUnitPrice) ? { correctedUnitPrice: cleanText(input.correctedUnitPrice) } : {}),
    ...(input.address != null && cleanText(input.address) ? { address: cleanText(input.address) } : {}),
    ...(cleanText(input.pickerName) ? { pickerName: cleanText(input.pickerName) } : {}),
  };
  try {
    const response = await requestFulfillmentApi(`/fulfillments/${encodeURIComponent(fulfillment.id)}/note-correction`, {
      ...options, authState, method: "POST", operatorId, idempotencyKey: input.idempotencyKey, body,
    });
    const json = await readJson(response);
    if (!response.ok) return { source: "api_error", blocked: true, error: toApiError(json, response.status, "作废重打没有保存。") };
    return { source: "api", ...json };
  } catch (error) {
    return { source: "api_error", blocked: true, error: { code: "NOTE_CORRECTION_API_UNAVAILABLE", message: error?.message ?? String(error) } };
  }
}
