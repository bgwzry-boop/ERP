import "../../styles/features/print-documents.css";
import "../../styles/features/raw-material-foundation.css";
import "../../styles/features/raw-material-roll-inventory.css";
import "../../styles/features/raw-material.css";
import "../../styles/features/raw-material-mobile.css";
import "../../styles/features/raw-material-mobile-atlas.css";
import "../../styles/features/raw-material-print.css";
import "../../styles/features/raw-material-color-mapping.css";
import "../../styles/features/raw-material-scanner-picking.css";
import { RawMaterialInboundPage } from "../../features/raw-materials/RawMaterialInboundPage.jsx";
import { RawMaterialSupplierReturnEntry } from "../../features/raw-materials/RawMaterialSupplierReturnEntry.jsx";
import { RawMaterialScannerPage } from "../../features/raw-materials/RawMaterialScannerPage.jsx";

/** Keeps the raw-material feature code and styles out of the initial desktop shell. */
export function RawMaterialRoute({ view = "inbound", state = {}, actions = {}, firstReleaseMode = false }) {
  if (view === "supplierReturn") {
    return <section aria-label="供应商退货">
      <RawMaterialSupplierReturnEntry authState={state.authState} className="primary-button" onChanged={actions.onStockChanged} />
    </section>;
  }
  if (view === "scanner") {
    return (
      <RawMaterialScannerPage
        authState={state.authState}
        helpers={state.helpers}
        inbounds={state.inbounds}
        onAction={actions.onAction}
        onStockChanged={actions.onStockChanged}
        productionState={state.productionState}
      />
    );
  }
  return (
    <RawMaterialInboundPage
      authState={state.authState}
      currentUser={state.currentUser}
      firstReleaseMode={firstReleaseMode}
      helpers={state.helpers}
      inbounds={state.inbounds}
      meta={state.meta}
      onAction={actions.onAction}
      onStockChanged={actions.onStockChanged}
      onDeliveryNoteRecognize={actions.onDeliveryNoteRecognize}
      onPayableDraftGenerate={actions.onPayableDraftGenerate}
      onStatementPeriodSave={actions.onStatementPeriodSave}
      onPaymentConfirm={actions.onPaymentConfirm}
      onStatementConfirm={actions.onStatementConfirm}
      onStatementReviewConfirm={actions.onStatementReviewConfirm}
      onStatementReviewDraftCreate={actions.onStatementReviewDraftCreate}
      printerDeviceQa={state.printerDeviceQa}
      productionTasks={state.productionTasks}
      selectedId={state.selectedId}
      setSelectedId={actions.setSelectedId}
      statementReviewMeta={state.statementReviewMeta}
      statementReviews={state.statementReviews}
    />
  );
}
