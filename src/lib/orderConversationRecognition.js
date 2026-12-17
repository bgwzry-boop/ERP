import { looksLikePrintOrderLine, readMarkedInks } from "../../shared/printOrderLineParser.js";
import { INCOMING_ROLLS_QTY_BASIS } from "../../shared/externalPrintQuantity.js";
import { detectCustomer, enrichDraftRow, findCompactOrderSize, isOrderReferencePrefix, orderQuantityDigitsPattern, parseOrderText, withoutCustomerColors } from "./orderParser.js";
import { createDraftFieldReview } from "../../shared/orderDraftFieldReview.mjs";

const unconfirmedDraftStatuses = new Set(["", "待录入", "识别中", "已识别待确认", "已调整待确认", "待审核", "待补充信息"]);
const customerConfirmationWords = /^(?:要|要的|留|留着|给我留|算上|一起算上|要了|可以)$/;
const wholeOrderCancelWords = /(?:整单|全部|都不要|整个订单|这单).*取消|取消.*(?:整单|全部|整个订单|这单)/;
const shortageCancelWords = /(?:缺货|没货|没有货|无货).*(?:取消|不要)|(?:取消|不要).*(?:缺货|没货|没有货|无货)/;
const holdWords = /有(?:货)?的话.{0,8}(?:给我)?留|(?:先|帮我|给我)留\s*\d|留货/;
const inquiryWords = /有吗|有没有|有货吗|还有吗|能留吗|能不能留|库存(?:有|够)吗/;
const followUpWords = /^(?:再加|再补|补充|加上|另外加|还要|再来)/;
const explicitOrderWords = /(?:我要|要\s*\d|来\s*\d|下单|算上|拿货|发货|送货|自提|快递|快运)/;
const merchantReplyWords = /^(?:有|有货|没有|没货|缺货|库存有|库存没有|可以|不可以|够|不够)[。！!，,\s]*$/;

const builtInColors = [
  ["安哥拉红", "安哥拉红"],
  ["牛仔蓝", "牛仔蓝色"],
  ["米白", "米白色"],
  ["浅蓝", "浅蓝色"],
  ["宝蓝", "宝蓝色"],
  ["焦糖", "焦糖色"],
  ["橘色", "橘色"],
  ["大红", "大红色"],
  ["咖色", "咖色"],
  ["白", "白色"],
  ["黑", "黑色"],
  ["红", "红色"],
  ["黄", "黄色"],
  ["蓝", "蓝色"],
  ["绿", "绿色"],
  ["粉", "粉色"],
  ["米", "米色"],
  ["咖", "咖色"],
];

const confirmedCompoundAliases = new Map([
  ["焦糖米提", { bagColor: "焦糖色", handleColor: "米色" }],
  ["焦糖米提手", { bagColor: "焦糖色", handleColor: "米色" }],
  ["米白咖提", { bagColor: "米白色", handleColor: "咖色" }],
  ["米白咖提手", { bagColor: "米白色", handleColor: "咖色" }],
]);

export function recognizeOrderConversation(input, options = {}) {
  const messages = normalizeSourceMessages(input, options);
  const seenMessages = new Map();
  const sourceMessages = [];
  const orderRows = [];
  const nonOrderIntents = [];
  const temporaryHolds = [];
  const riskHints = [];
  const draftGroups = [];
  let lastOrderGroup = null;
  let lastInventoryInquiry = null;

  for (const message of messages) {
    const duplicateKey = buildDuplicateKey(message);
    const duplicateOf = seenMessages.get(duplicateKey) ?? "";
    if (!duplicateOf) seenMessages.set(duplicateKey, message.id);

    const classification = duplicateOf
      ? { type: "duplicate_candidate", label: "疑似重复消息" }
      : classifyMessage(message, { lastInventoryInquiry });
    const sourceRecord = {
      ...message,
      intentType: classification.type,
      intentLabel: classification.label,
      duplicateOf,
      orderGroupId: "",
      appendDecision: "",
    };

    if (classification.type === "duplicate_candidate") {
      riskHints.push(buildMessageRisk(message, "duplicate_message", "warning", `消息与 ${duplicateOf} 内容重复，未重复计入订单。`));
      nonOrderIntents.push({ ...sourceRecord, status: "待人工确认" });
      sourceMessages.push(sourceRecord);
      continue;
    }

    if (classification.type === "inventory_inquiry") {
      const inquiry = {
        ...sourceRecord,
        status: "询库存-待客户确认",
        reservesInventory: false,
        parsedCandidates: parseMessageRows(message, buildColorLexicon({ ...options, ...message }), options).rows,
      };
      lastInventoryInquiry = inquiry;
      nonOrderIntents.push(inquiry);
      sourceMessages.push(sourceRecord);
      continue;
    }

    if (classification.type === "merchant_reply") {
      nonOrderIntents.push({
        ...sourceRecord,
        status: "商家库存回复",
        relatedMessageId: lastInventoryInquiry?.id ?? "",
        advancesCustomerIntent: false,
      });
      sourceMessages.push(sourceRecord);
      continue;
    }

    if (classification.type === "inventory_confirmation") {
      nonOrderIntents.push({
        ...sourceRecord,
        status: "客户已确认库存意向-待生成订单或留货",
        relatedMessageId: lastInventoryInquiry?.id ?? "",
        reservesInventory: false,
      });
      sourceMessages.push(sourceRecord);
      continue;
    }

    if (classification.type === "temporary_hold") {
      const parsed = parseMessageRows(message, buildColorLexicon({ ...options, ...message }), options);
      const expiry = resolveHoldExpiry(message.sentAt, options.now);
      const hold = {
        ...sourceRecord,
        status: "临时留货-待确认",
        holdType: "temporary_inventory_hold",
        expiresAt: expiry.expiresAt,
        requiresExpiryReview: expiry.requiresReview,
        expiryRule: expiry.rule,
        reservesInventory: "pending_authorized_hold_creation",
        parsedCandidates: parsed.rows,
      };
      temporaryHolds.push(hold);
      nonOrderIntents.push(hold);
      sourceMessages.push(sourceRecord);
      riskHints.push(...parsed.riskHints);
      if (expiry.requiresReview) {
        riskHints.push(buildMessageRisk(message, "temporary_hold_expiry", "medium", "留货消息发送时间已到或超过19:30，创建库存占用前必须人工填写未来到期时间。"));
      }
      continue;
    }

    if (classification.type === "shortage_cancellation") {
      const cancellationScope = wholeOrderCancelWords.test(message.text) ? "whole_order" : "shortage_lines_only";
      const targets = resolveShortageCancellationTargets({
        message,
        scope: cancellationScope,
        orderGroup: lastOrderGroup,
        orderRows,
      });
      for (const row of targets.rows) {
        row.cancellationStatus = "库存不足取消";
        row.cancellationScope = cancellationScope;
        row.cancellationSourceMessageId = message.id;
        row.excludedFromConfirmation = true;
      }
      const cancellation = {
        ...sourceRecord,
        status: targets.requiresReview ? "库存不足取消-待关联明细" : "库存不足取消-已关联草稿明细",
        cancellationScope,
        relatedOrderGroupId: lastOrderGroup?.id ?? "",
        relatedDraftLineIds: targets.rows.map((row) => row.id),
        targetBasis: targets.basis,
        requiresReview: targets.requiresReview,
      };
      nonOrderIntents.push(cancellation);
      if (targets.requiresReview) {
        riskHints.push(buildMessageRisk(message, "shortage_cancellation_target", "blocking", "缺货取消尚未匹配到具体明细，确认订单前必须人工关联。"));
      }
      sourceMessages.push(sourceRecord);
      continue;
    }

    if (classification.type === "ordinary_chat") {
      nonOrderIntents.push({ ...sourceRecord, status: "普通消息-不生成订单" });
      sourceMessages.push(sourceRecord);
      continue;
    }

    const parsed = parseMessageRows(message, buildColorLexicon({ ...options, ...message }), options);
    const shouldAppend = classification.type === "follow_up"
      && lastOrderGroup
      && unconfirmedDraftStatuses.has(String(options.currentDraftStatus ?? "").trim());
    const groupId = shouldAppend ? lastOrderGroup.id : createOrderGroupId(message, draftGroups.length + 1);
    const appendDecision = classification.type !== "follow_up"
      ? "new_original_order"
      : shouldAppend
        ? "append_to_unconfirmed_draft"
        : "new_original_order_after_confirmation";
    let group = draftGroups.find((item) => item.id === groupId);
    if (!group) {
      group = {
        id: groupId,
        customerId: message.customerId,
        conversationId: message.conversationId,
        sourceMessageIds: [],
        rowIds: [],
        appendDecision,
      };
      draftGroups.push(group);
    }
    group.sourceMessageIds.push(message.id);
    sourceRecord.orderGroupId = groupId;
    sourceRecord.appendDecision = appendDecision;
    const rows = parsed.rows.map((row, rowIndex) => ({
      ...row,
      id: buildConversationRowId(groupId, message.sequence, rowIndex + 1),
      originalOrderGroupId: groupId,
      intentType: classification.type,
      sourceMessageId: message.id,
      sourceSender: message.sender,
      sourceSenderRole: message.senderRole,
      sourceSentAt: message.sentAt,
      sourceSequence: message.sequence,
      sourceConversationId: message.conversationId,
      source: message.text,
      appendDecision,
    }));
    group.rowIds.push(...rows.map((row) => row.id));
    orderRows.push(...rows);
    riskHints.push(...parsed.riskHints.map((hint) => ({ ...hint, relatedOrderGroupId: groupId })));
    lastOrderGroup = group;
    sourceMessages.push(sourceRecord);
  }

  return {
    version: "wechat-order-conversation-v1",
    sourceMessages,
    orderRows,
    draftGroups,
    nonOrderIntents,
    temporaryHolds,
    riskHints,
    summary: {
      messageCount: sourceMessages.length,
      orderMessageCount: sourceMessages.filter((item) => ["explicit_order", "follow_up"].includes(item.intentType)).length,
      orderRowCount: orderRows.length,
      originalOrderCount: draftGroups.length,
      inventoryInquiryCount: nonOrderIntents.filter((item) => item.intentType === "inventory_inquiry").length,
      temporaryHoldCount: temporaryHolds.length,
      duplicateCandidateCount: sourceMessages.filter((item) => item.intentType === "duplicate_candidate").length,
      shortageCancellationCount: nonOrderIntents.filter((item) => item.intentType === "shortage_cancellation").length,
      cancelledDraftLineCount: orderRows.filter((item) => item.excludedFromConfirmation).length,
      reviewCount: riskHints.length,
    },
  };
}

function resolveShortageCancellationTargets({ message, scope, orderGroup, orderRows }) {
  if (!orderGroup) return { rows: [], basis: "missing_order_group", requiresReview: true };
  const groupRows = orderRows.filter((row) => row.originalOrderGroupId === orderGroup.id);
  if (scope === "whole_order") {
    return { rows: groupRows, basis: "explicit_whole_order", requiresReview: groupRows.length === 0 };
  }
  const explicitRows = groupRows.filter((row) => cancellationTextMatchesRow(message.text, row));
  if (explicitRows.length) return { rows: explicitRows, basis: "explicit_spec", requiresReview: false };
  const shortageRows = groupRows.filter((row) => String(row.inventory ?? "").startsWith("缺货"));
  if (shortageRows.length) return { rows: shortageRows, basis: "current_inventory_shortage", requiresReview: false };
  return { rows: [], basis: "no_shortage_line_match", requiresReview: true };
}

function cancellationTextMatchesRow(text, row) {
  const source = cleanText(text);
  const cancellationSegments = source
    .split(/[，,；;。！？!?]/)
    .filter((segment) => /缺货|没货|无货|不要|取消|算了/.test(segment));
  const compact = compactText(cancellationSegments.join(" ") || source).replace(/[xX×+]/g, "*");
  const size = cleanText(row.size).replace(/[xX×+]/g, "*").split("*").slice(0, 2).join("*");
  const color = cleanText(row.color).replace(/色$/, "");
  const product = cleanText(row.product);
  const rowTokens = [size, color, product].filter(Boolean);
  const continueIndex = compact.search(/继续|照常|仍要|还要/);
  if (continueIndex >= 0 && rowTokens.some((token) => {
    const tokenIndex = compact.lastIndexOf(token, continueIndex);
    return tokenIndex >= 0 && continueIndex - (tokenIndex + token.length) <= 2;
  })) return false;
  return Boolean(
    (size && compact.includes(size))
    || (color && compact.includes(color))
    || (product && !["空白袋", "覆膜袋"].includes(product) && compact.includes(product)),
  );
}

function normalizeSourceMessages(input, options) {
  const rawMessages = Array.isArray(input)
    ? input
    : splitPastedConversation(String(input ?? ""));
  return rawMessages
    .map((value, index) => normalizeSourceMessage(value, index, options))
    .filter((item) => item.text);
}

function splitPastedConversation(text) {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const lines = normalized.split(/\n+/).map((item) => item.trim()).filter(Boolean);
  return lines.length > 1 ? lines.map(parsePastedLine) : [{ text: normalized }];
}

function parsePastedLine(line) {
  const timed = line.match(/^\[?((?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}\s+)?\d{1,2}:\d{2})\]?\s+([^:：]{1,30})[:：]\s*(.+)$/);
  if (timed) return { sentAt: timed[1], sender: timed[2], text: timed[3] };
  const senderOnly = line.match(/^([^:：]{1,20})[:：]\s*(.+)$/);
  if (senderOnly && !isOrderReferencePrefix(senderOnly[1])) return { sender: senderOnly[1], text: senderOnly[2] };
  return { text: line };
}

function normalizeSourceMessage(value, index, options) {
  const source = typeof value === "string" ? { text: value } : value ?? {};
  return {
    // 2026-11-07：显式传进来的消息编号同样要落到草稿作用域里。
    // 否则批量/手工跨草稿复用同一个消息 id 时，明细主键还是会撞。
    id: `${cleanText(options.messageIdScope)}${cleanText(source.id ?? source.messageId)
      || `MSG-${String(index + 1).padStart(3, "0")}`}`,
    conversationId: cleanText(source.conversationId ?? source.groupId ?? options.conversationId) || "manual-entry",
    customerId: cleanText(source.customerId ?? options.customerId),
    sender: cleanText(source.sender ?? source.senderName),
    senderId: cleanText(source.senderId),
    senderRole: normalizeSenderRole(source.senderRole ?? source.role),
    sentAt: cleanText(source.sentAt ?? source.timestamp),
    sequence: Number.isInteger(Number(source.sequence)) ? Number(source.sequence) : index + 1,
    text: cleanText(source.text ?? source.content),
  };
}

function classifyMessage(message, context) {
  const compact = compactText(message.text);
  if (message.senderRole === "merchant" || message.senderRole === "office" || isMerchantSender(message.sender)) {
    if (merchantReplyWords.test(compact)) return { type: "merchant_reply", label: "商家回复" };
  }
  // 车间单写法（【印刷内容】尺寸 数量 … 客户简称）每行就是一张下单。
  if (looksLikePrintOrderLine(message.text)) return { type: "explicit_order", label: "明确下单" };
  if (holdWords.test(compact)) return { type: "temporary_hold", label: "临时留货请求" };
  if (inquiryWords.test(compact)) return { type: "inventory_inquiry", label: "库存询问" };
  if (shortageCancelWords.test(compact) || wholeOrderCancelWords.test(compact)) {
    return { type: "shortage_cancellation", label: "库存不足取消" };
  }
  if (context.lastInventoryInquiry && customerConfirmationWords.test(compact)) {
    return { type: "inventory_confirmation", label: "客户确认库存意向" };
  }
  if (followUpWords.test(compact)) return { type: "follow_up", label: "后续追加" };
  if (looksLikeExplicitOrder(compact, message.text)) return { type: "explicit_order", label: "明确下单" };
  return { type: "ordinary_chat", label: "普通消息" };
}

function isMerchantSender(value) {
  return /办公室|客服|商家|店铺|我方/.test(cleanText(value));
}

function looksLikeExplicitOrder(text, source) {
  if (findCompactOrderSize(source) && /来料[1-9]\d{0,3}卷/u.test(text) && /印/u.test(text)
    && !/取消|不要了|查库存|留一下|[？?]/u.test(text)) return true;
  const hasQuantity = /\d{1,6}\s*(?:个|只|条|包)?/.test(text);
  const hasSpec = /\d{2}\s*[*xX×+]\s*\d{2}|袋|提(?:手)?|覆膜/.test(text);
  if (hasQuantity && (hasSpec || explicitOrderWords.test(text))) return true;
  const size = findCompactOrderSize(source);
  return Boolean(size && !/取消|不要了|查库存|留一下|库存.*(?:多少|吗|么|[？?])/u.test(source)
    && parseOrderText(source.replace(size[0], " ")).some(row => row.qty > 0));
}

function parseMessageRows(message, colorLexicon, options) {
  const dimension = normalizeLikelyDimensionTypo(message.text);
  const customer = detectCustomer(dimension.normalizedText, options.customers ?? []);
  const { bagText: colorText } = readMarkedInks(withoutCustomerColors(dimension.normalizedText, customer, options.customers));
  const compoundAlias = resolveCompoundAlias(colorText, colorLexicon, message);
  const bagColors = extractBagColorEntries(colorText, colorLexicon);
  const parser = options.parseOrderText ?? parseOrderText;
  let rows = [];
  // 负责人 2026-11-08：车间单写法（【印刷内容】… 客户简称）整行交给专门的识别，袋色/字色/提手色在那里分开。
  const printOrderLine = looksLikePrintOrderLine(message.text);
  if (printOrderLine) {
    rows = parser(message.text, {
      customers: options.customers ?? [],
      inventories: options.inventories ?? [],
      ...(options.now ? { now: options.now } : {}),
    });
  } else if (bagColors.length > 1) {
    const commonText = stripColorQuantities(dimension.normalizedText, bagColors);
    rows = bagColors.flatMap((item) => {
      const parserText = `${commonText} ${item.qty ?? 0}个`;
      const parsed = parser(parserText, {
        customers: options.customers ?? [],
        inventories: options.inventories ?? [],
      });
      return (parsed.slice(0, 1).length ? parsed.slice(0, 1) : [{}]).map((row) => ({
        ...row,
        color: item.color,
        qty: item.qty ?? 0,
      }));
    });
  } else {
    rows = parser(dimension.normalizedText, {
      customers: options.customers ?? [],
      inventories: options.inventories ?? [],
    });
  }
  const reviewReasons = [];
  if (dimension.corrected) reviewReasons.push(`疑似尺寸输入错误：${dimension.originalSize}，候选 ${dimension.suggestedSize}`);
  if (compoundAlias?.needsReview) reviewReasons.push("颜色/提手短写需确认");
  if (!printOrderLine && !compoundAlias && hasUnresolvedColorHandleShorthand(dimension.normalizedText)) {
    reviewReasons.push("未匹配的颜色/提手短写需确认");
  }
  // 仅对一行明确的外加工来料预填卷数，多行不能擅自平分或重复计入。
  const rollMatch = rows.length === 1 && !printOrderLine && rows[0].orderType === "external_print"
    && rows[0].print === "是" && rows[0].qty === 0 && !/\d\s*(?:个|只|条)|(?:不|无|取消)\s*来料/u.test(colorText)
    && colorText.match(/卷/gu)?.length === 1 && colorText.match(/来料\s*([1-9]\d{0,3})\s*卷/u);
  const normalizedRows = rows.map((row) => {
    const customer = (options.customers ?? []).find((item) => item.id === message.customerId);
    const color = !printOrderLine && rows.length === 1 && bagColors.length === 1 && !compoundAlias ? bagColors[0].color : row.color;
    const fieldReviews = [];
    if (dimension.corrected) {
      fieldReviews.push(createDraftFieldReview({
        id: `${message.id}:size`,
        field: "size",
        originalValue: dimension.originalSize,
        suggestedValue: dimension.suggestedSize,
        reason: reviewReasons.find((reason) => reason.startsWith("疑似尺寸")),
        sourceMessageId: message.id,
      }));
    }
    if (compoundAlias?.needsReview || (!printOrderLine && !compoundAlias && hasUnresolvedColorHandleShorthand(dimension.normalizedText))) {
      fieldReviews.push(createDraftFieldReview({
        id: `${message.id}:color-handle`,
        field: "colorHandle",
        originalValue: message.text,
        suggestedValue: compoundAlias ? `${compoundAlias.bagColor} / ${compoundAlias.handleColor}` : "",
        reason: compoundAlias?.needsReview ? "颜色/提手短写需确认" : "未匹配的颜色/提手短写需确认",
        sourceMessageId: message.id,
      }));
    }
    const next = {
      ...row,
      ...(rollMatch ? { qtyBasis: INCOMING_ROLLS_QTY_BASIS, incomingRollCount: Number(rollMatch[1]) } : {}),
      color,
      customer: customer?.name ?? row.customer,
      customerId: message.customerId || row.customerId,
      source: message.text,
      reviewReasons: [...new Set([...(row.reviewReasons ?? []), ...reviewReasons,
        ...(bagColors.length && !(Number(row.qty) > 0) && !rollMatch ? [`${color}数量待确认`] : []),
      ])],
      fieldReviews,
      dimensionEvidence: dimension.corrected
        ? { original: dimension.originalSize, suggested: dimension.suggestedSize, requiresConfirmation: true, reviewStatus: "pending" }
        : undefined,
      aliasEvidence: compoundAlias?.evidence,
    };
    if (compoundAlias && bagColors.length <= 1) {
      next.color = compoundAlias.bagColor;
      next.handleColor = compoundAlias.handleColor;
      next.handle = next.handle || "普通提";
    }
    const laminatedBag = /覆膜袋/.test(message.text);
    if (laminatedBag) {
      next.product = "覆膜袋";
      next.style = "覆膜袋";
      next.print = "否";
      next.printColor = "非印刷";
      next.printSide = "非印刷";
      next.artworkStatus = "非印刷";
    }
    const enriched = bagColors.length > 1 || color !== row.color || compoundAlias || dimension.corrected || laminatedBag
      ? enrichDraftRow(next, options.inventories ?? [])
      : next;
    if (dimension.corrected) {
      enriched.fieldReviews = enriched.fieldReviews.map((review) => review.field === "size"
        ? { ...review, suggestedValue: enriched.size }
        : review);
    }
    if (next.reviewReasons.length) enriched.confidence = "low";
    return enriched;
  });
  return {
    rows: normalizedRows,
    riskHints: normalizedRows.flatMap((row, index) => row.reviewReasons.map((reason) => ({
      riskType: reason.startsWith("疑似尺寸") ? "dimension_confirmation" : reason.endsWith("数量待确认") ? "quantity_confirmation" : "alias_confirmation",
      level: "review",
      message: reason,
      relatedMessageId: message.id,
      relatedRowIndex: index,
    }))),
  };
}

function normalizeLikelyDimensionTypo(text) {
  const match = text.match(/(\d{2})\s*\+\s*(\d{2})(?!\s*\+)/);
  if (!match) return { normalizedText: text, corrected: false };
  const originalSize = `${match[1]}+${match[2]}`;
  const suggestedSize = `${match[1]}*${match[2]}`;
  return {
    normalizedText: text.replace(match[0], suggestedSize),
    corrected: true,
    originalSize,
    suggestedSize,
  };
}

function buildColorLexicon(options) {
  const standardColors = new Map((options.standardColors ?? []).map((item) => [cleanText(item.id), cleanText(item.name)]));
  const sourceIds = new Set([cleanText(options.customerId), cleanText(options.conversationId)].filter(Boolean));
  const entries = new Map(builtInColors.map(([alias, color]) => [alias, { color, confirmed: false }]));
  for (const alias of options.colorAliases ?? []) {
    if (alias.enabled === false) continue;
    const sourceType = cleanText(alias.sourceType ?? alias.source_type) || "global";
    const sourceId = cleanText(alias.sourceId ?? alias.source_id);
    if (sourceType !== "global" && sourceId && !sourceIds.has(sourceId)) continue;
    const aliasText = cleanText(alias.alias);
    const standardColor = standardColors.get(cleanText(alias.standardColorId ?? alias.standard_color_id))
      || cleanText(alias.standardColor ?? alias.color);
    if (aliasText && standardColor) entries.set(aliasText, { color: normalizeColor(standardColor), confirmed: true });
  }
  return [...entries.entries()]
    .map(([alias, value]) => ({ alias, color: normalizeColor(value.color), confirmed: value.confirmed }))
    .sort((left, right) => right.alias.length - left.alias.length);
}

function resolveCompoundAlias(text, colorLexicon, message) {
  const compact = compactText(text);
  for (const [alias, value] of confirmedCompoundAliases) {
    if (!compact.includes(alias)) continue;
    return {
      ...value,
      needsReview: false,
      evidence: { alias, sourceScope: message.conversationId, status: "confirmed_business_alias" },
    };
  }
  const repeated = compact.match(/([\u3400-\u9fff]{2,8})\1提手/);
  if (repeated) {
    return {
      bagColor: normalizeColor(repeated[1]),
      handleColor: normalizeColor(repeated[1]),
      needsReview: false,
      evidence: { alias: repeated[0], sourceScope: message.conversationId, status: "confirmed_same_color_pattern" },
    };
  }
  const beforeHandle = compact.match(/([\u3400-\u9fff]{2,16})提(?:手)?/);
  if (!beforeHandle) return null;
  for (const bag of colorLexicon) {
    if (!beforeHandle[1].startsWith(bag.alias)) continue;
    const remainder = beforeHandle[1].slice(bag.alias.length);
    const handle = colorLexicon.find((item) => item.alias === remainder);
    if (!handle) continue;
    const confirmed = bag.confirmed && handle.confirmed;
    return {
      bagColor: bag.color,
      handleColor: handle.color,
      needsReview: !confirmed,
      evidence: {
        alias: beforeHandle[0],
        sourceScope: message.conversationId,
        status: confirmed ? "confirmed_source_alias" : "parsed_unconfirmed_alias",
      },
    };
  }
  return null;
}

function extractBagColorEntries(text, colorLexicon) {
  const aliases = colorLexicon.map((item) => escapeRegExp(item.alias)).join("|");
  if (!aliases) return [];
  const colors = new Map(colorLexicon.map((item) => [item.alias, item.color]));
  const matches = [];
  const pattern = new RegExp(`(${aliases})色?(\\s*(${orderQuantityDigitsPattern})(?:\\s*个)?)?`, "g");
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    const colorEnd = end - (match[2]?.length ?? 0);
    const before = text.slice(0, start);
    const afterColor = text.slice(colorEnd);
    const describesOtherColor = /(?:印(?:刷)?(?:颜色|色)?|提手(?:颜色|色)?|把手(?:颜色|色)?)\s*[:：]?\s*$/u.test(before)
      && !/(?:不|免|无需|不用)印(?:刷)?\s*$/u.test(before);
    // “黑色印” names the ink. In “白色印黑色”, the first colour names the bag.
    const inkColorSuffix = /^\s*印(?:刷)?(?=\s*(?:$|[，,、；;。.!！]|单面|双面|送货|发货|自提|快递|快运))/u.test(afterColor);
    if (describesOtherColor || inkColorSuffix || /^\s*(?:提手|把手|提(?=\s|\d|个|$))/u.test(afterColor) || /(?:不要|别要|去掉|取消)\s*$/u.test(before)) continue;
    const hasQuantity = match[3] !== undefined && !/^\s*[*xX×+]/u.test(text.slice(end));
    const clearMention = /^(?:$|[\s，,、；;。]|送货|发货|自提|快运|快递|取货|袋|印)/u.test(afterColor)
      && (text.slice(start, colorEnd).endsWith("色") || !before || /(?:[\s，,、；;。:：]|\d\s*个)$/u.test(before));
    if (!hasQuantity && !clearMention) continue;
    matches.push({ color: colors.get(match[1]) ?? normalizeColor(match[1]), qty: hasQuantity ? Number(match[3]) : undefined, start, end });
  }
  const quantifiedColors = new Set(matches.filter(item => item.qty !== undefined).map(item => item.color));
  const retainedMissingColors = new Set();
  return matches.filter(item => {
    if (item.qty !== undefined) return true;
    if (quantifiedColors.has(item.color) || retainedMissingColors.has(item.color)) return false;
    retainedMissingColors.add(item.color);
    return true;
  });
}

function stripColorQuantities(text, bagColors) {
  return bagColors.reduceRight((source, item) => (
    item.qty === undefined ? source : `${source.slice(0, item.start)} ${source.slice(item.end)}`
  ), text);
}

function hasUnresolvedColorHandleShorthand(text) {
  const matches = [...compactText(text).matchAll(/([\u3400-\u9fff]{2,12})提(?:手)?(?=\d|个|$)/g)];
  return matches.some((match) => !/(?:自|普通|加长|长|短|手|来|取)$/.test(match[1]));
}

function resolveHoldExpiry(sentAt, now = () => new Date()) {
  const sourceText = String(sentAt ?? "").trim();
  const sourceMatch = sourceText.match(/(20\d{2})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  const fallback = new Date(now());
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(fallback);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const year = sourceMatch?.[1] ?? values.year;
  const month = (sourceMatch?.[2] ?? values.month).padStart(2, "0");
  const day = (sourceMatch?.[3] ?? values.day).padStart(2, "0");
  const hour = Number(sourceMatch?.[4] ?? values.hour);
  const minute = Number(sourceMatch?.[5] ?? values.minute);
  const requiresReview = hour > 19 || (hour === 19 && minute >= 30);
  return {
    expiresAt: `${year}-${month}-${day}T19:30:00+08:00`,
    requiresReview,
    rule: requiresReview ? "manual_future_expiry_required_after_1930" : "same_day_1930",
  };
}

function buildMessageRisk(message, riskType, level, detail) {
  return { riskType, level, message: detail, relatedMessageId: message.id };
}

function createOrderGroupId(message, index) {
  const seed = cleanText(message.id).replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "");
  return `ODG-${seed || String(index).padStart(3, "0")}`;
}

function buildConversationRowId(groupId, sequence, rowIndex) {
  return `${groupId}-${String(sequence).padStart(3, "0")}-${String(rowIndex).padStart(2, "0")}`;
}

function buildDuplicateKey(message) {
  return [message.conversationId, message.customerId, message.senderId || message.sender, compactText(message.text)].join("|");
}

function normalizeSenderRole(value) {
  const role = cleanText(value).toLowerCase();
  if (["merchant", "office", "staff", "seller", "商家", "办公室", "客服"].includes(role)) {
    return role === "merchant" || role === "商家" ? "merchant" : "office";
  }
  return "customer";
}

function normalizeColor(value) {
  const color = cleanText(value);
  return color && !color.endsWith("色") && !color.endsWith("红") && !color.endsWith("蓝") ? `${color}色` : color;
}

function compactText(value) {
  return cleanText(value).replace(/[\s，,。.!！?？；;：:]/g, "");
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
