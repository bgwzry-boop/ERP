import { REVIEW_ORIGIN } from "./localReviewRuntime.mjs";

// Vite serves the root HTML for unknown SPA paths as well as /index.html.
// Install before Vite's HTML and fallback middlewares in both server modes.
export function guardWorkbenchDocument(verifyPreview) {
  return async (request, response, next) => {
    if (!["GET", "HEAD"].includes(request.method ?? "GET")) return next();
    let url;
    try {
      url = new URL(request.url || "/", "http://127.0.0.1");
    } catch {
      response.writeHead(400).end();
      return;
    }
    const path = url.pathname;
    const accept = String(request.headers.accept ?? "").toLowerCase();
    const navigation = request.headers["sec-fetch-mode"] === "navigate" ||
      ["document", "iframe"].includes(request.headers["sec-fetch-dest"]) ||
      accept.includes("text/html");
    const root = path === "/" || path === "/index.html";
    const fallback = (!accept || accept.includes("*/*")) &&
      !/^\/(?:api(?:\/|$)|@|src\/|node_modules\/|assets\/)/.test(path) &&
      !/\/[^/]*\.[^/]+$/.test(path);
    if (!navigation && !root && !/\.html$/i.test(path) && !fallback) return next();
    if (root && url.searchParams.get("internalWorkbench") === "1") return next();

    response.setHeader("cache-control", "no-store");
    response.setHeader("x-erp-preview-guard", "ERP_INTERNAL_WORKBENCH_EXPLICIT_ACCESS_REQUIRED");
    try {
      await verifyPreview();
    } catch {
      response.statusCode = 503;
      response.setHeader("content-type", "text/plain; charset=utf-8");
      response.end("当前项目的完整 ERP 预览未就绪，或另一个项目占用了预览地址。为避免打开旧版，已停止跳转。请在当前项目启动 npm run review:dev 并检查预览。");
      return;
    }
    // A 307 without a fragment preserves the original business route (#...).
    const destination = new URL(REVIEW_ORIGIN);
    destination.search = url.search;
    for (const key of ["internalWorkbench", "erpRelease", "erpIdentityCheck"]) destination.searchParams.delete(key);
    destination.searchParams.set("source", "review-guard");
    response.statusCode = 307;
    response.setHeader("location", destination.href);
    response.end();
  };
}
