// The skill traits: which skills finish in place and which answer the night, over every skill name (spec 2026-11-15-p4-18 D2).
import assert from "node:assert/strict";
import test from "node:test";
import * as actions from "./actions.ts";

type Traits = Readonly<Record<string, { readonly offeredOnly: boolean; readonly finishesInPlace?: true; readonly answersNight?: true; readonly endsForChoice?: true }>>;

test("every skill has a traits entry and only ask_chest, ask_help, combat_stance, eat, equip, sleep and dig_shelter carry a situation trait", () => {
  // Read through the namespace so a missing export fails this assertion, not the module load.
  const traits = (actions as { SKILL_TRAITS?: Traits }).SKILL_TRAITS;
  assert.ok(traits, "actions.ts exports SKILL_TRAITS");
  assert.deepEqual(Object.keys(traits).sort(), [...actions.SKILL_NAMES].sort());
  // The situation traits only: `offeredOnly` is every entry's (`llm-mind.test.ts`).
  const carrying = Object.entries(traits)
    .map(([skill, { offeredOnly: _, ...entry }]) => [skill, entry] as const)
    .filter(([, entry]) => Object.keys(entry).length > 0)
    .sort(([a], [b]) => String(a).localeCompare(String(b)));
  assert.deepEqual(carrying, [
    ["ask_chest", { finishesInPlace: true }],
    ["ask_help", { finishesInPlace: true }],
    ["combat_stance", { finishesInPlace: true }],
    ["dig_shelter", { answersNight: true }],
    ["eat", { finishesInPlace: true }],
    ["equip", { finishesInPlace: true }],
    ["sleep", { finishesInPlace: true, endsForChoice: true }],
  ]);
});