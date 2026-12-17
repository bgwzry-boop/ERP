import assert from "node:assert/strict";
import { createPostgresAttachmentRepository } from "../../server/attachmentRepository.mjs";
import { deliveryEvidenceSnapshot } from "../../shared/deliveryEvidenceSnapshot.js";

// Continue the two actual warehouse movements and group loading from the
// mixed-package test. Never fabricate fulfillment, stock or billing states.
export async function checkLoadedDeliveryEvidence({ pool, client, preparePrint, driverRead, service }) {
  const attachments = createPostgresAttachmentRepository({ postgresClient: client });
  const fresh = async () => ({ ...await preparePrint(), driverDeliveryTaskReadRepository: driverRead,
    ...await attachments.loadState() });
  const task = () => driverRead.getDriverDeliveryTask({ fulfillmentId: "F002", operatorId: "U-DRIVER-A" });
  const quantities = async () => (await pool.query("SELECT id,on_hand_qty,reserved_qty FROM inventory_items ORDER BY id")).rows;
  const bills = async () => (await pool.query(`SELECT sl.fulfillment_id,sl.delivered_qty,sl.final_amount,
      s.receivable_amount,s.received_amount,s.period_start,s.period_end,f.delivered_at,f.final_delivery_at
    FROM statement_lines sl JOIN statements s ON s.id=sl.statement_id
      JOIN fulfillment_records f ON f.id=sl.fulfillment_id
    WHERE sl.fulfillment_id IN ('F002','F-MIX-B') ORDER BY sl.fulfillment_id`)).rows;
  async function upload(fid, purpose, id) {
    await pool.query(`INSERT INTO attachments(id,file_name,file_type,purpose,mime_type,has_content,uploaded_by,status)
      VALUES ($1,'synthetic.png','image',$2,'image/png',true,'U-DRIVER-A','uploaded')`, [id, purpose]);
    await pool.query(`INSERT INTO attachment_links(id,attachment_id,owner_type,owner_id,purpose)
      VALUES ($1,$2,'fulfillment',$3,$4)`, ["LINK-" + id, id, fid, purpose]);
  }
  const deliver = (workspace, idempotencyKey, extra = {}, fulfillmentId = "F002") =>
    service.completeDriverDelivery({ workspace, fulfillmentId, operatorId: "U-DRIVER-A", body: {
      idempotencyKey, signatureStatus: "signed", signaturePhotoAttachmentId: "SIG-" + fulfillmentId,
      watermarkedPhotoAttachmentId: "WM-" + fulfillmentId, paperNoteStatus: "已交回", ...extra } });
  const review = (workspace, idempotencyKey, reviewStatus, reason = "") =>
    service.reviewDeliveryEvidence({ workspace, fulfillmentId: "F002", operatorId: "U-OFFICE-A",
      body: { idempotencyKey, reviewStatus, reason,
        expectedEvidence: deliveryEvidenceSnapshot(workspace.fulfillments.find(row => row.id === "F002")) } });
  for (const fid of ["F002", "F-MIX-B"]) {
    await upload(fid, "delivery_watermark_photo", "WM-" + fid);
    await upload(fid, "signature_photo", "SIG-" + fid);
  }
  const stock = await quantities();
  assert.deepEqual(await bills(), []);
  const submitted = Date.now();
  assert.ok((await deliver(await fresh(), "mixed-complete-a", { completedAt: "2030-07-23T10:00:00Z" })).response);
  const first = await bills();
  assert.equal(first.length, 1);
  assert.equal(first[0].final_amount, "340.00");
  assert.ok(first[0].delivered_at >= submitted && first[0].delivered_at <= Date.now());
  assert.ok((await review(await fresh(), "mixed-reject-a", "需重拍", "签字照片模糊")).response);
  const original = deliveryEvidenceSnapshot(await task());
  const resubmit = async (extra = {}) => deliver(await fresh(), "mixed-retry-a", { expectedEvidence: original, ...extra });
  assert.equal((await resubmit()).code, "DELIVERY_RETAKE_NEW_PHOTO_REQUIRED");
  assert.equal((await review(await fresh(), "mixed-approve-old", "已复核")).code, "DELIVERY_EVIDENCE_RETAKE_PENDING");
  await upload("F002", "signature_photo", "SIG-NEW");
  assert.equal((await resubmit({ signaturePhotoAttachmentId: "SIG-NEW", actualQty: 999 })).code, "DRIVER_DELIVERY_QUANTITY_MISMATCH");
  const replaced = await resubmit({ signaturePhotoAttachmentId: "SIG-NEW" });
  assert.ok(replaced.response.evidenceResubmission);
  assert.equal(replaced.response.task.watermarkedPhotoAttachmentId, "WM-F002");
  assert.equal(replaced.response.task.signaturePhotoAttachmentId, "SIG-NEW");
  assert.deepEqual(await bills(), first);

  // Force the signature to be withdrawn between reading it and saving the review.
  const stale = await fresh();
  await pool.query("UPDATE attachments SET status='voided' WHERE id='SIG-NEW'");
  await assert.rejects(review(stale, "mixed-stale-approval", "已复核"), { code: "BUSINESS_WRITE_CONFLICT" });
  assert.equal((await review(await fresh(), "mixed-current-approval", "已复核")).code, "DELIVERY_EVIDENCE_ATTACHMENT_INVALID");
  assert.equal((await task()).deliveryEvidenceReviewStatus, "待复核");
  assert.ok((await review(await fresh(), "mixed-reject-again", "需重拍", "签字照片已失效")).response);
  await upload("F002", "signature_photo", "SIG-RETAKE");
  assert.equal((await resubmit({ signaturePhotoAttachmentId: "SIG-RETAKE" })).code, "DELIVERY_EVIDENCE_SNAPSHOT_CONFLICT");
  assert.equal((await deliver(await fresh(), "mixed-obsolete", { expectedEvidence: deliveryEvidenceSnapshot(await task()) })).code,
    "DELIVERY_RETAKE_NEW_PHOTO_REQUIRED", "An older active photo must not be recycled as a retake");
  assert.ok((await deliver(await fresh(), "mixed-signature-current", {
    expectedEvidence: deliveryEvidenceSnapshot(await task()), signaturePhotoAttachmentId: "SIG-RETAKE" })).response);
  assert.ok((await review(await fresh(), "mixed-approve-active", "已复核")).response);
  assert.deepEqual(await bills(), first);
  const staleDriver = await fresh();
  await pool.query("UPDATE attachments SET status='voided' WHERE id='WM-F-MIX-B'");
  await assert.rejects(deliver(staleDriver, "mixed-watermark-stale", {}, "F-MIX-B"), { code: "BUSINESS_WRITE_CONFLICT" });
  assert.deepEqual(await bills(), first);
  await upload("F-MIX-B", "delivery_watermark_photo", "WM-NEW-B");
  const unsigned = { signatureStatus: "unsigned", signaturePhotoAttachmentId: "", watermarkedPhotoAttachmentId: "WM-NEW-B" };
  const beforeFailure = await fresh();
  await pool.query(`UPDATE attachments SET metadata_json='{"watermarkImageStatus":"metadata_only"}' WHERE id='WM-NEW-B'`);
  await assert.rejects(deliver(beforeFailure, "mixed-stale-render", { watermarkedPhotoAttachmentId: "WM-NEW-B" }, "F-MIX-B"),
    { code: "BUSINESS_WRITE_CONFLICT" });
  assert.equal((await deliver(await fresh(), "mixed-render", { watermarkedPhotoAttachmentId: "WM-NEW-B" }, "F-MIX-B")).code,
    "DELIVERY_WATERMARK_RENDER_FAILED");
  assert.deepEqual(await bills(), first);
  await upload("F-MIX-B", "delivery_watermark_photo", "WM-FINAL-B");
  unsigned.watermarkedPhotoAttachmentId = "WM-FINAL-B";
  assert.equal((await deliver(await fresh(), "mixed-unsigned", unsigned, "F-MIX-B")).code, "DELIVERY_UNSIGNED_REASON_REQUIRED");
  const last = await deliver(await fresh(), "mixed-unsigned", { ...unsigned,
    completedAt: "2025-04-20T10:00:00Z", unsignedReason: "客户未在现场" }, "F-MIX-B");
  assert.ok(last.response);
  const current = await bills();
  assert.equal(current.length, 2);
  assert.ok(current.every(row => row.receivable_amount === "612.00" && row.received_amount === "0.00"
    && row.delivered_at >= submitted && row.delivered_at <= Date.now()));
  assert.deepEqual(await quantities(), stock);
  console.log("PASS actual mixed deliveries: driver clock ignored, signature-only retake, stale/voided photo rollback, unsigned reason and one charge per delivery.");
}
