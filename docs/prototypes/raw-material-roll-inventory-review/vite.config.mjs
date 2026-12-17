import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { controlledReleaseHtmlPlugin, frontendAssetFileNames } from "../../../vite.config.mjs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { REVIEW_API, localReviewSession } from "../../../scripts/localReviewRuntime.mjs";

const COMPLETE_REVIEW_APP_ID = "bagwin-complete-review-4174";
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

function readGitValue(args, fallback = "") {
  try {
    return execFileSync("git", args, {
      cwd: repositoryRoot,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return fallback;
  }
}

export function createLocalReviewProvenance(options = {}) {
  const readGit = options.readGit ?? readGitValue;
  const now = options.now ?? Date.now;
  const refreshMs = options.refreshMs ?? 500;
  let baseCommit = "unknown";
  let worktreeStatus = "unknown";
  let refreshedAt = -Infinity;
  let revision = 0;
  const refresh = () => {
    const timestamp = now();
    if (timestamp - refreshedAt < refreshMs) return;
    try {
      const commit = readGit(["rev-parse", "HEAD"], "unknown").toLowerCase();
      baseCommit = /^[a-f0-9]{40}$/.test(commit) ? commit : "unknown";
      worktreeStatus = readGit(["status", "--porcelain=v1", "--untracked-files=all"], "unknown");
    } catch {
      baseCommit = "unknown";
      worktreeStatus = "unknown";
    }
    refreshedAt = now();
  };
  return {
    get baseCommit() { refresh(); return baseCommit; },
    get dirty() { refresh(); return baseCommit === "unknown" || Boolean(worktreeStatus); },
    state() {
      refresh();
      return createHash("sha256")
        .update(`${baseCommit}\0${worktreeStatus}\0${process.pid}\0${revision}`)
        .digest("hex");
    },
    advance() { revision += 1; refreshedAt = -Infinity; },
  };
}

export function assertReviewBuildTarget(env) {
  const target = String(env.VITE_ERP_RELEASE_TARGET ?? "").trim();
  const formal = [env.VITE_ERP_RUNTIME_MODE, env.VITE_ERP_OPERATION_MODE]
    .some(value => ["production", "strict", "server_required"].includes(String(value ?? "").trim().toLowerCase()));
  if (formal || (target && !["staging", "review-site"].includes(target))) {
    throw Object.assign(new Error("完整评审应用只可用于测试站或评审站，不能作为生产入口。"), {
      code: "ERP_REVIEW_BUILD_TARGET_INVALID",
    });
  }
}

export function enforceCompleteReviewPortPlugin({ isPreview = false } = {}) {
  return {
    name: "erp-enforce-complete-review-port",
    configResolved(config) {
      if (config.command !== "serve") return;
      const settings = isPreview ? config.preview : config.server;
      if (Number(settings?.port) !== 4174 || settings.strictPort !== true || settings.host !== "127.0.0.1") {
        throw Object.assign(new Error("本地完整预览只允许固定使用 127.0.0.1:4174。"), {
          code: "ERP_COMPLETE_REVIEW_PORT_REQUIRED",
        });
      }
      if (isPreview) throw new Error("静态构建没有本地工作区身份，请用 npm run review:dev 启动完整预览。");
      localReviewSession(repositoryRoot);
    },
  };
}

export function isCompleteReviewSourceChange(changedPath) {
  const normalizedPath = String(changedPath).replaceAll("\\", "/");
  return !/(?:^|\/)(?:node_modules|\.erp-local-storage|dist|\.git)(?:\/|$)/u.test(normalizedPath);
}

export function disableCompleteReviewBootstrapCachingPlugin(options = {}) {
  const provenance = options.provenance ?? createLocalReviewProvenance();
  const session = options.session ?? (options.provenance ? null : localReviewSession(repositoryRoot));
  const bootstrapPaths = new Set([
    "/",
    "/index.html",
    "/src/main.jsx",
    "/src/complete-review-entry.jsx",
    "/src/navigation.js",
    "/src/App.jsx",
  ]);
  return {
    name: "erp-disable-complete-review-bootstrap-caching",
    transformIndexHtml() {
      return [
        ...(session ? ["worktree", "run"].map(key => ({
          tag: "meta", attrs: { name: `erp-preview-${key}`, content: session[key] }, injectTo: "head",
        })) : []),
        { tag: "meta", attrs: { name: "erp-preview-kind", content: "local-unreleased" }, injectTo: "head" },
        { tag: "meta", attrs: { name: "erp-preview-base-commit", content: provenance.baseCommit }, injectTo: "head" },
        { tag: "meta", attrs: { name: "erp-preview-state", content: provenance.state() }, injectTo: "head" },
        { tag: "meta", attrs: { name: "erp-preview-dirty", content: provenance.dirty ? "true" : "false" }, injectTo: "head" },
      ];
    },
    configureServer(server) {
      let refreshTimer = null;
      server.watcher.on("all", (_event, changedPath) => {
        if (!isCompleteReviewSourceChange(changedPath)) return;
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => provenance.advance(), 40);
      });
      server.middlewares.use((request, response, next) => {
        const requestUrl = new URL(request.url || "/", "http://127.0.0.1");
        if (bootstrapPaths.has(requestUrl.pathname)) {
          const forceIdentityHeaders = () => {
            response.setHeader("cache-control", "no-store, no-cache, must-revalidate, max-age=0");
            response.setHeader("pragma", "no-cache");
            response.setHeader("expires", "0");
            response.setHeader("x-erp-app-id", COMPLETE_REVIEW_APP_ID);
            response.setHeader("x-erp-preview-kind", "local-unreleased");
            if (session) {
              response.setHeader("x-erp-preview-worktree", session.worktree);
              response.setHeader("x-erp-preview-run", session.run);
            }
            response.setHeader("x-erp-preview-base-commit", provenance.baseCommit);
            response.setHeader("x-erp-preview-state", provenance.state());
            response.setHeader("x-erp-preview-dirty", provenance.dirty ? "true" : "false");
          };
          const writeHead = response.writeHead.bind(response);
          response.writeHead = (...args) => {
            forceIdentityHeaders();
            return writeHead(...args);
          };
          forceIdentityHeaders();
        }
        next();
      });
    },
  };
}

export default defineConfig(({ command, mode, isPreview }) => {
  const buildEnv = command === "build" ? { ...loadEnv(mode, process.cwd(), "VITE_"), ...process.env } : {};
  if (command === "build") assertReviewBuildTarget(buildEnv);
  return {
  envDir: command === "build" ? undefined : false,
  build: {
    outDir: "dist/client",
    rollupOptions: {
      output: {
        assetFileNames: frontendAssetFileNames,
        manualChunks(id) {
          if (!id.includes("node_modules")) {
            if (id.includes("/src/features/v1-status/")) return "erp-v1-status";
            if (id.includes("/src/pages/")) return "erp-pages";
            if (id.includes("/src/shared/") || id.includes("/shared/")) return "erp-shared";
            if (id.includes("/src/services/officeV1GoLiveStatus")) return "erp-v1-runtime";
            if (id.includes("/src/services/") || id.includes("/src/state/")) return "erp-runtime";
            if (id.includes("/src/domain/")) return "erp-domain";
            if (id.includes("/src/data/")) return "erp-data";
            return undefined;
          }
          if (id.includes("/react/") || id.includes("/react-dom/") || id.includes("/scheduler/")) return "react-vendor";
          if (id.includes("@ant-design/icons") || id.includes("@ant-design/icons-svg")) return "antd-icons";
          return "vendor";
        },
      },
    },
  },
  define: {
    "import.meta.env.VITE_ERP_API_BASE_URL": JSON.stringify(command === "build" ? buildEnv.VITE_ERP_API_BASE_URL || "/api" : REVIEW_API),
  },
  optimizeDeps: {
    include: ["react", "react-dom/client"],
  },
  resolve: {
    dedupe: ["react", "react-dom"],
  },
  preview: { host: "127.0.0.1", port: 4174, strictPort: true },
  server: {
    host: "127.0.0.1",
    port: 4174,
    strictPort: true,
    allowedHosts: ["terminal.local"],
    warmup: {
      clientFiles: ["./src/complete-review-entry.jsx"],
    },
  },
  plugins: [
    controlledReleaseHtmlPlugin(buildEnv),
    ...(command === "serve" && !isPreview ? [disableCompleteReviewBootstrapCachingPlugin()] : []),
    react(),
    enforceCompleteReviewPortPlugin({ isPreview }),
  ],
  };
});
