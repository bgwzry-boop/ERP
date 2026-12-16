import { useEffect, useRef, useState } from "react";
import { listOfficePrintDevices } from "../../services/officePrintLazyApi.js";

// A packing printer selected elsewhere is not evidence for a roll label.
export async function loadMobileLabelPrinters(authState, read = listOfficePrintDevices) {
  const accepted = new Map();
  let seen = 0;
  for (let page = 1; ; page += 1) {
    const result = await read({
      authState, operatorId: authState.permissions.user.userId,
      query: { usage: "raw_material_label", page, pageSize: 50 },
    }, { serverRequired: true });
    if (result?.source !== "api" || result.blocked || result.error || result.page !== page
      || !Number.isSafeInteger(result.total) || result.total < 0 || !Array.isArray(result.items)) {
      throw new Error("标签机读取失败，请刷新。");
    }
    for (const device of result.items) {
      const latest = device.latestFieldTestRecord;
      if (device.printDeviceId && device.deviceType === "label_printer" && device.status === "active"
        && device.paperWidthMm === 76 && device.paperHeightMm === 130
        && latest?.printDeviceId === device.printDeviceId && latest.summary?.acceptance?.ready === true) {
        accepted.set(device.printDeviceId, device);
      }
    }
    seen += result.items.length;
    if (seen >= result.total) return [...accepted.values()];
    if (!result.items.length) throw new Error("标签机列表不完整，请刷新。");
  }
}

export function useMobileLabelPrinters({ authState, inboundId, stage, read }) {
  const [result, setResult] = useState(null);
  const [revision, setRevision] = useState(0);
  const currentAuth = useRef(authState);
  currentAuth.current = authState;
  const permissions = authState?.permissions?.actionPermissions ?? [];
  const authorized = permissions.includes("print.read") && permissions.includes("raw_material.label.print");
  const enabled = Boolean(authorized && authState?.permissions?.user?.userId && authState.session?.accessToken
    && inboundId && ["print", "print-success", "print-result"].includes(stage));
  const scope = enabled ? JSON.stringify([authState.session.accessToken, authState.permissions.user.userId, inboundId, revision]) : "";
  useEffect(() => {
    if (!scope) {
      setResult(null);
      return;
    }
    let active = true;
    loadMobileLabelPrinters(currentAuth.current, read).then(devices => {
      if (active) setResult({ scope, devices, selectedDeviceId: "", error: "" });
    }).catch(() => {
      if (active) setResult({ scope, devices: [], selectedDeviceId: "", error: "标签机读取失败，请刷新。" });
    });
    return () => { active = false; };
  }, [scope, read]);
  const current = scope && result?.scope === scope ? result : null;
  return {
    devices: current?.devices ?? [],
    selectedDeviceId: current?.selectedDeviceId ?? "",
    loading: enabled && !current,
    error: authorized ? current?.error ?? "" : "当前账号没有查看设备或打印卷标的权限。",
    refresh: () => setRevision(value => value + 1),
    select: id => setResult(value => value?.scope === scope
      ? { ...value, selectedDeviceId: value.devices.some(item => item.printDeviceId === id) ? id : "" } : value),
  };
}
