import assert from "node:assert/strict";

import { customers, initialInventories, sampleText } from "../src/data/fixtures.js";
import { parseOrderText } from "../src/lib/orderParser.js";

assert.deepEqual(parseOrderText(""), [], "empty order input must not inject demo fixture rows");

for (const [text, style, size, amount] of [
  ["覆膜袋竖中号 红 500 个", "覆膜袋", "30*37*10", 300],
  ["覆膜袋 竖款中号 红500个", "覆膜袋", "30*37*10", 300],
  ["覆膜-竖中号 红 500个", "覆膜袋", "30*37*10", 300],
  ["覆膜无纺布袋 竖中号 红 500个", "覆膜袋", "30*37*10", 300],
  ["覆膜 3037 红500个", "覆膜袋", "30*37*10", 300],
  ["覆膜金银-竖中号 红 500个", "覆膜金银", "30*37*10", 315],
  ["覆膜金银袋 竖款中号 红 500个", "覆膜金银", "30*37*10", 315],
  ["覆膜袋 金银款 3037 红500个", "覆膜金银", "30*37*10", 315],
  ["覆膜袋 竖中号 43×31×12 红500个", "覆膜袋", "43*31*12", 0],
  ["覆膜金银 竖中号 3027 红500个", "覆膜金银", "30*27*10", 0],
  ["小熊小狗 3027 红500个", "小熊袋", "30*27*10", 255],
  ["空白袋 竖中号 红500个", "空白袋", "30*38*10", 170],
]) {
  const [row] = parseOrderText(text);
  assert.deepEqual([row.style, row.size, row.amount], [style, size, amount], text);
  assert.equal(row.source, text);
}
for (const text of ["不覆膜袋 3037 红500个", "无需覆膜 3037 红500个", "非覆膜袋 3037 红500个", "金银色 3037 红500个"]) {
  assert.equal(parseOrderText(text)[0].style, "空白袋", text);
}
const filmCustomers = [{ id: "METAL", name: "金银商行" }, { id: "FILM", name: "金银覆膜袋厂" }];
for (const text of ["覆膜金银-竖中号 红500个", "覆膜袋 3037 红500个"]) {
  for (const customer of filmCustomers) assert.equal(parseOrderText(text, { customers: [customer] })[0].customerId, "", text);
}
assert.deepEqual(parseOrderText("覆膜袋竖中号 红500个\n小狗 3027 黑200个").map(row => [row.style, row.size]), [
  ["覆膜袋", "30*37*10"], ["小熊袋", "30*27*10"],
]);

const namedCustomers = [...customers, { id: "TEST-HUANG", name: "黄松" }, { id: "TEST-LAN", name: "蓝天" }];
for (const name of ["黄松", "蓝天"]) {
  const [row] = parseOrderText(`3037 500 个 ${name} 自提`, { customers: namedCustomers });
  assert.equal(row.customer, name);
  assert.equal(row.color, "待确认", "a customer's name cannot supply the bag colour");
  assert.equal(row.qty, 500);
}
const [namedYellow] = parseOrderText("3037 黄 500 个 黄松", { customers: namedCustomers });
assert.equal(namedYellow.customerId, "TEST-HUANG");
assert.equal(namedYellow.color, "黄色");
assert.equal(namedYellow.qty, 500);
assert.equal(namedYellow.source, "3037 黄 500 个 黄松", "the source remains the original message");
for (const text of ["2026-11-10 3037 红500个", "订单号3038 3037 红500个", "电话3038 3037 红500个"]) {
  assert.equal(parseOrderText(text)[0].size, "30*37*10", text);
}
for (const text of ["2026-11-10 红500个", "订单号3037 红500个", "电话3037 红500个"]) {
  assert.equal(parseOrderText(text)[0].size, "待确认", text);
}
const shortNameCustomers = [
  { id: "TEST-SHORT", name: "黄松包装有限公司", shortName: "黄松" },
  { id: "TEST-LONG", name: "黄松林" },
];
assert.equal(parseOrderText("3037 500个 黄松", { customers: shortNameCustomers })[0].color, "待确认");
assert.equal(parseOrderText("3037 红500个 黄松林", { customers: shortNameCustomers })[0].customerId, "TEST-LONG");
for (const text of ["3037 红13830375000", "3037 红13830375000个", "3037 单号ABC500个", "3037 电话500个"]) {
  assert.equal(parseOrderText(text)[0].qty, 0, text);
}
for (const date of ["2026/11/10", "11月10日", "2026.11.10", "11/10", "2026年11月10日"]) {
  assert.equal(parseOrderText(`3037 红${date}`)[0].qty, 0, date);
  assert.equal(parseOrderText(`3037 红500个 ${date}`)[0].qty, 500, date);
}

const redBlankBag = parseOrderText(
  "张三服饰，30*38*10红色空白袋10个，普通提，自提，明天下午",
  { customers, inventories: initialInventories },
)[0];
assert.equal(redBlankBag.color, "红色");
assert.equal(redBlankBag.inventory, "可用");
assert.equal(redBlankBag.confidence, "high");

for (const instruction of ["不印刷", "不用印字", "不要印图案", "不需要印刷", "无需印刷", "非印刷", "不印双面", "不要双面印"]) {
  const [blank] = parseOrderText(`王五包装 43*31*12 红色袋30个，${instruction}，自提`, { customers });
  assert.equal(blank.orderType, "custom_special", instruction);
  assert.equal(blank.print, "否", instruction);
  assert.equal(blank.printColor, "非印刷", instruction);
  assert.equal(blank.printSide, "非印刷", instruction);
}

const [standardBlank] = parseOrderText("张三服饰 25x32x10 红袋，不印刷，500 个", { customers });
assert.equal(standardBlank.orderType, "stock");
assert.equal(standardBlank.print, "否");

for (const instruction of ["不要双面，单面印黑色", "不印双面，单面印黑色"]) {
  const [singleSide] = parseOrderText(`王五包装 30*38*10 红色袋60个，${instruction}，送货`, { customers });
  assert.equal(singleSide.orderType, "custom_print", instruction);
  assert.equal(singleSide.print, "是", instruction);
  assert.equal(singleSide.printSide, "单面", instruction);
  assert.equal(singleSide.printColor, "黑色", instruction);
}

const noColorBlankBag = parseOrderText(
  "张三服饰，30*38*10空白袋10个，普通提，自提，明天",
  { customers, inventories: initialInventories },
)[0];
assert.equal(noColorBlankBag.color, "待确认");

const compactHandle = parseOrderText(
  "白鲸自营店，35*27白袋黑提100个，单面，今天快运",
  { customers, inventories: initialInventories },
)[0];
assert.equal(compactHandle.color, "白色");
assert.equal(compactHandle.handleColor, "黑色");

const namedCustomerWithoutColor = parseOrderText(
  "红叶电商，30*38*10空白袋20个，普通提，自提，明天",
  { customers, inventories: initialInventories },
)[0];
assert.equal(namedCustomerWithoutColor.color, "待确认");

const smallTemporaryHold = parseOrderText(
  "张三服饰 30*38 红色有的话给我留5个",
  { customers, inventories: initialInventories },
)[0];
assert.equal(smallTemporaryHold.qty, 5);
assert.equal(smallTemporaryHold.color, "红色");

const colorBeforeDimension = parseOrderText(
  "张三服饰 红色30*38 空白袋5个",
  { customers, inventories: initialInventories },
)[0];
assert.equal(colorBeforeDimension.qty, 5, "a dimension after color must not be parsed as quantity");

const parsePickup = suffix => parseOrderText(`王五包装 30*38*10 红色 40个 ${suffix}`, { customers })[0];
const pickup = parsePickup("2026-11-10自提");
assert.equal(pickup.latest, "2026-11-10");
assert.equal(pickup.fulfillment, "自提");
assert.equal(pickup.qty, 40);
assert.equal(parsePickup("2028-02-29自提").latest, "2028-02-29");
assert.equal(parsePickup("2026-02-30自提").latest, "待确认", "an invalid calendar day must not roll over into March");
assert.equal(parsePickup("2026-11-10或2026-11-11自提").latest, "待确认");
assert.equal(parsePickup("订单号：2026-11-10 自提").latest, "待确认");
assert.equal(parsePickup("订单号：2026-11-08 2026-11-10自提").latest, "2026-11-10");
assert.equal(parsePickup("ORD-2026-11-10 自提").latest, "待确认");
assert.equal(parsePickup("2026-11-10-001 自提").latest, "待确认");
assert.equal(parsePickup("明天自提").latest, "明天");
for (const [message, expected] of [
  ["周五 后天 明天 今天自提 下午", "今天下午"],
  ["周五 后天 明天 今天自提", "今天"],
  ["周五 后天 明天自提", "明天"],
  ["周五 后天自提", "后天"],
  ["周五自提", "周五"],
  ["今天 2026-11-10 2026-11-10自提", "2026-11-10"],
]) {
  assert.equal(parsePickup(message).latest, expected, message);
}
const missingQuantity = parseOrderText("王五包装 30*38*10 红色 2026-11-10自提", { customers })[0];
assert.equal(missingQuantity.latest, "2026-11-10");
assert.equal(missingQuantity.qty, 0, "the date's year cannot fill a missing quantity");

const singleCustomerSample = parseOrderText(sampleText, { customers, inventories: initialInventories });
assert.equal(singleCustomerSample.length, 6);
assert.deepEqual([...new Set(singleCustomerSample.map((row) => row.customerId))], ["C001"]);
assert.equal(singleCustomerSample.reduce((sum, row) => sum + row.qty, 0), 7300);
assert.equal(new Set(singleCustomerSample.map((row) => `${row.fulfillment}-${row.latest}`)).size, 4);

console.log("order parser checks passed");
