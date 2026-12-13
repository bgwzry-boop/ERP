export async function handleOrderWriteRoutes({
  method,
  url,
  response,
  workspace,
  body,
  permissionContext,
  authContext,
  writeActionPermissions,
  requireActionPermission,
  getPermissionOperatorId,
  orderDraftCommandService,
  orderLineMutationCommandService,
  orderPrintGroupCorrectionService,
  sendCommandResponse,
}) {
  const groupMatch=url.pathname.match(/^\/api\/order-lines\/([^/]+)\/(print-group-correction-preview|print-group-corrections)$/);
  if(method==="POST"&&groupMatch){
    const allowed=permissionContext?.actionPermissions??[];
    if(!allowed.includes("order.quantity.adjust")&&!allowed.includes("order.void")){requireActionPermission(response,permissionContext,"order.quantity.adjust");return true;}
    const command=groupMatch[2]==="print-group-corrections"?"correctPrintGroup":"previewCorrection";
    sendCommandResponse(response,await orderPrintGroupCorrectionService[command]({workspace,orderLineId:decodeURIComponent(groupMatch[1]),body,operatorId:getPermissionOperatorId(permissionContext,authContext,""),actionPermissions:allowed}));return true;
  }
  if (method === "POST" && url.pathname === "/api/order-drafts/recognize") {
    if (!requireActionPermission(response, permissionContext, writeActionPermissions.recognizeOrderDraft)) return true;
    sendCommandResponse(response, await orderDraftCommandService.recognizeOrderDraft({
      workspace,
      body,
      operatorId: getPermissionOperatorId(permissionContext, authContext, "U-OFFICE-A"),
    }));
    return true;
  }

  if (method === "POST" && url.pathname === "/api/order-draft-queues/recognize") {
    if (!requireActionPermission(response, permissionContext, writeActionPermissions.recognizeOrderDraft)) return true;
    sendCommandResponse(response, await orderDraftCommandService.recognizeOrderDraftQueue({
      workspace,
      body,
      operatorId: getPermissionOperatorId(permissionContext, authContext, "U-OFFICE-A"),
    }));
    return true;
  }

  const saveDraftMatch = url.pathname.match(/^\/api\/order-drafts\/([^/]+)$/);
  if (method === "PATCH" && saveDraftMatch) {
    if (!requireActionPermission(response, permissionContext, writeActionPermissions.saveOrderDraft)) return true;
    sendCommandResponse(response, await orderDraftCommandService.saveOrderDraft({
      workspace,
      draftId: decodeURIComponent(saveDraftMatch[1]),
      body,
      operatorId: getPermissionOperatorId(permissionContext, authContext, "U-OFFICE-A"),
    }));
    return true;
  }

  const priceQuoteMatch = url.pathname.match(/^\/api\/order-drafts\/([^/]+)\/price-quote$/);
  if (method === "POST" && priceQuoteMatch) {
    if (!requireActionPermission(response, permissionContext, writeActionPermissions.confirmOrderDraft)) return true;
    sendCommandResponse(response, await orderDraftCommandService.quoteOrderDraftPrice({ workspace, draftId: decodeURIComponent(priceQuoteMatch[1]), body,
      operatorId: getPermissionOperatorId(permissionContext, authContext, ""), actionPermissions: permissionContext?.actionPermissions ?? [] }));
    return true;
  }

  const confirmDraftMatch = url.pathname.match(/^\/api\/order-drafts\/([^/]+)\/confirm$/);
  if (method === "POST" && confirmDraftMatch) {
    if (!requireActionPermission(response, permissionContext, writeActionPermissions.confirmOrderDraft)) return true;
    const result = await orderDraftCommandService.confirmOrderDraft({
      actionPermissions: permissionContext?.actionPermissions ?? [],
      workspace,
      draftId: decodeURIComponent(confirmDraftMatch[1]),
      body,
      operatorId: getPermissionOperatorId(permissionContext, authContext, "U-OFFICE-A"),
    });
    if (result.code === "ORDER_DRAFT_BLOCKED" && result.details) {
      // The business-error adapter spreads details into the response body.
      // Return only this failed confirm's own committed revision and receipt.
      const { draftId, clientRevision, operationLogId } = result.details;
      sendCommandResponse(response, { ...result, details: { details: { draftId, clientRevision, operationLogId } } }, { includeErrorDetails: true });
    } else sendCommandResponse(response, result);
    return true;
  }

  const restoreShortageCancellationMatch = url.pathname.match(/^\/api\/order-drafts\/([^/]+)\/shortage-cancellation-restore$/);
  if (method === "POST" && restoreShortageCancellationMatch) {
    if (!requireActionPermission(response, permissionContext, writeActionPermissions.saveOrderDraft)) return true;
    sendCommandResponse(response, await orderDraftCommandService.restoreShortageCancelledDraftLine({
      workspace,
      draftId: decodeURIComponent(restoreShortageCancellationMatch[1]),
      body,
      operatorId: getPermissionOperatorId(permissionContext, authContext, "U-OFFICE-A"),
    }));
    return true;
  }

  const linkCrossDraftCancellationMatch = url.pathname.match(/^\/api\/order-drafts\/([^/]+)\/cross-draft-shortage-cancellation$/);
  if (method === "POST" && linkCrossDraftCancellationMatch) {
    if (!requireActionPermission(response, permissionContext, writeActionPermissions.saveOrderDraft)) return true;
    sendCommandResponse(response, await orderDraftCommandService.linkCrossDraftShortageCancellation({
      workspace,
      draftId: decodeURIComponent(linkCrossDraftCancellationMatch[1]),
      body,
      operatorId: getPermissionOperatorId(permissionContext, authContext, "U-OFFICE-A"),
    }));
    return true;
  }

  const splitPreviewMatch = url.pathname.match(/^\/api\/order-drafts\/([^/]+)\/split-preview$/);
  if (method === "POST" && splitPreviewMatch) {
    if (!requireActionPermission(response, permissionContext, writeActionPermissions.confirmOrderDraft)) return true;
    sendCommandResponse(response, await orderDraftCommandService.previewOrderDraftSplit({
      workspace,
      draftId: decodeURIComponent(splitPreviewMatch[1]),
      body,
      operatorId: getPermissionOperatorId(permissionContext, authContext, "U-OFFICE-A"),
    }));
    return true;
  }

  const splitConfirmMatch = url.pathname.match(/^\/api\/order-drafts\/([^/]+)\/split-confirm$/);
  if (method === "POST" && splitConfirmMatch) {
    if (!requireActionPermission(response, permissionContext, writeActionPermissions.confirmOrderDraft)) return true;
    sendCommandResponse(response, await orderDraftCommandService.confirmSplitOrderDraft({
      actionPermissions: permissionContext?.actionPermissions ?? [],
      workspace,
      draftId: decodeURIComponent(splitConfirmMatch[1]),
      body,
      operatorId: getPermissionOperatorId(permissionContext, authContext, "U-OFFICE-A"),
    }));
    return true;
  }

  const orderLineVoidMatch = url.pathname.match(/^\/api\/order-lines\/([^/]+)\/void$/);
  if (method === "POST" && orderLineVoidMatch) {
    if (!requireActionPermission(response, permissionContext, writeActionPermissions.voidOrderLine)) return true;
    sendCommandResponse(response, await orderLineMutationCommandService.voidOrderLine({
      workspace,
      orderLineId: decodeURIComponent(orderLineVoidMatch[1]),
      body,
      operatorId: getPermissionOperatorId(permissionContext, authContext, "U-OFFICE-A"),
    }));
    return true;
  }

  const orderLineQuantityAdjustmentMatch = url.pathname.match(/^\/api\/order-lines\/([^/]+)\/quantity-adjustment$/);
  if (!orderLineQuantityAdjustmentMatch || method !== "POST") return false;

  if (!requireActionPermission(response, permissionContext, writeActionPermissions.adjustOrderLineQuantity)) return true;
  sendCommandResponse(response, await orderLineMutationCommandService.adjustOrderLineQuantity({
    workspace,
    orderLineId: decodeURIComponent(orderLineQuantityAdjustmentMatch[1]),
    body,
    operatorId: getPermissionOperatorId(permissionContext, authContext, "U-OFFICE-A"),
  }));
  return true;
}
