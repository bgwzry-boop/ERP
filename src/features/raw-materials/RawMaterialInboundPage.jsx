import { lazy, Suspense, useState } from "react";
import { confirmInApp } from "../../shared/ui/confirmDialog.js";
import { getAuthWorkspaceIdentity } from "../../app/useSignedPreviewSessionRenewal.js";
const RawMaterialReceiveDialog = lazy(() => import("./RawMaterialReceiveDialog.jsx").then(module => ({
  default: module.RawMaterialReceiveDialog,
})));
import { RawMaterialInboundListPane, RawMaterialRollInventoryWorkbench } from "./RawMaterialInboundWorkbench.jsx";
import { RawMaterialSupplierReturnEntry } from "./RawMaterialSupplierReturnEntry.jsx";
import { RawMaterialMobileReceiving } from "./RawMaterialMobileReceiving.jsx";
import { RawMaterialLabelPrintSheet } from "./RawMaterialLabelPrintSheet.jsx";
const RawMaterialSupplierColorMappingDialog = lazy(() => import("./RawMaterialSupplierColorMappingDialog.jsx").then((module) => ({
  default: module.RawMaterialSupplierColorMappingDialog,
})));

import { useInboundPageState } from "./useInboundPageState.js";
import { InboundDetail } from "./InboundDetail.jsx";

const SupplierStatementWorkspace = lazy(() => import("./RawMaterialSupplierStatementReview.jsx").then(module => ({
  default: module.SupplierStatementWorkspace,
})));

export function RawMaterialInboundPage(props) {
  const state = useInboundPageState(props);
  const [captureOwner, setCaptureOwner] = useState(null);
  const owner = getAuthWorkspaceIdentity(props.authState);
  async function openDesktopCapture() {
    if (state.reviewState.disabled || state.deliveryNoteOcrLoading || state.ocrReviewSubmitting) return;
    if (state.isInboundReviewDirty() && !await confirmInApp({
      title: "当前单据有未保存的修改",
      message: "识别成功后将打开新草稿，当前修改会丢失。",
      confirmLabel: "继续录单", cancelLabel: "返回核对",
    })) return;
    setCaptureOwner(owner);
  }
  const {
    authState,
    currentUser,
    inbounds,
    meta,
    printerDeviceQa,
    firstReleaseMode,
    activeTab,
    keyword,
    setKeyword,
    deliveryNoteOcrLoading,
    deliveryNoteOcrError,
    deliveryNoteOcrProgress,
    deliveryNoteOcrResult,
    deliveryNoteCapturePages,
    deliveryNoteDirectionHint,
    setDeliveryNoteDirectionHint,
    deliveryNoteSupplierHint,
    setDeliveryNoteSupplierHint,
    mobileStage,
    mobileMessage,
    printSheetInbound,
    desktopView,
    setDesktopView,
    colorMappingOpen,
    colorMappingContext,
    deliveryNoteSupplierOptions,
    records,
    visibleRecords,
    selected,
    reviewState,
    printState,
    attachState,
    colorMappingState,
    metrics,
    mobileOcrReviewOpen,
    mobileSelected,
    openSupplierColorMapping,
    closeSupplierColorMapping,
    applySavedSupplierColorMapping,
    handleSelectInbound,
    handleOpenRollSource,
    handleMobileStageChange,
    handleDeliveryNotePageSelect,
    handleDeliveryNoteRecognize,
    handleDeliveryNotePagesClear,
    handleDeliveryNotePageRemove,
    handlePrintLabels,
    handleDeferLabels,
    handleMobileAttach,
    handleMobileOneClickInbound,
    changeTab
  } = state;
  if (activeTab === "供应商对账") return (
    <Suspense fallback={<span role="status">正在打开供应商月结…</span>}>
      <SupplierStatementWorkspace key={owner} {...props} reviewState={reviewState}
        payableState={state.payableState} paymentState={state.paymentState}
        onBack={() => changeTab("入库单")} />
    </Suspense>
  );
  return (<section className={`page-grid split-detail operational-split-workbench raw-material-inbound-page raw-material-workbench ${desktopView === "卷料库存" ? "is-roll-inventory-view" : "is-receiving-view"} ${mobileOcrReviewOpen ? "is-mobile-detail-open" : ""}`}>
      {state.measurementDialog}
      <RawMaterialLabelPrintSheet inbound={printSheetInbound} />
      {captureOwner === owner && !reviewState.disabled ? (
        <Suspense fallback={<span role="status">正在打开录单…</span>}>
          <RawMaterialReceiveDialog key={owner} inbounds={inbounds}
            onClose={() => setCaptureOwner(null)}
            onRecognize={async request => {
              const result = await state.handleDesktopDeliveryNoteRecognize(request);
              if (result?.inbound?.id) setCaptureOwner(null);
              return result;
            }}
          />
        </Suspense>
      ) : null}
      {colorMappingOpen ? (
        <Suspense fallback={null}>
          <RawMaterialSupplierColorMappingDialog
            authState={authState}
            currentUser={currentUser}
            initialValues={colorMappingContext}
            onClose={closeSupplierColorMapping}
            onSaved={colorMappingContext ? applySavedSupplierColorMapping : undefined}
          />
        </Suspense>
      ) : null}
      <RawMaterialMobileReceiving
        attachState={attachState}
        deliveryNoteOcrError={deliveryNoteOcrError}
        deliveryNoteOcrLoading={deliveryNoteOcrLoading}
        deliveryNoteOcrProgress={deliveryNoteOcrProgress}
        deliveryNoteOcrResult={deliveryNoteOcrResult}
        capturedPages={deliveryNoteCapturePages}
        mobileMessage={mobileMessage}
        mobileStage={mobileStage}
        documentDirectionHint={deliveryNoteDirectionHint}
        supplierNameHint={deliveryNoteSupplierHint}
        supplierOptions={deliveryNoteSupplierOptions}
        onAttach={handleMobileAttach}
        onOneClickInbound={handleMobileOneClickInbound}
        onDeliveryNotePageSelect={handleDeliveryNotePageSelect}
        onDeliveryNotePageRemove={handleDeliveryNotePageRemove}
        onDeliveryNotePagesClear={handleDeliveryNotePagesClear}
        onDocumentDirectionHintChange={(direction) => {
          setDeliveryNoteDirectionHint(direction);
          if (direction !== "supplier_return") setDeliveryNoteSupplierHint("");
        }}
        onSupplierNameHintChange={setDeliveryNoteSupplierHint}
        onDeferPrint={handleDeferLabels}
        onDeliveryNoteRecognize={() => handleDeliveryNoteRecognize()}
        onPrint={handlePrintLabels}
        onStageChange={handleMobileStageChange}
        printState={printState}
        printerDeviceQa={printerDeviceQa}
        records={inbounds}
        recordsLoading={Boolean(meta?.loading)}
        reviewState={reviewState}
        selected={mobileSelected}
      />
      <RawMaterialRollInventoryWorkbench
        supplierReturnEntry={desktopView === "卷料库存" && authState?.authenticated !== false ? (
          <RawMaterialSupplierReturnEntry key={owner} authState={authState}
            className="raw-material-roll-refresh" onChanged={props.onStockChanged} />
        ) : null}
        colorMappingState={colorMappingState}
        inbounds={inbounds}
        meta={meta}
        onOpenColorMappings={() => openSupplierColorMapping()}
        onOpenReceiving={() => setDesktopView("收货录入")}
        onOpenSource={handleOpenRollSource}
      />
      <RawMaterialInboundListPane
        activeTab={activeTab}
        inbounds={inbounds}
        keyword={keyword}
        meta={meta}
        metrics={metrics}
        onKeywordChange={setKeyword}
        onSelect={handleSelectInbound}
        onTabChange={changeTab}
        statementReviewMeta={props.statementReviewMeta}
        records={records}
        selectedId={selected?.id}
        visibleRecords={visibleRecords}
        firstReleaseMode={firstReleaseMode}
        onOpenInventory={() => setDesktopView("卷料库存")}
        onOpenReceive={openDesktopCapture}
        receiveDisabled={reviewState.disabled || deliveryNoteOcrLoading || state.ocrReviewSubmitting || !props.onDeliveryNoteRecognize}
        receiveTitle={reviewState.title}
      />
      <InboundDetail state={state} />
    </section>);
}
