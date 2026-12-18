// 挂载级回归：两个真实的 useReceivingData + FormalReceivingWorkspace 实例，
// 用 esbuild 打包 + 无头 Chromium 的 setContent 运行；不依赖 4174，也不联网。
const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const {createRequire}=require('node:module');const {pathToFileURL}=require('node:url');
const root=path.resolve(process.argv[2]);const req=createRequire(path.join(root,'package.json'));const esbuild=req('esbuild');const {chromium}=req('playwright');
(async()=>{
const {buildRawMaterialInboundDraftFromOcr}=await import(pathToFileURL(path.join(root,'server/services/rawMaterialOcrParserService.mjs')).href);
const cells=rows=>rows.flatMap((row,y)=>row.map((text,x)=>({text,rowTl:y,rowBr:y,colTl:x,colBr:x,confidence:98})));
const records={};for(const prefix of ['A','B'])for(const n of [1,2]){const id=`${prefix}${n}`;records[id]=buildRawMaterialInboundDraftFromOcr({inboundId:id,supplierNameHint:'隔离原料厂',documentDirectionHint:'supplier_delivery',recognizedAt:'2026-11-02T01:00:00Z',ocr:{tables:[{sourcePageIndex:0,cells:cells([['隔离原料厂送货单'],['品名','颜色','规格','数量','重量','单价','金额'],['无纺布','红色','78*090*1500','1','68','11.8','802.4']])}],pageCount:1}});}
const source=`import React,{useState,useEffect} from 'react';import{createRoot}from'react-dom/client';
import{useReceivingData}from ${JSON.stringify(path.join(root,'docs/prototypes/raw-material-roll-inventory-review/src/useReceivingData.js'))};
import{FormalReceivingWorkspace}from ${JSON.stringify(path.join(root,'docs/prototypes/raw-material-roll-inventory-review/src/FormalReceivingWorkspace.jsx'))};
import{resolvePermissionAssignment}from ${JSON.stringify(path.join(root,'shared/auth/roleCatalog.js'))};
const records=${JSON.stringify(records)};const authState={authenticated:false,session:{accessToken:''}};const perms={...resolvePermissionAssignment({roles:['management','office','warehouse']}),user:{userId:'U-TEST',displayName:'隔离测试'}};window.probes={};
function Pane({name}){const reader=useReceivingData({authState,active:false,operatorId:'U-TEST'});const[detail,setDetail]=useState(true);useEffect(()=>{reader.acceptInbound(records[name+'1']);reader.acceptInbound(records[name+'2']);void reader.actions.selectReceipt(name+'1');},[]);window.probes[name]={reader,hide:()=>setDetail(false),show:()=>setDetail(true)};const formal={receiving:reader.receiving,authState,permissionContext:perms,operatorId:'U-TEST',data:{productionTasks:[],supplierStatementReviews:[]},actions:{...reader.actions,updateRawMaterialInbound:()=>{throw Error('business write forbidden')},refreshAll:()=>{throw Error('business read forbidden')}}};return <section data-pane={name}><p data-selected>{reader.receiving.selectedId}</p><button data-switch onClick={()=>reader.actions.selectReceipt(name+'2')}>切换{name}</button>{detail?<FormalReceivingWorkspace formal={formal} selectedId={reader.receiving.selectedId} setSelectedId={id=>reader.actions.selectReceipt(id)}/>:null}</section>};
function App(){const[a,setA]=useState(true);const[b,setB]=useState(true);window.unmountPane=n=>n==='A'?setA(false):setB(false);return <><button onClick={()=>{setA(true);setB(true)}} data-remount>恢复两个</button>{a?<Pane name='A'/>:null}{b?<Pane name='B'/>:null}</>};createRoot(document.getElementById('root')).render(<App/>);`;
const os=require('node:os');const outDir=fs.mkdtempSync(path.join(os.tmpdir(),'erp-mounted79-'));const out=path.join(outDir,'bundle.js');// CI 里 root 与 preview 各有一份 React：不 alias 会出现两个 React 实例，
// hook 拿到 null dispatcher，页面直接白屏（Cannot read properties of null (reading 'useState')）。
const alias={react:path.dirname(req.resolve('react/package.json')),'react-dom':path.dirname(req.resolve('react-dom/package.json'))};
await esbuild.build({stdin:{contents:source,resolveDir:root,sourcefile:'independent-79.jsx',loader:'jsx'},bundle:true,write:true,outfile:out,platform:'browser',format:'iife',jsx:'automatic',loader:{'.css':'empty','.svg':'dataurl','.png':'dataurl','.jpg':'dataurl'},alias,define:{'import.meta.env':'{}'}});
const browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1800,height:1400}});const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.route('**/*',r=>r.abort());try{
 await page.setContent('<div id="root"></div>');await page.addScriptTag({path:out});const a=page.locator('[data-pane="A"]'),b=page.locator('[data-pane="B"]');await a.locator('.office-roll-row').first().waitFor({timeout:20000}).catch(async e=>{console.error('mounted harness failed to render:',JSON.stringify(errors),'DOM:',(await page.content()).slice(0,500));throw e;});await b.locator('.office-roll-row').first().waitFor();
 const edit=async pane=>{await pane.locator('.office-roll-row').first().getByRole('button',{name:'改这一卷',exact:true}).click();await pane.getByLabel('本卷公斤',{exact:true}).fill('69');await pane.getByRole('button',{name:'保存这一卷',exact:true}).click();assert.match(await pane.locator('.office-roll-table').innerText(),/69kg/);};
 const firstEdit = a.getByRole('button', {name:'改这一卷',exact:true}).first();
 await firstEdit.click();
 const weight = a.getByLabel('本卷公斤',{exact:true});
 await weight.fill('77');
 assert.equal(await page.evaluate(()=>window.probes.B.reader.receiving.reviewGuard.isDirty()),false);
 const firstSwitch = page.waitForEvent('dialog').then(async dialog => {
   assert.equal(dialog.type(),'confirm');
   await dialog.dismiss();
 });
 await Promise.all([firstSwitch,a.locator('[data-switch]').click()]);
 assert.equal(await weight.inputValue(),'77');
 assert.equal(await a.locator('[data-selected]').innerText(),'A1');
 await a.getByRole('button',{name:'取消',exact:true}).click();
 await page.waitForFunction(()=>document.activeElement?.textContent==='改这一卷');
 assert.equal(await page.evaluate(()=>window.probes.A.reader.receiving.reviewGuard.isDirty()),false);
 await edit(a);await a.locator('.office-roll-row').first().getByRole('button',{name:'改这一卷',exact:true}).click();await a.getByLabel('本卷公斤',{exact:true}).fill('77');let dialogCount=0;page.on('dialog',()=>dialogCount++);
 await b.locator('[data-switch]').click();await page.waitForFunction(()=>document.querySelector('[data-pane="B"] [data-selected]').textContent==='B2');assert.equal(dialogCount,0,'clean B must not be blocked by dirty A');
 const cancel=page.waitForEvent('dialog').then(async d=>{assert.equal(d.type(),'confirm');assert.match(d.message(),/没保存/);await d.dismiss();});await Promise.all([cancel,a.locator('[data-switch]').click()]);assert.equal(await a.locator('[data-selected]').innerText(),'A1');assert.equal(await a.getByLabel('本卷公斤',{exact:true}).inputValue(),'77');assert.match(await a.locator('.office-roll-table').innerText(),/69kg/);
 await page.evaluate(()=>window.unmountPane('B'));const stillDirty=await page.evaluate(()=>window.probes.A.reader.receiving.reviewGuard.isDirty());assert.equal(stillDirty,true,'unmount B must retain A dirty guard');
 const accept=page.waitForEvent('dialog').then(async d=>{await d.accept();});await Promise.all([accept,a.locator('[data-switch]').click()]);await page.waitForFunction(()=>document.querySelector('[data-pane="A"] [data-selected]').textContent==='A2');assert.match(await a.locator('.office-roll-table').innerText(),/68kg/);assert.equal(await page.evaluate(()=>window.probes.A.reader.receiving.reviewGuard.isDirty()),false,'new A receipt has no old dirty provider');
 await edit(a);await page.evaluate(()=>window.probes.A.hide());await a.locator('.formal-receiving-workspace').waitFor({state:'detached'});assert.equal(await page.evaluate(()=>window.probes.A.reader.receiving.reviewGuard.isDirty()),false,'unmount detail must unregister its dirty callback');assert.deepEqual(errors,[]);console.log(JSON.stringify({root,passed:true,actualMountedHookAndFormalComponent:true,cleanBIndependent:true,cancelPreservesRow69AndEditor77:true,acceptLoads68:true,unmountBPreservesA:true,detailUnmountClearsOwnGuard:true}));
}finally{await browser.close();try{fs.rmSync(outDir,{recursive:true,force:true});}catch{}}
})().catch(e=>{console.error(e);process.exitCode=1;});
