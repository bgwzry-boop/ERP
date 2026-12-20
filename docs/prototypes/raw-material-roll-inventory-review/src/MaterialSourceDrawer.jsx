import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RawMaterialSourceEvidence } from "../../../../src/features/raw-materials/RawMaterialSourceEvidence.jsx";
import { formatRawMaterialColorDisplay } from "../../../../src/features/raw-materials/rawMaterialColorDisplay.js";
import { findMaterialSource, physicalReturnRolls, sourcePosition, statementSource } from "./rawMaterialSourceTrace.js";
import "./material-source-drawer.css";

function canRead(formal, permission) {
  return formal.permissionContext?.actionPermissions?.includes(permission) === true;
}

export function StatementSourceLink({ formal, row }) {
  const [open, setOpen] = useState(false);
  const source = statementSource(row);
  if (!source) return <small>未关联原单</small>;
  if (!canRead(formal, "raw_material.inbound.read")) return <small>无权查看原单</small>;
  return <>
    <button type="button" className="material-source-link" onClick={() => setOpen(true)}>
      {source.isReturn ? "查退货单" : source.candidate ? "核对候选送货单" : "查送货单"}
    </button>
    {open ? <MaterialSourceDrawer formal={formal} source={source} onClose={() => setOpen(false)} /> : null}
  </>;
}

export function MaterialSourceDrawer({ formal, source, onClose }) {
  const dialog = useRef(null);
  const titleId = useId();
  const [stockSource, setStockSource] = useState(null);
  const target = stockSource || source;
  const state = formal.meta.collections?.rawMaterialInbounds;
  const records = formal.data.rawMaterialInbounds ?? [];
  const denied = !canRead(formal, "raw_material.inbound.read");
  const problem = denied ? "无权查看原单，请联系管理员核对岗位权限。"
    : state?.error || state?.stale ? "原单读取失败或数据已更新，请关闭后刷新。"
    : state && !state.hasLoaded ? "正在读取原单…" : "";
  const result = problem ? { error: problem } : findMaterialSource(records, target);
  const { inbound, roll, line, error } = result;
  useEffect(() => {
    const current = dialog.current;
    const trigger = document.activeElement;
    current.showModal();
    return () => {
      current.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(<dialog className="material-source-drawer" ref={dialog} aria-labelledby={titleId}
    onCancel={event => { if (event.target === dialog.current) { event.preventDefault(); onClose(); } }}
    onClick={event => { if (event.target === dialog.current && event.clientX < dialog.current.getBoundingClientRect().left) onClose(); }}>
    <header>
      <div><h2 id={titleId}>{target.candidate ? "候选送货单 · 待核对" : target.isReturn ? "供应商退货单" : "送货单来源"}</h2>
        <p>{target.inboundId}</p></div>
      <button type="button" onClick={onClose}>关闭</button>
    </header>
    <div className="material-source-body" key={JSON.stringify([target.inboundId, target.rollId])}>
      {stockSource ? <button type="button" className="material-source-link" onClick={() => setStockSource(null)}>{source.isReturn ? "返回退货单" : "返回本单卷料"}</button> : null}
      {error ? <p role="status">{error}</p> : <>
        <dl>
          <div><dt>供应商</dt><dd>{inbound.supplierName || "未记录"}</dd></div>
          <div><dt>供应商单号</dt><dd>{inbound.deliveryNoteNo || "未记录"}</dd></div>
          <div><dt>单据状态</dt><dd>{inbound.status || "未记录"}</dd></div>
          {roll ? <>
            <div><dt>当前卷码</dt><dd>{roll.id}</dd></div>
            {roll.parentRollId || roll.sourceRollId ? <div><dt>原卷码</dt><dd>{roll.parentRollId || roll.sourceRollId}</dd></div> : null}
            <div><dt>卷料信息</dt><dd>{rollSummary(roll)}</dd></div>
            <div><dt>原单位置</dt><dd>{result.label}</dd></div>
            <div><dt>识别原文</dt><dd>{line?.sourceText || "未记录"}</dd></div>
          </> : null}
        </dl>
        {canRead(formal, "attachment.view")
          ? <RawMaterialSourceEvidence selected={inbound} authState={formal.authState} operatorId={formal.operatorId}
              initialPageIndex={result.pageIndex ?? 0} />
          : <p>无权查看原单照片</p>}
        {target.isReturn ? <ReturnRolls inbounds={records} returnId={target.inboundId} onSelect={setStockSource} />
          : !roll ? <ReceiptRolls inbound={inbound} onSelect={setStockSource} /> : null}
        {roll ? <ConsumptionRecords inbound={inbound} rollId={roll.id} /> : null}
        {!roll && inbound.ocrLines?.length ? <details className="material-source-lines">
          <summary>原单识别明细（{inbound.ocrLines.length} 行）</summary>
          {inbound.ocrLines.map((item, index) => <p key={index}><strong>{sourcePosition(item).label}</strong><br />{item.sourceText || "未记录识别原文"}</p>)}
        </details> : null}
      </>}
    </div>
  </dialog>, document.body);
}

function rollSummary(roll) {
  const weight = roll.remainingMachineSideWeightKg > 0 ? roll.remainingMachineSideWeightKg
    : roll.leftoverReviewedWeightKg > 0 ? roll.leftoverReviewedWeightKg : roll.weightKg;
  return [formatRawMaterialColorDisplay(roll.factoryColor, roll.supplierColor),
    roll.specDisplay || roll.spec || "规格未记录", weight > 0 ? `${weight} kg` : "重量未记录", roll.inventoryStatus].filter(Boolean).join(" · ");
}

function ReceiptRolls({ inbound, onSelect }) {
  return <section><h3>本单卷料</h3>
    {inbound.rolls?.length ? inbound.rolls.map((roll, index) => <button className="material-source-roll" type="button"
      key={index} disabled={!roll.id} onClick={() => onSelect({ inboundId: inbound.id, rollId: roll.id })}>
      <strong>{roll.id || "卷码未记录"}</strong><span>{rollSummary(roll)}</span>
    </button>) : <p>原单未记录卷码。</p>}
  </section>;
}

function ReturnRolls({ inbounds, returnId, onSelect }) {
  const links = physicalReturnRolls(inbounds, returnId);
  return <section><h3>关联退厂实物</h3>
    {links.length ? links.map((item, index) => <button className="material-source-roll" type="button" key={index}
      disabled={!item.valid} onClick={() => onSelect({ inboundId: item.stockInboundId, rollId: item.rollId })}>
      <strong>{item.rollId}</strong><span>{item.status || "状态未记录"} · {item.stockInboundId}{item.valid ? "" : " · 卷码失效"}</span>
    </button>) : <p>未查到关联退厂扫码记录。</p>}
  </section>;
}

export function ConsumptionRecords({ inbound, rollId }) {
  const records = (inbound.rawMaterialConsumptionRecords ?? []).filter(record =>
    (!record.inboundId || record.inboundId === inbound.id) && (!rollId || record.rollId === rollId));
  return <details className="material-source-lines">
    <summary>消耗记录（{records.length} 条）</summary>
    {records.length ? records.map((record, index) => <p key={record.consumptionRecordId || index}>
      <strong>{record.rollId || "卷码未记录"}</strong> · {record.consumedWeightKg > 0 ? `${record.consumedWeightKg} kg` : "重量未记录"}<br />
      {[record.consumptionRecordId, record.productionTaskId, record.machineId, record.confirmedAt?.slice(0, 10)].filter(Boolean).join(" · ")}
    </p>) : <p>未查到消耗确认记录。</p>}
  </details>;
}
