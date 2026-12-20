import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { costStage, findMaterialSource, physicalReturnRolls, statementSource } from "../docs/prototypes/raw-material-roll-inventory-review/src/rawMaterialSourceTrace.js";
import { normalizeRawMaterialInbound } from "../src/services/officeRawMaterialInboundNormalizer.js";

const receipt = normalizeRawMaterialInbound({
  id: "IN", supplierName: "合成供应商", deliveryNoteNo: "SYNTHETIC-202", status: "已贴标入库",
  sourceAttachmentIds: ["PAGE-1", "PAGE-2"], ocrPageCount: 2,
  ocrLines: [
    { lineId: "L1", sourcePageIndex: 0, sourceRowIndex: 1, sourceText: "第一行原文" },
    { lineId: "L2", sourcePageIndex: 1, sourceRowIndex: 5, sourceText: "第二页原文" },
    { lineId: "OLD", sourcePageIndex: 0, sourceRowIndex: null },
  ],
  rolls: [
    { id: "R3", ocrLineId: "L2", sourceLineRollIndex: 2, inventoryStatus: "可用", weightKg: 80 },
    { id: "R1", ocrLineId: "L1", sourceLineRollIndex: 0, inventoryStatus: "可用", weightKg: 70 },
    { id: "HISTORICAL", ocrLineId: "OLD" },
  ],
  rawMaterialSupplierReturnRecords: [
    { supplierReturnRecordId: "A", stockInboundId: "IN", sourceReturnInboundId: "OUT", rollId: "R3", status: "已退厂" },
    { supplierReturnRecordId: "B", stockInboundId: "IN", sourceReturnInboundId: "OTHER", rollId: "R1", status: "已退厂" },
    { supplierReturnRecordId: "C", stockInboundId: "IN", sourceReturnInboundId: "OUT", rollId: "R1", status: "已取消" },
  ],
});
const returned = { id: "OUT", supplierName: "合成供应商", documentDirection: "supplier_return", deliveryNoteNo: "RETURN-5" };
const records = [receipt, returned];
const match = { id: "MATCH", matchedInboundId: "IN", matchedRollId: "R3", matchingStatus: "matched", sourceRow: 7 };
const find = (rollId, list = records) => findMaterialSource(list, { inboundId: "IN", rollId });
assert.equal(find("R1").label, "第 1 页 · 第 2 行 · 行内第 1 卷");
assert.equal(find("R3").label, "第 2 页 · 第 6 行 · 行内第 3 卷");
assert.match(find("HISTORICAL").label, /行号未记录 · 行内卷序未记录/);
assert.ok(find("MISSING").error);
assert.ok(find("R1", [receipt, receipt]).error);
assert.ok(find("R1", [{ ...receipt, status: "已作废" }]).error);
assert.ok(find("R1", [{ ...receipt, projectionScope: "stock_only" }]).error);
assert.ok(find("R1", [{ ...receipt, rolls: [...receipt.rolls, receipt.rolls[1]] }]).error);
assert.equal(find("R3", [{ ...receipt, ocrLines: [...receipt.ocrLines, receipt.ocrLines[1]] }]).line, null);
assert.equal(statementSource({ lineType: "return", matchedInboundId: "IN" }), null);
assert.equal(statementSource({ matchingStatus: "candidate", matchedInboundId: "IN" }).candidate, true);
assert.equal(findMaterialSource(records, statementSource(match)).roll.id, "R3");
assert.ok(findMaterialSource(records, { inboundId: "OUT" }).error);
assert.deepEqual(physicalReturnRolls(records, "OUT").map(item => item.rollId), ["R3"]);
assert.equal(costStage({}), "暂无消耗确认");
assert.equal(costStage({ rawMaterialConsumptionRecords: [{}] }), "未生成成本");
assert.equal(costStage({ costAllocationReviewStatus: "待成本复核", costAllocationStatus: "已生成" }), "待成本复核");

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const base = "docs/prototypes/raw-material-roll-inventory-review/src";
const fixture = `
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { SupplierReviewFacts } from "./src/features/raw-materials/SupplierSettlementActions.jsx";
import { StatementSourceLink } from "./${base}/MaterialSourceDrawer.jsx";
const record = { rows: [${JSON.stringify(match)}, {id:"EMPTY"}, {id:"MISS",matchedInboundId:"IN",matchedRollId:"BAD",matchingStatus:"candidate"}], adjustments:[{id:"RETURN",sourceReturnInboundId:"OUT"}] };
const formal = { authState:{authenticated:true,session:{accessToken:"synthetic-only"}},operatorId:"TEST",data:{rawMaterialInbounds:${JSON.stringify(records)}},meta:{collections:{rawMaterialInbounds:{hasLoaded:true}}} };
function Harness(){
  const [permissions,setPermissions]=useState(["raw_material.inbound.read","attachment.view"]);
  window.setPermissions=setPermissions;
  return <main className="supplier-source-review"><input aria-label="筛选"/><SupplierReviewFacts record={record}
    renderSource={row=><StatementSourceLink formal={{...formal,permissionContext:{actionPermissions:permissions}}} row={row}/>} /></main>
}
createRoot(document.getElementById("app")).render(<Harness/>);`;
const bundle = await build({ stdin: {contents: fixture, resolveDir: root, loader:"jsx"}, bundle:true, write:false, format:"iife",
  jsx:"automatic", loader:{".css":"empty"}, define:{"import.meta.env":'{"VITE_ERP_API_BASE_URL":"/api"}'}, logLevel:"silent",
  plugins:[{name:"one-react", setup(b){b.onResolve({filter:/^(react|react-dom)(\/.*)?$/},args=>({path:require.resolve(args.path)}));}}] });
const browser = await chromium.launch({ headless:true });
try {
  const page = await browser.newPage({viewport:{width:1150,height:800}});
  page.setDefaultTimeout(4500);
  const errors = [], requests = [];
  page.on("pageerror", err => errors.push(err.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") return route.fulfill({contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'});
    requests.push([route.request().method(), url.pathname]);
    return route.fulfill({status:200,contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20"/></svg>'});
  });
  await page.goto("http://materials.test/");
  for(const path of ["src/styles/tokens.css", base+"/styles.css", base+"/material-source-drawer.css","src/styles/features/raw-material-source-evidence.css"]) {
    await page.addStyleTag({content:await readFile(root+path,"utf8")});
  }
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const button = name => page.getByRole("button",{name,exact:true});
  await page.locator("summary").click();
  await page.getByLabel("筛选").fill("保留查询");
  const drawer = page.locator("dialog.material-source-drawer");
  await button("查送货单").click();
  await drawer.waitFor();
  assert.match(await drawer.innerText(),/SYNTHETIC-202[\s\S]*第 2 页 · 第 6 行 · 行内第 3 卷[\s\S]*第二页原文/);
  assert.equal(await drawer.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await button("查看原单（2页）").click();
  await page.getByAltText("原单照片，第 2 页").waitFor();
  assert.deepEqual(requests,[["GET","/api/attachments/PAGE-2/content"]]);
  await page.keyboard.press("Escape");
  await page.locator("dialog.raw-material-source-dialog").waitFor({state:"hidden"});
  assert.equal(await drawer.isVisible(),true);
  await page.keyboard.press("Escape");
  await drawer.waitFor({state:"hidden"});
  assert.equal(await page.evaluate(()=>document.activeElement.textContent),"查送货单");
  assert.equal(await page.getByLabel("筛选").inputValue(),"保留查询");
  await button("核对候选送货单").click();
  assert.match(await drawer.innerText(),/找不到唯一对应的卷码/);
  assert.doesNotMatch(await drawer.innerText(),/SYNTHETIC-202/);
  await button("关闭").click();
  await button("查退货单").click();
  assert.match(await drawer.innerText(),/RETURN-5/);
  await drawer.locator(".material-source-roll").click();
  assert.match(await drawer.innerText(),/第二页原文/);
  await button("返回退货单").click();
  await button("关闭").click();
  await page.evaluate(()=>window.setPermissions(["raw_material.inbound.read"]));
  await button("查送货单").click();
  await drawer.getByText("无权查看原单照片").waitFor();
  await page.evaluate(()=>window.setPermissions([]));
  await drawer.waitFor({state:"hidden"});
  assert.equal(await button("查送货单").count(),0);
  assert.deepEqual(errors,[]);
  assert.equal(requests.length,1);
  console.log("PASS 卷料来源、退厂关联、原图第二页、缺失和越权、关闭返回及成本阶段（隔离数据）");
} finally { await browser.close(); }
