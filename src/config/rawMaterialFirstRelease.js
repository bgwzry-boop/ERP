export const RAW_MATERIAL_FIRST_RELEASE_ENABLED =
  String(import.meta.env?.VITE_RAW_MATERIAL_FIRST_RELEASE ?? "false").trim().toLowerCase() === "true";

export const RAW_MATERIAL_FIRST_RELEASE_SCOPE = Object.freeze({
  inbound: "送货单拍照 OCR、逐项核对、一卷一标和贴标确认入库",
  outbound: "供应商退货按卷扫码暂存和确认退厂。车间领料随排产启用，须关联真实任务",
  statement: "供应商月结核对、生成应付、分次登记付款和抹零",
});
