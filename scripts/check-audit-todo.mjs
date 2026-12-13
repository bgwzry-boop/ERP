import assert from "node:assert/strict";
import { createTodoReadProjectionService } from "../server/services/todoReadProjectionService.mjs";
import { listOfficeTodos } from "../src/services/officeTodoApiClient.js";
import { todoMatchesView } from "../docs/prototypes/raw-material-roll-inventory-review/src/todo-workspace-link.js";

const workspace = { todos: [
  { id: "today", type: "送货", latestNeededAt: "2026-12-13T16:00:00+08:00" },
  { id: "future", type: "送货", latestNeededAt: "2026-12-13T16:00:00Z" },
  { id: "later", type: "送货", remindAt: "2026-12-13T11:00:00+08:00" },
  { id: "done", type: "送货", handled: true, latest: "今天", remindAt: "2026-12-13T11:00:00+08:00" },
] };
async function visible(time, view) {
  const projection = createTodoReadProjectionService().listTodos({
    workspace, now: new Date(time), searchParams: new URLSearchParams({ status: "all" }),
  });
  const result = await listOfficeTodos({}, { fetchImpl: async () => Response.json(projection) });
  assert.equal(result.source, "api");
  return result.items.filter(todo => todoMatchesView(todo, view)).map(todo => todo.id);
}
assert.deepEqual(await visible("2026-12-13T09:00:00+08:00", "今天要发"), ["today"]);
assert.deepEqual(await visible("2026-12-14T00:01:00+08:00", "今天要发"), ["future"]);
assert.deepEqual(await visible("2026-12-13T09:00:00+08:00", "稍后提醒"), ["later"]);
assert.deepEqual(await visible("2026-12-13T11:00:00+08:00", "稍后提醒"), []);
assert.equal(todoMatchesView({ latest: "今天", dueToday: false }, "今天要发"), false);
console.log("PASS T1: factory dates, snooze expiry, handled records and server precedence");
