import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { assertCompleteReviewStaticIdentity } from "./completeReviewPreviewIdentity.mjs";
import { buildCompleteReviewApiEnv, buildCompleteReviewFrontendEnv } from "./completeReviewOcrEnv.mjs";
import { REVIEW_API, REVIEW_ORIGIN, reviewWorktreeId } from "./localReviewRuntime.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const reviewDir = fileURLToPath(new URL("../docs/prototypes/raw-material-roll-inventory-review/", import.meta.url));
const viteBin = fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url));
const apiEntry = fileURLToPath(new URL("../server/apiServer.mjs", import.meta.url));

export function pairedReviewEnvironments(directory = rootDir, env = process.env) {
  const baseEnv = { ...env };
  // Never inherit a release identity, remote data connection or another
  // checkout's Git settings into a local fixture and its browser bundle.
  for (const key of Object.keys(baseEnv)) {
    if (/^(?:VITE_|ERP_RELEASE_|ERP_LOCAL_REVIEW_|ERP_V1_|ERP_PRODUCTION_|ERP_FIRST_RELEASE_SCOPE|ERP_RAW_MATERIAL_FIRST_RELEASE|ERP_RUNTIME_STORAGE_|ERP_.*_STORE$|ERP_.*_DATABASE_URL$|DATABASE_URL$|PGURL$|GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$)/.test(key)) delete baseEnv[key];
  }
  const pair = {
    ERP_LOCAL_REVIEW_RUN: randomBytes(32).toString("hex"),
    ERP_LOCAL_REVIEW_WORKTREE: reviewWorktreeId(directory),
  };
  const apiEnv = {
    ...buildCompleteReviewApiEnv({ rootDir: directory, baseEnv }), ...pair,
    ERP_API_PORT: new URL(REVIEW_API).port, ERP_RUNTIME_MODE: "test",
  };
  const frontendEnv = buildCompleteReviewFrontendEnv({ baseEnv });
  for (const key of Object.keys(frontendEnv)) if (key.startsWith("ERP_")) delete frontendEnv[key];
  Object.assign(frontendEnv, pair, {
    VITE_ERP_API_BASE_URL: REVIEW_API, VITE_ERP_RUNTIME_MODE: "test",
    VITE_RAW_MATERIAL_FIRST_RELEASE: "false", NODE_ENV: "development",
  });
  return { apiEnv, frontendEnv };
}

function portIsFree(port) {
  return new Promise((resolvePort, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => { socket.destroy(); resolvePort(false); });
    socket.once("error", error => error.code === "ECONNREFUSED" ? resolvePort(true) : reject(error));
    socket.setTimeout(1500, () => socket.destroy(new Error("无法核实本地预览端口，请稍后重试。")));
  });
}

export async function assertReviewPortsFree(probe = portIsFree) {
  const ports = [REVIEW_ORIGIN, REVIEW_API].map(url => Number(new URL(url).port));
  const results = await Promise.all(ports.map(port => probe(port)));
  const occupied = ports.filter((_, index) => !results[index]);
  if (occupied.length) throw new Error(`端口 ${occupied.join("、")} 已被占用。未复用或停止现有服务。请在原工作区确认预览来源后再启动。`);
}

async function start() {
  await assertCompleteReviewStaticIdentity();
  await assertReviewPortsFree();
  const { apiEnv, frontendEnv } = pairedReviewEnvironments();
  const children = new Set();
  let stopping = false;
  function stop(exitCode) {
    if (stopping) return;
    stopping = true;
    process.exitCode = exitCode;
    for (const child of children) {
      if (child.pid && child.exitCode === null && child.signalCode === null && !child.killed) child.kill("SIGTERM");
    }
  }
  function launch(args, cwd, env) {
    const child = spawn(process.execPath, args, { cwd, stdio: "inherit", env });
    children.add(child);
    child.once("error", error => {
      console.error(`本地预览启动失败（${error.code || "unknown"}）。`);
      stop(1);
    });
    child.once("exit", (code, signal) => {
      children.delete(child);
      if (stopping) return;
      console.error(`预览的页面或接口意外退出（${signal || code || 0}），仅关闭本次启动的配套进程。`);
      stop(code || 1);
    });
  }
  process.once("SIGINT", () => stop(0));
  process.once("SIGTERM", () => stop(0));
  launch([apiEntry, "--mode", "test", "--local-fixture"], rootDir, apiEnv);
  // An occupied port can race the initial probe. Never expose the frontend
  // until the process that actually answered /health proves it is our peer.
  try {
    for (let attempt = 0; attempt < 150 && !stopping; attempt += 1) {
      const response = await fetch(`${REVIEW_API}/health`, { redirect: "error", signal: AbortSignal.timeout(5000) })
        .catch(error => { if (error.cause?.code !== "ECONNREFUSED") throw error; });
      if (!response) { await delay(200); continue; }
      await response.body?.cancel();
      if (!response.ok || response.headers.get("x-erp-preview-run") !== apiEnv.ERP_LOCAL_REVIEW_RUN ||
          response.headers.get("x-erp-preview-worktree") !== apiEnv.ERP_LOCAL_REVIEW_WORKTREE) {
        throw new Error("8787 未返回本次启动的接口身份，已取消启动页面。");
      }
      if (!stopping) launch([viteBin, "--host", "127.0.0.1", "--port", "4174", "--strictPort"], reviewDir, frontendEnv);
      return;
    }
    if (!stopping) throw new Error("本地接口未在规定时间内就绪，已取消启动页面。");
  } catch (error) {
    if (stopping) return;
    stop(1);
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
