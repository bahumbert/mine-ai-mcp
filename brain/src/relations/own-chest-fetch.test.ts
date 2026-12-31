// The own-chest fetch of a hand-over: a chest stop that ends in a spent hold sends no walk back under the same shooter, and says
// what the hold said (plan 2026-12-28-fix-repeated-holds Task 2b).
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { fetchFromOwnChests } from "./own-chest-fetch.ts";

// The text a hide that ran out with the threat still near ends with (`HELD_BY_THREAT_WORDS`, src/survival/state/request-stall.ts).
const SPENT_HOLD = "[HOSTILE_CONTACT] hide response for pillager#121315 at 2722,72,-330 (25.6 blocks) (cover: no recovery source, closing in against a shooter). [HOSTILE_SETTLED] hide ended with hidden at health 7: Hidden, but health is still 7: the 90-second hold ran out; the threat still prevents leaving cover.";

/** Ayla's own chest 10 blocks away holding 5 oak logs, and the partner Theo out of sight; a withdraw puts what it asks in the bag. */
function ownChestWorld(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.containers = [{ x: 10, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "oak_log", count: 5 }] }];
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory: [], players: [] };
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, count);
  };
  return runtime;
}

const context = (runtime: FakeRuntime): SkillContext => ({ runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "Ayla" });
const calls = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool);
const short = [{ item: "oak_log", count: 5 }];

test("a chest stop that ends in a spent hold sends no walk back, and the fetch says what the hold said", async () => {
  const runtime = ownChestWorld();
  runtime.failNext.use_container = { error: SPENT_HOLD };
  const held = await fetchFromOwnChests(context(runtime), "Theo", short, false);
  assert.equal(calls(runtime, "use_container").length, 1, "the chest is walked to once");
  assert.equal(calls(runtime, "navigate").length, 0, "the spent hold ends the fetch: no walk back under the shooter");
  assert.match(held ?? "", /the threat still prevents leaving cover/u, "the caller is told what the hold said");
});
