import { useEffect, useId, useRef, useState } from "react";
import { downloadOfficeAttachmentContent } from "../../services/officeAttachmentApiClient.js";
import "../../styles/features/raw-material-source-evidence.css";

export function RawMaterialSourceEvidence({ authState, operatorId, selected, sourcePreviewDataUrls = [], initialPageIndex = 0 }) {
  const [open, setOpen] = useState(false);
  const [pageIndex, setPageIndex] = useState(initialPageIndex);
  const [preview, setPreview] = useState({ loading: false, url: "", type: "", error: "" });
  const dialogRef = useRef(null);
  const triggerRef = useRef(null);
  const titleId = useId();
  const attachmentIds = (Array.isArray(selected.sourceAttachmentIds) && selected.sourceAttachmentIds.length
    ? selected.sourceAttachmentIds : [selected.sourceAttachmentId]).map((id) => String(id || "").trim()).filter(Boolean);
  const inlinePages = Array.isArray(sourcePreviewDataUrls) ? sourcePreviewDataUrls : [sourcePreviewDataUrls];
  const pageCount = attachmentIds.length || inlinePages.filter(Boolean).length;
  const hasInitialPage = Number.isSafeInteger(initialPageIndex) && initialPageIndex >= 0 && initialPageIndex < pageCount;
  const attachmentId = attachmentIds[pageIndex] || "";
  const pdf = selected.sourcePdfDocuments?.find(item => item.pages.some(page => page.sourcePageIndex === pageIndex));
  const inlineUrl = String(inlinePages[pageIndex] || "");

  useEffect(() => {
    setOpen(false);
    setPageIndex(initialPageIndex);
  }, [selected.id, initialPageIndex]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      dialog?.close();
      queueMicrotask(() => {
        if (triggerRef.current?.isConnected) triggerRef.current.focus();
      });
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let objectUrl = "";
    setPreview({ loading: true, url: "", type: "", error: "" });
    async function load() {
      if (!attachmentId) {
        setPreview({ loading: false, url: inlineUrl, type: "image/*", error: inlineUrl ? "" : "本页没有原单照片。" });
        return;
      }
      const result = await downloadOfficeAttachmentContent({ attachmentId, authState, operatorId }, { serverRequired: true });
      if (cancelled) return;
      if (result.source !== "api" || !result.contentBlob?.size) {
        setPreview({ loading: false, url: "", type: "", error: result.error?.message || "原单照片读取失败，请重试。" });
        return;
      }
      objectUrl = URL.createObjectURL(result.contentBlob);
      setPreview({ loading: false, url: objectUrl, type: result.contentType || result.contentBlob.type, error: "" });
    }
    void load();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [open, attachmentId, inlineUrl, authState, operatorId]);

  return <div className="raw-material-source-evidence">
    <button disabled={!hasInitialPage} onClick={() => { setPreview({ loading: true, url: "", type: "", error: "" }); setPageIndex(initialPageIndex); setOpen(true); }} ref={triggerRef} type="button">
      {hasInitialPage ? `查看原单（${pageCount}页）` : pageCount ? "对应页原图缺失" : "暂无原单照片"}
    </button>
    {open ? <dialog aria-labelledby={titleId} className="raw-material-source-dialog" onCancel={() => setOpen(false)} ref={dialogRef}>
      <header><h2 id={titleId}>原单照片</h2><button onClick={() => setOpen(false)} type="button">关闭</button></header>
      {pageCount > 1 ? <nav aria-label="原单页码">
        {Array.from({ length: pageCount }, (_, index) => <button aria-current={pageIndex === index ? "page" : undefined} key={index} onClick={() => { if (index !== pageIndex) { setPreview({ loading: true, url: "", type: "", error: "" }); setPageIndex(index); } }} type="button">第 {index + 1} 页</button>)}
      </nav> : null}
      {pdf ? <OriginalPdfDownload key={pdf.attachmentId} pdf={pdf} pageIndex={pageIndex} authState={authState} operatorId={operatorId} /> : null}
      {preview.loading ? <p role="status">正在读取原单…</p> : preview.error ? <p role="alert">{preview.error}</p> : preview.url ? (
        preview.type.includes("pdf") ? <object aria-label={`原单第 ${pageIndex + 1} 页 PDF`} data={preview.url} type="application/pdf"><a href={preview.url} download>下载原单 PDF</a></object>
          : <img alt={`原单照片，第 ${pageIndex + 1} 页`} src={preview.url} />
      ) : null}
    </dialog> : null}
  </div>;
}

function OriginalPdfDownload({ pdf, pageIndex, authState, operatorId }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const page = pdf.pages.find(item => item.sourcePageIndex === pageIndex);
  const activeRequest = useRef(null);
  useEffect(() => () => activeRequest.current?.abort(), [authState, operatorId]);

  async function download() {
    if (activeRequest.current) return;
    const request = new AbortController();
    activeRequest.current = request;
    setLoading(true);
    setError("");
    try {
      const result = await downloadOfficeAttachmentContent(
        { attachmentId: pdf.attachmentId, authState, operatorId },
        { serverRequired: true, signal: request.signal },
      );
      if (request.signal.aborted) return;
      if (result.source !== "api" || !result.contentBlob?.size) {
        setError(result.error?.message || "原始 PDF 读取失败，请重试。");
        return;
      }
      const link = document.createElement("a");
      link.href = URL.createObjectURL(result.contentBlob);
      link.download = pdf.fileName || "原单.pdf";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } finally {
      activeRequest.current = null;
      setLoading(false);
    }
  }

  return <p>
    <button type="button" disabled={loading} onClick={download}>{loading ? "正在读取…" : "下载原始 PDF"}</button>
    {" "}本页对应原件第 {page.pdfPageNumber} 页，原件共 {pdf.pageCount} 页
    {error ? <span role="alert">{error}</span> : null}
  </p>;
}
