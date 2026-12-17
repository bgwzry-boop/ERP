import { useEffect, useRef, useState } from "react";
import { isRuntimePhoneIdentityAvailable, requestRuntimePhoneCode } from "../services/officeAuthService.js";
import "./runtimePhoneIdentity.css";

export function usePhoneIdentityAvailable(enabled) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    setAvailable(false);
    if (!enabled) return;
    const controller = new AbortController();
    isRuntimePhoneIdentityAvailable({ signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setAvailable(result);
    });
    return () => controller.abort();
  }, [enabled]);
  return enabled && available;
}

export function PhoneLoginForm({ brand, register, loading, onSwitch, onSubmit }) {
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [countdown, setCountdown] = useState(0);
  const busy = useRef(false);
  const disabled = loading || sending;
  const phoneValid = /^1[3-9]\d{9}$/.test(phone);
  useEffect(() => {
    if (!countdown) return;
    const timer = setTimeout(() => setCountdown(countdown - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown]);

  async function sendCode() {
    if (busy.current || disabled || countdown || !phoneValid) return;
    busy.current = true;
    setSending(true);
    setError("");
    setNotice("");
    const result = await requestRuntimePhoneCode({ phone, register });
    if (result.accepted) {
      setNotice(register ? "请查收注册短信，验证码 5 分钟内有效。" : "已注册的手机号会收到登录短信，验证码 5 分钟内有效。");
      setCode("");
    } else setError(result.message);
    setCountdown(Number(result.retryAfterSeconds) || 0);
    setSending(false);
    busy.current = false;
  }

  async function submit(event) {
    event.preventDefault();
    if (busy.current || disabled) return;
    if (!phoneValid) return setError("请输入 11 位大陆手机号。");
    if (!/^\d{6}$/.test(code)) return setError("请输入短信中的 6 位验证码。");
    if (register && name.trim().length < 2) return setError("请输入员工档案里的真实姓名。");
    busy.current = true;
    setError("");
    setNotice("");
    const message = await onSubmit({ phone, code, register, displayName: name.trim() });
    if (message) setError(message);
    busy.current = false;
  }

  return <main className="runtime-login-shell">
    <form className="runtime-login-panel" onSubmit={submit}>
      {brand}
      <div className="runtime-login-heading">
        <h1>{register ? "员工注册" : "验证码登录"}</h1>
        <p>{register ? "请用本人手机号，岗位由管理员审核分配。" : "使用已注册的员工手机号。"}</p>
      </div>
      {register && <label className="runtime-login-field">
        <span>姓名</span>
        <input autoComplete="name" name="displayName" maxLength={40} disabled={disabled} value={name}
          onChange={(event) => setName(event.target.value)} placeholder="请输入员工档案里的姓名" />
      </label>}
      <label className="runtime-login-field">
        <span>手机号</span>
        <input autoComplete="tel-national" name="phone" type="tel" inputMode="numeric" disabled={disabled}
          placeholder="11 位大陆手机号" value={phone} onChange={(event) => {
            setPhone(event.target.value.replace(/[\s-]/g, "").replace(/^\+86/, ""));
            setCode(""); setNotice(""); setError(""); setCountdown(0);
          }} />
      </label>
      <div className="runtime-code-input">
        <label className="runtime-login-field">
          <span>短信验证码</span>
          <input autoComplete="one-time-code" name="code" inputMode="numeric" maxLength={6} value={code}
            disabled={disabled} onChange={(event) => setCode(event.target.value)} placeholder="6 位数字" />
        </label>
        <button type="button" className="ghost-button" disabled={disabled || !phoneValid || countdown > 0} onClick={sendCode}>
          {sending ? "发送中" : countdown ? `${countdown} 秒后重发` : "获取验证码"}
        </button>
      </div>
      {notice && <p className="runtime-code-notice" role="status">{notice}</p>}
      {error && <p className="runtime-login-error" role="alert">{error}</p>}
      <button className="primary-button runtime-login-submit" type="submit" disabled={disabled}>
        {loading ? "验证中" : register ? "提交注册" : "登录"}
      </button>
      <div className="runtime-login-methods">
        <button type="button" disabled={disabled} onClick={() => onSwitch("password")}>账号登录</button>
        <button type="button" disabled={disabled} onClick={() => onSwitch(register ? "phone" : "register")}>
          {register ? "验证码登录" : "员工注册"}
        </button>
      </div>
    </form>
  </main>;
}

export function PendingAssignment({ brand, user, onRefresh, onLogout, loading, notice }) {
  const [refreshing, setRefreshing] = useState(false);
  const [message, setMessage] = useState("");
  async function refresh() {
    if (refreshing || loading) return;
    setRefreshing(true);
    const result = await onRefresh();
    setMessage(result?.valid && result.applied ? "已刷新，仍在等待管理员审核。" : "未能刷新，请稍后重试。");
    setRefreshing(false);
  }
  return <main className="runtime-login-shell">
    <section className="runtime-login-panel">
      {brand}
      <div className="runtime-login-heading">
        <h1>等待管理员审核</h1>
        <p>{user.displayName}，手机号已验证。管理员核对员工档案并分配岗位后，点击刷新即可进入工作台。</p>
      </div>
      <p role="status" className="runtime-code-notice">{message}</p>
      {notice?.startsWith("退出登录失败") && <p role="alert" className="runtime-login-error">{notice}</p>}
      <button type="button" className="primary-button runtime-login-submit" disabled={refreshing || loading} onClick={refresh}>
        {refreshing ? "刷新中" : "刷新审核结果"}
      </button>
      <div className="runtime-login-methods">
        <button type="button" disabled={refreshing || loading} onClick={onLogout}>退出登录</button>
      </div>
    </section>
  </main>;
}
