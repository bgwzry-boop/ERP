import React from "react";
import { createRoot } from "react-dom/client";
import { establishLocalPreviewIdentity } from "../../../../src/config/localPreviewIdentity.js";
import { exposeReleaseIdentity } from "../../../../src/config/releaseIdentity.js";
import { detectCompleteReviewRuntimeFamily } from "./review-runtime-family.js";
import "../../../../src/styles/tokens.css";
import "../../../../src/styles/semantic-tags.css";

const identityGuard = establishLocalPreviewIdentity("bagwin-complete-review-4174");
exposeReleaseIdentity();

if (identityGuard) {
  const phoneViewportQuery = window.matchMedia("(max-width: 767px)");
  const handsetRuntime = detectCompleteReviewRuntimeFamily(window) === "mobile";
  const expectedViewportFamily = handsetRuntime && phoneViewportQuery.matches ? "mobile" : "desktop";
  const correctViewportMarker = () => {
    const currentUrl = new URL(window.location.href);
    const declaredViewportFamily = currentUrl.searchParams.get("erpViewport");
    if (declaredViewportFamily !== expectedViewportFamily || currentUrl.searchParams.getAll("erpViewport").length !== 1) {
      currentUrl.searchParams.set("erpViewport", expectedViewportFamily);
      window.history.replaceState(window.history.state, "", currentUrl.toString());
    }
  };
  correctViewportMarker();
  function mountCompleteReview() {
    const root = createRoot(document.getElementById("root"));
    const previewKind = document.documentElement.dataset.erpPreviewKind;
    const previewCommit = document.documentElement.dataset.erpPreviewBaseCommit || "unknown";
    const previewDirty = document.documentElement.dataset.erpPreviewDirty === "true";
    if (previewKind === "local-unreleased") {
      document.title = `本地未部署 · ${document.title.replace(/^本地未部署\s*·\s*/, "")}`;
      const badge = document.createElement("div");
      badge.id = "erp-local-preview-badge";
      badge.setAttribute("role", "status");
      badge.textContent = `本地修改稿 · 未部署 · ${previewCommit.slice(0, 8)}${previewDirty ? " + 未提交改动" : ""}`;
      Object.assign(badge.style, {
        position: "fixed",
        zIndex: "2147483647",
        right: "12px",
        top: "66px",
        padding: "5px 9px",
        border: "1px solid #f0b35f",
        borderRadius: "5px",
        background: "#fff7e8",
        color: "#8a4b08",
        font: "600 12px/1.25 system-ui, sans-serif",
        boxShadow: "0 2px 8px rgb(55 32 7 / 12%)",
        pointerEvents: "none",
      });
      if (expectedViewportFamily === "mobile") {
        // Keep the local marker in its own line, clear of capture and review controls.
        Object.assign(badge.style, { position: "static", textAlign: "center", boxShadow: "none" });
        document.body.prepend(badge);
      } else document.body.append(badge);
    }
    let viewportFamilyReloadTimer = null;
    const reloadForViewportFamily = () => {
      window.clearTimeout(viewportFamilyReloadTimer);
      const currentFamily = handsetRuntime && phoneViewportQuery.matches ? "mobile" : "desktop";
      if (currentFamily === expectedViewportFamily) return;
      viewportFamilyReloadTimer = window.setTimeout(() => {
        const nextFamily = handsetRuntime && phoneViewportQuery.matches ? "mobile" : "desktop";
        if (nextFamily === expectedViewportFamily) return;
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.set("erpViewport", nextFamily);
        window.location.replace(nextUrl.toString());
      }, 120);
    };
    phoneViewportQuery.addEventListener("change", reloadForViewportFamily);
    const restoreViewportFamily = () => {
      phoneViewportQuery.addEventListener("change", reloadForViewportFamily);
      correctViewportMarker();
      reloadForViewportFamily();
    };
    const hideViewportFamily = (event) => {
      window.clearTimeout(viewportFamilyReloadTimer);
      phoneViewportQuery.removeEventListener("change", reloadForViewportFamily);
      if (event.persisted) return;
      window.removeEventListener("pageshow", restoreViewportFamily);
      window.removeEventListener("popstate", restoreViewportFamily);
      window.removeEventListener("pagehide", hideViewportFamily);
    };
    window.addEventListener("pagehide", hideViewportFamily);
    window.addEventListener("pageshow", restoreViewportFamily);
    window.addEventListener("popstate", restoreViewportFamily);
    async function bootstrap() {
      document.documentElement.dataset.erpRuntimeFamily = expectedViewportFamily;
      if (expectedViewportFamily === "mobile") {
        const { FormalMobileEntry } = await import("./FormalMobileEntry.jsx");
        root.render(
          <React.StrictMode>
            <FormalMobileEntry />
          </React.StrictMode>,
        );
        return;
      }

      await Promise.all([
        import("./styles.css"),
        import("./business-workspaces.css"),
      ]);
      // 品牌橙改版层必须在上面两份样式之后加载（它覆盖其中的外观）。
      await import("./brand-refresh.css");
      const { App } = await import("./App.jsx");
      // 窄电脑布局（P2-06）放在所有页面样式之后，保证 1024/1180px 以下的规则生效。
      await import("./narrow-desktop.css");
      root.render(
        <React.StrictMode>
          <App />
        </React.StrictMode>,
      );
    }

    void bootstrap();
  }
  mountCompleteReview();
}
