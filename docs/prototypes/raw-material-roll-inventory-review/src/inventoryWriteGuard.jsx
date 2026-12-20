import { createContext, useContext, useEffectEvent, useId, useLayoutEffect, useState } from "react";

import { getAuthWorkspaceIdentity } from "../../../../src/app/useSignedPreviewSessionRenewal.js";

export function inventoryEditorKey(itemId, authState) {
  return JSON.stringify([itemId, getAuthWorkspaceIdentity(authState), authState?.permissions?.user?.userId,
    [...(authState?.permissions?.actionPermissions ?? [])].sort()]);
}

export const InventoryWriteContext = createContext(null);

export function useInventoryDrawerGuard(setInventoryWriteBlocked, selection) {
  const [owner, setOwner] = useState(null);
  const blocked = Boolean(owner);
  // A signed preview renewal can reload inventory while a receipt is pending.
  // Pin only the submitted row, never a previous account's selection.
  const [submitted, setSubmitted] = useState(null);
  const captureSelection = useEffectEvent(() => selection);
  useLayoutEffect(() => {
    if (!blocked) { setSubmitted(null); return; }
    setSubmitted(captureSelection());
    setInventoryWriteBlocked?.(true);
    return () => setInventoryWriteBlocked?.(false);
  }, [blocked, setInventoryWriteBlocked]);
  const snapshot = blocked && submitted?.key === selection.key ? submitted : selection;
  return { owner, setOwner, blocked, snapshot };
}

// Only the form holding the original request may retry it. Sibling writes
// and list refreshes would otherwise unmount that form and discard its key.
export function useInventoryWrite(active) {
  const id = useId();
  const { owner, setOwner } = useContext(InventoryWriteContext) ?? {};
  useLayoutEffect(() => {
    if (!active || !setOwner) return;
    setOwner(id);
    return () => setOwner(current => current === id ? null : current);
  }, [active, id, setOwner]);
  return Boolean(owner && owner !== id);
}

export function inventoryReceiptUncertain(result) {
  const { code, status } = result?.error ?? {};
  return result?.source === "api" || !code || /UNAVAILABLE|UNCONFIRMED|TIMEOUT/.test(code)
    || Number(status) === 408 || Number(status) >= 500;
}
