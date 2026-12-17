import { getMobileRoleHomePage, getMobileRoleTitle } from "./navigation.js";

export function MobileRoleShellHeader({
  currentUser,
  currentUserId,
  demoMode = false,
  fixedPreviewMode = false,
  fieldPreviewAvailable = false,
  logoutLoading = false,
  onLogout,
  onNavigate,
  onUserChange,
  pageKey,
  registrationReview,
  canViewOwnAttendance = false,
  userOptions = [],
}) {
  const title = fieldPreviewAvailable && pageKey === "workshopMobile"
    ? "现场流程测试" : getMobileRoleTitle(pageKey, currentUser);

  return (
    <header className="mobile-role-shell-header">
      <div className="mobile-role-shell-identity">
        <span>{title}</span>
        <strong>{currentUser?.displayName || "当前员工"}</strong>
      </div>
      <div className="mobile-role-shell-session">
        {registrationReview}
        {fieldPreviewAvailable ? <button type="button" onClick={() => onNavigate?.(pageKey === "workshopMobile" ? "todos" : "workshopMobile")}>
          {pageKey === "workshopMobile" ? "返回收货" : "现场流程测试"}
        </button> : null}
        {canViewOwnAttendance ? <button onClick={() => onNavigate?.(pageKey === "attendanceMobile" ? getMobileRoleHomePage(currentUser) : "attendanceMobile")} type="button">
          {pageKey === "attendanceMobile" ? "返回任务" : "我的考勤"}
        </button> : null}
        {fixedPreviewMode ? (
          <span className="mobile-role-fixed-preview">内测固定身份</span>
        ) : demoMode ? (
          <label className="mobile-role-demo-switcher">
            <span>演示角色</span>
            <select aria-label="切换演示角色" value={currentUserId} onChange={(event) => onUserChange?.(event.target.value)}>
              {userOptions.map((item) => (
                <option key={item.userId} value={item.userId}>{item.displayName} · {item.roleLabel}</option>
              ))}
            </select>
          </label>
        ) : (
          <button disabled={logoutLoading} onClick={onLogout} type="button">
            {logoutLoading ? "退出中" : "退出登录"}
          </button>
        )}
      </div>
    </header>
  );
}
