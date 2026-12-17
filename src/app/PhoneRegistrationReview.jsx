import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { assignPhoneRegistration, listPhoneRegistrations } from "../services/officePhoneRegistration.js";
import { usePhoneIdentityAvailable } from "./RuntimePhoneIdentity.jsx";

const scopes = {
  office: "收货核对、打印和贴标，含对账代录",
  warehouse: "卷料查询、原料退厂",
  finance: "供应商对账和付款",
  workshop: "车间报工，需已有车间和机台",
  packing: "实物打包、包裹挂牌",
  driver: "装车扫码、送货交接",
  management: "管理业务、审核和分配岗位",
  technical_operations: "系统配置和技术维护",
};

export function PhoneRegistrationReview({ authState }) {
  const available = usePhoneIdentityAvailable(true);
  const [open, setOpen] = useState(false);
  if (!available) return null;
  return <>
    <button className="ghost-button" type="button" onClick={() => setOpen(true)}>注册审核</button>
    {open && createPortal(<ReviewDialog authState={authState} onClose={() => setOpen(false)} />, document.body)}
  </>;
}

function ReviewDialog({ authState, onClose }) {
  const dialog = useRef(null);
  const submitting = useRef(false);
  const [request, setRequest] = useState({ page: 1 });
  const [data, setData] = useState(null);
  const [applicantId, setApplicantId] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [selected, setSelected] = useState([]);
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const applicant = data?.items.find((item) => item.userId === applicantId);
  const employee = data?.assignmentOptions.employees.find((item) => item.employeeId === employeeId);
  const assignedRoles = selected.map((key) => data?.assignmentOptions.roles.find((item) => item.roleKey === key)?.name);
  const canAssign = applicant && employee && selected.length && confirmed && !saving && !error;

  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    listPhoneRegistrations(authState, request.page, controller.signal).then((result) => {
      if (!controller.signal.aborted) setData(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError("未能取得待审核名单，请检查权限后刷新。");
    });
    return () => controller.abort();
  }, [authState.session.accessToken, request]);

  function resetSelection() {
    setConfirmed(false);
    setEmployeeId("");
    setSelected([]);
  }

  function reload(page = 1, message = "") {
    setData(null);
    setApplicantId("");
    resetSelection();
    setError("");
    setNotice(message);
    setRequest({ page });
  }

  async function assign() {
    if (!canAssign || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setNotice("");
    try {
      const result = await assignPhoneRegistration(authState, applicant, employee, selected);
      if (result.error) setError(result.error);
      else reload(1, `${employee.name}已绑定，岗位为${assignedRoles.join("、")}。请员工刷新审核结果。`);
    } catch {
      setError("审核结果未确认，请先刷新名单核对，避免重复提交。");
    } finally {
      setSaving(false);
      submitting.current = false;
    }
  }

  return <dialog className="phone-registration-review" ref={dialog} aria-labelledby="phone-review-title"
    onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}>
    <header>
      <h2 id="phone-review-title">员工注册审核</h2>
      <button type="button" className="ghost-button" disabled={saving} onClick={onClose}>关闭</button>
    </header>
    <div className="phone-review-tools">
      <strong>{data ? `待审核 ${data.total} 人` : error ? "读取失败" : "正在读取名单"}</strong>
      {data?.total > data?.pageSize && <>
        <button type="button" className="ghost-button" disabled={saving || data.page === 1} onClick={() => reload(data.page - 1)}>上一页</button>
        <button type="button" className="ghost-button" disabled={saving || data.page * data.pageSize >= data.total} onClick={() => reload(data.page + 1)}>下一页</button>
      </>}
      <button type="button" className="ghost-button" disabled={saving} onClick={() => reload()}>刷新名单</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="runtime-login-error">{error}</p>}
    {data && data.total === 0 && <p>暂无员工申请。</p>}
    {data?.items.length > 0 && <fieldset disabled={saving || Boolean(error)}>
      <label>申请人
        <select aria-label="申请人" value={applicantId} onChange={(event) => {
          resetSelection(); setNotice(""); setApplicantId(event.target.value);
        }}>
          <option value="">选择待审核员工</option>
          {data.items.map((item) => <option key={item.userId} value={item.userId}>{item.displayName} · {item.phoneMasked}</option>)}
        </select>
      </label>
      {applicant && <>
        <p>已验证手机 {applicant.phoneE164}，请核对姓名和手机号。</p>
        <label>员工档案
          <select aria-label="员工档案" value={employeeId} onChange={(event) => { resetSelection(); setEmployeeId(event.target.value); }}>
            <option value="">选择未绑定的在职员工</option>
            {data.assignmentOptions.employees.map((item) =>
              <option key={item.employeeId} value={item.employeeId}>
                {item.name} · {item.employeeId}{item.defaultWorkshop ? ` · ${item.defaultWorkshop}` : ""}
              </option>)}
          </select>
        </label>
        {!data.assignmentOptions.employees.length && <p>没有可绑定的员工档案，请先核对在职名单和已有账号。</p>}
      </>}
      {employee && <>
        {employee.name !== applicant.displayName && <p className="runtime-login-error">注册姓名与档案姓名不同，请核实是否为同一人。</p>}
        <strong>分配岗位</strong>
        {data.assignmentOptions.roles.map((role) => {
          const reason = role.blockedReason || (role.roleKey === "workshop" && (!employee.defaultMachineId || !employee.defaultWorkshop)
            ? "请先维护员工车间和默认机台。" : "");
          return <label key={role.roleKey} className="phone-review-role">
            <input type="checkbox" disabled={Boolean(reason)} checked={selected.includes(role.roleKey)}
              onChange={(event) => {
                setConfirmed(false);
                setSelected(event.target.checked ? [...selected, role.roleKey] : selected.filter((key) => key !== role.roleKey));
              }} />
            <span>{role.name}<small>{reason || scopes[role.roleKey]}</small></span>
          </label>;
        })}
        {selected.length > 0 && <label className="phone-review-role phone-review-confirmation">
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
          <span>已核对本人和手机号，确认绑定 {employee.name}（{employee.employeeId}），主岗位为{assignedRoles[0]}
            {selected.length > 1 && `，兼任${assignedRoles.slice(1).join("、")}`}。</span>
        </label>}
        <button className="primary-button runtime-login-submit" type="button" disabled={!canAssign} onClick={assign}>
          {saving ? "正在审核" : "确认绑定并授权"}
        </button>
      </>}
    </fieldset>}
  </dialog>;
}
