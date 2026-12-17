import assert from "node:assert/strict";
import test from "node:test";
import { selectFrontendBuild } from "./build-erp-frontend.mjs";
import { guardWorkbenchDocument } from "./guardWorkbenchPreview.mjs";
import { reserveReviewPort } from "./reserveReviewPort.mjs";
import rootConfig, { requireExplicitRootWorkbenchPreviewAccessPlugin } from "../vite.config.mjs";

function navigate(url, headers = {}, verify = async () => {}, method = "GET") {
  const result = { headers: {}, next: false };
  const response = {
    setHeader(name, value) { result.headers[name] = value; },
    end(text) { result.body = text; result.status = this.statusCode; },
  };
  return guardWorkbenchDocument(verify)({ url, headers, method }, response, () => { result.next = true; }).then(() => result);
}

test("root development server and static preview both intercept all HTML entry points", async () => {
  const plugin = requireExplicitRootWorkbenchPreviewAccessPlugin();
  assert.equal(typeof plugin.configureServer, "function");
  assert.equal(plugin.configurePreviewServer, plugin.configureServer);
  for (const url of ["/", "/index.html", "/orders/123", "/docs/prototypes/old/index.html", "/old.html?internalWorkbench=1"]) {
    for (const headers of [{ accept: "text/html" }, { accept: "*/*" }, { "sec-fetch-mode": "navigate" }]) {
      const { status, headers: output } = await navigate(url, headers);
      assert.equal(status, 307, url);
      assert.equal(output.location, "http://127.0.0.1:4174/?source=review-guard");
      assert.equal(output["cache-control"], "no-store");
    }
  }
  const { headers } = await navigate("/index.html?filter=red&erpRelease=old&internalWorkbench=0");
  assert.equal(headers.location, "http://127.0.0.1:4174/?filter=red&source=review-guard");
  const refusal = await navigate("/", {}, async () => { throw new Error("wrong worktree"); });
  assert.equal(refusal.status, 503);
  assert.equal(refusal.headers.location, undefined);
  assert.match(refusal.body, /已停止跳转/);
});

test("explicit internal tests, modules, assets and API traffic keep working", async () => {
  for (const path of ["/?internalWorkbench=1", "/index.html?internalWorkbench=1", "/src/main.jsx", "/@vite/client", "/api/health", "/assets/style.css"]) {
    assert.equal((await navigate(path, { accept: "*/*" })).next, true, path);
  }
  assert.equal((await navigate("/api/login", { accept: "text/html" }, undefined, "POST")).next, true);
});

test("dev and static preview ports cannot drift onto the complete review address", () => {
  const plugin = reserveReviewPort();
  for (const key of ["preview","server"]) {
    const config = { command: "serve", server: {}, preview: {} };
    config[key].port = 4174;
    assert.throws(() => plugin.configResolved(config), { code: "ERP_COMPLETE_REVIEW_PORT_RESERVED" });
    config[key].port = 4173;
    plugin.configResolved(config);
    assert.equal(config[key].strictPort, true);
  }
});

test("ordinary builds choose the complete ERP. Production cannot inherit test login", () => {
  assert.equal(selectFrontendBuild({}), "build:staging:full");
  assert.equal(selectFrontendBuild({ VITE_ERP_RELEASE_TARGET: "staging" }), "build:staging:full");
  const formal = { VITE_ERP_RELEASE_TARGET: "tencent-production", VITE_ERP_RUNTIME_MODE: "production" };
  assert.equal(selectFrontendBuild(formal), "build:formal");
  assert.throws(() => selectFrontendBuild({ ...formal, VITE_ERP_RUNTIME_MODE: "test" }));
  assert.throws(() => selectFrontendBuild({ ...formal, VITE_ERP_RELEASE_TARGET: "review-site" }));
  assert.throws(() => selectFrontendBuild({ VITE_ERP_RUNTIME_MODE: "strict" }));
  assert.throws(() => selectFrontendBuild({ VITE_ERP_OPERATION_MODE: "strict" }));
  assert.throws(() => selectFrontendBuild({ VITE_ERP_RUNTIME_MODE: "server_required" }));
  const prior = process.env.VITE_ERP_RELEASE_TARGET;
  try {
    process.env.VITE_ERP_RELEASE_TARGET = "staging";
    assert.throws(() => rootConfig({ mode: "test", command: "build" }), /根工作台/);
  } finally {
    if (prior === undefined) delete process.env.VITE_ERP_RELEASE_TARGET;
    else process.env.VITE_ERP_RELEASE_TARGET = prior;
  }
});
