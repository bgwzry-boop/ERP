import { MenuFoldOutlined } from "@ant-design/icons";
import bagwinSidebarLogoUrl from "../assets/brand/BAGWIN_ERP_sidebar_horizontal_color.svg";
import bagwinSymbolUrl from "../assets/brand/BAGWIN_symbol_color.svg";
import { seedUserOptions, getUiActionState } from "../auth/seedPermissions.js";
import { WorkspaceNotice, WorkspacePageHeader } from "../shared/ui/operational.jsx";
import { AppNavigation, ContextNavigationStrip } from "./AppNavigation.jsx";
import { MobileRoleShellHeader } from "./MobileRoleShellHeader.jsx";
import { Topbar } from "./AppShellViews.jsx";
import { OfficeWorkspacePages } from "./OfficeWorkspacePages.jsx";
import { PageErrorBoundary } from "../shared/ui/PageErrorBoundary.jsx";
import { getTopbarLogoutAction } from "./runtimeAuthViewState.js";
import { WorkspaceOverlayController } from "./WorkspaceOverlayController.jsx";
import { PhoneRegistrationReview } from "./PhoneRegistrationReview.jsx";

export function OfficeWorkbenchShell({ runtime }) {
  const {
    activeMeta,
    authSourceLabel,
    authState,
    createOrderFromTopbar,
    currentUser,
    currentUserId,
    firstReleaseMode,
    fieldPreviewAccess,
    formalLoginRequired,
    logoutRuntimeUserSession,
    overlayRuntime,
    pageRuntime,
    permissionContext,
    refreshActivePage,
    renderedPage,
    roleFocusedShellPage,
    runtimeLoginLoading,
    runtimeNotice,
    setActivePage,
    setSidebarCollapsed,
    sidebarCollapsed,
    signedPreviewMode,
    switchSeedUser,
    toast,
    unhandledTodos,
  } = runtime;

  const registrationReview = formalLoginRequired && !signedPreviewMode &&
    authState.session?.sessionType === "runtime" &&
    permissionContext.actionPermissions?.includes("master_data.employee_account.review")
    ? <PhoneRegistrationReview key={currentUserId} authState={authState} /> : null;

  return (
    <div className={`app-shell app-shell-${renderedPage}${roleFocusedShellPage ? " app-shell-mobile-role" : ""}${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      {!roleFocusedShellPage ? <aside className="sidebar">
        <div className="brand">
          <img alt="袋袋赢 BAGWIN" className="brand-logo-horizontal" src={bagwinSidebarLogoUrl} />
          <img alt="袋袋赢 BAGWIN" className="brand-logo-symbol" src={bagwinSymbolUrl} />
        </div>
        <AppNavigation
          activePage={renderedPage}
          collapsed={sidebarCollapsed}
          permissionContext={permissionContext}
          todoCount={unhandledTodos}
          onNavigate={setActivePage}
        />
        <button
          aria-expanded={!sidebarCollapsed}
          className="collapse-menu"
          onClick={() => setSidebarCollapsed((current) => !current)}
          title={sidebarCollapsed ? "展开菜单" : "收起菜单"}
          type="button"
        >
          <MenuFoldOutlined aria-hidden="true" />
          <span>{sidebarCollapsed ? "展开菜单" : "收起菜单"}</span>
        </button>
      </aside> : null}

      <div className="workspace">
        {roleFocusedShellPage ? (
          <MobileRoleShellHeader
            registrationReview={registrationReview}
            canViewOwnAttendance={!firstReleaseMode && permissionContext.actionPermissions?.includes("attendance.self.read") === true}
            currentUser={currentUser}
            currentUserId={currentUserId}
            demoMode={!formalLoginRequired && !signedPreviewMode}
            fixedPreviewMode={signedPreviewMode}
            fieldPreviewAvailable={!firstReleaseMode && fieldPreviewAccess?.enabled === true}
            logoutLoading={runtimeLoginLoading}
            onLogout={logoutRuntimeUserSession}
            onNavigate={setActivePage}
            onUserChange={switchSeedUser}
            pageKey={renderedPage}
            userOptions={seedUserOptions}
          />
        ) : <Topbar
          registrationReview={registrationReview}
          authSourceLabel={authSourceLabel}
          currentUserId={currentUserId}
          currentUser={currentUser}
          firstReleaseMode={firstReleaseMode}
          onCreateOrder={createOrderFromTopbar}
          onLogout={getTopbarLogoutAction({ authState, formalLoginRequired, logoutRuntimeUserSession })}
          onOpenTodos={() => setActivePage("todos")}
          onUserChange={switchSeedUser}
          logoutLoading={runtimeLoginLoading}
          todoCount={unhandledTodos}
          userOptions={formalLoginRequired ? [currentUser] : seedUserOptions}
          getUiActionState={(surface, action) => getUiActionState(permissionContext, surface, action)}
        />}
        <main className="content">
          {runtimeNotice ? <WorkspaceNotice>{runtimeNotice}</WorkspaceNotice> : null}
          {toast && toast !== runtimeNotice ? <WorkspaceNotice>{toast}</WorkspaceNotice> : null}
          {!roleFocusedShellPage ? <WorkspacePageHeader
            title={activeMeta.label}
            onRefresh={renderedPage === "entry" ? undefined : refreshActivePage}
          /> : null}
          {!roleFocusedShellPage ? (
            <ContextNavigationStrip
              activePage={renderedPage}
              onNavigate={setActivePage}
              permissionContext={permissionContext}
              todoCount={unhandledTodos}
            />
          ) : null}
          <PageErrorBoundary resetKey={renderedPage} scope={renderedPage}>
            <OfficeWorkspacePages renderedPage={renderedPage} runtime={pageRuntime} signedPreviewMode={signedPreviewMode} />
          </PageErrorBoundary>
        </main>
      </div>

      <WorkspaceOverlayController {...overlayRuntime} />
    </div>
  );
}
