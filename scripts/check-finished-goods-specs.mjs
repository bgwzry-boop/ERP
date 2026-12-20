import assert from "node:assert/strict";
import { resolvePublishedRow } from "../server/orderDraftPublishedPricing.mjs";
import { recognizeOrderConversation } from "../src/lib/orderConversationRecognition.js";
import { listFinishedGoodsSpecs } from "../server/services/finishedGoodsCatalog.mjs";
import { inventorySpecId, matchesSpecSearch, priceSpecId } from "../shared/finishedGoodsSpec.js";
import { handleMasterDataReadRoutes } from "../server/routes/masterDataReadRoutes.mjs";
import { paginate } from "../server/seedData.mjs";
import { calculateRawMaterialOrderRequirement } from "../shared/rawMaterialInventorySupport.js";
import { FACTORY_SALES_PRICE_LIST_20261028 } from "../shared/pricing/factorySalesPriceList.js";
import { listOfficeFinishedGoodsSpecs } from "../src/services/officeMasterDataImportApiClient.js";
import { readCompleteCollection } from "../shared/readCompleteCollection.js";

const catalog = listFinishedGoodsSpecs();
const ids = new Set(catalog.map(item => item.id));
assert.equal(ids.size, catalog.length);
assert.ok(catalog.every(row => row.size && row.category && row.goodsType && !("bagPrice" in row) && !("inStock" in row)));
assert.ok(!ids.has("plain:25*23*8") && ids.has("dog:25*23*8"), "不能把隐藏的纯色旧款当作在售规格");
assert.ok(ids.has("fu:30*30") && !ids.has("xi:30*30"));
assert.equal(catalog.find(row => row.id === "plain:30*37*10").seriesScope, "广告袋");
assert.equal(catalog.find(row => row.id === "plain:40*30*10").seriesScope, "广告袋 / 服装店袋");
assert.ok(matchesSpecSearch("30x38 福", ["30×38×10", "福字袋"]));
const printed = { category: "无纺布袋", goodsType: "印刷通货", size: "30×38×10", pattern: "福字" };
assert.equal(inventorySpecId(printed), "fu:30*37*10");
assert.equal(inventorySpecId({ ...printed, pattern: "喜" }), "xi:30*37*10");
assert.equal(inventorySpecId({ ...printed, pattern: "幸福喜字袋" }), "");
assert.equal(inventorySpecId({ ...printed, category: "覆膜无纺布袋" }), "");
assert.equal(priceSpecId({ styleKey: "覆膜金银", sizeKey: "40*30*10" }), "laminated:40*30*10");
const film = catalog.find(row => row.id === "laminated:30*37*10");
assert.equal(film.size, "30×37×10");
assert.ok(!ids.has("laminated:30*27*10") && ids.has("dog:30*27*10"));
assert.equal(inventorySpecId({ category: film.category, goodsType: film.goodsType, size: "30*37*10cm" }), film.id);
assert.notEqual(inventorySpecId({ category: film.category, goodsType: film.goodsType, size: "30*27*10" }), film.id);
assert.deepEqual(FACTORY_SALES_PRICE_LIST_20261028.items.filter(item => priceSpecId(item) === film.id)
  .map(item => [item.styleKey, item.bagPrice]), [["覆膜袋", 0.63], ["覆膜金银", 0.66]]);
const fabric = calculateRawMaterialOrderRequirement({ size: film.size, qty: 1 });
assert.deepEqual([fabric.requiredWidthCm, fabric.materialLengthCm], [90, 42]);
const priceSource = {
  priceTable: { id: "spec-test", versionNo: 1, priceVersion: "spec-test", rules: FACTORY_SALES_PRICE_LIST_20261028.rules },
  priceItems: FACTORY_SALES_PRICE_LIST_20261028.items.map((item, i) =>
    ({ ...item, id: "price-" + i, handleType: "普通提", printPrice: 0, otherFee: 0 })),
};
for (const [message, style, expected] of [
  ["覆膜袋 30*37*10cm 红 500个", "覆膜袋", 315],
  ["覆膜-竖中号 红 500个", "覆膜袋", 315],
  ["覆膜金银-竖中号 红 500个", "覆膜金银", 330],
]) {
  const { orderRows } = recognizeOrderConversation(message);
  assert.equal(orderRows.length, 1, message);
  const [row] = orderRows;
  assert.deepEqual([row.size, row.style, resolvePublishedRow(priceSource, row).amount], ["30*37*10", style, expected], message);
}
const [explicitOther] = recognizeOrderConversation("覆膜袋 30*27*10 红 500个").orderRows;
assert.equal(explicitOther.size, "30*27*10");
assert.throws(() => resolvePublishedRow(priceSource, explicitOther), { code: "ORDER_PRICE_SOURCE_REQUIRED" });

assert.equal(priceSpecId({ styleKey: "福", sizeKey: "30*37*10" }), inventorySpecId(printed));

async function dispatch(url, permitted = true) {
  let result;
  const handled = await handleMasterDataReadRoutes({
    url: new URL(url, "https://erp.test"), paginate,
    writeActionPermissions: { createMasterDataImportConfirmationPlan: "master_data.import.plan.create" },
    requireActionPermission(_res, _auth, permission) {
      assert.equal(permission, "master_data.import.plan.create");
      if (!permitted) result = { status: 403 };
      return permitted;
    },
    sendJson(_res, status, body) { result = { status, body }; },
    sendBusinessError(_res, status, code) { result = { status, code }; },
  });
  assert.equal(handled, true);
  return result;
}
const path = "/api/master-data/finished-goods-specs";
assert.deepEqual(await dispatch(path, false), { status: 403 });
for (const params of ["?page=0", "?pageSize=201", "?page=2.1", "?pageSize=foo"]) {
  assert.equal((await dispatch(path + params)).status, 422);
}
const result = await readCompleteCollection(params => listOfficeFinishedGoodsSpecs({ ...params, operatorId: "TEST" }, {
  serverRequired: true, apiBaseUrl: "http://127.0.0.1:8787/api",
  fetchImpl: async url => {
    const response = await dispatch(url);
    return Response.json(response.body, { status: response.status });
  },
}), { pageSize: 5 });
assert.equal(result.source, "api", result.error?.message);
assert.ok(result.pagesRead > 1);
assert.deepEqual(result.items, catalog);
console.log("成品标准目录通过，权限、分页、旧款、印刷图案、同尺寸不同袋类及价格隔离均已核对。");
