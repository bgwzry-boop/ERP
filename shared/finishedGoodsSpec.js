import { normalizeSalesPriceSizeKey } from "./pricing/factorySalesPriceList.js";

// Use the same standard dimensions as the ordering catalog, keeping the series
// in the key so a 福 bag cannot open a 喜, blank or laminated bag of equal size.
export function standardBagSize(value) {
  const key = normalizeSalesPriceSizeKey(value);
  return ["30*38", "30*38*10", "30*37"].includes(key) ? "30*37*10" : key;
}

export function finishedSpecId(kind, size) {
  const key = standardBagSize(size);
  return kind && key ? `${kind}:${key}` : "";
}

const stockPattern = new Map([
  ["福", "fu"], ["福字", "fu"], ["福字袋", "fu"], ["福字礼品袋", "fu"], ["fu", "fu"],
  ["喜", "xi"], ["喜字", "xi"], ["喜字袋", "xi"], ["喜字礼品袋", "xi"], ["xi", "xi"],
  ["小狗", "dog"], ["小狗袋", "dog"], ["小熊小狗", "dog"], ["小熊小狗袋", "dog"], ["dog", "dog"],
]);

export function inventorySpecId(record) {
  const laminated = record.category === "覆膜无纺布袋";
  if (!laminated && record.category !== "无纺布袋") return "";
  if (record.goodsType === "纯色通货") return finishedSpecId(laminated ? "laminated" : "plain", record.size);
  if (laminated || record.goodsType !== "印刷通货") return "";
  const key = record.pattern && record.pattern !== "—" ? record.pattern : record.style;
  return finishedSpecId(stockPattern.get(String(key ?? "").trim()), record.size);
}

const priceKinds = new Map([
  ["空白袋", "plain"], ["覆膜袋", "laminated"], ["覆膜金银", "laminated"],
  ["喜", "xi"], ["福", "fu"], ["小熊小狗", "dog"],
]);

export function priceSpecId(item) {
  return finishedSpecId(priceKinds.get(item.styleKey), item.sizeKey);
}

export function specLabel(id) {
  const [kind, size] = String(id || "").split(":");
  const label = { plain: "无纺布纯色袋", laminated: "覆膜纯色袋", fu: "福字袋", xi: "喜字袋", dog: "小狗袋" }[kind];
  return label && size ? `${label} · ${size.replaceAll("*", "×")}` : "所选规格";
}

// Free text may be partial. A link between workspaces always uses the full id.
export function matchesSpecSearch(query, fields) {
  const key = value => normalizeSalesPriceSizeKey(value).toLowerCase();
  const terms = String(query || "").trim().split(/\s+/u).filter(Boolean).map(key);
  return terms.every(term => fields.flat().some(value => key(value).includes(term)));
}
