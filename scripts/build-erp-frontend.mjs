import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";

// Unqualified repository builds are for reviewing the complete application.
// Never overwrite a declared production mode with the staging test profile.
export function selectFrontendBuild(env) {
  const target = String(env.VITE_ERP_RELEASE_TARGET ?? "").trim();
  const mode = String(env.VITE_ERP_RUNTIME_MODE ?? "").trim().toLowerCase();
  const formal = [mode, String(env.VITE_ERP_OPERATION_MODE ?? "").trim().toLowerCase()]
    .some(value => ["production", "strict", "server_required"].includes(value));
  if (target === "tencent-production" || formal) {
    if (target !== "tencent-production" || mode !== "production") {
      throw new Error("正式构建缺少正确的发布目标或运行模式，已停止。");
    }
    return "build:formal";
  }
  if (target && !["staging", "review-site"].includes(target)) throw new Error("无法识别 ERP 发布目标。");
  return "build:staging:full";
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const script = selectFrontendBuild({ ...loadEnv("production", process.cwd(), "VITE_"), ...process.env });
  const built = spawnSync("npm", ["run", script], { stdio: "inherit" });
  process.exitCode = built.status ?? 1;
}
