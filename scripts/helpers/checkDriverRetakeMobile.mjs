import assert from "node:assert/strict";
import { build } from "esbuild";

// Exercise the actual phone page, photo renderer, action and both request
// serializers. Intercept only HTTP, never a live business endpoint.
export async function checkDriverRetakeMobile(browser) {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "jsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { DriverMobilePage } from "./src/features/driver/DriverMobilePage.jsx";
      import { createOfficeDriverDeliveryActions } from "./src/app/createOfficeDriverDeliveryActions.js";
      import { mapApiDriverDeliveryTask } from "./src/services/driverMobileApiClient.js";
      const task = mapApiDriverDeliveryTask({
        fulfillmentId:"F-A", orderLineId:"OL-A", customerName:"合成客户", qty:1000, revision:7,
        status:"已完成", deliveryEvidenceReviewStatus:"需重拍", deliveryEvidenceIssueReason:window.reason,
        signatureStatus:"signed", paperNoteStatus:"已交回", completedAt:"2026-09-10T08:00:00Z",
        watermarkedPhotoAttached:true, signaturePhotoAttached:true, watermarkId:"ORIGINAL-WATERMARK",
        watermarkedPhotoAttachmentId:"WM-OLD", signaturePhotoAttachmentId:"SIG-OLD",
      });
      const currentUser = {userId:"DRIVER", displayName:"司机"};
      const actions = createOfficeDriverDeliveryActions({
        authState:{session:{accessToken:"test-only"}}, currentUser, currentUserId:currentUser.userId,
        driverDeliveryTasks:[task], fulfillments:[{id:"F-A",qty:1000,deliveredAt:task.completedAt}],
        guardUiAction:()=>true, mergeAttachmentSummaries:(_old,next)=>next,
        readFileAsDataUrl:file=>new Promise(resolve=>{
          const reader = new FileReader();
          reader.onload=()=>resolve(reader.result);
          reader.readAsDataURL(file);
        }),
        refreshDriverDeliveryTasks:async()=>{}, setDriverDeliveryTasks:()=>{},
        setFulfillments:update=>{window.updated=update([{id:"F-A"}])[0]},
        setToast:message=>{window.toast=message}, todos:[],
      });
      createRoot(document.getElementById("app")).render(<DriverMobilePage
        tasks={[task]} selectedTaskId="F-A" setSelectedTaskId={()=>{}}
        helpers={{currentUser,getUiActionState:()=>({disabled:false}),statusTone:()=>"blue"}}
        onAction={actions.handleDriverDeliveryAction}/>);
    ` },
    bundle:true, write:false, outfile:"driver.js", jsx:"automatic", loader:{".css":"empty"},
    define:{"import.meta.env":'{"VITE_ERP_API_BASE_URL":"/api"}',"process.env.NODE_ENV":'"test"'},
  });
  for (const signature of [true, false]) {
    const page = await browser.newPage({viewport:{width:390,height:844}});
    page.setDefaultTimeout(5000);
    const reason = signature ? "签字模糊" : "水印照片模糊";
    const uploads = [], completions = [], errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/") return route.fulfill({contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'});
      if (path === "/api/attachments") {
        const attachment = request.postDataJSON();
        uploads.push(attachment);
        return route.fulfill({json:{...attachment,attachmentId:"NEW"}});
      }
      if (path === "/api/driver/delivery-tasks/F-A/complete") {
        completions.push(request.postDataJSON());
        return route.fulfill({json:{status:"已完成",evidenceResubmission:true}});
      }
      return route.abort();
    });
    try {
      await page.goto("http://driver.test/");
      await page.evaluate(reason => {window.reason = reason}, reason);
      await page.addScriptTag({content:bundle.outputFiles[0].text});
      const submit = page.getByRole("button",{name:"提交补拍",exact:true});
      await submit.waitFor();
      assert.ok(await submit.isDisabled());
      assert.ok((await page.locator(".driver-delivery-stage").innerText()).includes(reason));
      assert.ok(await page.locator(".driver-delivery-stage input[type=number]").evaluate(input => input.readOnly));
      await page.locator(".driver-delivery-stage input[type=file]").nth(signature ? 1 : 0).setInputFiles({
        name:"replacement.png", mimeType:"image/png",
        buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOuoAAAAASUVORK5CYII=","base64"),
      });
      await submit.click();
      assert.equal(uploads.length,0);
      await page.getByRole("button",{name:"确认提交补拍",exact:true}).click();
      await page.waitForFunction(()=>window.toast);
      assert.match(await page.evaluate(()=>window.toast),/已提交补拍照片/);
      assert.deepEqual(uploads.map(item=>item.purpose),[signature ? "signature_photo" : "delivery_watermark_photo"]);
      assert.equal(completions.length,1);
      const [body] = completions;
      assert.deepEqual(body.expectedEvidence,{revision:7,watermarkedPhotoAttachmentId:"WM-OLD",signaturePhotoAttachmentId:"SIG-OLD"});
      assert.equal(body.watermarkedPhotoAttachmentId,signature ? "WM-OLD" : "NEW");
      assert.equal(body.signaturePhotoAttachmentId,signature ? "NEW" : "SIG-OLD");
      if (signature) assert.equal(body.watermarkId,"ORIGINAL-WATERMARK");
      else assert.equal(uploads[0].metadata.watermarkImageStatus,"pixel_watermark_rendered");
      assert.equal(await page.evaluate(()=>window.updated.deliveredAt),"2026-09-10T08:00:00Z");
      assert.deepEqual(errors,[]);
    } catch (error) {
      console.error(errors,await page.locator("body").innerText());
      throw error;
    } finally { await page.close(); }
  }
  console.log("PASS driver phone React: signature-only and watermark-only retakes, confirmation, version and actual serialized requests with isolated HTTP responses.");
}
