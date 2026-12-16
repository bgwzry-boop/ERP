import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

export const REVIEW_ORIGIN = "http://127.0.0.1:4174";
export const REVIEW_API = "http://127.0.0.1:8787/api";
export const reviewDigest = /^[a-f0-9]{64}$/;

// Only an opaque identifier goes over HTTP. In particular, two linked worktrees
// with the same HEAD and the same dirty filenames must still be distinguishable.
export function reviewWorktreeId(rootDir) {
  return createHash("sha256").update("erp-local-review-worktree-v1\0").update(realpathSync(rootDir)).digest("hex");
}

export function localReviewSession(rootDir, env = process.env) {
  const run = env.ERP_LOCAL_REVIEW_RUN;
  const worktree = reviewWorktreeId(rootDir);
  if (!reviewDigest.test(run ?? "") || env.ERP_LOCAL_REVIEW_WORKTREE !== worktree) {
    throw Object.assign(new Error("本地完整预览必须由本工作区的 npm run review:dev 同时启动页面和接口。"), {
      code: "ERP_LOCAL_REVIEW_PAIR_REQUIRED",
    });
  }
  return { run, worktree };
}

// Called only from the CLI's test-only --local-fixture entry. Keep these headers
// off the business routes and out of staging/production health responses.
export function bindLocalReviewHealth(server, session) {
  server.prependListener("request", (request, response) => {
    if (request.method !== "GET" || request.url?.split("?")[0] !== "/api/health") return;
    response.setHeader("x-erp-preview-run", session.run);
    response.setHeader("x-erp-preview-worktree", session.worktree);
    response.setHeader("cache-control", "no-store");
  });
}
