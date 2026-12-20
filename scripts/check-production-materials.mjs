import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const src = "docs/prototypes/raw-material-roll-inventory-review/src";
const shell = await readFile(root + src + "/BusinessWorkspaces.jsx", "utf8");
assert.equal(shell.match(/<ProductionMaterials formal=\{formal\} selected=\{selected\}/g)?.length, 2);
const fixture = `
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { ProductionMaterials } from "./${src}/ProductionMaterials.jsx";
const base = { id:"IN", deliveryNoteNo:"SLIP-01", rolls:[{id:"R",weightKg:40}],
  rawMaterialIssueRecords:[
    { productionTaskId:"A", issueRecordId:"I1", rollId:"R", issuedWeightKg:90, consumptionStatus:"已转挂" },
    { productionTaskId:"B", issueRecordId:"I2", rollId:"R", issuedWeightKg:40 },
    { productionTaskId:"A", issueRecordId:"CONFLICT", productionTaskOrderLineId:"OTHER", rollId:"R" },
    { productionTaskId:"A", issueRecordId:"I3", rollId:"R3", issuedQuantity:1 },
    { productionTaskId:"A", issueRecordId:"DUPLICATE", rollId:"R" },
    { productionTaskId:"B", issueRecordId:"DUPLICATE", rollId:"R" },
  ],
  rawMaterialConsumptionRecords:[
    { productionTaskId:"A", issueRecordId:"I1", rollId:"R", consumptionRecordId:"A-C1", consumedWeightKg:38 },
    { issueRecordId:"I1", rollId:"R", consumptionRecordId:"A-C2", consumedWeightKg:12 },
    { productionTaskId:"B", issueRecordId:"I2", rollId:"R", consumptionRecordId:"B-C1", consumedWeightKg:7 },
    { productionTaskId:"A", issueRecordId:"I1", rollId:"OTHER", consumptionRecordId:"WRONG", consumedWeightKg:55 },
  ]};
const items=[base,{id:"IN-2",rawMaterialIssueRecords:[{productionTaskId:"A",issueRecordId:"I4",rollId:"R4",issuedWeightKg:12}]},
  {...base,id:"VOID",status:"已作废",rawMaterialIssueRecords:[{productionTaskId:"A",issueRecordId:"VOID-ID",rollId:"R"}]}];
window.reads=[];
const readCollection = async key => {window.reads.push(key); return {source:"api",complete:!window.fail,items}};
function Harness(){
  const [task,setTask]=useState("A"),[allowed,allow]=useState(true);window.setTask=setTask;window.allow=allow;
  const formal={actions:{readCollection},authState:{session:{accessToken:"SYNTHETIC"}},
    permissionContext:{actionPermissions:allowed?["production.read","raw_material.inbound.read"]:["production.read","raw_material.stock.read"]},
    meta:{collections:{rawMaterialInbounds:{hasLoaded:true}}},data:{rawMaterialInbounds:items}};
  return <ProductionMaterials selected={{id:task,sourceTask:{productionTaskId:task,orderLineId:"L"}}} formal={formal}/>;
}
createRoot(document.getElementById("app")).render(<Harness/>);`;
const bundle = await build({stdin:{contents:fixture,resolveDir:root,loader:"jsx"},bundle:true,write:false,format:"iife",
  jsx:"automatic",loader:{".css":"empty"},define:{"import.meta.env":"{}"},logLevel:"silent",
  plugins:[{name:"one-react",setup(b){b.onResolve({filter:/^(react|react-dom)(\/.*)?$/},args=>({path:require.resolve(args.path)}));}}]});
const browser=await chromium.launch({headless:true});
try {
  const page=await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors=[];
  page.on("pageerror",err=>errors.push(err.message));
  await page.setContent('<div id="app"></div>');
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const toggle=page.locator("#app > details > summary");
  const body=page.locator("body");
  await toggle.waitFor();
  assert.deepEqual(await page.evaluate(()=>window.reads),[]);
  await toggle.click();
  await page.getByText("A-C1",{exact:false}).first().waitFor();
  const text=await body.innerText();
  for (const fact of ["已转挂","A-C1","A-C2","领用 1 件","I4","未查到本次领料","需核对原单"]) assert.ok(text.includes(fact),fact);
  assert.doesNotMatch(text,/B-C1|I2|WRONG|CONFLICT|VOID-ID|DUPLICATE/);
  await page.getByText("查卷料原单").first().click();
  await page.locator("dialog summary").click();
  assert.match(await page.locator("dialog").innerText(),/SLIP-01[\s\S]*A-C2/);
  assert.doesNotMatch(await page.locator("dialog").innerText(),/B-C1|WRONG/);
  await page.keyboard.press("Escape");
  await page.evaluate(()=>window.setTask("B"));
  await page.locator("#app > details:not([open])").waitFor();
  await toggle.click();
  await page.getByText(/B-C1/).waitFor();
  assert.doesNotMatch(await body.innerText(),/A-C1/);
  await page.evaluate(()=>window.allow(false));
  await page.locator("#app > details:not([open])").waitFor();
  await toggle.click();
  await page.getByText(/无权查看任务/).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.reads),["rawMaterialInbounds","rawMaterialInbounds"]);
  await page.evaluate(()=>{window.setTask("C");window.fail=true;window.allow(true);});
  await page.locator("#app > details:not([open])").waitFor();
  await toggle.click();
  await page.getByRole("alert").waitFor();
  await page.evaluate(()=>{window.fail=false;});
  await page.getByText("重新读取").click();
  await page.getByText("未查到本任务的领料记录。").waitFor();
  assert.deepEqual(errors,[]);
  console.log("PASS 生产任务用料按需读取、转挂及分次消耗、多原单、越权、查询失败重试与无记录。");
} finally { await browser.close(); }
