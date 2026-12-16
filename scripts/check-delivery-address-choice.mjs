import assert from "node:assert/strict";
import { customerDeliveryAddresses, customerWithAddresses, resolveDeliveryAddress } from "../shared/deliveryAddress.js";

// 负责人 2026-11-04：一个客户可能有多个收货地址（同行让印完送到别的工厂）。
const customer = {
  id: "C1",
  contact: "张老板",
  phone: "13900000001",
  addresses: [
    { addressId: "A1", address: "虎门大道 36 号", isDefault: true },
    { addressId: "A2", address: "厚街镇某村 8 号 李记制袋厂", remark: "常送这里" },
    { addressId: "", address: "无编号的地址会被忽略" },
  ],
};
assert.deepEqual(customerDeliveryAddresses(customer).map((item) => item.addressId), ["A1", "A2"]);
assert.deepEqual(resolveDeliveryAddress(customer, {}), { address: "虎门大道 36 号", addressId: "A1", source: "customer_default" });
assert.deepEqual(resolveDeliveryAddress(customer, { deliveryAddressId: "A2" }), { address: "厚街镇某村 8 号 李记制袋厂", addressId: "A2", source: "customer_address" });
assert.deepEqual(resolveDeliveryAddress(customer, { deliveryAddress: "  长安镇  某工业区 3 栋 " }), { address: "长安镇 某工业区 3 栋", addressId: "", source: "order_one_off" });
assert.match(resolveDeliveryAddress(customer, { deliveryAddressId: "OTHER-CUSTOMER" }).error, /不是这个客户的地址/);
assert.match(resolveDeliveryAddress(customer, { deliveryAddress: "长".repeat(201) }).error, /200/);
assert.deepEqual(resolveDeliveryAddress({ addresses: [] }, {}), { address: "", addressId: "", source: "none" });

// The confirm command freezes the chosen address on the fulfillment; the driver task reads it there.
const { createOrderDraftCommandService } = await import("../server/services/orderDraftCommandService.mjs");
const source = (await import("node:fs")).readFileSync(new URL("../server/services/orderDraftCommandService.mjs", import.meta.url), "utf8");
assert.equal((source.match(/customerSnapshot: buildFulfillmentCustomerSnapshot\(workspace, fulfillment, (confirmation\.)?newLines\)/g) ?? []).length, 2, "normal and split confirmation both freeze the address");
assert.equal((source.match(/findDeliveryAddressError\(workspace, cancellationResolution\.activeLines\)/g) ?? []).length, 2, "both reject another customer's address before writing");
assert.equal(typeof createOrderDraftCommandService, "function");
const driverSource = (await import("node:fs")).readFileSync(new URL("../server/driverDeliveryTaskReadRepository.mjs", import.meta.url), "utf8");
assert.match(driverSource, /customer_snapshot->>'\$\{key\}'/, "the driver task prefers the address frozen on the fulfillment");
console.log("Delivery address choice: customer default, another saved address or a one-off address per order; another customer's address is refused.");

// Read route: the office sees the customer's addresses only with order-draft permission.
{
  const { handleMasterDataReadRoutes } = await import("../server/routes/masterDataReadRoutes.mjs");
  const sent = [];
  const call = (path, allowed = true) => handleMasterDataReadRoutes({
    url: new URL(`http://erp.test${path}`), response: {}, workspace: { customers: [customer] }, permissionContext: {},
    writeActionPermissions: { saveOrderDraft: "order.draft.save" },
    requireActionPermission: (_response, _context, permission) => { if (!allowed) sent.push({ status: 403, permission }); return allowed; },
    sendJson: (_response, status, body) => sent.push({ status, body }), sendNotFound: (_response, code) => sent.push({ status: 404, code }),
  });
  assert.equal(await call("/api/master-data/customers/C1/delivery-addresses"), true);
  assert.deepEqual([sent.at(-1).status, sent.at(-1).body.defaultAddressId, sent.at(-1).body.addresses.length], [200, "A1", 2]);
  await call("/api/master-data/customers/NOPE/delivery-addresses");
  assert.deepEqual(sent.at(-1), { status: 404, code: "CUSTOMER_NOT_FOUND" });
  await call("/api/master-data/customers/C1/delivery-addresses", false);
  assert.deepEqual(sent.at(-1), { status: 403, permission: "order.draft.save" });
}

// 负责人 2026-11-04：客户资料不指望一步填齐，地址可以开单时、办公室事后、送货时补充。
{
  const { createCustomerAddressCommandService } = await import("../server/services/customerAddressCommandService.mjs");
  const { createLocalMasterDataImportTransactionRepository } = await import("../server/masterDataImportTransactionRepository.mjs");
  const service = createCustomerAddressCommandService({ buildOperationLog: (_workspace, input) => ({ id: `LOG-${input.action}-${Math.random()}`, ...input }) });
  const workspace = { customers: [{ id: "C9", name: "李记制袋", addresses: [] }], customerAddresses: [], operationLogs: [],
    masterDataImportTransactionRepository: createLocalMasterDataImportTransactionRepository() };
  const first = await service.addDeliveryAddress({ workspace, customerId: "C9", body: { address: " 厚街镇  某村 8 号 ", source: "order_entry" }, operatorId: "U-OFFICE-A" });
  assert.equal(first.statusCode, 201, JSON.stringify(first));
  assert.deepEqual([first.response.address.address, first.response.address.isDefault, first.response.address.remark], ["厚街镇 某村 8 号", false, "开单时补充"],
    "adding never flags a default (two first addresses added at once must not both become default)");
  assert.equal(resolveDeliveryAddress(customerWithAddresses(workspace, workspace.customers[0]), {}).address, "厚街镇 某村 8 号", "without a flagged default the first address is used");
  assert.equal(workspace.customerAddresses.length, 1, "saved into the customer's addresses");
  const again = await service.addDeliveryAddress({ workspace, customerId: "C9", body: { address: "厚街镇某村8号" }, operatorId: "U-OFFICE-A" });
  assert.deepEqual([again.statusCode, again.response.created, again.response.address.addressId], [200, false, first.response.address.addressId], "the same address typed again is not added twice");
  const second = await service.addDeliveryAddress({ workspace, customerId: "C9", body: { address: "长安镇某工业区 3 栋" }, operatorId: "U-OFFICE-A" });
  assert.equal(second.response.address.isDefault, false);
  assert.deepEqual(customerDeliveryAddresses((await import("../shared/deliveryAddress.js")).customerWithAddresses(workspace, workspace.customers[0])).length, 2);
  assert.equal((await service.addDeliveryAddress({ workspace, customerId: "NOPE", body: { address: "某地" } })).notFound, true);
  assert.equal((await service.addDeliveryAddress({ workspace, customerId: "C9", body: { address: "x" } })).code, "CUSTOMER_ADDRESS_REQUIRED");
}
console.log("Customer addresses can be added later (order entry, office, delivery) without duplicates.");

// 负责人 2026-11-04：客户资料可以编辑——改地址、设默认、清除定位；改了地址就清掉旧定位。
{
  const { createCustomerAddressCommandService } = await import("../server/services/customerAddressCommandService.mjs");
  const { createLocalMasterDataImportTransactionRepository, buildUpdateCustomerAddressQuery } = await import("../server/masterDataImportTransactionRepository.mjs");
  const service = createCustomerAddressCommandService({ buildOperationLog: (_workspace, input) => ({ id: `LOG-${Math.random()}`, ...input }) });
  const workspace = {
    customers: [{ id: "C7", name: "王记", addresses: [{ addressId: "E1", address: "老地址 1 号", isDefault: true, latitude: 22.8, longitude: 113.6 }] }],
    customerAddresses: [{ id: "E2", customerId: "C7", address: "二厂 5 号", isDefault: false }],
    operationLogs: [],
    masterDataImportTransactionRepository: createLocalMasterDataImportTransactionRepository(),
  };
  const list = () => customerDeliveryAddresses(customerWithAddresses(workspace, workspace.customers[0]));
  const stale = await service.updateDeliveryAddress({ workspace, customerId: "C7", addressId: "E1", body: { address: "新地址", expected: { address: "别的", isDefault: true, located: true } } });
  assert.equal(stale.code, "CUSTOMER_ADDRESS_CHANGED", "an edit made on a stale screen is refused");
  const moved = await service.updateDeliveryAddress({ workspace, customerId: "C7", addressId: "E1", operatorId: "U-OFFICE-A",
    body: { address: "新厂区 9 号", expected: { address: "老地址 1 号", isDefault: true, located: true } } });
  assert.equal(moved.statusCode, 200, JSON.stringify(moved));
  assert.equal(moved.response.locationCleared, true, "a changed address forgets the old location");
  assert.deepEqual(list().find((item) => item.addressId === "E1"), { addressId: "E1", address: "新厂区 9 号", area: "", isDefault: true, remark: "", located: false });
  const defaulted = await service.updateDeliveryAddress({ workspace, customerId: "C7", addressId: "E2",
    body: { makeDefault: true, expected: { address: "二厂 5 号", isDefault: false, located: false } } });
  assert.equal(defaulted.response.address.isDefault, true);
  assert.deepEqual(list().map((item) => [item.addressId, item.isDefault]).sort(), [["E1", false], ["E2", true]], "only one default address");
  workspace.customerAddresses.find((row) => row.id === "E2").latitude = 23.1;
  workspace.customerAddresses.find((row) => row.id === "E2").longitude = 113.9;
  const cleared = await service.updateDeliveryAddress({ workspace, customerId: "C7", addressId: "E2",
    body: { clearLocation: true, expected: { address: "二厂 5 号", isDefault: true, located: true } } });
  assert.equal(cleared.response.address.located, false, "the office can clear a wrong location; it is learnt again on the next delivery");
  assert.ok(workspace.operationLogs.length >= 3, "every edit is logged");
  const query = buildUpdateCustomerAddressQuery({ customerId: "C7", addressId: "E2", address: null, remark: null, makeDefault: true, clearLocation: false,
    expected: { address: "二厂 5 号", isDefault: false, located: false } }, { id: "LOG-1" });
  assert.match(query.text, /erp_require\(EXISTS \(SELECT 1 FROM target WHERE BTRIM\(address\) = \$7/, "Postgres refuses an edit based on a stale screen");
  assert.match(query.text, /SET is_default = false[\s\S]*id <> \$1/, "setting a default clears the others");
}
console.log("Customer addresses can be edited: change text (old location cleared), set default, clear location; stale edits are refused.");

// 负责人 2026-11-04：客户资料可编辑——名称、简称、结算周期、默认联系人和电话。
{
  const { createCustomerAddressCommandService, SETTLEMENT_CYCLE_OPTIONS } = await import("../server/services/customerAddressCommandService.mjs");
  const { createLocalMasterDataImportTransactionRepository, buildUpdateCustomerProfileQuery } = await import("../server/masterDataImportTransactionRepository.mjs");
  const service = createCustomerAddressCommandService({ buildOperationLog: (_workspace, input) => ({ id: `LOG-${Math.random()}`, ...input }) });
  const workspace = { customers: [{ id: "C8", name: "赵记制袋", shortName: "", settlementCycle: "", addresses: [] }], customerContacts: [], operationLogs: [],
    masterDataImportTransactionRepository: createLocalMasterDataImportTransactionRepository() };
  const read = service.readCustomerProfile({ workspace, customerId: "C8" });
  assert.deepEqual(read.response.profile, { customerId: "C8", name: "赵记制袋", shortName: "赵记制袋", settlementCycle: "未设置", contactName: "", phone: "" });
  assert.deepEqual(read.response.settlementCycleOptions, SETTLEMENT_CYCLE_OPTIONS);
  const expected = read.response.profile;
  assert.equal((await service.updateCustomerProfile({ workspace, customerId: "C8", body: { phone: "abc", expected } })).code, "CUSTOMER_PHONE_INVALID");
  assert.equal((await service.updateCustomerProfile({ workspace, customerId: "C8", body: { name: "", expected } })).code, "CUSTOMER_NAME_INVALID");
  const saved = await service.updateCustomerProfile({ workspace, customerId: "C8", operatorId: "U-OFFICE-A",
    body: { shortName: "赵记", settlementCycle: "月结", contactName: "赵老板", phone: "139 0000 0002", expected } });
  assert.equal(saved.statusCode, 200, JSON.stringify(saved));
  assert.deepEqual(saved.response.profile, { customerId: "C8", name: "赵记制袋", shortName: "赵记", settlementCycle: "月结", contactName: "赵老板", phone: "139 0000 0002" });
  assert.equal(workspace.customerContacts.length, 1, "a customer without a contact gets one as the default");
  const stale = await service.updateCustomerProfile({ workspace, customerId: "C8", body: { name: "新名字", expected } });
  assert.equal(stale.code, "CUSTOMER_PROFILE_CHANGED", "an edit from a stale screen is refused");
  const again = service.readCustomerProfile({ workspace, customerId: "C8" }).response.profile;
  const renamed = await service.updateCustomerProfile({ workspace, customerId: "C8", body: { phone: "13900000003", expected: again } });
  assert.equal(renamed.response.profile.phone, "13900000003");
  assert.equal(workspace.customerContacts.length, 1, "the default contact is updated, not duplicated");
  assert.equal((await service.updateCustomerProfile({ workspace, customerId: "C8", body: { phone: "13900000003", expected: { ...again, phone: "13900000003" } } })).response.changed, false);
  const updateCycle = settlementCycle => service.updateCustomerProfile({
    workspace, customerId: "C8", operatorId: "U-OFFICE-A",
    body: { settlementCycle, expected: service.readCustomerProfile({ workspace, customerId: "C8" }).response.profile },
  });
  for (const invalid of ["每隔几天", "1 5天一结", "0天一结", "1000天一结", "每周五", "月底加15天", ""]) {
    assert.equal((await updateCycle(invalid)).code, "CUSTOMER_SETTLEMENT_CYCLE_INVALID");
    assert.equal(workspace.customers[0].settlementCycle, "月结");
  }
  assert.equal((await updateCycle("周结")).response.profile.settlementCycle, "7天一结");
  assert.equal((await updateCycle("每 7 天结一次")).response.changed, false);
  assert.equal((await updateCycle("每10天结算一次")).response.profile.settlementCycle, "10天一结");
  const query = buildUpdateCustomerProfileQuery({ customerId: "C8", name: null, shortName: "赵", settlementCycle: null, contactName: null, phone: null, newContactId: "CC-1",
    expected: { name: "赵记制袋", shortName: "赵记", settlementCycle: "月结", contactName: "赵老板", phone: "13900000003" } }, { id: "LOG" });
  assert.match(query.text, /'CUSTOMER_PROFILE_CHANGED'/);
  assert.match(query.text, /NOT EXISTS \(SELECT 1 FROM contact\)/, "Postgres creates the first contact only when there is none");
}
console.log("Customer profile can be edited: name, short name, settlement cycle, default contact and phone; stale edits are refused.");

// Release review 2026-11-04: two people setting different addresses of one customer as default at
// the same moment both succeeded. Postgres edits of one customer now share one lock taken before
// the statement snapshot, so the later edit sees the earlier default and clears it.
{
  const { createPostgresMasterDataImportTransactionRepository, customerEditLockKey } = await import("../server/masterDataImportTransactionRepository.mjs");
  const calls = [];
  const repository = createPostgresMasterDataImportTransactionRepository({ queryJson: async (text, values, options) => {
    calls.push({ text, options });
    return { address: { addressId: "A2", address: "二厂", isDefault: true, located: false }, profile: { customerId: "C1", name: "X" } };
  } });
  await repository.updateCustomerAddress({ customerId: "C1", addressId: "A2", makeDefault: true, expected: { address: "二厂", isDefault: false, located: false } });
  await repository.updateCustomerProfile({ customerId: "C1", phone: "13900000000", expected: {} });
  assert.deepEqual(calls.map((call) => call.options?.resourceLocks), [[customerEditLockKey("C1")], [customerEditLockKey("C1")]],
    "address and profile edits of one customer take the same lock");
  assert.equal(customerEditLockKey("C1"), "customer-master-data:C1");
}
console.log("Concurrent default changes of one customer are serialised by a per-customer lock.");
