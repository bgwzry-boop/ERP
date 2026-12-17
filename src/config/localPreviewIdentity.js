import { releaseIdentity } from "./releaseIdentity.js";

const APP_ID_META_NAME = "erp-app-id";
const RELEASE_COMMIT_META_NAME = "erp-release-commit";
const PREVIEW_KIND_META_NAME = "erp-preview-kind";
const PREVIEW_STATE_META_NAME = "erp-preview-state";
const PREVIEW_BASE_COMMIT_META_NAME = "erp-preview-base-commit";
const PREVIEW_DIRTY_META_NAME = "erp-preview-dirty";
const REVIEW_APP = "bagwin-complete-review-4174";
const FORMAL_APP = "bagwin-formal-workbench-root";
const RETRY_PARAM = "erpIdentityRetry";

function readHtmlMetaContent(html = "", metaName = "") {
  const tags = String(html).split(/<\/head\s*>/i, 1)[0].replace(/<!--[\s\S]*?-->/g, "").match(/<meta\s[^>]*>/gi) || [];
  const matches = tags.filter(tag => tag.match(/\sname\s*=\s*["']([^"']*)["']/i)?.[1] === metaName);
  return matches.length === 1 ? matches[0].match(/\scontent\s*=\s*["']([^"']*)["']/i)?.[1]?.trim() || "" : "";
}

function readHtmlAppId(html = "") {
  const declared = readHtmlMetaContent(html, APP_ID_META_NAME);
  const rootId = String(html).match(/<html\s[^>]*?\s?data-erp-app-id\s*=\s*["']([^"']*)["']/i)?.[1];
  return rootId === undefined || rootId === declared ? declared : "";
}

function readHtmlReleaseCommit(html = "") {
  return readHtmlMetaContent(html, RELEASE_COMMIT_META_NAME).toLowerCase();
}

function readHtmlPreviewState(html = "") {
  return readHtmlMetaContent(html, PREVIEW_STATE_META_NAME).toLowerCase();
}

function readDocumentMetaContent(metaName) {
  const selector = `meta[name="${metaName}"]`;
  const tags = document.querySelectorAll?.(selector);
  if (tags && tags.length !== 1) return "";
  return String((tags?.[0] ?? document.querySelector(selector))?.content ?? "").trim();
}

function readIdentity(read) {
  return {
    commit: read(RELEASE_COMMIT_META_NAME).toLowerCase(),
    target: read("erp-release-target"),
    version: read("erp-release-version"),
    lockDigest: read("erp-release-lock").toLowerCase(),
    preview: read(PREVIEW_STATE_META_NAME).toLowerCase(),
    worktree: read("erp-preview-worktree"),
    run: read("erp-preview-run"),
  };
}

function compatibleApp(appId, target) {
  if (target === "tencent-production") return appId === FORMAL_APP;
  if (target === "staging" || target === "review-site") return appId === REVIEW_APP;
  return !target && (appId === REVIEW_APP || appId === FORMAL_APP);
}

function buildFreshReleaseUrl(locationHref = "", releaseCommit = "", now = Date.now()) {
  const nextUrl = new URL(String(locationHref || "/"), "http://127.0.0.1");
  const releaseToken = String(releaseCommit || now).trim().toLowerCase();
  nextUrl.searchParams.set("erpRelease", releaseToken);
  return nextUrl.toString();
}

// A stale module can run against a new HTML document. Try one uncached navigation,
// then leave an explicit recovery action instead of repeatedly loading bad HTML.
function recoverDocument(identity) {
  const next = new URL(window.location.href);
  if (!next.searchParams.has(RETRY_PARAM)) {
    const token = identity.preview || identity.commit;
    if (token) next.searchParams.set("erpRelease", token);
    else next.searchParams.delete("erpRelease");
    next.searchParams.set(RETRY_PARAM, "1");
    window.location.replace(next.toString());
    return;
  }
  const root = document.getElementById?.("root");
  if (!root) return;
  root.inert = true;
  root.hidden = true;
  const notice = document.createElement("p");
  notice.setAttribute("role", "alert");
  notice.textContent = "当前页面与 ERP 版本不一致，已暂停操作。";
  const link = document.createElement("a");
  next.searchParams.delete(RETRY_PARAM);
  link.href = next.toString();
  link.textContent = "重新打开";
  notice.append(link);
  document.body.prepend(notice);
}

function showUpdateNotice(onUpdate) {
  const notice = document.createElement("div");
  notice.setAttribute("role", "status");
  notice.style.cssText = "position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483647;display:flex;align-items:center;gap:8px;width:max-content;max-width:calc(100% - 24px);box-sizing:border-box;padding:6px 10px;border:1px solid var(--erp-warning-border);border-radius:8px;background:var(--erp-warning-bg,Canvas);color:var(--erp-warning,CanvasText);font-size:14px";
  notice.textContent = "版本有变，请先保存再更新。";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "更新页面";
  button.style.cssText = "flex:none;min-height:36px;padding:0 10px;cursor:pointer";
  button.addEventListener("click", onUpdate);
  notice.append(button);
  document.body.prepend(notice);
  return notice;
}

function correctVersionMarker(identity) {
  const url = new URL(window.location.href);
  const token = identity.preview || identity.commit;
  url.searchParams.delete(RETRY_PARAM);
  if (url.searchParams.has("erpRelease")) {
    if (token) url.searchParams.set("erpRelease", token);
    else url.searchParams.delete("erpRelease");
  }
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url.href);
}

export function establishLocalPreviewIdentity(expectedAppId, options = {}) {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};
  const current = readIdentity(readDocumentMetaContent);
  const declaredAppId = readDocumentMetaContent(APP_ID_META_NAME);
  const root = document.documentElement.dataset;
  const wrongBundle = (releaseIdentity.ready || current.target) && (
    !releaseIdentity.ready || ["target", "commit", "version", "lockDigest"].some(key => current[key] !== releaseIdentity[key])
  );
  if (!declaredAppId || declaredAppId !== expectedAppId ||
      (root.erpAppId !== undefined && root.erpAppId !== expectedAppId) ||
      !compatibleApp(expectedAppId, current.target) || wrongBundle ||
      (window.location.port === "4174" && expectedAppId !== REVIEW_APP)) {
    recoverDocument(current);
    return null;
  }
  root.erpAppId = expectedAppId;
  const previewKind = readDocumentMetaContent(PREVIEW_KIND_META_NAME);
  if (previewKind) root.erpPreviewKind = previewKind;
  const previewBaseCommit = readDocumentMetaContent(PREVIEW_BASE_COMMIT_META_NAME).toLowerCase();
  if (previewBaseCommit) root.erpPreviewBaseCommit = previewBaseCommit;
  root.erpPreviewDirty = readDocumentMetaContent(PREVIEW_DIRTY_META_NAME) || "false";
  if (typeof fetch !== "function") return () => {};

  const intervalMs = Number(options.intervalMs) > 0
    ? Number(options.intervalMs)
    : import.meta.env?.DEV ? 2_000 : 30_000;
  let active = null;
  let stopped = false;
  let suspended = false;
  let pendingUpdate = null;
  let updateNotice = null;
  const clearUpdate = () => {
    pendingUpdate = null;
    updateNotice?.remove();
    updateNotice = null;
  };
  const cancelCheck = () => {
    active?.abort();
    active = null;
  };
  const checkOriginIdentity = async () => {
    if (stopped || suspended || active || document.visibilityState === "hidden") return;
    const request = new AbortController();
    active = request;
    const timeout = setTimeout(() => request.abort(), 10_000);
    try {
      // Preserve the explicit root-workbench marker while polling. A bare "/"
      // intentionally redirects to the review app on the internal dev server.
      const originUrl = new URL(window.location.href);
      originUrl.searchParams.set("erpIdentityCheck", String(Date.now()));
      const response = await fetch(`${originUrl.pathname}${originUrl.search}`, {
        signal: request.signal,
        cache: "no-store",
        credentials: "same-origin",
        headers: { accept: "text/html", "cache-control": "no-cache", pragma: "no-cache" },
      });
      if (!response.ok) return;
      const html = await response.text();
      if (request.signal.aborted || active !== request) return;
      const actual = readIdentity(name => readHtmlMetaContent(html, name));
      if (readHtmlAppId(html) !== expectedAppId || Object.keys(current).some(key => current[key] !== actual[key])) {
        // A draft's beforeunload handler may cancel navigation. Keep checking
        // until pagehide, but only the operator may retry while an update is pending.
        const firstAttempt = !pendingUpdate;
        pendingUpdate = actual;
        if (firstAttempt) {
          if (new URL(window.location.href).searchParams.has(RETRY_PARAM)) stop();
          else updateNotice = showUpdateNotice(() => pendingUpdate && recoverDocument(pendingUpdate));
          recoverDocument(actual);
        }
        return;
      }
      clearUpdate();
      correctVersionMarker(current);
    } catch {
      // A server can be briefly unavailable during restart. The next interval retries.
    } finally {
      clearTimeout(timeout);
      if (active === request) active = null;
    }
  };

  const checkVisibleOrigin = () => {
    if (document.visibilityState === "hidden") cancelCheck();
    else void checkOriginIdentity();
  };
  const timer = window.setInterval(checkVisibleOrigin, intervalMs);
  const handlePageHide = (event) => {
    suspended = true;
    cancelCheck();
    if (!event.persisted) stop();
  };
  const handlePageShow = () => {
    suspended = false;
    checkVisibleOrigin();
  };
  const stop = () => {
    stopped = true;
    clearUpdate();
    cancelCheck();
    window.clearInterval(timer);
    window.removeEventListener("pageshow", handlePageShow);
    window.removeEventListener("focus", checkVisibleOrigin);
    window.removeEventListener("pagehide", handlePageHide);
    document.removeEventListener("visibilitychange", checkVisibleOrigin);
  };
  window.addEventListener("pageshow", handlePageShow);
  window.addEventListener("focus", checkVisibleOrigin);
  document.addEventListener("visibilitychange", checkVisibleOrigin);
  window.addEventListener("pagehide", handlePageHide);
  void checkOriginIdentity();
  return stop;
}

export {
  APP_ID_META_NAME,
  RELEASE_COMMIT_META_NAME,
  PREVIEW_BASE_COMMIT_META_NAME,
  PREVIEW_DIRTY_META_NAME,
  PREVIEW_KIND_META_NAME,
  PREVIEW_STATE_META_NAME,
  buildFreshReleaseUrl,
  readHtmlAppId,
  readHtmlMetaContent,
  readHtmlPreviewState,
  readHtmlReleaseCommit,
};
