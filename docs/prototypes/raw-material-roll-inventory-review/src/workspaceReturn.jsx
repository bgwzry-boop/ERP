import { createContext, useContext, useLayoutEffect, useState } from "react";

// Only query/selection state opts in. Never keep server rows, tokens, editors,
// pending commands or payment dialogs alive behind a different workspace.
const Visit = createContext(null);
export function useReturnState(key, initial) {
  const visit = useContext(Visit);
  const [value, setValue] = useState(() => visit?.values.has(key)
    ? visit.values.get(key) : typeof initial === "function" ? initial() : initial);
  useLayoutEffect(() => { visit?.values.set(key, value); }, [visit, key, value]);
  return [value, setValue];
}

export function newVisit(navId, focus = null) {
  return { navId, focus, values: new Map(), scroll: [], trigger: "" };
}

const scrollPanels = ["main.page", ".business-table-scroll", ".business-table-body", ".business-detail-scroll",
  ".today-list", ".finished-master-list", ".business-table", ".order-track-list"];
export function captureVisit(visit) {
  visit.scroll = scrollPanels.flatMap(selector => {
    const panel = document.querySelector(selector);
    return panel && (panel.scrollTop || panel.scrollLeft) ? [[selector, panel.scrollTop, panel.scrollLeft]] : [];
  });
  const trigger = document.activeElement;
  visit.trigger = trigger?.closest("main") ? trigger.getAttribute("data-return-trigger") || trigger.textContent.trim() : "";
  visit.restore = true;
}

export function WorkspaceVisit({ visit, children }) {
  useLayoutEffect(() => {
    if (!visit.restore) return;
    // Ledger rows and order relations arrive after their parent page. Restore
    // the exact trigger when it mounts, without stealing a later user action.
    const main = document.querySelector("main.page");
    if (!main) return;
    const restore = () => {
      const buttons = [...main.querySelectorAll("button")];
      const matches = buttons.filter(button => (button.dataset.returnTrigger || button.textContent.trim()) === visit.trigger);
      const trigger = visit.trigger && matches.length === 1 ? matches[0] : null;
      if (trigger && !trigger.disabled) trigger.focus({ preventScroll: true });
      for (const [selector, top, left] of visit.scroll) document.querySelector(selector)?.scrollTo(left, top);
      return !visit.trigger || (trigger && document.activeElement === trigger);
    };
    if (restore()) { visit.restore = false; return; }
    const observer = new MutationObserver(() => { if (restore()) stop(); });
    const timer = window.setTimeout(stop, 5000);
    function stop() {
      visit.restore = false;
      observer.disconnect();
      window.clearTimeout(timer);
      for (const type of ["pointerdown", "keydown", "wheel"]) document.removeEventListener(type, stop, true);
    }
    observer.observe(main, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "open"] });
    for (const type of ["pointerdown", "keydown", "wheel"]) document.addEventListener(type, stop, true);
    return stop;
  }, [visit]);
  return <Visit.Provider value={visit}>{children}</Visit.Provider>;
}

export function resolveWorkspaceFocus(navId, target, token) {
  if (target.preserveWorkspaceFocus && target.workspaceFocus?.navId === navId) return target.workspaceFocus;
  const recordId = target.recordId || target.fulfillmentId || target.statementId || target.maintenanceTaskId
    || target.productionTaskId || target.employeeId || target.receiptId || target.draftId;
  const { customerId, specId, batchId, orderLineId } = target;
  if (!recordId && !customerId && !specId && !batchId && !orderLineId) return null;
  return { navId, token, recordId, customerId, specId, batchId, orderLineId };
}
