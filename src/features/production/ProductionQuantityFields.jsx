export function ProductionQuantityFields({ draft, onChange }) {
  return <>
    <label>
      <span>已报累计</span>
      <input type="number" readOnly value={draft.previousQualifiedQty} />
    </label>
    <label>
      <span>本次新增合格数</span>
      <input type="number" min="0" value={draft.additionalInput} placeholder="未新增填 0"
        onChange={event => onChange("additionalQualifiedQty", event.target.value)} />
    </label>
    <label>
      <span>最终完工数（含已报累计）</span>
      <input type="number" min="1" value={draft.finalInput} onChange={event => onChange("finalQty", event.target.value)} />
    </label>
    {draft.corrected ? <label>
      <span>完工校正原因（必填）</span>
      <input value={draft.quantityCorrectionReason} onChange={event => onChange("quantityCorrectionReason", event.target.value)} />
    </label> : null}
  </>;
}
