import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";

// Bundle the real entry, URL and origin checks. Only the business components
// are replaced. Every request is fulfilled here, with no listener or API.
const review = "bagwin-complete-review-4174";
const formal = "bagwin-formal-workbench-root";
const fixture = "https://erp-entry.invalid/";
const first = { target: "staging", version: "v1", commit: "a".repeat(40), lock: "1".repeat(64) };
const second = { ...first, version: "v2", commit: "b".repeat(40), lock: "2".repeat(64) };

async function bundle(release = {}) {
  const env = {
    VITE_ERP_RELEASE_TARGET: release.target,
    VITE_ERP_RELEASE_COMMIT: release.commit,
    VITE_ERP_RELEASE_VERSION: release.version,
    VITE_ERP_RELEASE_LOCK_DIGEST: release.lock,
  };
  const { outputFiles } = await build({
    entryPoints: ["docs/prototypes/raw-material-roll-inventory-review/src/complete-review-entry.jsx"],
    bundle: true, write: false, format: "iife",
    define: { "import.meta.env": JSON.stringify(env), "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "isolated-entry",
      setup(builder) {
        builder.onResolve({ filter: /^(\.\/App\.jsx|\.\/FormalMobileEntry\.jsx|.*\.css)$/ }, args => ({ path: args.path, namespace: "fixture" }));
        builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: 'export function App(){return "desktop-shell"} export function FormalMobileEntry(){return "phone-shell"}',
        }));
      },
    }],
  });
  return outputFiles[0].text;
}

const bundles = await Promise.all([bundle(first), bundle(second), bundle()]);
function html(release, local = {}) {
  const tags = (values, prefix) => Object.entries(values).map(([key, value]) => `<meta name="erp-${prefix}-${key}" content="${value}">`).join("");
  return `<!doctype html><html data-erp-app-id="${review}"><head><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="erp-app-id" content="${review}">${tags(release, "release")}${tags(local, "preview")}
    </head><body><div id="root"></div><script src="/entry.js"></script></body></html>`;
}

const browser = await chromium.launch({ headless: true });
const errors = [];
let current = html(first), script = bundles[0], navigations = 0;
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 820 } });
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(4000);
  await page.addInitScript(() => Object.defineProperty(navigator, "userAgentData", { value: { mobile: !location.search.includes("computer=1") } }));
  await page.route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== new URL(fixture).origin || request.method() !== "GET") {
      errors.push("Unexpected request " + url.origin);
      return route.abort();
    }
    if (url.pathname === "/entry.js") return route.fulfill({ contentType: "text/javascript", body: script });
    if (request.isNavigationRequest()) navigations++;
    return route.fulfill({ contentType: "text/html", body: current });
  });
  const open = (extra = "") => page.goto(fixture + "?item=12&item=13&erpRelease=stale&erpViewport=desktop&erpViewport=mobile" + extra + "#roll-inventory");
  const event = type => page.evaluate(type => window.dispatchEvent(new PageTransitionEvent(type, { persisted: true })), type);
  const verify = async (family, token) => {
    await expect(page.locator("#root")).toHaveText(family === "mobile" ? "phone-shell" : "desktop-shell");
    await expect(page).toHaveURL(url => url.searchParams.get("erpRelease") === token && !url.searchParams.has("erpIdentityRetry"));
    const url = new URL(page.url());
    assert.deepEqual(url.searchParams.getAll("erpViewport"), [family]);
    assert.deepEqual(url.searchParams.getAll("item"), ["12", "13"]);
    assert.equal(url.hash, "#roll-inventory");
  };
  await open("&computer=1");
  await verify("desktop", first.commit);

  // Exercise Chrome's real cancellation path, not just a stubbed location.replace.
  await page.evaluate(() => {
    const draft = document.createElement("textarea");
    document.body.append(draft);
    window.addEventListener("beforeunload", event => {
      if (draft.value === draft.defaultValue) return;
      event.preventDefault();
      event.returnValue = "";
    });
  });
  const draft = page.getByRole("textbox");
  await draft.click();
  await draft.fill("3037 红 500 个 黄松");
  const dialogs = [];
  const stay = async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); };
  page.on("dialog", stay);
  const update = page.getByRole("button", { name: "更新页面" });
  const recheck = async () => {
    const result = page.waitForResponse(response => new URL(response.url()).searchParams.has("erpIdentityCheck"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await (await result).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const priorNavigations = navigations;
  current = html(second);
  script = bundles[1];
  await recheck();
  await expect(update).toBeVisible();
  await recheck();
  await recheck();
  assert.deepEqual(dialogs, ["beforeunload"], "declining an automatic refresh must suppress repeat prompts");
  assert.equal(navigations, priorNavigations);
  await expect(draft).toHaveValue("3037 红 500 个 黄松");
  current = html(first);
  script = bundles[0];
  await recheck();
  await expect(update).toHaveCount(0);
  await expect(draft).toHaveValue("3037 红 500 个 黄松");
  current = html(second);
  script = bundles[1];
  await recheck();
  await expect(update).toBeVisible();
  assert.deepEqual(dialogs, ["beforeunload", "beforeunload"], "a later release must still be detected");
  await draft.evaluate(field => { field.defaultValue = field.value; });
  await update.click();
  await verify("desktop", second.commit);
  await expect(update).toHaveCount(0);
  assert.equal(navigations, priorNavigations + 1);
  page.off("dialog", stay);

  current = html(first);
  script = bundles[0];
  await open();
  await verify("mobile", first.commit);
  await event("pagehide");
  await page.setViewportSize({ width: 768, height: 820 });
  await event("pageshow");
  await verify("desktop", first.commit);
  await event("pagehide");
  await event("pageshow");
  await page.setViewportSize({ width: 767, height: 820 });
  await verify("mobile", first.commit);

  // The request issued before suspension must not block the new origin check.
  await page.evaluate(() => {
    const realFetch = window.fetch;
    window.fetch = (_url, options) => {
      window.fetch = realFetch;
      window.oldRequest = options.signal;
      return new Promise(() => {});
    };
    window.dispatchEvent(new Event("focus"));
  });
  await event("pagehide");
  assert.equal(await page.evaluate(() => window.oldRequest.aborted), true);
  current = html(second);
  script = bundles[1];
  await event("pageshow");
  await verify("mobile", second.commit);

  const local = { kind: "local-unreleased", state: "c".repeat(64), worktree: "d".repeat(64), run: "e".repeat(64) };
  current = html({}, local);
  script = bundles[2];
  await open();
  await verify("mobile", local.state);
  const newerRun = "f".repeat(64);
  current = html({}, { ...local, run: newerRun });
  await event("pagehide");
  await event("pageshow");
  await expect(page.locator('meta[name="erp-preview-run"]')).toHaveAttribute("content", newerRun);
  await verify("mobile", local.state);

  script = bundles[0];
  const valid = html(first);
  const appMeta = `<meta name="erp-app-id" content="${review}">`;
  for (const invalid of [
    valid.replace(appMeta, ""),
    valid.replace(appMeta, appMeta + appMeta),
    valid.replace(review, formal),
    valid.replace(first.lock, second.lock),
    valid.replace("staging", "tencent-production"),
  ]) {
    current = invalid;
    const before = navigations;
    await open();
    await expect(page.getByRole("alert")).toContainText("版本不一致");
    await expect(page.locator("#root")).toBeEmpty();
    assert.equal(navigations - before, 2, "an invalid entry must make exactly one automatic retry");
    assert.equal(new URL(page.url()).hash, "#roll-inventory");
  }
  current = valid;
  await page.getByRole("link", { name: "重新打开" }).click();
  await verify("mobile", first.commit);
  assert.deepEqual(errors, []);
  console.log("PASS isolated ERP entry: cancelled draft refresh, rollback and manual update, stale URL, back/forward restore, viewport crossing, suspended request, changed release and local run, conflicting HTML and bounded retry");
} finally {
  await browser.close();
}
