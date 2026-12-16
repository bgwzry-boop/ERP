import { fileURLToPath } from "node:url";
import { COMPLETE_REVIEW_APP_ID, assertCompleteReviewStaticIdentity } from "./completeReviewPreviewIdentity.mjs";
import { assertLocalReviewPair } from "./localReviewPair.mjs";

await assertCompleteReviewStaticIdentity();
const { html, resources, apiHealth, baseCommit, worktree } = await assertLocalReviewPair({
  rootDir: fileURLToPath(new URL("../", import.meta.url)),
  frontendBaseUrl: process.env.ERP_COMPLETE_REVIEW_URL,
  apiHealthUrl: process.env.ERP_COMPLETE_REVIEW_API_HEALTH_URL,
  timeoutMs: 15000,
});
const legacyEntryResource = resources["/src/main.jsx"];
const reviewEntryResource = resources["/src/complete-review-entry.jsx"];
const navigationSource = resources["/src/navigation.js"].text;
const appSource = resources["/src/App.jsx"].text;
if (!html.includes("袋袋赢 ERP 完整评审稿")) throw new Error("Complete review title is missing");
if (!html.includes('/src/complete-review-entry.jsx')) throw new Error("Complete review HTML is not using its namespaced bootstrap entry");
if (!html.includes('name="erp-preview-kind" content="local-unreleased"')) throw new Error("Complete review HTML lacks its local unreleased marker");
if (!/name="erp-preview-state" content="[a-f0-9]{64}"/.test(html)) throw new Error("Complete review HTML lacks its local source-state digest");
if (!legacyEntryResource.text.includes("complete-review-entry.jsx")) throw new Error("Legacy shared bootstrap does not recover into the review entry");
if (!reviewEntryResource.text.includes(`establishLocalPreviewIdentity(\"${COMPLETE_REVIEW_APP_ID}\")`)) throw new Error("Namespaced review bootstrap lacks its fail-closed identity guard");

for (const marker of [
  "工作台",
  "订单管理",
  "原料管理",
  "生产车间",
  "成品库存",
  "财务管理",
  "基础资料",
  "系统管理",
  "payroll-attendance",
]) {
  if (!navigationSource.includes(marker)) throw new Error(`Complete review navigation marker is missing: ${marker}`);
}
if (!appSource.includes("pc-business-tree")) throw new Error("Complete review desktop shell marker is missing");
if (!appSource.includes("RawMaterialSupplierColorMappingDialog")) throw new Error("Complete review supplier color maintenance entry is missing");
if (!appSource.includes("master_data.raw_material_color.manage")) throw new Error("Complete review supplier color maintenance permission guard is missing");

console.log(`PASS complete review live preview: ${COMPLETE_REVIEW_APP_ID}; worktree ${worktree.slice(0, 12)}; commit ${baseCommit}; navigation verified; paired API ${apiHealth.status}`);
