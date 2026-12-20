import assert from "node:assert/strict";
import test from "node:test";
import { statementWorkspaceLinks } from "../../../../server/services/statementWorkspaceLinks.mjs";
import { normalizeStatementCustomerSummary } from "../../../../src/services/officeStatementSelectors.js";
import { resolvePermissionAssignment } from "../../../../shared/auth/roleCatalog.js";
import { resolveTodoWorkspaceLink } from "../src/todo-workspace-link.js";

test("bill links use persisted line and shipment identifiers, omit restricted fields and never infer a batch", () => {
  const workspace = { statementLines: [
    { statementId: "S1", orderLineId: "L1", fulfillmentId: "F1" },
    { statementId: "S1", orderLineId: "L1", fulfillmentId: "F1" },
    { statement_id: "S1", order_line_id: "L1", fulfillment_id: "F2" },
    { statementId: "S2", orderLineId: "L1", fulfillmentId: "F3" },
    { statementId: "S4", orderLineId: "" },
  ] };
  const bill = { id: "S1", lineIds: ["L2"] };
  const all = statementWorkspaceLinks(workspace, ["order.read", "fulfillment.read"]);
  assert.deepEqual(all(bill), { orderLineIds: ["L1"], fulfillmentIds: ["F1", "F2"] });
  assert.deepEqual(all({ ...bill, id: "S3" }), { orderLineIds: ["L2"], fulfillmentIds: [] });
  assert.deepEqual(all({ ...bill, id: "S4" }), { orderLineIds: [], fulfillmentIds: [] });
  assert.deepEqual(statementWorkspaceLinks(workspace, [])(bill), {});
  const orders = statementWorkspaceLinks(workspace, ["order.read"])(bill);
  assert.deepEqual(orders, { orderLineIds: ["L1"] });
  assert.deepEqual(statementWorkspaceLinks(workspace, ["fulfillment.read"])(bill), { fulfillmentIds: ["F1", "F2"] });
  const summary = normalizeStatementCustomerSummary({ statementId: bill.id, ...orders });
  assert.deepEqual(summary.orderLineIds, ["L1"]);
  assert.ok(!("fulfillmentIds" in summary));
});

test("every supported todo resolves to its own record and invalid references stay disabled", () => {
  const office = resolvePermissionAssignment({ roles: ["office"] });
  for (const [ref, navId, key = "recordId"] of [
    ["order_draft", "order-entry"], ["order_line", "order-pool"], ["statement", "customer-statements"],
    ["production_task", "production-tasks"], ["fulfillment", "outbound-delivery", "fulfillmentId"],
    ["maintenance_task", "mold-changes", "maintenanceTaskId"],
  ]) {
    const todo = { type: ref === "maintenance_task" ? "换模工单" : "待核对", referenceStatus: "valid", resolvedRefType: ref, resolvedRefId: " R2 " };
    const target = resolveTodoWorkspaceLink(todo, office);
    assert.equal(target.navId, navId);
    assert.equal(target[key], "R2");
    assert.ok(resolveTodoWorkspaceLink({ ...todo, referenceStatus: "missing" }, office).disabled);
  }
});
