import { useEffect, useRef, useState } from "react";
import { MixedPackageWorkbench } from "../../../../src/features/packing/MixedPackageWorkbench.jsx";
import { completeOfficePackingTask } from "../../../../src/services/officeProductionPackingApiClient.js";
import { correctOfficeFulfillmentNote, resolveOfficeFulfillmentQuantityVariance } from "../../../../src/services/officeFulfillmentApiClient.js";
import { confirmInApp } from "../../../../src/shared/ui/confirmDialog.js";
import { DelegatedBusinessDecisionFields, isDelegatedBusinessDecisionComplete } from "../../../../src/components/DelegatedBusinessDecisionFields.jsx";
import { completeOfficeFulfillment, confirmOfficeFulfillmentPickup, getOfficeFulfillmentOperatorCandidates, getOfficeFulfillmentPickerSuggestions, handoffOfficePaperOutbound, printOfficeFulfillment, recordOfficeStockPreparation, recordOfficeWarehouseOutboundExecution, updateOfficeFulfillmentDispatch } from "../../../../src/services/officeFulfillmentApiClient.js";
import { createOfficeIdempotencyKey } from "../../../../src/services/officeApiClientCore.js";
import { isStockOrderType } from "../../../../shared/orderRouting.js";
import { normalizeInventoryHoldTimestamp } from "../../../../shared/inventoryHoldTime.js";
import { toFactoryDatetimeLocal } from "../../../../shared/fulfillmentHandoffTime.js";
import { hasWarehouseExecutionReceipt } from "../../../../shared/warehouseExecutionReceipt.js";
import { buildStockPickingSlip, buildStockPickingSlipHtml } from "../../../../src/domain/stockPickingSlip.js";
import { printStockPickingSlip } from "../../../../src/features/fulfillment/printStockPickingSlip.js";
import { printNotesInBrowser } from "../../../../src/features/fulfillment/printFulfillmentNotes.js";
import { listOfficePrintJobs } from "../../../../src/services/officePrintJobApiClient.js";
import "./desktop-fulfillment-operations.css";

// 负责人 2026-11-08：办公室针式打印机走浏览器打印，打完由办公室确认。
const BROWSER_PRINT_MODES = new Set(["browser_download", "manual"]);

export function DesktopFulfillmentOperations({ fulfillment, formal }) {
  if (!fulfillment) return null;
  return <FulfillmentOperations key={`${fulfillment.id ?? fulfillment.fulfillmentId}:${formal?.authState?.session?.accessToken ?? formal?.operatorId ?? ""}`} fulfillment={fulfillment} formal={formal} />;
}

const terminalFulfillmentStatuses = ["已取消", "已送达", "已完成", "已提货", "快递已揽收"];
const initialStockStatuses = ["待出库", "待库房备货", "已备货", "待打印标签"];

export function operationsOwnStockPackingEntry(fulfillment, formal) {
  if (!fulfillment) return false;
  const permissions = formal?.permissionContext?.actionPermissions ?? [];
  if (!permissions.includes("packing.complete")) return false;
  const terminal = Boolean(fulfillment.finalDeliveryAt) || terminalFulfillmentStatuses.includes(fulfillment.status);
  if (terminal || fulfillment.physicalOutboundAt) return false;
  const lineId = fulfillment.orderLineId ?? fulfillment.lineId;
  const line = (formal?.data?.orderLines ?? []).find(row => (row.id ?? row.orderLineId) === lineId);
  const orderType = fulfillment.orderType ?? line?.orderType;
  if (!isStockOrderType(orderType)) return false;
  const task = fulfillment.packingTask ?? (formal?.data?.packingTasks ?? []).map(row => row.packingTask ?? row).find(row => (row.orderLineId ?? row.lineId) === lineId);
  const stockPacking = !task && !Number(fulfillment.actualPackageCount || 0) && initialStockStatuses.includes(fulfillment.status);
  return task?.status === "待打包" || stockPacking || Number(fulfillment.actualPackageCount || 0) > 0;
}

// 负责人 2026-11-12「作废重打」：送货单 / 自提单打出来以后（含已拉走、已入对账单）发现错了，在这里改对、作废旧单、重打新单。
function NoteCorrectionPanel({ fulfillment, formal, pickupNote }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ correctedQty: "", correctedUnitPrice: "", address: "", pickerName: "", clearPickerName: false, voidWhole: false, reason: "" });
  const [state, setState] = useState({ busy: false, message: "", error: "" });
  const key = useRef("");
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const set = (name) => (event) => { key.current = ""; const value = event.target.type === "checkbox" ? event.target.checked : event.target.value; setForm((current) => ({ ...current, [name]: value })); };
  const beforeOutbound = !fulfillment.physicalOutboundAt && !fulfillment.loadedAt && !fulfillment.finalDeliveryAt
    && !["已交付", "已送达", "已完成", "已提货", "已拉走", "快递已揽收"].includes(fulfillment.status);
  const currentQty = beforeOutbound
    ? fulfillment.paperOutboundDocument?.instructionQty ?? fulfillment.expectedQty ?? fulfillment.qty
    : fulfillment.actualQty ?? fulfillment.expectedQty ?? fulfillment.qty;
  async function submit() {
    if (submitting.current) return;
    if (!form.reason.trim()) { setState({ busy: false, message: "", error: "请写一句为什么作废重打。" }); return; }
    const changingQuantity = !form.voidWhole && form.correctedQty.trim() !== "" && Number(form.correctedQty) !== Number(currentQty);
    submitting.current = true;
    let result;
    try {
      if (!key.current) {
        const confirmed = await confirmInApp({
          title: form.voidWhole ? "确认作废整张单据" : "核对单据更正",
          message: changingQuantity
            ? `原单 ${currentQty} 个，改为 ${form.correctedQty.trim()} 个。将按库存流水退补差额，旧单作废。`
            : `旧单将作废${form.voidWhole ? "，本次交付取消" : "，按更正内容重打"}。\n原因：${form.reason.trim()}`,
          confirmLabel: "确认更正",
          cancelLabel: "返回核对",
        });
        if (!confirmed || !mounted.current) return;
        key.current = createOfficeIdempotencyKey();
      }
      setState({ busy: true, message: "", error: "" });
      result = await correctOfficeFulfillmentNote({ authState: formal?.authState, operatorId: formal?.operatorId, fulfillment, idempotencyKey: key.current, ...form }, { serverRequired: true });
    } finally {
      submitting.current = false;
    }
    if (!mounted.current) return;
    if (result.blocked) { setState({ busy: false, message: "", error: result.error?.message || "作废重打没有保存。" }); return; }
    key.current = "";
    const changes = (result.changes ?? []).join("，");
    if (!result.reprint) {
      setState({ busy: false, error: "", message: `已作废：${changes}。${result.statementNeedsResend ? "对账单已经发给客户的，请重新发一次。" : ""}` });
      await formal?.actions?.refreshAll?.();
      return;
    }
    if (result.preDepartureQuantityCorrection) {
      setState({ busy: false, error: "", message: `旧单已作废（${changes}）。按改后的数量重新核对备货和包裹，再点「重新打印纸单」。` });
      await formal?.actions?.refreshAll?.();
      return;
    }
    setState({ busy: true, error: "", message: `已作废旧单（${changes}），正在重打…` });
    const reprint = await printOfficeFulfillment({ authState: formal?.authState, operatorId: formal?.operatorId, fulfillment, action: "打印出库单", printAction: "reprint",
      previousPrintRecordId: result.previousPrintRecordId, reprintReason: `作废重打：${form.reason.trim()}`, idempotencyKey: createOfficeIdempotencyKey() }, { serverRequired: true });
    if (!mounted.current) return;
    if (reprint.blocked) { setState({ busy: false, message: "", error: `旧单已作废，但新单没打出来：${reprint.error?.message || "请在上面重新打印。"}` }); await formal?.actions?.refreshAll?.(); return; }
    const jobId = reprint.printJobId ?? reprint.printJob?.printJobId;
    const printed = jobId && BROWSER_PRINT_MODES.has(String(reprint.printJob?.driverMode ?? "").trim())
      ? await printNotesInBrowser({ printJobIds: [jobId], authState: formal?.authState, operatorId: formal?.operatorId }) : null;
    if (!mounted.current) return;
    setState({ busy: false, error: "", message: `${printed?.message || "新单已排队打印。"}${result.statementNeedsResend ? " 对账单已经发给客户的，请重新发一次。" : ""}` });
    await formal?.actions?.refreshAll?.();
  }
  return <fieldset className="note-correction" disabled={state.busy}>
    <legend>作废重打</legend>
    {!open ? <button type="button" onClick={() => setOpen(true)}>作废重打…</button> : <>
      <label className="note-correction-check"><input type="checkbox" checked={form.voidWhole} onChange={set("voidWhole")} />整张不要了（作废不重打；扣过的库存退回，对账单删掉这一行）</label>
      {!form.voidWhole ? <div className="fulfillment-operation-grid">
        <label>实际数量<input inputMode="numeric" value={form.correctedQty} onChange={set("correctedQty")} placeholder={`现在 ${currentQty ?? "—"}，不改留空`} /></label>
        {!beforeOutbound ? <label>单价（元/个）<input inputMode="decimal" value={form.correctedUnitPrice} onChange={set("correctedUnitPrice")} placeholder="不改留空" /></label> : null}
        <label>送货地址<input maxLength={120} value={form.address} onChange={set("address")} placeholder="不改留空" /></label>
        {pickupNote ? <>
          <label>提货人<input maxLength={20} disabled={form.clearPickerName} value={form.pickerName} onChange={set("pickerName")} placeholder={fulfillment.receiverName ? `当前 ${fulfillment.receiverName}，不改留空` : "不改留空"} /></label>
          {fulfillment.receiverName ? <label className="note-correction-check"><input type="checkbox" disabled={Boolean(form.pickerName.trim())} checked={form.clearPickerName} onChange={set("clearPickerName")} />清空提货人</label> : null}
        </> : null}
      </div> : null}
      <label>为什么作废重打<input maxLength={200} value={form.reason} onChange={set("reason")} placeholder="比如：数量写错了，实际 4800 个" /></label>
      <p className="note-correction-hint">{beforeOutbound
        ? "已扣库的单改数量前，先在数量差异里确认本次实发数。保存后旧单作废，按库存流水退补差额。"
        : "改数量或单价会更新未收款的对账明细。已发给客户的对账单需要重发。已收款的差异交财务处理。"}</p>
      {state.error ? <p className="fulfillment-operation-notice" role="alert">{state.error}</p> : null}
      <div><button type="button" onClick={() => { setOpen(false); setState({ busy: false, message: "", error: "" }); }}>先不改</button><button type="button" className="primary" onClick={() => void submit()}>{state.busy ? "正在处理…" : form.voidWhole ? "确认整张作废" : beforeOutbound && form.correctedQty.trim() ? "保存数量更正" : "作废并重打"}</button></div>
    </>}
    {state.message ? <p className="fulfillment-operation-notice" role="status">{state.message}</p> : null}
  </fieldset>;
}

function NoteQuantityVariance({ fulfillment, formal, direct, locked, ask }) {
  const [reason, setReason] = useState("");
  const [delegatedDecision, setDelegatedDecision] = useState({});
  const actual = Number(fulfillment.actualQty);
  const paperQty = Number(fulfillment.paperOutboundDocument?.instructionQty ?? fulfillment.expectedQty);
  const extra = Math.max(0, actual - Number(fulfillment.expectedQty ?? fulfillment.qty));
  const outcome = extra ? "赠送数量" : "按实际数量出库";
  const [confirmGift, setConfirmGift] = useState(false);
  return <fieldset disabled={locked}>
    <legend>数量差异处理</legend>
    {fulfillment.stockDeductedAt
      ? <p>原纸单 {paperQty} 个，库房清点 {actual} 个。保存决定后，再用「作废重打」更正纸单和库存。</p>
      : <p>本批应交 {paperQty} 个，实包 {actual} 个。确认决定后按实包数量打单。</p>}
    {actual <= 0 ? <p>本批实数为 0 个，可按客户决定作废整张单。</p> : <>
      <label>按实数出库的确认依据<input value={reason} maxLength={200} onChange={event => setReason(event.target.value)} placeholder="例如：客户同意本次只发 90 个" /></label>
      {extra ? <label className="fulfillment-operation-check"><input type="checkbox" checked={confirmGift}
        onChange={event => setConfirmGift(event.target.checked)} />同意超出原订单的 {extra} 个按赠送处理</label> : null}
      {!direct ? <DelegatedBusinessDecisionFields scope="fulfillment_quantity_variance" businessType="fulfillment"
        businessId={fulfillment.id} authState={formal.authState} operatorId={formal.operatorId} value={delegatedDecision}
        onChange={setDelegatedDecision} disabled={locked} title="代录有权人的决定" /> : null}
      <button type="button" disabled={!reason.trim() || (extra > 0 && !confirmGift) || (!direct && !isDelegatedBusinessDecisionComplete(delegatedDecision))}
        onClick={() => ask("保存数量差异决定", resolveOfficeFulfillmentQuantityVariance, {
          resolutionResult: outcome, reason: reason.trim(), expectedActualQty: actual,
          ...(direct ? { directDecisionContent: reason.trim() } : { delegatedDecision }),
        }, `${fulfillment.stockDeductedAt ? "原纸单" : "本批应交"} ${paperQty} 个，确认本次实发 ${actual} 个（${outcome}）。依据：${reason.trim()}。`)}>
        核对并保存决定
      </button>
    </>}
  </fieldset>;
}

export function parseActualPackageQuantities(text) {
  const tokens = String(text ?? "").trim().split(/[\s,，;；]+/).filter(Boolean);
  const quantities = tokens.map(Number);
  if (!tokens.length || tokens.length > 10000 || quantities.some(value => !Number.isSafeInteger(value) || value <= 0)) return null;
  return quantities;
}

function FulfillmentOperations({ fulfillment, formal }) {
  const [notice, setNotice] = useState("");
  // 负责人 2026-11-08：打送货单就扣库存；线上库存不够时先让出库工看实物，确认有货再打。
  const [stockShort, setStockShort] = useState(null);
  const [candidates, setCandidates] = useState({ warehouseExecutors: [], drivers: [], loading: true, error: "" });
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState(null);
  const [uncertain, setUncertain] = useState(false);
  const attempt = useRef(null);
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [packageText, setPackageText] = useState("");
  const [uniformCount, setUniformCount] = useState("");
  const [uniformQty, setUniformQty] = useState("");
  const [checked, setChecked] = useState(false);
  const [packingReason, setPackingReason] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [actualQty, setActualQty] = useState("");
  const [preparedQty, setPreparedQty] = useState("");
  const [preparedLocation, setPreparedLocation] = useState("");
  const [preparedNote, setPreparedNote] = useState("");
  const [execution, setExecution] = useState("已备货");
  const [channel, setChannel] = useState("当面");
  const [note, setNote] = useState("");
  const [driverId, setDriverId] = useState("");
  const [routeDate, setRouteDate] = useState("");
  const [routeNo, setRouteNo] = useState("");
  const [routeSequence, setRouteSequence] = useState("1");
  const [actualHandoffLocal, setActualHandoffLocal] = useState("");
  const [stockPackagesOpen, setStockPackagesOpen] = useState(false);
  const [customPackagesOpen, setCustomPackagesOpen] = useState(false);
  const [customMixedOpen, setCustomMixedOpen] = useState(false);
  const permissions = formal?.permissionContext?.actionPermissions ?? [];
  const can = key => permissions.includes(key);
  const common = { authState: formal?.authState, operatorId: formal?.operatorId, fulfillment };
  const terminal = Boolean(fulfillment.finalDeliveryAt) || terminalFulfillmentStatuses.includes(fulfillment.status);
  const lineId = fulfillment.orderLineId ?? fulfillment.lineId;
  const line = (formal?.data?.orderLines ?? []).find(row => (row.id ?? row.orderLineId) === lineId);
  const task = fulfillment.packingTask ?? (formal?.data?.packingTasks ?? []).map(row => row.packingTask ?? row).find(row => (row.orderLineId ?? row.lineId) === lineId);
  const paper = fulfillment.paperOutboundDocument;
  const paperStatus = paper?.status || fulfillment.paperOutboundStatus || "待生成纸单";
  const newPaper = paperStatus === "待生成纸单" && !paper && !fulfillment.printed && !fulfillment.activePrintRecordId;
  const pendingPaper = paperStatus === "待打印确认" && Boolean(paper?.printRecordId || fulfillment.printRecordId);
  const voidedPaper = paperStatus === "已作废待重打" && fulfillment.printRecordStatus === "voided" && Boolean(paper?.printRecordId);
  const needsPrint = newPaper || pendingPaper || voidedPaper;
  const canPrintNote = fulfillment.noteReadiness?.ready === true;
  const preparation = fulfillment.stockPreparation;
  const prepQty = Number(preparedQty);
  const prepExpected = Number(fulfillment.stockPreparationQty);
  const prepMismatch = preparedQty !== "" && prepQty !== prepExpected;
  const canRecordPrep = fulfillment.stockPreparationRequired && needsPrint && !fulfillment.legacyStateReviewRequired
    && prepExpected > 0 && !fulfillment.physicalOutboundAt && !["待补货", "数量差异待处理", "无法出库", "送货异常"].includes(fulfillment.status);
  const employees = candidates.warehouseExecutors;
  const drivers = candidates.drivers;
  const canReadCandidates = can("fulfillment.warehouse.execute") || can("fulfillment.dispatch.update");
  useEffect(() => {
    if (!canReadCandidates) return;
    let active = true;
    const controller = new AbortController();
    getOfficeFulfillmentOperatorCandidates({authState: formal?.authState, operatorId: formal?.operatorId}, { serverRequired: true, signal: controller.signal }).then(result => {
      if (!active) return;
      setCandidates(result.source === "api" && !result.error ? { warehouseExecutors: result.warehouseExecutors, drivers: result.drivers, loading: false, error: "" } : { warehouseExecutors: [], drivers: [], loading: false, error: "办理人员读取失败，请刷新重试。" });
    });
    return () => { active = false; controller.abort(); };
  }, [canReadCandidates, formal?.authState, formal?.operatorId]);
  const expected = Number(fulfillment.qty ?? fulfillment.expectedQty ?? 0);
  const method = fulfillment.method ?? fulfillment.fulfillmentMethod;
  // 负责人 2026-11-04：自提单上单独印「提货人」（客户 A 的单子常由 B、C 来拿）；列出以前来拿过货的人供选择。
  const pickupNote = ["自提", "pickup"].includes(String(method ?? "").trim());
  const [pickerName, setPickerName] = useState(fulfillment.receiverName ?? "");
  const [pickerSuggestions, setPickerSuggestions] = useState([]);
  useEffect(() => {
    if (!pickupNote || !can("fulfillment.print") || !fulfillment.customerId) return undefined;
    let active = true;
    const controller = new AbortController();
    getOfficeFulfillmentPickerSuggestions({ authState: formal?.authState, operatorId: formal?.operatorId, customerId: fulfillment.customerId }, { signal: controller.signal })
      .then(result => { if (active) setPickerSuggestions(result.items ?? []); });
    return () => { active = false; controller.abort(); };
  }, [pickupNote, fulfillment.customerId, formal?.authState, formal?.operatorId]);
  // 订单录入可按整单打备货小票。发货安排按当前批次，含办公室已确认的改量。
  async function printSlip() {
    if (!line || !(prepExpected > 0)) { setNotice("本批订单或应备数量尚待核对，请刷新后再试。"); return; }
    const orderId = line?.orderId ?? line?.orderNo ?? fulfillment.orderId;
    const customerName = fulfillment.customerSnapshot?.name ?? fulfillment.customerName ?? line?.customerName;
    const orderLines = [{ ...line, qty: prepExpected, zone: fulfillment.zone ?? line.zone }];
    const html = buildStockPickingSlipHtml(buildStockPickingSlip({ orderLines, customerName, orderNo: orderId, pickerName: pickupNote ? (newPaper ? pickerName : fulfillment.receiverName ?? "").trim() : "" }));
    if (!html) { setNotice("本批没有待出库的现货，不用打备货小票。"); return; }
    const opened = await printStockPickingSlip(html);
    if (mounted.current && !opened) setNotice("打印窗口没有打开，请再点一次「打印备货小票」。");
  }
  const packages = parseActualPackageQuantities(packageText);
  const packTotal = packages?.reduce((sum, qty) => sum + qty, 0) ?? 0;
  const orderType = fulfillment.orderType ?? line?.orderType;
  const stockOrder = isStockOrderType(orderType);
  const stockPacking = !task && stockOrder && !fulfillment.actualPackageCount && initialStockStatuses.includes(fulfillment.status);
  const canPack = !terminal && !fulfillment.physicalOutboundAt && (task?.status === "待打包" || stockPacking);
  const showStockPackages = operationsOwnStockPackingEntry(fulfillment, formal);
  const showCustomPackages = canPack && can("packing.complete") && !stockOrder;
  const showCustomCorrection = !terminal && !fulfillment.physicalOutboundAt && !stockOrder && !showCustomPackages
    && Number(fulfillment.actualPackageCount) > 0 && (can("packing.complete") || can("fulfillment.print"));
  const packingBlocker = fulfillment.outboundPackageReadiness?.ready === false ? fulfillment.outboundPackageReadiness.reason : "";
  const noteStillInWarehouse = !fulfillment.physicalOutboundAt && !fulfillment.loadedAt && !fulfillment.finalDeliveryAt;
  const mayRecordPrintedDifference = Boolean(fulfillment.stockDeductedAt)
    && paper?.status === "已打印待交库房" && noteStillInWarehouse;
  const warehouseOptions = paper?.status === "已交库房"
    ? ["已备货", "实物已出库", "数量不符", "无法出库"]
    : mayRecordPrintedDifference ? ["已备货", "数量不符"] : ["已备货"];
  const warehouseResult = warehouseOptions.includes(execution) ? execution : "已备货";
  const locked = busy || uncertain || Boolean(confirmation);

  function prepare(label, execute, payload, summary) {
    if (pending.current || uncertain) return;
    setNotice("");
    setConfirmation({ label, execute, payload: structuredClone(payload), summary });
  }
  async function commit(retry = false) {
    const current = retry ? attempt.current : confirmation && { ...confirmation, payload: { ...confirmation.payload, idempotencyKey: createOfficeIdempotencyKey() } };
    if (!current || pending.current) return;
    pending.current = true;
    attempt.current = current;
    setBusy(true);
    try {
      const result = await current.execute(current.payload, { serverRequired: true });
      if (!mounted.current) return;
      if (result.source !== "api" || result.blocked || result.error || !hasCompleteFulfillmentReceipt(current, result)) {
        const unknown = !result.error?.status || result.error.status >= 500;
        setUncertain(unknown);
        setNotice(unknown ? "网络未确认结果，请保持当前内容并重试本次操作。" : result.error?.message || "未保存，请核对后再提交。");
        if (!unknown && result.error?.code === "FULFILLMENT_NOTE_STOCK_SHORT") setStockShort({ label: current.label, execute: current.execute, payload: current.payload, summary: current.summary, confirmedBy: "" });
        if (!unknown) { attempt.current = null; setConfirmation(null); }
        return;
      }
      attempt.current = null;
      setConfirmation(null);
      setUncertain(false);
      setChecked(false);
      setPackingReason("");
      const browserJob = ["创建出库单打印任务", "重打已作废纸单"].includes(current.label) && BROWSER_PRINT_MODES.has(String(result.printJob?.driverMode ?? "").trim())
        ? (result.printJobId ?? result.printJob?.printJobId) : "";
      if (browserJob) {
        setNotice("正在打开打印窗口，请选针式打印机…");
        const printed = await printNotesInBrowser({ printJobIds: [browserJob], authState: formal?.authState, operatorId: formal?.operatorId });
        if (!mounted.current) return;
        setNotice(printed.message);
      } else {
        setNotice(current.label === "创建出库单打印任务" ? "打印任务已创建。请在打印中心完成实际打印，再交库房。" : `${current.label}已保存。`);
      }
      await formal.actions.refreshAll();
    } catch {
      if (!mounted.current) return;
      if (!attempt.current) { setNotice("已保存，但列表刷新未完成，请刷新页面核对最新记录。"); return; }
      setUncertain(true);
      setNotice("结果尚未确认，请重试本次操作；系统会使用同一提交编号核对，避免重复登记。");
    } finally { pending.current = false; if (mounted.current) setBusy(false); }
  }
  const ask = (label, execute, payload, summary) => prepare(label, execute, { ...common, ...payload }, summary);
  // 已建了纸单、还没确认打印的：再打一次并确认。
  async function printPendingNote() {
    const printRecordId = paper?.printRecordId ?? fulfillment.printRecordId;
    if (pending.current || !printRecordId || !canPrintNote) return;
    pending.current = true;
    setBusy(true);
    try {
      const jobs = await listOfficePrintJobs({ authState: formal?.authState, operatorId: formal?.operatorId, query: { printRecordId, status: "queued" } }, { serverRequired: true });
      const job = (jobs.items ?? []).find(row => BROWSER_PRINT_MODES.has(String(row.driverMode ?? "").trim()) && row.jobStatus === "queued");
      if (!job) { setNotice(jobs.blocked ? jobs.error?.message || "打印任务读取失败。" : "没有等待打印的纸单，请刷新后再看。"); return; }
      setNotice("正在打开打印窗口，请选针式打印机…");
      const printed = await printNotesInBrowser({ printJobIds: [job.printJobId], authState: formal?.authState, operatorId: formal?.operatorId });
      if (!mounted.current) return;
      setNotice(printed.message);
      if (printed.printed) await formal.actions.refreshAll();
    } finally { pending.current = false; if (mounted.current) setBusy(false); }
  }
  function fillUniform() {
    const count = Number(uniformCount), qty = Number(uniformQty);
    if (!Number.isSafeInteger(count) || count < 1 || count > 10000 || !Number.isSafeInteger(qty) || qty < 1) return setNotice("实际包数和每包数量都要填写正整数。");
    setPackageText(Array(count).fill(qty).join("\n")); setChecked(false);
  }

  return <section className="business-detail-section desktop-fulfillment-operations" aria-label="出库办理">
    {candidates.error && <p role="alert">{candidates.error}</p>}
    {notice && <p className="fulfillment-operation-notice" role="status">{notice}</p>}
    {!terminal && showStockPackages ? <div className="fulfillment-package-entry">
      <button type="button" className="primary" aria-expanded={stockPackagesOpen} onClick={() => setStockPackagesOpen(value => !value)}>{stockPackagesOpen ? "收起实物包裹" : "登记 / 更正实物包裹"}</button>
      <div hidden={!stockPackagesOpen}>
        <details className="fulfillment-note"><summary>混装规则</summary><p>通货可混装，含不足约 1000、来厂自提。逐项登记，并核对包内合计。</p><p>同一订单可混装尺寸和颜色。每个实物包只有一个包码，逐项核实后再打印贴牌。</p></details>
        <MixedPackageWorkbench collapseIntro authState={formal?.authState} fulfillmentId={fulfillment.id ?? fulfillment.fulfillmentId} orderLineId={lineId} onSaved={() => formal?.actions?.refreshAll?.()} onBusyChange={setBusy} />
      </div>
    </div> : null}
    {!terminal && showCustomPackages ? <div className="fulfillment-package-entry">
      <button type="button" className="primary" aria-expanded={customPackagesOpen} onClick={() => setCustomPackagesOpen(value => !value)}>{customPackagesOpen ? "收起本明细包裹" : "登记本明细包裹"}</button>
      <div hidden={!customPackagesOpen}>
      <details className="fulfillment-note"><summary>打包说明</summary><p>本次应交 {expected.toLocaleString()} 个。先按实物核对，再登记每包数量。</p><p>定制单一般不混装，只登记本明细的独立包裹。客户同意时，用下面的「客户同意混装」把同一订单的几项装进一包。</p></details>
      <fieldset disabled={locked}>
        <legend>登记实际包裹</legend>
        <div className="fulfillment-operation-grid"><label>实际包数<input type="number" min="1" step="1" value={uniformCount} onChange={event => setUniformCount(event.target.value)} /></label><label>每包数量<input type="number" min="1" step="1" value={uniformQty} onChange={event => setUniformQty(event.target.value)} /></label></div>
        <button type="button" onClick={fillUniform}>填入逐包明细</button>
        <label>逐包数量（每行一包，可修改）<textarea rows="4" value={packageText} onChange={event => { setPackageText(event.target.value); setChecked(false); }} placeholder={"例如：\n1000\n1000"} /></label>
        <p>{packages ? `${packages.length} 包，合计 ${packTotal.toLocaleString()} 个` : "请填入实际每包数量"}{packages && packTotal !== expected ? "；与应交数量有差异，保存后需继续核对差异。" : ""}</p>
        <label className="fulfillment-operation-check"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />已按实物核对每包内容、数量及挂牌对应关系</label>
        <label>核对依据<input value={packingReason} onChange={event => setPackingReason(event.target.value)} placeholder="填写清点方式和核对结果" /></label>
        <button type="button" className="primary" disabled={!packages || !checked || !packingReason.trim()} onClick={() => ask("登记实际包裹", completeOfficePackingTask, { packingTaskId: task?.packingTaskId ?? task?.id ?? `PKT-F-${fulfillment.id}`, orderLineId: lineId, fulfillmentId: fulfillment.id, actualPackedQty: packTotal, packageCount: packages.length, remark: packingReason.trim(), packages: packages.map(packedQty => ({ packedQty, confirmed: checked })) }, `${packages.length} 个独立包裹，合计 ${packTotal} 个。核对依据：${packingReason.trim()}。数量差异需先处理。`)}>核对并登记包裹</button>
      </fieldset>
      <button type="button" aria-expanded={customMixedOpen} onClick={() => setCustomMixedOpen(value => !value)}>{customMixedOpen ? "收起客户同意混装" : "客户同意混装（同订单几项装一包）"}</button>
      {customMixedOpen ? <MixedPackageWorkbench collapseIntro authState={formal?.authState} fulfillmentId={fulfillment.id ?? fulfillment.fulfillmentId} orderLineId={lineId} onSaved={() => formal?.actions?.refreshAll?.()} onBusyChange={setBusy} /> : null}
      </div>
    </div> : null}
    {showCustomCorrection ? <div className="fulfillment-package-entry">
      <button type="button" aria-expanded={customMixedOpen} onClick={() => setCustomMixedOpen(value => !value)}>{customMixedOpen ? "收起包裹更正" : "更正本批实物包裹"}</button>
      {customMixedOpen ? <MixedPackageWorkbench collapseIntro singleLineCorrection authState={formal?.authState} fulfillmentId={fulfillment.id ?? fulfillment.fulfillmentId}
        orderLineId={lineId} onSaved={() => formal?.actions?.refreshAll?.()} onBusyChange={setBusy} /> : null}
    </div> : null}
    {fulfillment.status === "数量差异待处理" && (fulfillment.stockDeductedAt || newPaper) && noteStillInWarehouse && can("fulfillment.quantity_variance.resolve")
      ? <NoteQuantityVariance key={`quantity-variance:${fulfillment.id}:${fulfillment.revision ?? 0}`} fulfillment={fulfillment} formal={formal}
        direct={can("fulfillment.quantity_variance.direct")} locked={locked} ask={ask} /> : null}
    {can("fulfillment.print") && (fulfillment.printed === true || fulfillment.activePrintRecordId) && !["已取消", "已作废"].includes(fulfillment.status)
      ? <NoteCorrectionPanel key={`note-correction:${fulfillment.id}:${fulfillment.revision ?? 0}`} fulfillment={fulfillment} formal={formal} pickupNote={pickupNote} /> : null}
    <h3>出库办理</h3>
    {fulfillment.lastCorrectionStockShortfallQty > 0 ? <p className="fulfillment-stock-note warn" role="alert">
      上次更正实数时可用库存不足，少扣了 {fulfillment.lastCorrectionStockShortfallQty} 个，请核对盘点修正记录。
    </p> : null}
    {terminal ? <p>本次交付已结束，保留现有出库与签收记录供核对。</p> : <>
      {task?.status === "已完成" && <p>实包已登记：{fulfillment.actualPackageCount ?? task.packageCount ?? "请在打包明细核对"}。如需改变数量或重打挂牌，请先处理包裹更正，不能重复完成打包。</p>}
      {can("fulfillment.print") && method === "送货" && !fulfillment.physicalOutboundAt && !fulfillment.packingGroupAnchorId
        && fulfillment.actualPackageCount > 0 && !fulfillment.labelPrintRecordId && !customMixedOpen ? (
          <button type="button" disabled={locked} onClick={() => ask("打印本批独立包裹挂牌", printOfficeFulfillment,
            { documentType: "package_label", printAction: "first_print" }, `按本批 ${fulfillment.actualPackageCount} 个有效包码打印挂牌。`)}>
            打印本批独立包裹挂牌
          </button>
        ) : null}
      {fulfillment.stockPreparationRequired && !fulfillment.physicalOutboundAt && <fieldset disabled={locked}>
        <legend>库房备货</legend>
        {preparation ? <p>{preparation.confirmed ? "已确认备货" : "上次登记"} · {preparation.quantity} 个 · {preparation.employeeName}{preparation.location ? ` · ${preparation.location}` : ""}</p> : null}
        {!preparation?.confirmed && <p>{prepExpected > 0 ? `本批应备 ${prepExpected} 个。` : "本批应备数量待核对。"}</p>}
        {can("fulfillment.print") && needsPrint ? <button type="button" disabled={!(prepExpected > 0)} onClick={() => void printSlip()}>打印备货小票</button> : null}
        {canRecordPrep && can("fulfillment.warehouse.execute") ? <details open={!preparation?.confirmed}>
          <summary>{preparation?.confirmed ? "重新核对备货" : "登记实点数量"}</summary>
          <div className="fulfillment-operation-grid">
            <label>实际备货人<select aria-label="实际备货人" value={employeeId} onChange={event => setEmployeeId(event.target.value)}><option value="">请选择</option>{employees.map(row => <option key={row.employeeId} value={row.employeeId}>{row.name}</option>)}</select></label>
            <label>实点数量（个）<input type="number" min="0" max="10000000" step="1" value={preparedQty} onChange={event => setPreparedQty(event.target.value)} /></label>
          </div>
          {!employees.length ? <p>{candidates.loading ? "正在读取在岗员工…" : "暂无在岗人员可选，请核对员工档案。"}</p> : null}
          <label>备货位置（选填）<input maxLength={80} value={preparedLocation} onChange={event => setPreparedLocation(event.target.value)} /></label>
          <label>{prepMismatch ? "数量差异原因" : "备货备注（选填）"}<input maxLength={200} value={preparedNote} onChange={event => setPreparedNote(event.target.value)} /></label>
          <button type="button" disabled={!employeeId || preparedQty === "" || !Number.isSafeInteger(prepQty) || prepQty < 0 || prepQty > 10_000_000 || (prepMismatch && !preparedNote.trim())}
            onClick={() => ask(prepMismatch ? "登记备货差异" : "确认备货", recordOfficeStockPreparation,
              { employeeId, preparedQty: prepQty, location: preparedLocation.trim(), note: preparedNote.trim() },
              `${employees.find(row => row.employeeId === employeeId)?.name ?? ""}实点 ${prepQty} 个，应备 ${prepExpected} 个。${prepMismatch ? "正式单继续等待数量核对。" : "核对后可打印正式单。"}`)}>核对备货数量</button>
        </details> : null}
      </fieldset>}
      {can("fulfillment.print") && !fulfillment.physicalOutboundAt && <fieldset disabled={locked}><legend>纸质出库单</legend><p>当前：{paperStatus}。</p>{fulfillment.stockDeductionNote ? <p className={/没扣/u.test(fulfillment.stockDeductionNote) ? "fulfillment-stock-note warn" : "fulfillment-stock-note"}>首次打印记录：{fulfillment.stockDeductionNote}</p> : null}
        {canPrintNote && needsPrint ? <>
          {pickupNote && newPaper ? <div className="fulfillment-picker"><label>提货人（实际来拿货的人，可不填）<input list={`picker-${fulfillment.id}`} value={pickerName} maxLength={20} placeholder="选择或输入名字" onChange={event => setPickerName(event.target.value)} /></label><datalist id={`picker-${fulfillment.id}`}>{pickerSuggestions.map(name => <option key={name} value={name} />)}</datalist>{pickerSuggestions.length ? <div className="fulfillment-picker-quick" aria-label="常用拿货人">{pickerSuggestions.slice(0, 6).map(name => <button key={name} type="button" className={name === pickerName ? "is-active" : ""} onClick={() => setPickerName(name)}>{name}</button>)}</div> : null}</div> : null}
          {pendingPaper ? <button type="button" className="primary" onClick={() => void printPendingNote()}>打印纸单并确认</button> : null}
          {newPaper ? <button type="button" onClick={() => ask("创建出库单打印任务", printOfficeFulfillment, { action: "打印出库单", printAction: "first_print", ...(pickupNote && pickerName.trim() ? { pickerName: pickerName.trim() } : {}) }, `创建待实际打印的出库单任务${pickupNote && pickerName.trim() ? `，提货人：${pickerName.trim()}` : ""}；打印完成后才能交库房。`)}>创建打印任务</button> : null}
          {voidedPaper ? <button type="button" onClick={() => ask("重打已作废纸单", printOfficeFulfillment, { action: "打印出库单", printAction: "reprint", previousPrintRecordId: paper.printRecordId, reprintReason: paper.voidReason || "原纸单已作废，重新打印" }, "按已更正的单据重新创建打印任务。")}>重新打印纸单</button> : null}
        </> : needsPrint && <p>{fulfillment.noteReadiness?.reason || "打单条件尚未读到，请刷新发货安排。"}</p>}
      </fieldset>}
      {can("fulfillment.paper.handoff") && !fulfillment.legacyStateReviewRequired && paper?.status === "已打印待交库房" && <fieldset disabled={locked}><legend>交库房</legend><button type="button" onClick={() => ask("纸单交库房", handoffOfficePaperOutbound, { paperOutboundDocument: paper, note }, `确认第 ${paper.documentVersion} 版出库纸单已交到库房。`)}>确认纸单已交库房</button></fieldset>}
      {can("fulfillment.warehouse.execute") && (fulfillment.warehouseTaskVisible || paper?.status === "已交库房") && !fulfillment.physicalOutboundAt && <fieldset disabled={locked}>
        <legend>库房实际执行</legend>
        {packingBlocker ? <p role="status">{packingBlocker}</p> : null}
        <label>执行人<select value={employeeId} onChange={event => setEmployeeId(event.target.value)}><option value="">选择实际执行人</option>{employees.map(row => <option key={row.employeeId} value={row.employeeId}>{row.name}</option>)}</select></label>
        {!employees.length && <p>{candidates.loading ? "正在读取在岗员工…" : "暂无可选在岗员工，请先核对员工档案。"}</p>}
        <div className="fulfillment-operation-grid"><label>执行结果<select value={warehouseResult} onChange={event => setExecution(event.target.value)}>{warehouseOptions.map(value => <option key={value}>{value}</option>)}</select></label><label>反馈方式<select value={channel} onChange={event => setChannel(event.target.value)}>{["当面", "电话", "微信", "纸面", "其他"].map(value => <option key={value}>{value}</option>)}</select></label></div>
        {warehouseResult !== "已备货" && <label>实际数量<input type="number" min="0" step="1" value={actualQty} onChange={event => setActualQty(event.target.value)} /></label>}
        <label>说明<textarea rows="2" value={note} onChange={event => setNote(event.target.value)} placeholder="差异、无法出库或需要交接的事项" /></label>
        <button type="button" className="primary" disabled={!employeeId || (warehouseResult === "实物已出库" && Boolean(packingBlocker)) || (warehouseResult !== "已备货" && (actualQty === "" || !Number.isSafeInteger(Number(actualQty)) || Number(actualQty) < 0)) || (["数量不符", "无法出库"].includes(warehouseResult) && !note.trim())} onClick={() => ask("登记库房执行", recordOfficeWarehouseOutboundExecution, { paperOutboundDocument: paper, result: warehouseResult, actualQty: warehouseResult === "已备货" ? undefined : Number(actualQty), physicalExecutorEmployeeId: employeeId, feedbackChannel: channel, executedAt: new Date().toISOString(), note }, `${employees.find(row => row.employeeId === employeeId)?.name}：${warehouseResult}${warehouseResult === "已备货" ? "" : ` ${actualQty} 个`}。实物出库将由系统按记录更新库存。`)}>核对执行结果</button>
      </fieldset>}
      {method === "送货" && can("fulfillment.dispatch.update") && <fieldset disabled={locked}>
        <legend>安排送货</legend><details className="fulfillment-note"><summary>送货说明</summary><p>司机在手机逐包扫码装车，并上传送货照片、签字照片或未签原因。</p></details>
        <label>司机<select value={driverId} onChange={event => setDriverId(event.target.value)}><option value="">选择已启用司机账号</option>{drivers.map(row => <option key={row.userId} value={row.userId}>{row.name}</option>)}</select></label>
        {!drivers.length && <p>{candidates.loading ? "正在读取可派单司机…" : "没有已启用的司机账号，请先由管理员核对司机岗位和账号。"}</p>}
        <div className="fulfillment-operation-grid"><label>送货日期<input type="date" value={routeDate} onChange={event => setRouteDate(event.target.value)} /></label><label>车次<input value={routeNo} onChange={event => setRouteNo(event.target.value)} placeholder="填写实际车次" /></label><label>本车顺序<input type="number" min="1" step="1" value={routeSequence} onChange={event => setRouteSequence(event.target.value)} /></label></div>
        <button type="button" disabled={!driverId || !routeDate || !routeNo.trim() || !Number.isSafeInteger(Number(routeSequence)) || Number(routeSequence) < 1} onClick={() => ask("安排送货", updateOfficeFulfillmentDispatch, { driverId, routeDate, routeNo: routeNo.trim(), routeSequence: Number(routeSequence), remark: note }, `${drivers.find(row => row.userId === driverId)?.name}，${routeDate}，车次 ${routeNo}，顺序 ${routeSequence}。`)}>核对并派单</button>
      </fieldset>}
      {fulfillment.physicalOutboundAt && method === "自提" && can("fulfillment.complete") && <button type="button" className="primary" disabled={locked} onClick={() => ask("确认客户自提", completeOfficeFulfillment, { confirmedFinalDelivery: true, actualQty: fulfillment.actualQty ?? expected, remark: note }, "确认客户已实际提走本次货物，完成最终交付。")}>核对客户提货</button>}
      {fulfillment.physicalOutboundAt && ["快递", "物流", "快递快运"].includes(method) && can("fulfillment.pickup.confirm") && <fieldset disabled={locked}>
        <legend>核对快递揽收</legend>
        <label>实际拉走时间（北京时间）<input type="datetime-local" step="1" value={actualHandoffLocal} min={toFactoryDatetimeLocal(fulfillment.physicalOutboundAt)} max={toFactoryDatetimeLocal(new Date().toISOString())} onChange={event => setActualHandoffLocal(event.target.value)} /></label>
        <details className="fulfillment-note"><summary>对账时间说明</summary><p>按实际拉走日期进入对账，系统另外记录本次确认时间；放入待提货区不代表已拉走。</p></details>
        <button type="button" className="primary" disabled={!actualHandoffLocal} onClick={() => {
          const actualHandoffAt = normalizeInventoryHoldTimestamp(actualHandoffLocal);
          if (!actualHandoffAt || Date.parse(actualHandoffAt) < Date.parse(fulfillment.physicalOutboundAt) || Date.parse(actualHandoffAt) > Date.now()) return setNotice("请核对实际拉走时间，不能早于实物出库或晚于现在。");
          ask("确认快递揽收", confirmOfficeFulfillmentPickup, { confirmedFinalDelivery: true, actualHandoffAt, remark: note }, `确认承运方已实际接收本次货物。实际拉走：${actualHandoffLocal.replace("T", " ")}（北京时间）；另记本次确认时间。`);
        }}>核对快递揽收</button>
      </fieldset>}
      {!permissions.some(key => ["packing.complete", "fulfillment.print", "fulfillment.warehouse.execute", "fulfillment.dispatch.update", "fulfillment.complete", "fulfillment.pickup.confirm"].includes(key)) && <p>当前账号仅可查看，请由对应岗位办理。</p>}
    </>}
    {stockShort && !confirmation ? <div className="fulfillment-operation-confirm" role="group" aria-label="出库工确认有货">
      <strong>线上库存不够，先请出库工看实物</strong>
      <p>系统里这个货的库存不够（或对不上），打出来扣不了库存。请出库工到库里看过，确认有货再打；打出来不扣库存，会提醒盘点修正。</p>
      <label>出库工名字<input maxLength={20} value={stockShort.confirmedBy} onChange={(event) => setStockShort((value) => ({ ...value, confirmedBy: event.target.value }))} placeholder="比如：老王" /></label>
      <div><button type="button" disabled={busy} onClick={() => setStockShort(null)}>先不打</button><button type="button" className="primary" disabled={busy || !stockShort.confirmedBy.trim()} onClick={() => { const next = stockShort; setStockShort(null); prepare(next.label, next.execute, { ...next.payload, warehouseStockConfirmation: { confirmedBy: next.confirmedBy.trim() } }, `${next.summary} 出库工${next.confirmedBy.trim()}已看过实物，确认有货。`); }}>出库工已确认有货，继续打印</button></div>
    </div> : null}
    {confirmation && <div className="fulfillment-operation-confirm" role="group" aria-label="提交前核对"><strong>{confirmation.label}</strong><p>{confirmation.summary}</p><div><button type="button" disabled={busy || uncertain} onClick={() => setConfirmation(null)}>返回修改</button><button type="button" className="primary" disabled={busy} onClick={() => commit(uncertain)}>{busy ? "正在保存…" : uncertain ? "重试本次操作" : "确认提交"}</button></div></div>}
  </section>;
}

export function hasCompleteFulfillmentReceipt(attempt, result) {
  if (!result?.operationLogId) return false;
  const input = attempt.payload;
  if (attempt.execute === completeOfficePackingTask) return result.packingTaskId === input.packingTaskId && result.fulfillmentId === input.fulfillmentId && result.orderLineId === input.orderLineId && Array.isArray(result.packageIds) && result.packageIds.length === input.packageCount && result.packageIds.every(id => typeof id === "string" && id.length > 0) && new Set(result.packageIds).size === result.packageIds.length;
  if (attempt.execute === resolveOfficeFulfillmentQuantityVariance) {
    return result.quantityVarianceResolution?.fulfillmentId === input.fulfillment?.id
      && result.quantityVarianceResolution?.resolutionResult === input.resolutionResult
      && Number(result.quantityVarianceResolution?.actualQty) === input.expectedActualQty
      && Boolean(result.quantityVarianceResolution?.businessDecisionId);
  }
  if (result.fulfillmentId !== input.fulfillment?.id) return false;
  if (attempt.execute === printOfficeFulfillment) return Boolean((result.printJobId ?? result.printJob?.printJobId) && (result.printRecord?.printRecordId ?? result.printRecord?.id));
  if (attempt.execute === handoffOfficePaperOutbound) return (result.paperOutboundDocument?.paperOutboundDocumentId ?? result.paperOutboundDocument?.id) === (input.paperOutboundDocument?.paperOutboundDocumentId ?? input.paperOutboundDocument?.id);
  if (attempt.execute === recordOfficeWarehouseOutboundExecution) return hasWarehouseExecutionReceipt(result, input);
  if (attempt.execute === updateOfficeFulfillmentDispatch) return result.dispatch?.driverId === input.driverId;
  return Boolean(result.status);
}
