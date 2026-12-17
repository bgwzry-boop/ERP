import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertReviewBuildTarget, createLocalReviewProvenance,
  disableCompleteReviewBootstrapCachingPlugin, enforceCompleteReviewPortPlugin,
} from "../docs/prototypes/raw-material-roll-inventory-review/vite.config.mjs";
import { buildSystemHealthResponse } from "../server/services/systemHealthProjectionService.mjs";
import { releaseIdentityFromEnvironment } from "../shared/releaseIdentity.js";
import { assertLocalReviewPair } from "./localReviewPair.mjs";
import { bindLocalReviewHealth, localReviewSession, reviewWorktreeId, REVIEW_API, REVIEW_ORIGIN } from "./localReviewRuntime.mjs";
import { assertReviewPortsFree, pairedReviewEnvironments } from "./run-complete-review-dev.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const makePair = () => pairedReviewEnvironments(rootDir, {
  ERP_TENCENT_OCR_SECRET_ID: "synthetic", ERP_TENCENT_OCR_SECRET_KEY: "synthetic",
});

// Exercise the actual HTML producer, Vite header hook and API header hook without opening a socket.
function fixture(mutate = () => {}) {
  const { frontendEnv, apiEnv } = makePair();
  const session = localReviewSession(rootDir, frontendEnv);
  const plugin = disableCompleteReviewBootstrapCachingPlugin({ session, provenance: createLocalReviewProvenance() });
  let middleware;
  plugin.configureServer({ watcher: { on() {} }, middlewares: { use(handler) { middleware = handler; } } });
  const server = new EventEmitter();
  bindLocalReviewHealth(server, localReviewSession(rootDir, apiEnv));
  const health = buildSystemHealthResponse({ workspace: {
    releaseIdentity: releaseIdentityFromEnvironment(apiEnv),
    runtimeConfig: { mode: apiEnv.ERP_RUNTIME_MODE, production: false },
  } });
  const head = plugin.transformIndexHtml().map(({ attrs }) => `<meta name="${attrs.name}" content="${attrs.content}">`).join("");
  const html = `<meta name="erp-app-id" content="bagwin-complete-review-4174">${head}`;
  const fetchImpl = async (url, options) => {
    const { origin, pathname } = new URL(url);
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    const headers = new Headers();
    const request = { method: "GET", url: pathname };
    const response = { setHeader: headers.set.bind(headers), writeHead() {} };
    if (pathname === "/api/health") {
      assert.equal(origin + pathname, REVIEW_API + "/health");
      server.emit("request", request, response);
    } else {
      assert.equal(origin, REVIEW_ORIGIN);
      middleware(request, response, () => {});
      response.writeHead(200);
    }
    const payload = { html, health: structuredClone(health), headers };
    mutate(pathname, payload);
    return new Response(pathname === "/api/health" ? JSON.stringify(payload.health) : payload.html, { headers });
  };
  return { rootDir, fetchImpl };
}

test("a paired local app, API and live Git source agree without exposing filesystem paths", async () => {
  const pair = await assertLocalReviewPair(fixture());
  assert.equal(pair.worktree, reviewWorktreeId(rootDir));
  assert.ok(!pair.html.includes(rootDir));
  assert.match(pair.run, /^[a-f0-9]{64}$/);
  assert.match(pair.baseCommit, /^[a-f0-9]{40}$/);
});

test("a second checkout cannot satisfy the same HEAD and dirty state, symlink aliases can", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erp-review-pair-"));
  try {
    mkdirSync(join(dir, "other"));
    symlinkSync(rootDir, join(dir, "alias"), "dir");
    assert.equal(reviewWorktreeId(join(dir, "alias")), reviewWorktreeId(rootDir));
    const other = reviewWorktreeId(join(dir, "other"));
    assert.notEqual(other, reviewWorktreeId(rootDir));
    assert.throws(() => localReviewSession(dir, makePair().apiEnv), /本工作区/);
    await assert.rejects(assertLocalReviewPair(fixture((path, payload) => {
      payload.html = payload.html.replace(reviewWorktreeId(rootDir), other);
      payload.headers.set("x-erp-preview-worktree", other);
    })), /另一个工作区/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("reject stale or mixed HTML, entry, app, menu, local API and remote release identities", async () => {
  for (const [path, mutate, reason] of [
    ["/", p => { p.html = p.html.replace("erp-preview-run", "other-run"); }, /启动或页面状态/],
    ["/", p => { p.html += '<meta name="erp-release-target" content="staging">'; }, /服务器发布版本/],
    ["/", p => { p.html = p.html.replace("erp-preview-base-commit", "unknown"); }, /与工作区不符/],
    ["/", p => p.headers.set("x-erp-preview-base-commit", "f".repeat(40)), /base-commit/],
    ["/src/main.jsx", p => p.headers.set("x-erp-preview-state", "e".repeat(64)), /preview-state/],
    ["/src/complete-review-entry.jsx", p => p.headers.delete("x-erp-preview-dirty"), /preview-dirty/],
    ["/src/navigation.js", p => p.headers.set("x-erp-app-id", "old"), /app-id/],
    ["/src/App.jsx", p => p.headers.delete("cache-control"), /未禁止缓存/],
    ["/api/health", p => p.headers.set("x-erp-preview-run", "a".repeat(64)), /同一次启动/],
    ["/api/health", p => p.headers.delete("x-erp-preview-worktree"), /同一次启动/],
    ["/api/health", p => { p.health.seed.runtimeConfig.mode = "production"; }, /完整测试接口/],
    ["/api/health", p => { p.health.release.target = "staging"; }, /服务器发布版本/],
  ]) {
    await assert.rejects(assertLocalReviewPair(fixture((url, payload) => {
      if (path === url) mutate(payload);
    })), reason);
  }
});

test("a local check never follows an overridden origin or probes a different port", async () => {
  let calls = 0;
  for (const overrides of [
    { frontendBaseUrl: "http://127.0.0.1:5173/" }, { frontendBaseUrl: REVIEW_ORIGIN + "/index.html" },
    { apiHealthUrl: "https://example.invalid/api/health" }, { apiHealthUrl: "http://127.0.0.1:18787/api/health" },
  ]) {
    await assert.rejects(assertLocalReviewPair({ ...overrides, fetchImpl: () => { calls += 1; } }), /必须使用/);
  }
  assert.equal(calls, 0);
  for (const occupied of [4174, 8787]) {
    await assert.rejects(assertReviewPortsFree(async port => port !== occupied), new RegExp(occupied + " 已被占用"));
  }
  await assertReviewPortsFree(async () => true);
});

test("launch identity is fresh, fixed to local fixtures and separated from release values and OCR secrets", () => {
  const { apiEnv, frontendEnv } = pairedReviewEnvironments(rootDir, {
    ERP_API_PORT: "2222", VITE_ERP_API_BASE_URL: "https://example.invalid/api", ERP_V1_DATABASE_URL: "unrelated",
    VITE_ERP_RELEASE_COMMIT: "a".repeat(40), ERP_RELEASE_TARGET: "staging", ERP_FIRST_RELEASE_SCOPE: "raw_material",
    ERP_RUNTIME_MODE: "production", VITE_ERP_RUNTIME_MODE: "production", ERP_LOCAL_REVIEW_RUN: "f".repeat(64),
    ERP_TENCENT_OCR_SECRET_ID: "synthetic", ERP_TENCENT_OCR_SECRET_KEY: "synthetic",
    ERP_LOCAL_STORAGE_DIR: ".erp-local-storage/e2e/review-runtime",
  });
  assert.equal(apiEnv.ERP_API_PORT, "8787");
  assert.equal(apiEnv.ERP_RUNTIME_MODE, "test");
  assert.equal(frontendEnv.VITE_ERP_API_BASE_URL, REVIEW_API);
  assert.equal(frontendEnv.VITE_ERP_RUNTIME_MODE, "test");
  assert.equal(apiEnv.ERP_TENCENT_OCR_SECRET_ID, "synthetic");
  assert.equal(apiEnv.ERP_LOCAL_STORAGE_DIR, ".erp-local-storage/e2e/review-runtime");
  assert.equal(frontendEnv.ERP_TENCENT_OCR_SECRET_KEY, undefined);
  for (const env of [apiEnv, frontendEnv]) {
    assert.equal(env.ERP_V1_DATABASE_URL, undefined);
    assert.equal(env.ERP_FIRST_RELEASE_SCOPE, undefined);
    assert.equal(env.VITE_ERP_RELEASE_COMMIT, undefined);
    assert.equal(env.ERP_RELEASE_TARGET, undefined);
    assert.notEqual(env.ERP_LOCAL_REVIEW_RUN, "f".repeat(64));
  }
  assert.notEqual(apiEnv.ERP_LOCAL_REVIEW_RUN, makePair().apiEnv.ERP_LOCAL_REVIEW_RUN);
  assert.deepEqual(localReviewSession(rootDir, frontendEnv), localReviewSession(rootDir, apiEnv));
});

test("standalone static preview, wrong host, port drift and production review builds fail closed", () => {
  const fixed = { host: "127.0.0.1", port: 4174, strictPort: true };
  for (const isPreview of [false, true]) {
    const plugin = enforceCompleteReviewPortPlugin({ isPreview });
    for (const override of [{ port: 4173 }, { host: "0.0.0.0" }, { strictPort: false }]) {
      const config = { command: "serve", server: fixed, preview: fixed, [isPreview ? "preview" : "server"]: { ...fixed, ...override } };
      assert.throws(() => plugin.configResolved(config), { code: "ERP_COMPLETE_REVIEW_PORT_REQUIRED" });
    }
  }
  assert.throws(() => enforceCompleteReviewPortPlugin({ isPreview: true }).configResolved({ command: "serve", preview: fixed }), /静态构建/);
  for (const target of ["staging", "review-site", ""]) assertReviewBuildTarget({ VITE_ERP_RELEASE_TARGET: target });
  for (const field of ["VITE_ERP_RUNTIME_MODE", "VITE_ERP_OPERATION_MODE"]) {
    for (const mode of ["strict", "server_required", " PRODUCTION "]) {
      assert.throws(() => assertReviewBuildTarget({ [field]: mode }), { code: "ERP_REVIEW_BUILD_TARGET_INVALID" });
    }
  }
  for (const env of [{ VITE_ERP_RELEASE_TARGET: "tencent-production" }, { VITE_ERP_RELEASE_TARGET: "other" },
    { VITE_ERP_RUNTIME_MODE: "Production", VITE_ERP_RELEASE_TARGET: "staging" }]) {
    assert.throws(() => assertReviewBuildTarget(env), { code: "ERP_REVIEW_BUILD_TARGET_INVALID" });
  }
});
