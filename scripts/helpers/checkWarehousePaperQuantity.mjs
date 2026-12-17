import assert from "node:assert/strict";
import { build } from "esbuild";
import { warehousePaperQuantity } from "../../src/features/warehouse/warehousePaperQuantity.js";

export async function checkWarehousePaperQuantity(browser) {
  const fixture = {
    id: "F-ROLLS", orderLineId: "L-ROLLS", orderType: "external_print", method: "送货",
    expectedQty: 0, actualQty: 800, shipmentProgress: { qtyBasis: "incoming_rolls", incomingRollCount: 10 },
    warehouseTaskVisible: true, status: "已备货", packageCount: 1, paperOutboundStatus: "已交库房",
    paperOutboundDocument: { fulfillmentId: "F-ROLLS", documentVersion: 2, instructionQty: 800, status: "已交库房" },
  };
  assert.equal(warehousePaperQuantity({ qty: 500, actualQty: 480 }).qty, 500);
  assert.match(warehousePaperQuantity({ ...fixture, paperOutboundDocument: null, paperOutboundStatus: "" }).reason, /等待办公室/);
  assert.equal(warehousePaperQuantity({ qty: 500, paperOutboundDocument: { instructionQty: 480 } }).qty, 480);
  assert.equal(warehousePaperQuantity({ ...fixture, paperOutboundDocumentVersion: 3 }).qty, null);
  assert.equal(warehousePaperQuantity({ ...fixture, paperOutboundDocument: { instructionQty: 800, status: "已作废" } }).qty, null);
  const bundle = await build({ bundle: true, write: false, outfile: "quantity.js", jsx: "automatic", logLevel: "silent",
    stdin: { resolveDir: process.cwd(), loader: "jsx", contents: `
      import React, {useState} from "react";
      import {createRoot} from "react-dom/client";
      import {WarehouseMobilePage} from "./src/features/warehouse/WarehouseMobilePage.jsx";
      import {ActionModal} from "./src/app/ActionModals.jsx";
      import {mapApiFulfillmentToLocal} from "./src/services/officeFulfillmentSelectors.js";
      import {openWarehouseExecution} from "./src/app/openWarehouseExecution.js";
      const root = createRoot(document.getElementById("app"));
      function Test({row}) {
        const [modal, setModal] = useState(null);
        const task = mapApiFulfillmentToLocal(row);
        const open = action => openWarehouseExecution({action, selected: task, targetFulfillmentId: task.id, openModal: setModal});
        return <>
          <WarehouseMobilePage fulfillments={[task]} orderLines={[]} onAction={open}/>
          <button onClick={()=>open("回录库房结果")}>单独核对弹窗</button>
          {modal && <ActionModal modal={modal} fulfillments={[task]} statements={[]} orderLines={[]}
            findCustomer={()=>({})} getStatementBlockingAmount={()=>0} onClose={()=>setModal(null)}
            onConfirm={payload=>{window.calls.push(payload);return {source:"api"}}}/>}
        </>;
      }
      window.calls = [];
      window.show = row => root.render(<Test key={String(row.paperOutboundDocument.instructionQty)} row={row}/>);
    ` },
  });
  const page = await browser.newPage({ viewport: {width: 390, height: 844} });
  page.setDefaultTimeout(4000);
  try {
    await page.setContent('<div id="app"></div>');
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js")).text });
    await page.evaluate(row => window.show(row), fixture);
    const button = name => page.getByRole("button", { name, exact: true });
    assert.match(await page.locator(".warehouse-mobile-quantity dd").first().innerText(), /800\s*个/);
    await button(/待处理/).click();
    await page.getByRole("button", {name:/800 个 · 送货/}).click();
    await button(/核对纸单并回录结果/).click();
    assert.equal(await page.getByLabel("当前纸单").inputValue(), "V2 / 800 个");
    const result = page.getByLabel("库房反馈结果");
    await result.selectOption("实物已出库");
    const actual = page.getByLabel("实际出库数量", {exact: true});
    assert.equal(await actual.inputValue(), "800");
    await page.getByLabel("实物执行人员工编号").fill("EMP-TEST");
    await actual.fill("799");
    await button("下一步确认").click();
    await page.getByText(/数量不同请登记/).waitFor();
    await result.selectOption("数量不符");
    await button("下一步确认").click();
    assert.equal(await page.getByLabel("纸单 / 实际数量").inputValue(), "800 / 799 个");
    await button("返回修改").click();
    await result.selectOption("实物已出库");
    await button("下一步确认").click();
    assert.equal(await page.getByLabel("纸单 / 实际数量").inputValue(), "800 / 800 个");
    await button("确认回录").click();
    await page.waitForFunction(() => window.calls.length === 1);
    assert.equal(await page.evaluate(() => window.calls[0].actualQty), 800);
    await page.evaluate(row => window.show(row), { ...fixture,
      paperOutboundDocument: { ...fixture.paperOutboundDocument, instructionQty: null } });
    await page.getByRole("alert").filter({hasText:"作废重打"}).waitFor();
    assert.equal(await button(/核对纸单并回录结果/).count(), 0);
    await button("单独核对弹窗").click();
    await result.selectOption("实物已出库");
    assert.equal(await button("下一步确认").isDisabled(), true);
    assert.equal(await page.evaluate(() => window.calls.length), 1);
    console.log("PASS 手机库房及出库弹窗按纸单核对 800 个，差异单独登记、旧空指令阻断。");
  } finally {
    await page.close();
  }
}
