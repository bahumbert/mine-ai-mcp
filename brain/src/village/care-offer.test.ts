// The care offer on the real board: a member's told need reaches the controller's `memberNeeds()` only for a member of this
// bot's village that this bot sees on the board. The spare an offer names is the finder's (caring-finders), not this list's.
import assert from "node:assert/strict";
import test from "node:test";
import type { WeightedNeed } from "../caring.ts";
import { friends, plotRow } from "./village-fixtures.test.ts";

function need(kind: WeightedNeed["kind"]): WeightedNeed {
  return { kind, urgency: 0.5, text: kind, basic: false, weighted: 1, shown: true };
}

test("a village member's told need is offered to this bot; a member off the board is offered nothing", () => {
  const { world, ayla, dirk } = friends();
  // A village is mutual: each bot holds the other's home row, and a bot tells its cards only to its own members.
  const toDirk = plotRow(50, "home", { x: 21, y: 64, z: 0 }, "Dirk", { village: true });
  const toAyla = plotRow(51, "home", { x: 121, y: 64, z: 0 }, "Ayla", { village: true });
  ayla.memory.areas.push(toDirk);
  ayla.runtime.areas.push(toDirk);
  dirk.memory.areas.push(toAyla);
  dirk.runtime.areas.push(toAyla);
  dirk.controller.needsChanged([need("weapon")], []);
  ayla.controller.saw(ayla.snapshot());
  assert.deepEqual(ayla.controller.memberNeeds(), [{ member: "Dirk", kind: "weapon", family: "sword" }, { member: "Dirk", kind: "weapon", family: "axe" }], "one entry per family Dirk lacks; the finder offers one");
  world.board.leave("Dirk");
  assert.deepEqual(ayla.controller.memberNeeds(), []);
});

test("a friend who is not in this bot's village is offered nothing, whatever it tells", () => {
  const { ayla, dirk } = friends();
  dirk.controller.needsChanged([need("weapon")], []);
  assert.deepEqual(ayla.controller.memberNeeds(), []);
});
