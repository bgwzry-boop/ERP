import assert from "node:assert/strict";
import { toDeliveryNoteCapturePage } from "../src/features/raw-materials/rawMaterialInboundPageActions.js";
import { recognizeOfficeRawMaterialDeliveryNote } from "../src/services/officeRawMaterialApiClient.js";
import { frontendAssetFileNames } from "../vite.config.mjs";

assert.equal(frontendAssetFileNames({names:["pdf.worker.min.mjs"]}), "assets/[name]-[hash].js", "PDF module assets must receive a nosniff-safe JavaScript URL");
assert.equal(frontendAssetFileNames({name:"pdf.worker.min.mjs"}), "assets/[name]-[hash].js");
assert.equal(frontendAssetFileNames({names:["receipt.png"]}), "assets/[name]-[hash][extname]", "non-module audit image names remain unchanged");
import {
  prepareRawMaterialDeliveryNoteFile,
  prepareRawMaterialDeliveryNotePages,
} from "../src/services/rawMaterialDeliveryNoteImageClient.js";

const smallPhoto = {
  name: "delivery-note.jpg",
  type: "image/jpeg",
  size: 3 * 1024 * 1024,
  contentDataUrl: "data:image/jpeg;base64,c21hbGw=",
};
const smallPrepared = await prepareRawMaterialDeliveryNoteFile(smallPhoto);
assert.equal(smallPrepared.normalized, false);
assert.equal(smallPrepared.fileSize, smallPhoto.size);
assert.equal(smallPrepared.contentDataUrl, smallPhoto.contentDataUrl);

await assert.rejects(
  prepareRawMaterialDeliveryNoteFile({ ...smallPhoto, size: 30 * 1024 * 1024 + 1 }),
  (error) => error.code === "RAW_MATERIAL_DELIVERY_NOTE_SOURCE_TOO_LARGE",
);
const pdfPages = await prepareRawMaterialDeliveryNotePages({
  ...smallPhoto,
  name: "delivery-note.pdf",
  type: "application/pdf",
  size: 5 * 1024 * 1024,
}, {
  File: class TestFile {
    constructor(parts, name, { type }) {
      this.name = name;
      this.type = type;
      this.size = parts[0].size;
      this.contentDataUrl = parts[0].contentDataUrl;
    }
  },
  renderPdfPages: async () => [
    { size: 1000, contentDataUrl: "data:image/jpeg;base64,cGFnZTE=" },
    { size: 1200, contentDataUrl: "data:image/jpeg;base64,cGFnZTI=" },
  ],
});
assert.equal(pdfPages.length, 2);
assert.equal(pdfPages[0].pdfPageNumber, 1);
assert.equal(pdfPages[1].pdfPageNumber, 2);
assert.equal(pdfPages[0].sourceFile.name, "delivery-note-第1页.jpg");
assert.equal(pdfPages[1].sourceFile.name, "delivery-note-第2页.jpg");

assert.equal(pdfPages[0].documentSourceFile, pdfPages[1].documentSourceFile);
const capture = pdfPages.map(prepared => toDeliveryNoteCapturePage({ prepared, captureId: "SYNTHETIC" }));
for (const retained of [capture, capture.slice(1)]) {
  const uploads = [];
  const recognition = await recognizeOfficeRawMaterialDeliveryNote({ pages: retained, operatorId: "OFFICE" }, {
    apiBaseUrl: "http://erp.test/api", serverRequired: true,
    fetchImpl: async (url, init) => {
      if (url.includes("/attachments/binary?")) {
        const metadata = JSON.parse(new URL(url).searchParams.get("metadata"));
        uploads.push({ metadata, file: init.body });
        return Response.json({ attachmentId: `ATT-${uploads.length}`, status: "uploaded", hasContent: true });
      }
      if (url.endsWith("/ocr-jobs")) {
        const body = JSON.parse(init.body);
        assert.deepEqual(body.pages.map(item => item.pdfPageNumber), retained.map(item => item.pdfPageNumber));
        assert.ok(body.pages.every(item => item.pdfAttachmentId === "ATT-1" && item.ocrAttachmentId !== "ATT-1"));
        assert.doesNotMatch(init.body, /documentSourceFile|contentDataUrl/);
        return Response.json({ job: { jobId: "JOB-PDF" } });
      }
      assert.ok(url.endsWith("/JOB-PDF/status"));
      return Response.json({ job: { status: "completed", result: { inbound: { id: "PDF-TEST" } } } });
    },
  });
  assert.equal(recognition.inbound?.id, "PDF-TEST", JSON.stringify(recognition.error));
  assert.equal(uploads.length, retained.length + 1);
  assert.equal(uploads[0].file, pdfPages[0].documentSourceFile);
  assert.equal(uploads[0].metadata.captureKind, "document_original");
  assert.equal(uploads[0].metadata.documentPageCount, 2);
  assert.deepEqual(uploads.slice(1).map(upload => upload.metadata.pdfPageNumber), retained.map(item => item.pdfPageNumber));
}
let attempts = 0;
const failedPdf = await recognizeOfficeRawMaterialDeliveryNote({ pages: capture, operatorId: "OFFICE" }, {
  apiBaseUrl: "http://erp.test/api", serverRequired: true,
  fetchImpl: async () => { attempts += 1; return Response.json({ message: "原件保存失败" }, { status: 422 }); },
});
assert.ok(failedPdf.blocked);
assert.equal(attempts, 1, "saving the PDF must succeed before sending any images or starting OCR");

const largePhoto = {
  ...smallPhoto,
  size: 18 * 1024 * 1024,
  contentDataUrl: "data:image/jpeg;base64,b3JpZ2luYWw=",
};
const normalizedPrepared = await prepareRawMaterialDeliveryNoteFile(largePhoto, {
  createImageBitmap: async () => ({ width: 5000, height: 3800, close() {} }),
  createCanvas: () => ({
    getContext: () => ({ fillRect() {}, drawImage() {} }),
    toBlob: (callback) => callback({
      size: 3.5 * 1024 * 1024,
      contentDataUrl: "data:image/jpeg;base64,bm9ybWFsaXplZA==",
    }),
  }),
});
assert.equal(normalizedPrepared.normalized, true);
assert.equal(normalizedPrepared.sourceFileSize, largePhoto.size);
assert.equal(normalizedPrepared.sourceContentDataUrl, "");
assert.equal(normalizedPrepared.sourceFile, largePhoto);
assert.equal(normalizedPrepared.fileSize, 3.5 * 1024 * 1024);
assert.match(normalizedPrepared.contentDataUrl, /^data:image\/jpeg/);

console.log("Raw-material delivery-note image client check passed: original files stay binary and OCR derivatives remain within 4MB.");
