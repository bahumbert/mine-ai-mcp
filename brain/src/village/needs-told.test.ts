// The caring needs a card tells (S3 D8): only the shown needs a member can answer, narrowed to the families still missing.
// That a changed set is told once, and an emptied one clears the card, is in controller.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { ARROWS_LOW } from "../caring-finders.ts";
import type { CaringKind, WeightedNeed } from "../caring.ts";
import { STORAGE_FAMILY } from "../inventory-room.ts";
import { toldChange, toldNeeds, type NeedTold } from "./needs-told.ts";

type Carried = Parameters<typeof toldNeeds>[1];

/** A shown caring need of `kind` (weights and text are not read here). */
function need(kind: CaringKind, shown = true): WeightedNeed {
  return { kind, urgency: 0.5, text: kind, basic: true, weighted: 1, shown };
}

/** A carried stack of one for each family. */
function carrying(...families: string[]): Carried {
  return families.map((family) => ({ families: [family], count: 1 }));
}

/** Two stacks of arrows that hold `count` together. */
const arrows = (count: number): Carried => [{ families: ["arrow"], count: count - 1 }, { families: ["arrow"], count: 1 }];

for (const [kind, holding, carried, families] of [
  ["tools", "nothing", [], ["pickaxe", "axe"]],
  ["tools", "an axe", carrying("axe"), ["pickaxe"]],
  ["weapon", "nothing", [], ["sword", "axe"]],
  ["weapon", "an axe", carrying("axe"), ["sword"]],
  ["ranged", "nothing", [], ["bow", "arrow"]],
  ["ranged", "a bow and no arrow", carrying("bow"), ["arrow"]],
  ["ranged", "one arrow short of enough", arrows(ARROWS_LOW - 1), ["bow", "arrow"]],
  ["ranged", "arrows enough", arrows(ARROWS_LOW), ["bow"]],
  ["food", "food", carrying("food"), ["food"]],
  ["bed", "nothing", [], ["bed"]],
  ["bed", "a bed", carrying("bed"), []],
  ["chest", "nothing", [], [STORAGE_FAMILY]],
  ["chest", "a chest", carrying(STORAGE_FAMILY), []],
] as const) {
  test(`a ${kind} need with ${holding} carried ${families.length === 0 ? "is not told" : `tells ${families.join(" and ")}`}`, () => {
    assert.deepEqual(toldNeeds([need(kind)], carried), families.length === 0 ? [] : [{ kind, families }]);
  });
}

test("a home, its light, unworn armour, an unshown need and a need no item answers are never told", () => {
  const needs = [need("home"), need("home_light"), need("armour_unworn"), need("tools", false), need("gear_craftable"), need("tool_wear")];
  assert.deepEqual(toldNeeds(needs, []), []);
});

test("the same needs in another order are the same set: nothing to tell", () => {
  const tools: NeedTold = { kind: "tools", families: ["pickaxe"] };
  const food: NeedTold = { kind: "food", families: ["food"] };
  assert.equal(toldChange([tools, food], [food, tools]), null);
});
