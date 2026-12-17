import { useState } from "react";
import { RuntimeBrandHeader, RuntimeLoginScreen, RuntimePasswordChangeScreen } from "./AppShellViews.jsx";
import { PhoneLoginForm, PendingAssignment, usePhoneIdentityAvailable } from "./RuntimePhoneIdentity.jsx";
import { getRuntimeAuthBoundaryView } from "./runtimeAuthViewState.js";

export function RuntimeAuthBoundary({ authState, passwordChange, runtimeLogin, runtimeServerRequired, user, onRefresh, onLogout, notice, allowPhoneIdentity }) {
  const view = getRuntimeAuthBoundaryView({ authState, runtimeServerRequired });
  const [mode, setMode] = useState("password");
  const available = usePhoneIdentityAvailable(view === "login" && allowPhoneIdentity);
  if (view === "login") {
    if (available && mode !== "password") {
      return <PhoneLoginForm key={mode} register={mode === "register"} brand={<RuntimeBrandHeader />}
        onSwitch={setMode} loading={runtimeLogin.loading} onSubmit={runtimeLogin.onPhoneSubmit} />;
    }
    return <RuntimeLoginScreen error={authState.error?.message ?? ""} {...runtimeLogin} onSwitch={available ? setMode : null} />;
  }
  if (view === "pending_assignment") {
    return <PendingAssignment brand={<RuntimeBrandHeader />} user={user} onRefresh={onRefresh} onLogout={onLogout}
      loading={runtimeLogin.loading} notice={notice} />;
  }
  if (view === "password_change") {
    return <RuntimePasswordChangeScreen passwordPolicy={authState.passwordPolicy} user={user} {...passwordChange} />;
  }
  return null;
}
