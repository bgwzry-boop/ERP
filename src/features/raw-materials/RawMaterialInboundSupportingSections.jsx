import { lazy, Suspense } from "react";
import { materialMarginScope, planMaterialMargin, rawMaterialMarginScope } from "../../../shared/rawMaterialMarginScope.js";
const RawMaterialRecordHistory = lazy(() => import("./RawMaterialRecordHistory.jsx").then(module => ({ default: module.RawMaterialRecordHistory })));
import { InfoGrid, Timeline } from "../../shared/ui/operational.jsx";
import {
  buildRawMaterialInboundTimeline,
  buildRawMaterialLossCalibrationOptions,
  buildRawMaterialMarginReviewOptions,
  buildRawMaterialMarginSnapshotOptions,
  canCalibrateRawMaterialLoss,
  canConfirmRawMaterialCostDraft,
  canGenerateRawMaterialCostDraft,
  formatRawMaterialCostConfirmationSummary,
  formatRawMaterialCostDraftSummary,
  formatRawMaterialLossCalibrationSummary,
  formatRawMaterialMarginReportSummary,
  formatRawMaterialMarginSnapshotSummary,
  formatRawMaterialTaskMatch,
} from "./rawMaterialInboundWorkflow.js";

const costHistoryKeys = [
  "rawMaterialCostAllocationDrafts",
  "rawMaterialCostAllocationConfirmations",
  "rawMaterialCostLossCalibrations",
  "rawMaterialOrderMarginSnapshots",
  "rawMaterialOrderMarginReports",
  "rawMaterialCostAllocationWarnings",
];

export function RawMaterialCostProcessingSections({
  actionStates,
  canViewCost,
  hidden = false,
  inbounds,
  marginSourceChanged = false,
  money,
  onAction,
  selected,
  showRecords = true,
}) {
  const {
    costConfirm: costConfirmState,
    costDraft: costDraftState,
    lossCalibration: lossCalibrationState,
    marginReview: marginReviewState,
    marginSnapshot: marginSnapshotState,
  } = actionStates;
  const costHistory = Object.fromEntries(costHistoryKeys.map((key) => [key, selected[key]]));
  const plan = planMaterialMargin(selected, inbounds);
  const { pending, missing } = rawMaterialMarginScope(selected, inbounds);
  const generate = plan.calibrations.length > 0
    || (marginSourceChanged && pending.length > 0 && !plan.message && plan.sources.length > 0);
  const review = pending.length > 0 && !missing.length && !plan.message && !generate;
  const latest = pending.at(-1) ?? selected.rawMaterialOrderMarginReports?.at(-1);
  const sources = generate ? plan.sources : latest?.materialSources ?? [];

  return <div hidden={hidden}>
    <section className="detail-section operational-detail-section-first raw-material-stage-actions">
      <h3>成本、损耗与毛利</h3>
      {canViewCost ? <>
        <p>{materialMarginScope} · 按已校准的原料成本计算</p>
        {plan.message ? <p role="status">{plan.message}</p>
          : missing.length ? <p role="status">原快照缺少订单收入。请补齐后重新生成，旧快照保留。</p>
          : generate && pending.length ? <p role="status">核算依据已更新，请重新生成快照后复核。</p> : null}
        {sources.length > 1 ? <div><strong>合并 {sources.length} 张入库单，同一明细收入只计一次</strong>
          {sources.map(source => <p key={source.inboundId}>{source.inboundId} · 材料成本 {money(source.materialCostAmount)}</p>)}</div> : null}
      </> : null}
      <div className="action-row raw-material-actions">
        <button
          disabled={costDraftState.disabled || !canGenerateRawMaterialCostDraft(selected)}
          title={costDraftState.title || (!canGenerateRawMaterialCostDraft(selected) ? "需先确认消耗，且领料记录必须已匹配生产任务" : "")}
          onClick={() => onAction?.("生成成本草稿", selected.id, { note: "V1 生成原材料成本分摊草稿；仍需成本/管理复核。" })}
          type="button"
        >生成成本草稿</button>
        <button
          disabled={costConfirmState.disabled || !canConfirmRawMaterialCostDraft(selected)}
          title={costConfirmState.title || (!canConfirmRawMaterialCostDraft(selected) ? "需先生成待复核成本草稿" : "")}
          onClick={() => onAction?.("确认成本草稿", selected.id, { note: "V1 复核确认原材料成本快照；损耗和毛利仍走独立流程。" })}
          type="button"
        >确认成本草稿</button>
        <button
          disabled={lossCalibrationState.disabled || !canCalibrateRawMaterialLoss(selected)}
          title={lossCalibrationState.title || (!canCalibrateRawMaterialLoss(selected) ? "需先确认成本草稿，且不能重复校准损耗" : "")}
          onClick={() => onAction?.("校准损耗", selected.id, buildRawMaterialLossCalibrationOptions(selected))}
          type="button"
        >校准损耗</button>
        <button
          disabled={marginSnapshotState.disabled || !generate}
          title={marginSnapshotState.title || plan.message || (!generate ? "需先完成损耗校准，且不能重复生成毛利快照" : "")}
          onClick={() => onAction?.("生成毛利快照", selected.id, buildRawMaterialMarginSnapshotOptions(selected))}
          type="button"
        >生成毛利快照</button>
        <button
          disabled={marginReviewState.disabled || !review}
          title={marginReviewState.title || plan.message || (!review ? "需先生成毛利快照，且订单收入必须完整、不能重复复核" : "")}
          onClick={() => onAction?.("复核毛利快照", selected.id, buildRawMaterialMarginReviewOptions(selected))}
          type="button"
        >复核毛利快照</button>
      </div>
    </section>
    {showRecords ? <>
      <section className="detail-section">
        <h3>成本进度</h3>
        <InfoGrid rows={[
          ["成本草稿", formatRawMaterialCostDraftSummary(selected, canViewCost, money)],
          ["成本确认", formatRawMaterialCostConfirmationSummary(selected, canViewCost, money)],
          ["损耗校准", formatRawMaterialLossCalibrationSummary(selected, canViewCost, money)],
          ["毛利快照", formatRawMaterialMarginSnapshotSummary(selected, canViewCost, money)],
          ["毛利报表", formatRawMaterialMarginReportSummary(selected, canViewCost, money)],
        ]} />
      </section>
      <section className="detail-section">
        <h3>成本记录</h3>
        {costHistoryKeys.some((key) => costHistory[key]?.length) ? <Suspense fallback={<p role="status">正在展开成本记录…</p>}>
          <RawMaterialRecordHistory selected={{ id: selected.id, ...costHistory }} canViewCost={canViewCost} money={money} />
        </Suspense> : <p>暂无成本记录。</p>}
      </section>
    </> : null}
  </div>;
}

export function RawMaterialInboundSupportingSections({
  actionStates,
  canViewCost,
  detailTab,
  firstReleaseMode,
  money,
  onAction,
  selected,
}) {
  return (
    <>
      <RawMaterialCostProcessingSections actionStates={actionStates} canViewCost={canViewCost} hidden={firstReleaseMode || detailTab !== "领料成本"} money={money} onAction={onAction} selected={selected} showRecords={false} />
      <section className="detail-section raw-material-machine-section" hidden={!(["领料成本", "扫码出库"].includes(detailTab))}>
        <h3>{firstReleaseMode ? "扫码出库记录" : "机边领料 / 消耗"}</h3>
        <InfoGrid
          rows={[
            ["领料状态", selected.issueStatus || (selected.rawMaterialIssueRecords?.length ? "部分领料/机边" : "未领料")],
            ["机台/任务", `${selected.machineId || "未分配"} / ${selected.productionTaskId || "未关联生产任务"}`],
            ["任务匹配", formatRawMaterialTaskMatch(selected)],
            ["领料记录", `${selected.rawMaterialIssueRecords?.length || 0}`],
            ["拆卷记录", `${selected.rawMaterialSplitRecords?.length || 0}`],
            ["消耗确认", `${selected.rawMaterialConsumptionRecords?.length || 0}`],
            ["余料退回", `${selected.rawMaterialLeftoverReturnRecords?.length || 0}`],
            ["余料复核", `${selected.rawMaterialLeftoverReviewRecords?.length || 0}`],
            ["成本草稿", formatRawMaterialCostDraftSummary(selected, canViewCost, money)],
            ["成本确认", formatRawMaterialCostConfirmationSummary(selected, canViewCost, money)],
            ["损耗校准", formatRawMaterialLossCalibrationSummary(selected, canViewCost, money)],
            ["毛利快照", formatRawMaterialMarginSnapshotSummary(selected, canViewCost, money)],
            ["毛利报表", formatRawMaterialMarginReportSummary(selected, canViewCost, money)],
          ]}
        />
        {["领料成本", "扫码出库"].includes(detailTab) ? <Suspense fallback={<p role="status">正在展开操作记录…</p>}><RawMaterialRecordHistory selected={selected} canViewCost={canViewCost} money={money} /></Suspense> : null}
      </section>
      <section className="detail-section operational-detail-section-first" hidden={detailTab !== "记录"}>
        <h3>流程记录</h3>
        <Timeline items={buildRawMaterialInboundTimeline(selected)} />
      </section>
    </>
  );
}
