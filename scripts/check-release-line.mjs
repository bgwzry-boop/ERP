#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertLocalReviewPair } from "./localReviewPair.mjs";
import { REVIEW_API } from "./localReviewRuntime.mjs";
import { inspectRepositoryLine, checkStagingBaseline, inspectMainWorkspace, check, reportFromChecks } from "./release-line-lib.mjs";

export async function buildReleaseLineReport(options = {}) {
  const rootDir = options.rootDir ?? process.cwd();
  const { remote, report } = inspectRepositoryLine({ rootDir, candidateCommit: options.candidate, candidateBranch: options.candidateBranch, target: options.target });
  const baseline = await checkStagingBaseline(remote);
  const checks = [...report.checks, ...baseline.checks];
  if (options.expectedCommit) checks.push(check("expected-baseline", "发布事件提交与当前基线一致", remote.canonicalCommit === options.expectedCommit));
  let main;
  if (options.scope !== "repository") {
    main = inspectMainWorkspace(rootDir, options.mainDir, remote.canonicalCommit);
    checks.push(...main.report.checks);
  }
  if (options.previewUrl) {
    try {
      const origin = new URL(REVIEW_API).origin;
      const apiHealthUrl = [origin, `${origin}/`].includes(options.previewApiUrl) ? undefined : options.previewApiUrl;
      await assertLocalReviewPair({ rootDir: options.previewRoot || rootDir, frontendBaseUrl: options.previewUrl, apiHealthUrl, timeoutMs: 15000 });
      checks.push(check("preview-pair", "本地完整预览、源工作区、提交、修改状态和同次启动的测试接口一致", true));
    } catch (error) {
      const reason = error.message?.startsWith("本地预览核对失败") ? error.message : "无法核对本地预览和配套接口";
      checks.push(check("preview-pair", reason, false));
    }
  }
  return reportFromChecks("release_line", checks, { checkedAt: new Date().toISOString(), canonicalCommit: remote.canonicalCommit ?? "", release: baseline.release, localWorkspaceChecked: Boolean(main), previewChecked: Boolean(options.previewUrl) });
}
export function parseReleaseLineArgs(args) {
  const options = { scope: "local", rootDir: process.cwd(), target: "staging" };
  const fields = { "--scope": "scope", "--root-dir": "rootDir", "--main-dir": "mainDir", "--preview-url": "previewUrl", "--preview-api-url": "previewApiUrl", "--preview-root": "previewRoot", "--expected-commit": "expectedCommit", "--candidate": "candidate", "--candidate-branch": "candidateBranch", "--target": "target" };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--json") { options.json = true; continue; }
    if (!fields[arg] || !args[index + 1] || args[index + 1].startsWith("--")) throw new Error("Invalid release check arguments.");
    options[fields[arg]] = args[++index];
  }
  if (!["local", "repository"].includes(options.scope) || !["staging", "review-site", "tencent-production"].includes(options.target)) throw new Error("Invalid release check scope or target.");
  if (Boolean(options.candidate) !== Boolean(options.candidateBranch)) throw new Error("Candidate commit and branch are required together.");
  return options;
}
export function formatReleaseLineReport(report) {
  return [`版本统一检查：${report.ready ? "通过" : "阻断"}`, ...report.checks.map((item) => `- ${item.label}：${item.ready ? "通过" : "未通过"}`), `通过 ${report.summary.passedCount}/${report.summary.totalCount}`, ""].join("\n");
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseReleaseLineArgs(process.argv.slice(2));
    const report = await buildReleaseLineReport(options);
    process.stdout.write(options.json ? `${JSON.stringify(report)}\n` : formatReleaseLineReport(report));
    process.exitCode = report.ready ? 0 : 2;
  } catch { process.stderr.write("版本核对失败；请检查参数、仓库及网络。未修改分支或部署。\n"); process.exitCode = 1; }
}
