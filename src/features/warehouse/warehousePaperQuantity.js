const positive = value => (typeof value === "number" || typeof value === "string")
  && Number.isSafeInteger(Number(value)) && Number(value) > 0;

// 回录只认本批当前纸单，实包数不代替纸单或数量差异审批。
export function warehousePaperQuantity(fulfillment = {}, line) {
  const paper = fulfillment?.paperOutboundDocument;
  const currentId = fulfillment?.paperOutboundDocumentId;
  const documentId = paper?.paperOutboundDocumentId ?? paper?.id;
  if (paper && (["已作废", "voided"].includes(paper.status)
    || (paper.fulfillmentId && paper.fulfillmentId !== (fulfillment.fulfillmentId ?? fulfillment.id))
    || (currentId && documentId && currentId !== documentId)
    || (fulfillment.paperOutboundDocumentVersion && paper.documentVersion
      && Number(fulfillment.paperOutboundDocumentVersion) !== Number(paper.documentVersion)))) {
    return { qty: null, reason: "纸单已变更，请刷新后核对当前纸单。" };
  }
  const instruction = paper?.instructionQty ?? paper?.instruction_qty;
  if (positive(instruction)) return { qty: Number(instruction), reason: "" };

  const byRolls = [fulfillment?.shipmentProgress?.qtyBasis, fulfillment?.qtyBasis, line?.qtyBasis, line?.qty_basis].includes("incoming_rolls");
  if (byRolls && !paper && !currentId && fulfillment.paperOutboundStatus !== "已交库房") {
    return { qty: null, reason: "请等待办公室按实包数量开具纸单。" };
  }
  const planned = fulfillment?.expectedQty ?? fulfillment?.qty;
  if (!byRolls && instruction == null && positive(planned)) return { qty: Number(planned), reason: "" };
  return { qty: null, reason: "纸单缺少有效出库数量，请联系办公室作废重打。" };
}
