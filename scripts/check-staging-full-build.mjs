import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { frontendForReleaseTarget, readMeta } from "./release-line-lib.mjs";

export function checkStagingBuildScripts(scripts) {
  const stagingFull = scripts["build:staging:full"] ?? "";
  const stagingFirstRelease = scripts["build:staging:first-release"] ?? "";
  assert.equal(scripts["build:staging"], "npm run build:staging:full", "the default staging build must always select the full ERP profile");
  assert.match(stagingFull, /VITE_ERP_RUNTIME_MODE=test/);
  assert.match(stagingFull, /VITE_ERP_OPERATION_MODE=test/);
  assert.match(stagingFull, /VITE_ERP_API_BASE_URL=\/api/);
  assert.match(stagingFull, /VITE_ERP_STAGING_AUTH_BYPASS=true/);
  assert.match(stagingFull, /VITE_ERP_STAGING_PREVIEW_USER_ID=U-MANAGER-A/);
  assert.match(stagingFull, /VITE_RAW_MATERIAL_FIRST_RELEASE=false/);
  assert.doesNotMatch(stagingFull, /VITE_RAW_MATERIAL_FIRST_RELEASE=true|\bvite build\b|npm run build:formal\b/);
  assert.match(stagingFull, /npm --prefix docs\/prototypes\/raw-material-roll-inventory-review run build\s*&&\s*npm run staging-full-build:check$/);
  assert.match(stagingFirstRelease, /VITE_RAW_MATERIAL_FIRST_RELEASE=true/, "the explicit production-scope preview must remain separate from the full staging build");
}

// Check the artifacts selected by the complete entry, never unrelated chunks
// left over in the root dist or in a previous build's assets directory.
export function checkStagingFullBuild(rootDir) {
  const profile = frontendForReleaseTarget("staging");
  assert.ok(profile?.appId, "complete review identity must be configured");
  const webRoot = join(rootDir, profile.directory);
  const html = readFileSync(join(webRoot, "index.html"), "utf8");
  assert.equal(readMeta(html, "erp-app-id"), profile.appId, "wrong application in the review output");
  assert.notEqual(readMeta(html, "erp-release-target"), "tencent-production", "the review cannot carry a production identity");
  const entry = html.match(/<script\b[^>]*\bsrc=["']\/assets\/([\w.-]+\.js)["']/i)?.[1];
  assert.ok(entry, "complete-review bootstrap script missing");
  const readAsset = (name) => readFileSync(join(webRoot, "assets", name), "utf8");
  const bootstrap = readAsset(entry);
  assert.ok(bootstrap.includes(profile.appId) && bootstrap.includes("erpViewport"), "wrong application bootstrap");
  const desktop = bootstrap.match(/\.\/(App-[\w-]+\.js)["'`]/)?.[1];
  const mobile = bootstrap.match(/\.\/(FormalMobileEntry-[\w-]+\.js)["'`]/)?.[1];
  assert.ok(desktop && mobile, "complete review must import separate desktop and mobile entries");
  assert.ok(readAsset(mobile).length > 0, "missing mobile application");
  const workspace = readAsset(desktop);
  for (const view of ["shared-todos", "order-entry", "order-pool", "material-receiving", "roll-inventory", "production-tasks",
    "packing-labels", "outbound-delivery", "supplier-month-end", "customer-records", "sales-prices"]) {
    assert.ok(workspace.includes(view), `complete desktop build is missing ${view}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const project = fileURLToPath(new URL("../", import.meta.url));
  checkStagingBuildScripts(JSON.parse(readFileSync(join(project, "package.json"), "utf8")).scripts);
  checkStagingFullBuild(project);
  console.log("Staging full-build check passed: complete desktop and mobile entries, full navigation, and test-only authentication.");
}
