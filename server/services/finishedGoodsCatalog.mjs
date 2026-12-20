import { createMiniappCatalogPolicy } from "../miniapp/miniappCatalogPolicy.mjs";
import { finishedSpecId } from "../../shared/finishedGoodsSpec.js";

// Only project standard products from the ERP ordering policy. Prices, balances,
// customer artwork and unlinked dimensions are never a source of stock SKUs.
export function listFinishedGoodsSpecs(policy = createMiniappCatalogPolicy()) {
  const handles = policy.handles.filter(handle => handle.id === "regular" || handle.id === "extended");
  const items = [];
  const add = (spec, kind, series, pattern = null) => {
    if (spec.customerVisible === false) return;
    const options = handles.filter(handle => kind === "plain" || handle.id === "regular");
    items.push({
      id: finishedSpecId(kind, spec.label),
      category: kind === "laminated" ? "覆膜无纺布袋" : "无纺布袋",
      goodsType: pattern ? "印刷通货" : "纯色通货",
      size: spec.label,
      sizeName: spec.styleLabel || "",
      aliases: [...(spec.aliases || [])],
      seriesScope: series.join(" / "),
      handleScope: options.map(handle => handle.name).join(" / "),
      colorScope: pattern?.colorLabel || "",
      patternRule: pattern?.description || "",
    });
  };
  for (const size of policy.regularSizes) {
    const series = policy.bagSeries.filter(item => item.allowedOrientations.includes(size.orientation));
    add(size, "plain", series.map(item => item.name));
  }
  for (const size of policy.laminatedSizes) add(size, "laminated", []);
  // The printed patterns each define their own range. Do not multiply them
  // by all material groups or all plain sizes.
  for (const pattern of policy.printedPatterns) {
    for (const size of pattern.sizes) add(size, pattern.id, [pattern.name], pattern);
  }
  return items;
}
