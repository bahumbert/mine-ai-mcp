// Cave choices on model-selected block fetching steps, with the other step arguments kept strict.
import assert from "node:assert/strict";
import test from "node:test";
import { describeStep, SKILL_NAMES, SKILL_TRAITS, skillUsage, stepSchema } from "./actions.ts";
import { DEFAULT_STYLE, STYLES } from "./building/styles.ts";
import { BUILT_IN_STANCES } from "./combat-stances.ts";
import { workSystemPrompt } from "./llm-mind.ts";
import { testPersona } from "./testing.ts";

test("recover_items accepts no arguments beyond the skill", () => {
  assert.deepEqual(stepSchema.parse({ skill: "recover_items" }), { skill: "recover_items" });
  for (const extra of [{ x: 1, y: 64, z: 2 }, { item: "dirt" }, { recover_death_items: true }]) {
    assert.equal(stepSchema.safeParse({ skill: "recover_items", ...extra }).success, false);
  }
});

test("recover_items is a movement step offered only to personas who have it", () => {
  const step = stepSchema.parse({ skill: "recover_items" });
  assert.equal(describeStep(step), "recover your things");
  assert.deepEqual(SKILL_TRAITS[step.skill], {});
  const usage = '{"skill":"recover_items"}  go to where you last died and pick up what you dropped there';
  assert.equal(skillUsage(step.skill, STYLES.get(DEFAULT_STYLE)!), usage);
  assert.ok(workSystemPrompt(testPersona(), false).includes(usage));
  assert.ok(workSystemPrompt(testPersona({ skills: ["recover_items"] }), false).includes(usage));
  assert.ok(!workSystemPrompt(testPersona({ skills: ["eat"] }), false).includes("recover_items"));
});

test("combat stance names trim before the 1 to 40 character bounds and reject other fields", () => {
  for (const stance of ["x", "x".repeat(40), " balanced "]) {
    assert.deepEqual(stepSchema.parse({ skill: "combat_stance", stance }), { skill: "combat_stance", stance: stance.trim() });
  }
  for (const input of [{}, { stance: "" }, { stance: "   " }, { stance: "x".repeat(41) }, { stance: "balanced", extra: true }]) {
    assert.equal(stepSchema.safeParse({ skill: "combat_stance", ...input }).success, false);
  }
});

test("combat stance is described, offered and allowed to finish in place", () => {
  assert.equal(describeStep({ skill: "combat_stance", stance: "balanced" }), "combat stance balanced");
  assert.deepEqual(SKILL_TRAITS.combat_stance, { finishesInPlace: true });
  assert.deepEqual([...SKILL_NAMES].sort(), stepSchema.options.map((option) => option.shape.skill.value).sort());
  const usage = skillUsage("combat_stance", STYLES.get(DEFAULT_STYLE)!, BUILT_IN_STANCES);
  assert.equal(usage, '{"skill":"combat_stance","stance":"<name>"}  choose your fight reflex until changed (also after death), by your character and last fights: stand_and_fight = pursue 6+, cover below 4, heal to 12, up close; balanced = pursue 12+, cover below 8, heal to 18, up close; defend_and_run = pursue 16+, cover below 12, heal to 20, bow with arrows, else up close. Takes effect at once, even mid-fight.');
  assert.equal(skillUsage("combat_stance", STYLES.get(DEFAULT_STYLE)!), usage);
});

test("short stance usage distinguishes an empty override from custom fields outside its short facts", () => {
  const usage = skillUsage("combat_stance", STYLES.get(DEFAULT_STYLE)!, [
    { name: "inherited", combat: {} }, { name: "never_hide", combat: { hide: "never" } },
  ]);
  assert.ok(usage.includes("inherited = runtime defaults"));
  assert.ok(usage.includes("never_hide = custom settings (full facts on choice)"));
  assert.ok(!usage.includes("never_hide = runtime defaults"));
});

test("the equip step takes best: true", () => {
  assert.deepEqual(stepSchema.parse({ skill: "equip", best: true }), { skill: "equip", best: true });
  for (const input of [{ skill: "equip", best: true, item: "x" }, { skill: "equip" }, { skill: "equip", best: false }]) {
    assert.equal(stepSchema.safeParse(input).success, false);
  }
  assert.deepEqual(stepSchema.parse({ skill: "equip", item: "iron_sword" }), { skill: "equip", item: "iron_sword" });
});

test("describeStep says equip best", () => {
  assert.equal(describeStep({ skill: "equip", best: true }), "equip best");
  assert.equal(describeStep({ skill: "equip", item: "iron_sword" }), "equip iron_sword");
});

test("go_to takes x z alone, keeps a given y, and needs both x and z", () => {
  assert.deepEqual(stepSchema.parse({ skill: "go_to", x: 1, z: 2 }), { skill: "go_to", x: 1, z: 2 });
  assert.deepEqual(stepSchema.parse({ skill: "go_to", x: 1, y: 64, z: 2 }), { skill: "go_to", x: 1, y: 64, z: 2 });
  assert.equal(stepSchema.safeParse({ skill: "go_to", x: 1 }).success, false);
  assert.equal(describeStep({ skill: "go_to", x: 1, z: 2 }), "go to 1 2");
  assert.equal(describeStep({ skill: "go_to", x: 1, y: 64, z: 2 }), "go to 1 64 2");
});

test("the go_to usage line gives x z and says that y is optional", () => {
  assert.equal(skillUsage("go_to", STYLES.get(DEFAULT_STYLE)!), '{"skill":"go_to","x":0,"z":0}  walk to block x z, to the floor there nearest your height: a place named by two numbers takes no "y" (your y is the height where you stand, not there); add "y":<n> only for a place named with its y');
});

test("the explore usage line names no category word in for", () => {
  assert.doesNotMatch(skillUsage("explore", STYLES.get(DEFAULT_STYLE)!), /"for":"<block/u);
});

test("block-fetching steps accept optional cave choices and reject unknown arguments", () => {
  for (const step of [
    { skill: "get_items", items: [{ item: "cobblestone", count: 3 }] },
    { skill: "collect_block", block: "stone", count: 3 },
  ] as const) {
    for (const caves of [undefined, "avoid", "accept"] as const) {
      const input = caves === undefined ? step : { ...step, caves };
      assert.deepEqual(stepSchema.parse(input), input);
    }
    for (const caves of ["always", "", 0, null]) {
      assert.equal(stepSchema.safeParse({ ...step, caves }).success, false);
    }
    for (const extra of [{ cave_caution: 0.5 }, { cave_boldness: "bold" }, { extra: true }]) {
      assert.equal(stepSchema.safeParse({ ...step, ...extra }).success, false);
    }
  }
  for (const other of [{ skill: "sleep" }, { skill: "craft_item", item: "stick", count: 1 }]) {
    assert.equal(stepSchema.safeParse({ ...other, caves: "accept" }).success, false);
  }
});
