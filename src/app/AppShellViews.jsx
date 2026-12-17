import {
  BellOutlined,
  LockOutlined,
  LogoutOutlined,
  PlusOutlined,
  SearchOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { roleCatalog } from "../../shared/auth/roleCatalog.js";
import bagwinLoginLogoUrl from "../assets/brand/BAGWIN_ERP_login_brand_624x204.svg";
import { getRuntimePasswordChangePresentation } from "./runtimeAuthPresentation.js";

export function RuntimeBrandHeader() {
  return (
    <div className="runtime-login-brand">
      <img alt="袋袋赢 BAGWIN" className="runtime-login-logo" src={bagwinLoginLogoUrl} />
      <div className="runtime-login-brand-meta">
        <span className="runtime-login-company">河北禄兴包装制品有限公司</span>
        <span aria-hidden="true" className="runtime-login-separator">·</span>
        <span className="runtime-login-system">ERP 生产系统</span>
      </div>
    </div>
  );
}

export function RuntimeLoginScreen({ error, form, loading, onChange, onSubmit, onSwitch }) {
  return (
    <main className="runtime-login-shell">
      <form className="runtime-login-panel" onSubmit={onSubmit}>
        <RuntimeBrandHeader />
        <div className="runtime-login-heading">
          <h1>账号登录</h1>
          <p>使用已启用的正式员工账号。</p>
        </div>
        <label className="runtime-login-field">
          <span>登录名</span>
          <input
            autoComplete="username"
            autoFocus
            name="loginName"
            onChange={(event) => onChange("loginName", event.target.value)}
            placeholder="请输入登录名"
            value={form.loginName}
          />
        </label>
        <label className="runtime-login-field">
          <span>密码</span>
          <input
            autoComplete="current-password"
            name="password"
            onChange={(event) => onChange("password", event.target.value)}
            placeholder="请输入密码"
            type="password"
            value={form.password}
          />
        </label>
        {error ? <p className="runtime-login-error" role="alert">{error}</p> : null}
        <button className="primary-button runtime-login-submit" disabled={loading} type="submit">
          <UserOutlined aria-hidden="true" />
          {loading ? "登录中" : "登录"}
        </button>
        {onSwitch ? <div className="runtime-login-methods">
          <button type="button" disabled={loading} onClick={() => onSwitch("phone")}>验证码登录</button>
          <button type="button" disabled={loading} onClick={() => onSwitch("register")}>员工注册</button>
        </div> : null}
      </form>
    </main>
  );
}

export function RuntimePasswordChangeScreen({ error, form, loading, onChange, onSubmit, passwordPolicy, user }) {
  const policyDescription = passwordPolicy?.description || "新密码至少 10 位，包含字母和数字，不含空格，且不得包含登录名或员工编号。";
  const presentation = getRuntimePasswordChangePresentation(user);
  return (
    <main className="runtime-login-shell">
      <form className="runtime-login-panel runtime-password-change-panel" onSubmit={onSubmit}>
        <RuntimeBrandHeader />
        <div className="runtime-login-heading">
          <h1>{presentation.title}</h1>
          <p>{user?.displayName || user?.loginName || "当前账号"}{presentation.description}</p>
        </div>
        <p className="runtime-password-policy">{policyDescription}</p>
        <label className="runtime-login-field">
          <span>{presentation.currentPasswordLabel}</span>
          <input
            autoComplete="current-password"
            autoFocus
            name="currentPassword"
            onChange={(event) => onChange("currentPassword", event.target.value)}
            placeholder={presentation.currentPasswordPlaceholder}
            type="password"
            value={form.currentPassword}
          />
        </label>
        <label className="runtime-login-field">
          <span>新密码</span>
          <input
            autoComplete="new-password"
            name="newPassword"
            onChange={(event) => onChange("newPassword", event.target.value)}
            placeholder="请输入新密码"
            type="password"
            value={form.newPassword}
          />
        </label>
        <label className="runtime-login-field">
          <span>确认新密码</span>
          <input
            autoComplete="new-password"
            name="confirmPassword"
            onChange={(event) => onChange("confirmPassword", event.target.value)}
            placeholder="请再次输入新密码"
            type="password"
            value={form.confirmPassword}
          />
        </label>
        {error ? <p className="runtime-login-error" role="alert">{error}</p> : null}
        <button className="primary-button runtime-login-submit" disabled={loading} type="submit">
          <LockOutlined aria-hidden="true" />
          {loading ? presentation.submittingLabel : presentation.submitLabel}
        </button>
      </form>
    </main>
  );
}

export function Topbar({ authSourceLabel, currentUserId, currentUser, firstReleaseMode = false, onCreateOrder, onOpenTodos, onLogout, onUserChange, logoutLoading, todoCount, userOptions, getUiActionState, registrationReview }) {
  const createOrderState = getUiActionState("topbar", "新建订单");
  const currentUserOption = userOptions.find((item) => item.userId === currentUserId);
  const currentRoleLabel = currentUserOption?.roleLabel || "正式账号";
  return (
    <header className="topbar">
      {!firstReleaseMode ? <>
        <label className="search">
          <SearchOutlined aria-hidden="true" />
          <input aria-label="全局搜索" placeholder="搜索客户 / 订单 / 尺寸 / 颜色 / 单据" />
        </label>
        <button className="primary-button" disabled={createOrderState.disabled} title={createOrderState.title} onClick={onCreateOrder} type="button">
          <PlusOutlined aria-hidden="true" />
          新建订单
        </button>
        <button className="icon-button has-badge" aria-label={`打开公共待办，未处理 ${todoCount} 条`} data-count={todoCount} onClick={onOpenTodos} title="打开公共待办" type="button">
          <BellOutlined aria-hidden="true" />
        </button>
      </> : <strong className="topbar-release-scope">原材料独立首发</strong>}
      {registrationReview}
      {onLogout ? (
        <button
          className="icon-button"
          aria-label="退出登录"
          disabled={logoutLoading}
          title={logoutLoading ? "正在退出登录" : "退出登录"}
          onClick={onLogout}
          type="button"
        >
          <LogoutOutlined aria-hidden="true" />
        </button>
      ) : null}
      <div className="user-block" title={`${currentUser.displayName} · ${currentRoleLabel} · ${authSourceLabel}`}>
        <strong>{currentUser.displayName}</strong>
        {userOptions.length > 1 ? (
          <select aria-label="切换当前账号" value={currentUserId} onChange={(event) => onUserChange(event.target.value)}>
            {userOptions.map((item) => (
              <option key={item.userId} value={item.userId}>{item.displayName} · {item.roleLabel}</option>
            ))}
          </select>
        ) : (
          <span>{roleCatalog[currentUser.defaultRole]?.displayName || currentRoleLabel}</span>
        )}
      </div>
    </header>
  );
}
