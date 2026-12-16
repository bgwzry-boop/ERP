import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { REVIEW_API, REVIEW_ORIGIN, reviewDigest, reviewWorktreeId } from "./localReviewRuntime.mjs";
import { readMeta, releasePolicy } from "./release-line-lib.mjs";

const localHealth = `${REVIEW_API}/health`;
const paths = ["/", "/src/main.jsx", "/src/complete-review-entry.jsx", "/src/navigation.js", "/src/App.jsx"];
const identityNames = {
  appId: "erp-app-id", kind: "erp-preview-kind", baseCommit: "erp-preview-base-commit", dirty: "erp-preview-dirty",
  worktree: "erp-preview-worktree", run: "erp-preview-run", state: "erp-preview-state",
};

function check(condition, message) {
  if (!condition) throw new Error(`本地预览核对失败，${message}。`);
}

function currentSource(rootDir) {
  const git = (...args) => execFileSync("git", args, {
    cwd: rootDir, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  check(realpathSync(git("rev-parse", "--show-toplevel")) === realpathSync(rootDir), "必须指定完整工作区根目录");
  const baseCommit = git("rev-parse", "HEAD");
  check(/^[a-f0-9]{40}$/.test(baseCommit), "未能取得工作区版本");
  return { worktree: reviewWorktreeId(rootDir), baseCommit, dirty: Boolean(git("status", "--porcelain=v1", "--untracked-files=all")) };
}

export function verifyLocalReviewResponses({ source, resources, healthHeaders, apiHealth }) {
  const html = resources["/"].text;
  const identity = Object.fromEntries(Object.entries(identityNames).map(([key, name]) => [key, readMeta(html, name)]));
  check(identity.appId === releasePolicy.previewAppId && identity.kind === "local-unreleased", "页面不是完整的本地修改稿");
  check(reviewDigest.test(identity.worktree) && identity.worktree === source.worktree, "4174 来自另一个工作区，请勿复用");
  check(identity.baseCommit === source.baseCommit && identity.dirty === String(source.dirty), "页面版本或修改标记与工作区不符");
  check(reviewDigest.test(identity.run) && reviewDigest.test(identity.state), "缺少本次启动或页面状态标记");
  for (const name of ["target", "version", "commit", "lock"]) {
    check(!readMeta(html, `erp-release-${name}`), "本地页面错误携带了服务器发布版本");
  }
  for (const path of paths) {
    const headers = resources[path].headers;
    check(/\bno-store\b/i.test(headers.get("cache-control") || ""), `${path} 未禁止缓存`);
    for (const [key, name] of Object.entries(identityNames)) {
      check(headers.get(`x-${name}`) === identity[key], `${path} 的 ${name} 与主页面不一致`);
    }
  }
  check(healthHeaders.get("x-erp-preview-worktree") === identity.worktree && healthHeaders.get("x-erp-preview-run") === identity.run,
    "8787 接口和 4174 页面不属于同一次启动");
  const runtime = apiHealth?.seed?.runtimeConfig;
  check(apiHealth?.status === "ok" && apiHealth.service === "erp-p0-api" && runtime?.mode === "test" && runtime.production === false
    && apiHealth.firstReleaseScope?.enabled === false, "8787 不是完整测试接口");
  const release = apiHealth.release;
  check(release?.ready === false && release.target === "unknown" && !release.commit && !release.lockDigest && !release.version,
    "8787 错误携带了服务器发布版本");
  return { ...identity, dirty: source.dirty, html, apiHealth, resources };
}

export async function assertLocalReviewPair({
  rootDir = process.cwd(), frontendBaseUrl = REVIEW_ORIGIN, apiHealthUrl = localHealth, timeoutMs = 5000, fetchImpl = fetch,
} = {}) {
  check([REVIEW_ORIGIN, `${REVIEW_ORIGIN}/`].includes(String(frontendBaseUrl)), "前端必须使用 http://127.0.0.1:4174");
  check(String(apiHealthUrl) === localHealth, "接口必须使用 http://127.0.0.1:8787/api/health");
  const get = async url => {
    const response = await fetchImpl(`${url}?identityCheck=${Date.now()}`, {
      cache: "no-store", redirect: "error", headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(timeoutMs),
    });
    check(response.status === 200 && !response.redirected, "页面或接口未直接返回 200");
    return { headers: response.headers, text: await response.text() };
  };
  const [pages, health] = await Promise.all([
    Promise.all(paths.map(async path => [path, await get(REVIEW_ORIGIN + path)])),
    get(localHealth),
  ]);
  return verifyLocalReviewResponses({
    source: currentSource(rootDir), resources: Object.fromEntries(pages),
    healthHeaders: health.headers, apiHealth: JSON.parse(health.text),
  });
}
