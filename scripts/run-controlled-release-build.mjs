#!/usr/bin/env node

import { resolve, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  inspectControlledGitState,
  readControlledReleaseLock,
  verifyControlledReleaseLock,
} from "./controlled-release-lock-lib.mjs";

import {
  checkCandidateRelease, checkLiveIdentity, frontendForReleaseTarget, readFrontendRelease,
} from "./release-line-lib.mjs";

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runCli();

async function runCli() {
  try {
    const options = parseArgs(process.argv.slice(2));
    const lock = readControlledReleaseLock(options.lock);
    const verification = verifyControlledReleaseLock({
      lock,
      expectedCommit: options.expectedCommit,
      expectedTarget: options.expectedTarget,
      gitState: inspectControlledGitState(options.rootDir),
    });
    if (!verification.ready) {
      process.stdout.write(`${JSON.stringify(verification)}\n`);
      process.exitCode = 2;
      return;
    }
    const line = await checkCandidateRelease({ rootDir: options.rootDir, candidateCommit: options.expectedCommit, candidateBranch: lock.branch, target: options.expectedTarget, stagingRecovery: lock.stagingRecovery });
    if (!line.ready) { process.stdout.write(`${JSON.stringify(line)}\n`); process.exitCode = 2; return; }
    const { script, env } = planControlledFrontendBuild(verification.release);
    const result = spawnSync("npm", ["run", script], { cwd: options.rootDir, stdio: "inherit", env });
    if (result.status !== 0) { process.exitCode = 2; return; }
    const artifact = verifyControlledFrontendArtifact(options.rootDir, verification.release);
    process.stdout.write(`${JSON.stringify(artifact)}\n`);
    process.exitCode = artifact.ready ? 0 : 2;
  } catch {
    process.stderr.write("Controlled release build failed without exposing repository or lock paths.\n");
    process.exitCode = 1;
  }
}

export function planControlledFrontendBuild(release, baseEnv = process.env) {
  const frontend = frontendForReleaseTarget(release.target);
  if (!frontend) throw new Error("Unknown or ambiguous release frontend.");
  const formal = release.target === "tencent-production";
  return {
    ...frontend,
    env: {
      ...baseEnv,
      VITE_ERP_RELEASE_TARGET: release.target,
      VITE_ERP_RELEASE_COMMIT: release.commit,
      VITE_ERP_RELEASE_VERSION: release.version,
      VITE_ERP_RELEASE_LOCK_DIGEST: release.digest,
      VITE_ERP_RELEASE_BUILT_AT: new Date().toISOString(),
      VITE_ERP_RUNTIME_MODE: formal ? "production" : "test",
      VITE_ERP_OPERATION_MODE: formal ? "strict" : "test",
      VITE_ERP_API_BASE_URL: "/api",
      VITE_RAW_MATERIAL_FIRST_RELEASE: formal ? "true" : "false",
      VITE_ERP_STAGING_AUTH_BYPASS: formal ? "false" : "true",
      VITE_ERP_STAGING_PREVIEW_USER_ID: formal ? "" : "U-MANAGER-A",
    },
  };
}

export function verifyControlledFrontendArtifact(rootDir, release) {
  const frontend = frontendForReleaseTarget(release.target);
  const other = frontendForReleaseTarget(release.target === "tencent-production" ? "staging" : "tencent-production");
  if (!frontend || !other) return { ready: false, reason: "unknown-frontend" };
  const readIndex = (profile) => {
    const index = join(rootDir, profile.directory, "index.html");
    return existsSync(index) ? readFileSync(index, "utf8") : "";
  };
  const html = readIndex(frontend);
  const checks = checkLiveIdentity({ pageOk: Boolean(html), html, release: readFrontendRelease(html) },
    release, { requireApi: false });
  const failed = checks.filter((item) => !item.ready).map((item) => item.key);
  // Do not delete previous builds. Refuse to hand off two shells that carry
  // the same lock, including a remnant of the previous dual-build process.
  if (readFrontendRelease(readIndex(other)).digest === release.digest) failed.push("duplicate-frontend-lock");
  return { ready: failed.length === 0, target: release.target, appId: frontend.appId, failed };
}

function parseArgs(args) {
  const options = { rootDir: process.cwd(), lock: "", expectedCommit: "", expectedTarget: "" };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (["--root-dir", "--lock", "--expected-commit", "--expected-target"].includes(arg)) {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value.`);
      const key = { "--root-dir": "rootDir", "--lock": "lock", "--expected-commit": "expectedCommit", "--expected-target": "expectedTarget" }[arg];
      options[key] = key === "rootDir" || key === "lock" ? resolve(value) : value;
      index += 1;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      process.stdout.write("Usage: node scripts/run-controlled-release-build.mjs --lock <path> --expected-target <target> --expected-commit <full-sha> [--root-dir <checkout>]\n");
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.lock || !options.expectedCommit || !options.expectedTarget) throw new Error("Lock, target and commit are required.");
  return options;
}
