import { mergeRawMaterialCurrentInbound } from "../../../../shared/rawMaterialCurrentInbound.js";
import { readCompleteCollection, createReadGenerationGuard } from "./read-complete-collection.js";
import { UNLOADED_READ, beginRead, finishRead, invalidateRead, workspaceReadDependencies } from "./formal-workspace-read-state.js";
import { getVisiblePcNavGroups, hasEffectivePermission } from "./navigation.js";
import { useReceivingData } from "./useReceivingData.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirmInApp } from "../../../../src/shared/ui/confirmDialog.js";
import { useRuntimeAuthInitialization } from "../../../../src/app/useRuntimeAuthInitialization.js";
import { getAuthWorkspaceIdentity, useSignedPreviewSessionRenewal } from "../../../../src/app/useSignedPreviewSessionRenewal.js";
import { listOfficeTodos } from "../../../../src/services/officeTodoApiClient.js";
import { listOfficeDraftQueue, recognizeOfficeDraft, saveOfficeDraft, confirmOfficeDraftViaApi, previewOfficeDraftSplit, confirmOfficeDraftSplit } from "../../../../src/services/officeOrderApiClient.js";
import { listOfficeOrderLines } from "../../../../src/services/officeOrderPoolApiClient.js";
import { listOfficeInventoryItems } from "../../../../src/services/officeInventoryApiClient.js";
import { listOfficeFulfillments } from "../../../../src/services/officeFulfillmentApiClient.js";
import { listOfficeStatementCustomers } from "../../../../src/services/officeStatementApiClient.js";
import {
  confirmOfficeRawMaterialSupplierPayment,
  confirmOfficeRawMaterialSupplierStatement,
  confirmOfficeRawMaterialSupplierStatementReview,
  setOfficeRawMaterialSupplierStatementPeriod,
  createOfficeRawMaterialSupplierStatementReviewDraft,
  generateOfficeRawMaterialSupplierPayableDraft,
  listOfficeRawMaterialInbounds,
  listOfficeRawMaterialSupplierStatementReviews,
  recognizeOfficeRawMaterialDeliveryNote,
  updateOfficeRawMaterialInboundAction,
} from "../../../../src/services/officeRawMaterialApiClient.js";
import {
  listOfficeProductionTasks,
  listOfficePackingTasks,
} from "../../../../src/services/officeProductionPackingApiClient.js";
import { listOfficePrintJobs } from "../../../../src/services/officePrintJobApiClient.js";
import { listOfficePrintDevices } from "../../../../src/services/officePrinterDeviceApiClient.js";
import {
  confirmOfficeMasterDataEmployeeIdentity,
  enableOfficeMasterDataEmployeeAccount,
  issueOfficeMasterDataEmployeeAccountPassword,
  listOfficeMasterDataEmployeeAccountReviews,
  listOfficeMasterDataMachines,
  listOfficeCustomerRecords,
  listOfficeFinishedGoodsSpecs,
  updateOfficeMasterDataEmployeeProfile,
} from "../../../../src/services/officeMasterDataImportApiClient.js";
import { prepareRawMaterialDeliveryNoteFile } from "../../../../src/services/rawMaterialDeliveryNoteImageClient.js";
import { assertRawMaterialDeliveryNotePageCapacity } from "../../../../src/features/raw-materials/rawMaterialInboundPageActions.js";
import { precheckRawMaterialSupplierStatementWorkbook } from "../../../../src/domain/rawMaterialSupplierStatementImport.js";

const operatorId = "U-MANAGER-A";
const readOptions = Object.freeze({ serverRequired: true });
const authOptions = Object.freeze({
  defaultUserId: operatorId,
  serverRequired: false,
  stagingAuthBypass: true,
});

const emptyData = Object.freeze({
  todos: [],
  customers: [],
  finishedGoodsSpecs: [],
  orderDrafts: [],
  orderLines: [],
  orderHistory: [],
  inventoryItems: [],
  fulfillments: [],
  statements: [],
  rawMaterialInbounds: [],
  supplierStatementReviews: [],
  productionTasks: [],
  packingTasks: [],
  printJobs: [],
  printDevices: [],
  employeeAccountReviews: [],
  machines: [],
});

const readDefinitions = Object.freeze({
  todos: (authState, params = {}) => listOfficeTodos({ authState, operatorId, status: "all", pageSize: 50, ...params, ...(params.filters || {}), localTodos: [] }, readOptions),
  finishedGoodsSpecs: (authState, params) => listOfficeFinishedGoodsSpecs({ authState, operatorId, ...params }, readOptions),
  customers: (authState, params) => listOfficeCustomerRecords({ authState, operatorId, ...params }, readOptions),
  orderDrafts: (authState, params = {}) => listOfficeDraftQueue({ authState, operatorId, pageSize: 50, ...params, inventories: [] }, readOptions),
  orderHistory: (authState, params = {}) => listOfficeOrderLines({ authState, operatorId, pageSize: 50, ...params, includeHistory: true, localOrderLines: [] }, readOptions),
  orderLines: (authState, params = {}) => listOfficeOrderLines({ authState, operatorId, pageSize: 50, includeHistory: false, ...params, localOrderLines: [] }, readOptions),
  inventoryItems: (authState, params = {}) => listOfficeInventoryItems({ authState, operatorId, pageSize: 50, ...params, localInventoryRecords: [] }, readOptions),
  fulfillments: (authState, params = {}) => listOfficeFulfillments({ authState, operatorId, pageSize: 50, ...params, localFulfillments: [] }, readOptions),
  statements: (authState, params = {}) => listOfficeStatementCustomers({ authState, operatorId, pageSize: 50, ...params, localStatements: [] }, readOptions),
  rawMaterialInbounds: (authState, params = {}) => listOfficeRawMaterialInbounds({ authState, operatorId, pageSize: 50, ...params, localInbounds: [] }, readOptions),
  supplierStatementReviews: (authState, params = {}) => listOfficeRawMaterialSupplierStatementReviews({ authState, operatorId, pageSize: 50, ...params }, readOptions),
  productionTasks: (authState, params = {}) => listOfficeProductionTasks({ authState, operatorId, query: { pageSize: 50, ...params, ...(params.filters || {}) } }, readOptions),
  packingTasks: (authState, params = {}) => listOfficePackingTasks({ authState, operatorId, query: { pageSize: 50, ...params, ...(params.filters || {}) } }, readOptions),
  printJobs: (authState, params = {}) => listOfficePrintJobs({ authState, operatorId, query: { pageSize: 50, ...params, ...(params.filters || {}) }, localPrintJobs: [] }, readOptions),
  printDevices: (authState, params = {}) => listOfficePrintDevices({ authState, operatorId, query: { pageSize: 50, ...params, ...(params.filters || {}) }, localPrintDevices: [] }, readOptions),
  employeeAccountReviews: (authState, params = {}) => listOfficeMasterDataEmployeeAccountReviews({ authState, operatorId, pageSize: 50, ...params, localReviews: [] }, readOptions),
  machines: (authState, params = {}) => listOfficeMasterDataMachines({ authState, operatorId, pageSize: 50, ...params }, readOptions),
});


function readsForView(navId, permissions) {
  const keys = workspaceReadDependencies[navId] || [];
  return keys.filter(key => {
    if (navId === "today") {
      const needed = { orderLines: "order.read", fulfillments: "fulfillment.read", rawMaterialInbounds: "raw_material.inbound.read" };
      return hasEffectivePermission(permissions, needed[key]);
    }
    if (key === "statements" && ["customer-records", "outbound-delivery"].includes(navId)) return hasEffectivePermission(permissions, "statement.preview");
    if (key === "productionTasks" && ["raw-material-cost", "roll-inventory"].includes(navId)) return hasEffectivePermission(permissions, "production.read");
    if (key === "rawMaterialInbounds" && navId === "supplier-month-end") return hasEffectivePermission(permissions, "raw_material.inbound.read");
    return true;
  });
}

function resultError(result, label) {
  if (result?.source === "api") return "";
  return result?.error?.message || `${label}未从正式接口读取。`;
}

function replaceEmployeeReview(items, review) {
  if (!review?.employeeId) return items;
  return items.map((item) => item.employeeId === review.employeeId ? review : item);
}

export function useFormalDesktopWorkspace() {
  const [authState, setAuthState] = useState(null);
  useRuntimeAuthInitialization({ authOptions, authState, serverRequired: false, setAuthState });
  const previewSession = useSignedPreviewSessionRenewal({ authState, authOptions, setAuthState });
  const [inventoryWriteBlocked, setInventoryWriteBlocked] = useState(false);
  const [payrollMonth, setPayrollMonth] = useState("");
  const [entryDraftId, focusOrderDraft] = useState("");
  const [entryCreationId, setEntryCreationId] = useState(0);
  const [entryWriteGuard, setEntryWriteGuard] = useState({ pending: false, ownerKey: "", session: "" });
  const [orderEntryEditorBlocked, setOrderEntryEditorBlocked] = useState(false);
  const [orderEntryDirty, setOrderEntryDirty] = useState(false);
  // 2026-11-07：未保存内容离开订单录入要先确认；确认离开后不要自动灌回默认草稿。
  const [orderEntrySuppressDefaultDraft, setOrderEntrySuppressDefaultDraft] = useState(false);
  const entryEditor = useRef(null);
  // 2026-11-07：新建订单/菜单导航/hash/搜索共用同一个"提示占用"锁，
  // 同步加锁，后来者直接拒绝并回退地址，绝不复用前一个 true。
  const promptOwner = useRef(null);
  const requestSharedConfirm = useCallback(async (owner, request) => {
    if (promptOwner.current) return { granted: false, busy: true };
    promptOwner.current = owner;
    try {
      return { granted: Boolean(await confirmInApp(request)), busy: false };
    } finally {
      promptOwner.current = null;
    }
  }, []);
  const orderEntryWritePending = entryWriteGuard.pending && entryWriteGuard.session === getAuthWorkspaceIdentity(authState);
  const registerOrderEntryEditor = useCallback((editor) => {
    entryEditor.current = editor;
    setOrderEntryEditorBlocked(editor.blocked);
    setOrderEntryDirty(Boolean(editor.dirty));
    return () => {
      if (entryEditor.current !== editor) return;
      entryEditor.current = null;
      setOrderEntryEditorBlocked(false);
      setOrderEntryDirty(false);
    };
  }, []);
  const startNewOrderDraft = useCallback(async () => {
    const editor = entryEditor.current;
    if (orderEntryWritePending || editor?.blocked) return false;
    if (promptOwner.current) return false;
    if (editor?.dirty) {
      const decision = await requestSharedConfirm("new-order", {
        title: "放弃当前修改？",
        message: "当前订单还有未保存的内容。放弃这些修改并新建订单？",
        cancelLabel: "继续编辑",
        confirmLabel: "放弃并新建",
        tone: "danger",
      });
      if (!decision.granted || decision.busy || entryEditor.current !== editor) return false;
    }
    focusOrderDraft("");
    setOrderEntrySuppressDefaultDraft(false);
    setEntryCreationId(current => current + 1);
    return true;
  }, [orderEntryWritePending]);
  const setOrderEntryWritePending = useCallback((pending, ownerKey) => {
    if (!ownerKey) return;
    setEntryWriteGuard(current => pending
      ? { pending: true, ownerKey, session: getAuthWorkspaceIdentity(authStateRef.current) }
      : current.ownerKey === ownerKey ? { pending: false, ownerKey: "", session: "" } : current);
  }, []);
  const authStateRef = useRef(null);
  authStateRef.current = authState;
  const [data, setData] = useState(emptyData);
  const [activeView, setActiveViewState] = useState("");
  const activeViewRef = useRef("");
  const [collections, setCollections] = useState({});
  const collectionsRef = useRef({});
  const pendingReads = useRef(new Map());
  const setActiveView = useCallback(navId => {
    activeViewRef.current = navId;
    setActiveViewState(navId);
  }, []);
  const updateCollectionState = useCallback((key, next) => {
    collectionsRef.current = { ...collectionsRef.current, [key]: next };
    setCollections(collectionsRef.current);
  }, []);
  const receiptReader = useReceivingData({ authState, active: activeView === "material-receiving", operatorId });
  const { acceptInbound, lookupInbound, getDetailState } = receiptReader;
  const { refreshReceipts } = receiptReader.actions;

  const live = useRef(false);
  const readGuard = useRef(createReadGenerationGuard());
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const readCollection = useCallback((key, session = authStateRef.current, { reusePending = false } = {}) => {
    if (!readDefinitions[key] || !session?.authenticated || !session?.session?.accessToken) {
      return Promise.resolve({ source: "api_error", blocked: true, error: { message: "正式接口身份验证未通过。" } });
    }
    const token = session.session.accessToken;
    const pendingKey = `${token}:${key}`;
    if (reusePending && pendingReads.current.has(pendingKey)) return pendingReads.current.get(pendingKey);
    const generation = readGuard.current.begin(key);
    updateCollectionState(key, beginRead(collectionsRef.current[key]));
    const promise = (async () => {
      const isCurrent = () => live.current && readGuard.current.current(key, generation)
        && token === authStateRef.current?.session?.accessToken;
      const result = await readCompleteCollection(params => readDefinitions[key](session, params), { isCurrent });
      if (!isCurrent()) return { source: "superseded" };
      // A failed refresh does not erase the last complete, successful snapshot.
      if (result.source === "api" && !result.blocked) setData(current => ({ ...current, [key]: result.items }));
      updateCollectionState(key, finishRead(collectionsRef.current[key], result));
      return result;
    })();
    pendingReads.current.set(pendingKey, promise);
    void promise.finally(() => { if (pendingReads.current.get(pendingKey) === promise) pendingReads.current.delete(pendingKey); });
    return promise;
  }, [updateCollectionState]);

  const refreshAll = useCallback(async (requestedAuthState) => {
    const nextAuthState = requestedAuthState?.authenticated ? requestedAuthState : authStateRef.current;
    if (!nextAuthState?.authenticated || !nextAuthState?.session?.accessToken) {
      return { source: "api_error", blocked: true };
    }
    const keys = readsForView(activeViewRef.current, nextAuthState.permissions);
    const entries = await Promise.all(keys.map(async key => [key, await readCollection(key, nextAuthState)]));
    if (activeViewRef.current === "material-receiving") entries.push(["receiving", await refreshReceipts()]);
    const errors = Object.fromEntries(entries.filter(([, value]) => value.source !== "superseded" && resultError(value, "列表")).map(([key, value]) => [key, resultError(value, key)]));
    return { source: Object.keys(errors).length ? "api_partial" : "api", errors };
  }, [readCollection, refreshReceipts]);

  const searchKeys = useMemo(() => {
    const pages = getVisiblePcNavGroups(authState?.permissions || {}).flatMap(group => group.items.map(item => item.id));
    return [pages.includes("customer-records") && "customers", pages.includes("order-pool") && "orderLines"].filter(Boolean);
  }, [authState?.permissions]);
  const ensureSearchData = useCallback(() => Promise.all(searchKeys.map(key => {
    const state = collectionsRef.current[key];
    return state?.hasLoaded && !state.stale ? { source: "api" } : readCollection(key, authStateRef.current, { reusePending: true });
  })), [readCollection, searchKeys]);
  useEffect(() => {
    if (!authState?.authenticated) return;
    // Each page owns its dependency reads; no background full-ERP timer.
    for (const key of readsForView(activeView, authState.permissions)) void readCollection(key, authStateRef.current, { reusePending: true });
  }, [activeView, authState?.session?.accessToken, authState?.authenticated, readCollection]);

  const acceptRawMaterialInbound = useCallback(inbound => {
    acceptInbound(inbound);
    readGuard.current.begin("rawMaterialInbounds");
    pendingReads.current.delete(`${authStateRef.current?.session?.accessToken}:rawMaterialInbounds`);
    if (collectionsRef.current.rawMaterialInbounds?.hasLoaded) {
      setData(current => ({ ...current, rawMaterialInbounds: mergeRawMaterialCurrentInbound(current.rawMaterialInbounds, inbound) }));
      updateCollectionState("rawMaterialInbounds", invalidateRead(collectionsRef.current.rawMaterialInbounds));
      if ((workspaceReadDependencies[activeViewRef.current] || []).includes("rawMaterialInbounds")) void readCollection("rawMaterialInbounds");
    }
  }, [acceptInbound, readCollection, updateCollectionState]);

  const updateRawMaterialInbound = useCallback(async (action, inboundId, options = {}) => {
    const target = [lookupInbound(inboundId), data.rawMaterialInbounds.find((item) => item.id === inboundId)]
      .filter(Boolean).sort((left, right) => Number(right.revision || 0) - Number(left.revision || 0))[0];
    if (!target) return { source: "ui_error", blocked: true, error: { message: `未找到入库单 ${inboundId}。` } };
    const state = activeViewRef.current === "material-receiving" ? getDetailState(inboundId) : collectionsRef.current.rawMaterialInbounds;
    if (state?.stale || state?.error || state?.loading || (activeViewRef.current === "material-receiving" && !state?.hasLoaded)) {
      return { source: "ui_error", blocked: true, error: { message: "这张单据尚未完成最新读取，请刷新成功后再操作。" } };
    }
    const result = await updateOfficeRawMaterialInboundAction({
      authState: authStateRef.current,
      operatorId,
      operatorName: authStateRef.current?.permissions?.user?.displayName || "办公室A",
      inboundId,
      expectedRevision: Number(target.revision ?? 0),
      action,
      ...options,
    }, readOptions);
    if (result.source === "api" && result.inbound?.id) {
      acceptRawMaterialInbound(result.inbound);
    }
    return result;
  }, [data.rawMaterialInbounds, lookupInbound, getDetailState, acceptRawMaterialInbound]);

  const recognizeRawMaterialPages = useCallback(async ({
    pages = [], documentDirectionHint = "supplier_delivery", supplierNameHint = "", onProgress,
    ocrJobId, duplicateConfirmationToken, ocrStatusOnly,
  } = {}) => {
    if (!pages.length) return { source: "ui_error", blocked: true, error: { message: "请先添加送货单照片或 PDF。" } };
    assertRawMaterialDeliveryNotePageCapacity(0, pages.length);
    if (documentDirectionHint === "supplier_return" && !String(supplierNameHint).trim()) {
      return { source: "ui_error", blocked: true, error: { message: "请先选择退货供应商。" } };
    }
    const identity = getAuthWorkspaceIdentity(authStateRef.current);
    const result = await recognizeOfficeRawMaterialDeliveryNote({
      authState: authStateRef.current,
      operatorId,
      pages,
      documentDirectionHint,
      supplierNameHint: documentDirectionHint === "supplier_return" ? supplierNameHint : "",
      ocrJobId,
      duplicateConfirmationToken,
      ocrStatusOnly,
      onProgress,
      useNewModel: false,
    }, readOptions);
    if (identity !== getAuthWorkspaceIdentity(authStateRef.current)) return { source: "superseded", blocked: true };
    if (result.source === "api" && result.inbound?.id) {
      acceptRawMaterialInbound(result.inbound);
    }
    return result;
  }, [acceptRawMaterialInbound]);

  // Retain the single-file action for existing callers. The exact source File
  // must travel with the OCR copy, including when a large photo is normalized.
  const recognizeRawMaterialFile = useCallback(async (file) => {
    if (!file) return { source: "ui_error", blocked: true, error: { message: "请选择送货单照片或 PDF。" } };
    const prepared = await prepareRawMaterialDeliveryNoteFile(file, { mimeType: file.type });
    return recognizeRawMaterialPages({ pages: [{ ...prepared, fileName: file.name, sourceNormalizedForOcr: prepared.normalized }] });
  }, [recognizeRawMaterialPages]);

  const recognizeOrderText = useCallback(async (sourceText, request = {}) => recognizeOfficeDraft({
    authState: authStateRef.current,
    operatorId,
    sourceText,
    sourceMessages: [],
    idempotencyKey: request.idempotencyKey,
    customers: [],
    inventories: data.inventoryItems,
  }, readOptions), [data.inventoryItems]);

  const saveOrderDraft = useCallback(async ({ draftId, clientRevision = 0, rows, sourceText, idempotencyKey }) => saveOfficeDraft({
    authState: authStateRef.current,
    operatorId,
    draftId,
    clientRevision,
    draftRows: rows,
    sourceText,
    draftStatus: "待审核",
    idempotencyKey,
  }, readOptions), []);

  const confirmOrderDraft = useCallback(async ({ draftId, clientRevision = 0, rows, sourceText, pricingQuoteId, confirmedAffectedOrderLineIds, shortageDecision, idempotencyKey }) => confirmOfficeDraftViaApi({
    authState: authStateRef.current,
    operatorId,
    draftId,
    clientRevision,
    draftRows: rows,
    sourceText,
    confirmMode: "confirm_now",
    pricingQuoteId, confirmedAffectedOrderLineIds, shortageDecision, idempotencyKey,
  }, readOptions), []);

  const previewOrderDraftSplit = useCallback(async (input) => previewOfficeDraftSplit({
    ...input, authState: authStateRef.current, operatorId, draftRows: input.rows,
  }, readOptions), []);
  const confirmOrderDraftSplit = useCallback(async (input) => confirmOfficeDraftSplit({
    ...input, authState: authStateRef.current, operatorId, draftRows: input.rows,
  }, readOptions), []);

  const acceptEmployeeReview = useCallback(review => {
    readGuard.current.begin("employeeAccountReviews");
    pendingReads.current.delete(`${authStateRef.current?.session?.accessToken}:employeeAccountReviews`);
    setData(current => ({ ...current, employeeAccountReviews: replaceEmployeeReview(current.employeeAccountReviews, review) }));
    updateCollectionState("employeeAccountReviews", invalidateRead(collectionsRef.current.employeeAccountReviews));
    if ((workspaceReadDependencies[activeViewRef.current] || []).includes("employeeAccountReviews")) void readCollection("employeeAccountReviews");
  }, [readCollection, updateCollectionState]);

  const updateEmployeeProfile = useCallback(async (review, profile = {}) => {
    const employeeId = String(review?.employeeId || "").trim();
    if (!employeeId) return { source: "ui_error", blocked: true, error: { message: "缺少正式员工编号。" } };
    const result = await updateOfficeMasterDataEmployeeProfile({
      authState: authStateRef.current,
      operatorId,
      employeeId,
      ...profile,
    }, readOptions);
    if (result.source === "api" && result.employeeAccountReview?.employeeId) {
      acceptEmployeeReview(result.employeeAccountReview);
    }
    return result;
  }, [acceptEmployeeReview]);

  const confirmEmployeeIdentity = useCallback(async (review, confirmation = {}) => {
    const result = await confirmOfficeMasterDataEmployeeIdentity({
      authState: authStateRef.current,
      operatorId,
      employeeId: review?.employeeId,
      confirmed: true,
      confirmedEmployeeId: review?.employeeId,
      confirmedName: confirmation.confirmedName,
      reason: confirmation.reason,
    }, readOptions);
    if (result.source === "api" && result.employeeAccountReview?.employeeId) {
      acceptEmployeeReview(result.employeeAccountReview);
    }
    return result;
  }, [acceptEmployeeReview]);

  const enableEmployeeAccount = useCallback(async (review) => {
    const result = await enableOfficeMasterDataEmployeeAccount({
      authState: authStateRef.current,
      operatorId,
      employeeId: review?.employeeId,
      roleKey: review?.recommendedRoleKey,
      roleKeys: review?.recommendedRoleKeys,
      loginName: review?.loginName,
      userId: review?.userId,
      reviewNote: "管理员已复核员工身份、岗位、机台和账号角色。",
    }, readOptions);
    if (result.source === "api" && result.employeeAccountReview?.employeeId) {
      acceptEmployeeReview(result.employeeAccountReview);
    }
    return result;
  }, [acceptEmployeeReview]);

  const issueEmployeePassword = useCallback(async (review) => {
    const result = await issueOfficeMasterDataEmployeeAccountPassword({
      authState: authStateRef.current,
      operatorId,
      employeeId: review?.employeeId,
      roleKey: review?.recommendedRoleKey,
      roleKeys: review?.recommendedRoleKeys,
      loginName: review?.loginName,
      userId: review?.userId,
      issueNote: "管理员发放员工首次临时登录密码。",
    }, readOptions);
    if (result.source === "api" && result.employeeAccountReview?.employeeId) {
      acceptEmployeeReview(result.employeeAccountReview);
    }
    return result;
  }, [acceptEmployeeReview]);

  // 供应商月结：上传对账单 → 核对 → 确认对账 → 生成应付 → 登记付款（可分次、可抹零）。
  const precheckSupplierStatement = useCallback(async (file, supplierName = "") => {
    if (!file) return { source: "ui_error", blocked: true, error: { message: "请选择供应商月结 Excel。" } };
    // Matching cannot use a receipt queue page or a stale complete snapshot.
    const inbounds = await readCollection("rawMaterialInbounds");
    if (inbounds.source !== "api" || !inbounds.complete) return { source: "ui_error", blocked: true,
      error: { message: inbounds.error?.message || "完整入库记录尚未读取成功，暂不能核对月结。" } };
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const result = await precheckRawMaterialSupplierStatementWorkbook({
        bytes,
        fileName: file.name,
        supplierName,
        existingInbounds: inbounds.items,
      });
      const digest = await globalThis.crypto?.subtle?.digest("SHA-256", bytes);
      const sourceFileDigest = digest ? Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("") : "";
      return { source: "local_precheck", result: { ...result, sourceFileDigest } };
    } catch (error) {
      return { source: "ui_error", blocked: true, error: { message: `Excel 无法读取，请确认是 .xlsx 文件：${error?.message || error}` } };
    }
  }, [readCollection]);

  const runSupplierStatementWrite = useCallback(async (write) => {
    const result = await write({
      authState: authStateRef.current,
      operatorId,
      operatorName: authStateRef.current?.permissions?.user?.displayName || "办公室A",
    });
    if (result?.source === "api") await readCollection("supplierStatementReviews");
    return result;
  }, [readCollection]);

  const saveSupplierStatementReviewDraft = useCallback((statementResult, idempotencyKey) => runSupplierStatementWrite((base) =>
    createOfficeRawMaterialSupplierStatementReviewDraft({
      ...base,
      statementResult,
      idempotencyKey,
      sourceFileDigest: statementResult?.sourceFileDigest || "",
      periodStart: statementResult?.periodStart,
      periodEnd: statementResult?.periodEnd,
      supplierName: statementResult?.supplierName || "",
      fileName: statementResult?.fileName || "",
      note: "办公室上传供应商月结 Excel 并保存预检结果，等待核对。",
    }, readOptions)), [runSupplierStatementWrite]);

  const confirmSupplierStatementReview = useCallback((reviewId, decision, { idempotencyKey, adjustments } = {}) => runSupplierStatementWrite((base) =>
    confirmOfficeRawMaterialSupplierStatementReview({
      ...base,
      reviewId,
      decision,
      adjustments,
      idempotencyKey,
      note: decision === "一致" ? "办公室核对：对账单与 ERP 入库一致。" : "办公室核对：对账单与 ERP 入库有差异，需与供应商核实。",
    }, readOptions)), [runSupplierStatementWrite]);

  const setSupplierStatementPeriod = useCallback((reviewId, period) => runSupplierStatementWrite((base) =>
    setOfficeRawMaterialSupplierStatementPeriod({ ...base, reviewId, ...period }, readOptions)), [runSupplierStatementWrite]);

  const confirmSupplierStatement = useCallback((reviewId, idempotencyKey) => runSupplierStatementWrite((base) =>
    confirmOfficeRawMaterialSupplierStatement({
      ...base,
      reviewId,
      idempotencyKey,
      note: "确认供应商月结对账一致；进入待付款，不直接付款。",
    }, readOptions)), [runSupplierStatementWrite]);

  const generateSupplierPayable = useCallback((reviewId, idempotencyKey) => runSupplierStatementWrite((base) =>
    generateOfficeRawMaterialSupplierPayableDraft({
      ...base,
      reviewId,
      idempotencyKey,
      note: "基于已确认的供应商月结生成应付。",
    }, readOptions)), [runSupplierStatementWrite]);

  const confirmSupplierPayment = useCallback((reviewId, payment = {}) => runSupplierStatementWrite((base) =>
    confirmOfficeRawMaterialSupplierPayment({
      ...base,
      reviewId,
      paidAmount: payment.paidAmount,
      idempotencyKey: payment.idempotencyKey,
      roundingAmount: payment.roundingAmount,
      paymentMethod: payment.paymentMethod || "银行转账",
      paymentReferenceNo: payment.paymentReferenceNo,
      note: payment.note || "登记供应商付款；不影响原材料库存。",
    }, readOptions)), [runSupplierStatementWrite]);

  const actions = useMemo(() => ({
    ...receiptReader.actions,
    setInventoryWriteBlocked,
    setActiveView,
    readCollection,
    ensureSearchData,
    focusOrderDraft,
    registerOrderEntryEditor,
    startNewOrderDraft,
    setOrderEntryWritePending,
    confirmEmployeeIdentity,
    confirmOrderDraft,
    previewOrderDraftSplit,
    confirmOrderDraftSplit,
    enableEmployeeAccount,
    issueEmployeePassword,
    recognizeOrderText,
    recognizeRawMaterialFile,
    recognizeRawMaterialPages,
    refreshAll,
    saveOrderDraft,
    updateEmployeeProfile,
    updateRawMaterialInbound,
    precheckSupplierStatement,
    saveSupplierStatementReviewDraft,
    confirmSupplierStatementReview,
    setSupplierStatementPeriod,
    confirmSupplierStatement,
    generateSupplierPayable,
    confirmSupplierPayment,
  }), [receiptReader.actions, registerOrderEntryEditor, startNewOrderDraft, setActiveView, readCollection, ensureSearchData, precheckSupplierStatement, saveSupplierStatementReviewDraft, confirmSupplierStatementReview, setSupplierStatementPeriod, confirmSupplierStatement, generateSupplierPayable, confirmSupplierPayment, confirmEmployeeIdentity, confirmOrderDraft, previewOrderDraftSplit, confirmOrderDraftSplit, enableEmployeeAccount, issueEmployeePassword, recognizeOrderText, recognizeRawMaterialFile, recognizeRawMaterialPages, refreshAll, saveOrderDraft, updateEmployeeProfile, updateRawMaterialInbound]);

  const requiredStates = readsForView(activeView, authState?.permissions).map(key => [key, collections[key] || UNLOADED_READ]);
  if (activeView === "material-receiving") requiredStates.push(["receiving", receiptReader.receiving]);
  const errors = Object.fromEntries(requiredStates.filter(([, state]) => state.error).map(([key, state]) => [key, state.error]));
  const authFailed = Boolean(authState && (!authState.authenticated || !authState.session?.accessToken));
  if (authFailed) errors.auth = "正式接口身份验证未通过。";
  const syncedDates = requiredStates.map(([, state]) => state.lastSyncedAt).filter(Boolean).sort();
  const meta = {
    loading: !authState || (!authFailed && requiredStates.some(([, state]) => state.loading || state.status === "unloaded")),
    hasLoaded: !authFailed && requiredStates.every(([, state]) => state.hasLoaded),
    blockingError: authFailed || requiredStates.some(([, state]) => state.error && !state.hasLoaded),
    pendingInitial: !authState || (!authFailed && requiredStates.some(([, state]) => !state.hasLoaded && (state.loading || state.status === "unloaded"))),
    errors, collections, stale: requiredStates.some(([, state]) => state.stale),
    lastSyncedAt: syncedDates.length ? new Date(syncedDates[0]).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : "",
    search: { loading: searchKeys.some(key => !collections[key]?.hasLoaded || collections[key]?.loading),
      error: searchKeys.map(key => collections[key]?.error).filter(Boolean).join("；") },
  };

  return {
    actions,
    inventoryWriteBlocked,
    payrollMonth, setPayrollMonth,
    entryDraftId,
    orderEntryDirty,
    requestSharedConfirm,
    orderEntrySuppressDefaultDraft,
    discardOrderEntryLocalEdit: () => setOrderEntrySuppressDefaultDraft(true),
    entryCreationId,
    orderEntryEditorBlocked,
    orderEntryWritePending,
    authState,
    previewSession,
    data,
    receiving: receiptReader.receiving,
    meta,
    operatorId,
    permissionContext: authState?.permissions || null,
  };
}
