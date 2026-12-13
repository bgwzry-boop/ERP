import { useRef, useState } from "react";
import { dailyProgressKey, pendingDailyProgress } from "../../services/pendingProductionProgress.js";
import { buildProductionTaskId } from "../../services/officeProductionPackingSelectors.js";

export function useProductionReportSubmission({ authState, currentUser, line, taskKey, setInputs, confirmation, setConfirmation }) {
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const key = dailyProgressKey({
    authState, operatorId: currentUser?.userId ?? currentUser?.id,
    productionTaskId: buildProductionTaskId(line), orderLineId: line?.id ?? line?.orderLineId,
  });
  const pending = pendingDailyProgress(key)?.body;
  async function submit(action) {
    if (!confirmation || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const result = await action();
      if (result?.uncertain) {
        setConfirmation(current => current === confirmation ? { ...confirmation, uncertain: true } : current);
        return;
      }
      if (result && !result.blocked) {
        setInputs(current => ({ ...current, [taskKey]: {
          ...current[taskKey], qualifiedQty: "", additionalQualifiedQty: 0, finalQty: undefined,
          quantityCorrectionReason: "", exceptionQty: 0, machineCount: "",
        } }));
      }
      setConfirmation(current => current === confirmation ? null : current);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return { busy, pending, submit };
}
