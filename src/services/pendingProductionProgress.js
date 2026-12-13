import { getAuthApiBaseUrl } from "./officeAuthService.js";
import { createOfficeIdempotencyKey } from "./officeApiClientCore.js";

// Persist only the business request for this tab. Credentials are not part of its identity or payload.
const requests = new Map();
const submitting = new Set();

export function dailyProgressKey({ authState, operatorId, productionTaskId, orderLineId }, options = {}) {
  const userId = authState?.permissions?.user?.userId || authState?.session?.userId || operatorId;
  return "erp.dailyProgress." + JSON.stringify([getAuthApiBaseUrl(options), userId, productionTaskId, orderLineId]);
}

export function pendingDailyProgress(key) {
  if (requests.has(key)) return requests.get(key);
  try {
    const stored = JSON.parse(globalThis.sessionStorage?.getItem(key) || "null");
    if (stored?.idempotencyKey && stored.body && stored.signature) return stored;
  } catch { /* Private browsing may disable storage. */ }
  return null;
}

export function beginDailyProgress(key, values, reportedAt, idempotencyKey) {
  const stored = pendingDailyProgress(key);
  // The server may have moved the task or updated its plan since the first submission.
  // Only operator-entered values identify a retry. Always send the frozen original body.
  const signature = JSON.stringify([values.dailyQualifiedQty, values.exceptionQty, values.machineCount,
    values.progressDate, values.remark]);
  if (submitting.has(key) || (stored && stored.signature !== signature)) return null;
  const request = stored || {
    body: { ...values, reportedAt: reportedAt ?? new Date().toISOString() },
    idempotencyKey: idempotencyKey || createOfficeIdempotencyKey(),
    signature,
  };
  submitting.add(key);
  requests.set(key, request);
  try { globalThis.sessionStorage?.setItem(key, JSON.stringify(request)); } catch { /* Retained in memory. */ }
  return { ...request, retry: Boolean(stored) };
}

export function finishDailyProgress(key, definitive) {
  submitting.delete(key);
  if (!definitive) return;
  requests.delete(key);
  try { globalThis.sessionStorage?.removeItem(key); } catch { /* Storage unavailable. */ }
}

export function pendingProgressError(key, code = "PRODUCTION_DAILY_PROGRESS_UNCERTAIN") {
  const quantity = pendingDailyProgress(key)?.body?.dailyQualifiedQty;
  return {
    source: "api_error", blocked: true, uncertain: true,
    error: { code, message: `当日报数 ${quantity} 个尚未收到有效回执，请从报当日数量重试原请求，勿重复报工。` },
  };
}
