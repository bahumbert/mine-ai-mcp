// Cave choices on model-selected block fetching steps, with the other step arguments kept strict.
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { describeStep, describeStepError, SKILL_NAMES, SKILL_TRAITS, type SkillName, skillUsage, stepSchema } from "./actions.ts";
import { PEN_SIZES, planPen } from "./building/pen.ts";
import { DEFAULT_STYLE, STYLES } from "./building/styles.ts";
import { BUILT_IN_STANCES } from "./combat-stances.ts";
import { CHEST_FETCH_RANGE } from "./gathering/limits.ts";
import { workSystemPrompt } from "./llm-mind.ts";
import { testPersona } from "./testing.ts";

test("the get_items line names the word food and is no longer than it was before it did (plan 2026-12-16-l6-food-first Task 2)", () => {
  const usage = skillUsage("get_items", STYLES.get(DEFAULT_STYLE)!);
  assert.ok(usage.includes('item "food" gets the nearest food there is'), usage);
  assert.ok(usage.length <= 638, `${usage.length} characters, 638 before the food clause: ${usage}`);
});

test("farm takes a place and no coordinates (plan 2026-12-21-land-plots-w2 Task 7)", () => {
  const coordinates = { skill: "farm", crop: "wheat_seeds", x: 1 };
  assert.equal(stepSchema.safeParse(coordinates).success, false);
  assert.match(describeStepError(coordinates, stepSchema.safeParse(coordinates).error!), /farm takes only: "crop", "size", "grow", "beside", "side"/u);
  assert.deepEqual(stepSchema.parse({ skill: "farm", crop: "wheat_seeds", beside: "home", side: "east" }), { skill: "farm", crop: "wheat_seeds", beside: "home", side: "east" });
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "pen 1" }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "farm", side: "south" }).success, true);
  assert.equal(describeStep({ skill: "farm", crop: "wheat_seeds", size: 5, beside: "home", side: "east" }), "farm wheat_seeds (5x5) beside home east");
});

test("pen build takes beside and side; pen release with beside is refused naming it (plan 2026-12-21-land-plots-w2 Task 7)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "build", size: 5, beside: "home", side: "south" }), { skill: "pen", do: "build", size: 5, beside: "home", side: "south" });
  assert.equal(describeStep({ skill: "pen", do: "build", size: 5, beside: "home", side: "south" }), "pen build size 5 beside home south");
  const release = stepSchema.safeParse({ skill: "pen", do: "release", beside: "home" });
  assert.equal(release.success, false);
  assert.match(release.error?.issues.map((issue) => issue.message).join("; ") ?? "", /remove beside/u);
});

test("a direction that is no plot side is refused naming the 8 (plan 2026-12-21-land-plots-w2 Task 7)", () => {
  const behind = stepSchema.safeParse({ skill: "farm", side: "behind" });
  assert.equal(behind.success, false);
  const message = behind.error?.issues.map((issue) => issue.message).join(" ") ?? "";
  for (const side of ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"]) assert.match(message, new RegExp(side, "u"));
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 5, side: "behind" }).success, false);
});

test("a beside name is 1 to 24 characters (plan 2026-12-21-land-plots-w2 Task 7)", () => {
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "x".repeat(25) }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "x".repeat(24) }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "x" }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "home\nfront" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 5, beside: "pen\t1" }).success, false);
});

test("protect_area needs a player and takes no coordinates (plan 2026-12-21-land-plots-w2 Task 7)", () => {
  assert.equal(stepSchema.safeParse({ skill: "protect_area", label: "home" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "protect_area", player: "Ayla", label: "home" }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "protect_area", player: "Ayla", label: "home", x: 1, y: 64, z: 2 }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "protect_area", player: "Ayla", label: "home", radius: 8 }).success, false);
});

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
  assert.equal(skillUsage("go_to", STYLES.get(DEFAULT_STYLE)!), '{"skill":"go_to","x":0,"z":0}  walk to block x z, to the open floor there; add "y":<n> to go to a floor under the ground');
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

test("skill lines say what the code does, with the code's numbers", () => {
  const usage = (skill: SkillName): string => skillUsage(skill, STYLES.get(DEFAULT_STYLE)!);
  assert.ok(usage("follow_player").includes("(5 without it)"), usage("follow_player"));
  assert.ok(usage("explore").includes("unless you carry a boat (it then crosses by boat)"), usage("explore"));
  assert.ok(usage("collect_block").includes("within 64 blocks"), usage("collect_block"));
  assert.ok(usage("collect_block").includes('optional "caves" as for get_items'), usage("collect_block"));
  assert.ok(usage("get_items").includes("it fetches within 64 blocks"), usage("get_items"));
  const heldClause = "into your own chest within 32 blocks when one has room and does not hold a full stack of that item yet";
  assert.equal(usage("drop_item").split(heldClause).length - 1, 1, `the held-stack clause appears once: ${usage("drop_item")}`);
  assert.ok(usage("drop_item").includes("all 36 inventory slots"), usage("drop_item"));
  assert.doesNotMatch(usage("drop_item"), /what you drop is lost/u);
  assert.ok(usage("craft_item").includes("at a crafting table near you (it walks there), else one you carry, set down; with none it makes one first (it may chop wood for it)"), usage("craft_item"));
  assert.ok(usage("level_area").includes("(it fetches the tools and fill it needs)"), usage("level_area"));
  assert.ok(usage("level_area").includes("at most 32 by 32"), usage("level_area"));
  // No size in the line (spec D6-D7): the model never copies one, a new farm is 3x3 and a farm it knows grows by its seeds.
  // The template holds the crop alone (plan 2026-12-22-one-farm-per-order a2 Task a2-1): a template with "beside" and "side" was copied by a step that meant to tend.
  assert.equal(usage("farm").length, 672, usage("farm"));
  assert.doesNotMatch(usage("farm"), /"size"|size 3, 5, 7 or 9|a size x size plot|<plot>|<direction>/u);
  assert.ok(usage("farm").startsWith('{"skill":"farm","crop":"<item to plant>"}  '), usage("farm"));
  assert.ok(usage("farm").includes('within 8 blocks of it send the crop alone, from farther also "beside":"farm" (or "farm 2")'), usage("farm"));
  assert.ok(usage("farm").endsWith('takes "beside" and "side" of a place of the room line'), usage("farm"));
});

test("a farm step with a string size is refused, a size of 4 is refused and 5 kept, and no size is kept absent (spec D6)", () => {
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", size: "5" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", size: 4 }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", size: 5 }).success, true);
  assert.deepEqual(stepSchema.parse({ skill: "farm", crop: "wheat_seeds" }), { skill: "farm", crop: "wheat_seeds" });
});

test("a farm step takes grow false only: tend without growing, and grow true or \"no\" is refused (spec D6)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "farm", crop: "wheat_seeds", grow: false }), { skill: "farm", crop: "wheat_seeds", grow: false });
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", grow: true }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", grow: "no" }).success, false);
});

test("describeStep names a farm's size only when the step gives one, and says only tend with grow false (spec D6)", () => {
  assert.equal(describeStep({ skill: "farm", crop: "wheat_seeds" }), "farm wheat_seeds");
  assert.equal(describeStep({ skill: "farm", crop: "wheat_seeds", size: 9 }), "farm wheat_seeds (9x9)");
  assert.equal(describeStep({ skill: "farm", crop: "wheat_seeds", grow: false }), "farm wheat_seeds (only tend)");
});

test("build takes its materials as a role map or as a list of one to six blocks", () => {
  const build = { skill: "build", structure: "house", size: "small" };
  assert.deepEqual(stepSchema.parse({ ...build, materials: ["cobblestone", "dirt"] }), { ...build, materials: ["cobblestone", "dirt"] });
  assert.deepEqual(stepSchema.parse({ ...build, materials: { roof: "dirt" } }), { ...build, materials: { roof: "dirt" } });
  const seven = ["a", "b", "c", "d", "e", "f", "g"];
  assert.equal(stepSchema.safeParse({ ...build, materials: seven.slice(0, 6) }).success, true, "six blocks are the most");
  assert.equal(stepSchema.safeParse({ ...build, materials: seven }).success, false, "seven are refused");
  assert.equal(stepSchema.safeParse({ ...build, materials: [] }).success, false);
  assert.equal(stepSchema.safeParse({ ...build, materials: [""] }).success, false);
  assert.equal(stepSchema.safeParse({ ...build, materials: { roof: "" } }).success, false, "the object form is unchanged");
  assert.equal(stepSchema.safeParse({ ...build, materials: { attic: "dirt" } }).success, false);
  assert.equal(describeStep(stepSchema.parse({ ...build, materials: ["cobblestone", "dirt"] })), "build a small house with cobblestone, dirt");
  assert.equal(describeStep(stepSchema.parse({ ...build, materials: { wall: "dirt", roof: "dirt" } })), "build a small house with wall dirt, roof dirt");
  const usage = skillUsage("build", STYLES.get(DEFAULT_STYLE)!);
  assert.ok(usage.includes('; or "materials":["<block id>", ...] (full blocks you carry, most used first): code fills every part with them as full blocks, open windows, a carried door or your style\'s'), usage);
});

test("set_home takes no field, is a listed skill and says what it does", () => {
  assert.deepEqual(stepSchema.parse({ skill: "set_home" }), { skill: "set_home" });
  for (const extra of [{ x: 1 }, { house: "mine" }, { name: "home" }]) assert.equal(stepSchema.safeParse({ skill: "set_home", ...extra }).success, false);
  assert.ok((SKILL_NAMES as readonly string[]).includes("set_home"));
  assert.equal(describeStep({ skill: "set_home" }), "make this house your home");
  assert.deepEqual(SKILL_TRAITS.set_home, {});
  assert.equal(skillUsage("set_home", STYLES.get(DEFAULT_STYLE)!), '{"skill":"set_home"}  make the house of yours you stand in (or the nearest within 16 blocks) your home: the house your situation calls home, where improve_house works first');
  assert.match(describeStepError({ skill: "set_home", x: 1 }, stepSchema.safeParse({ skill: "set_home", x: 1 }).error!), /set_home takes only: no fields besides skill/u);
});

test("light_zone takes a zone and an optional block, refuses a spacing and any other field, and says what it does", () => {
  assert.deepEqual(stepSchema.parse({ skill: "light_zone", zone: "interior" }), { skill: "light_zone", zone: "interior" });
  assert.deepEqual(stepSchema.parse({ skill: "light_zone", zone: "area", block: "redstone_torch" }), { skill: "light_zone", zone: "area", block: "redstone_torch" });
  // Owner O2 (2026-12-11): one spacing in code, none in the step.
  for (const bad of [{ zone: "interior", spacing: 6 }, { zone: "interior", x: 1 }, { zone: "yard" }, {}, { zone: "area", block: "Torch" }]) {
    assert.equal(stepSchema.safeParse({ skill: "light_zone", ...bad }).success, false, JSON.stringify(bad));
  }
  assert.ok((SKILL_NAMES as readonly string[]).includes("light_zone"));
  assert.equal(describeStep({ skill: "light_zone", zone: "interior" }), "light your home's inside");
  assert.equal(describeStep({ skill: "light_zone", zone: "area", block: "lantern" }), "light your home's area with lantern");
  assert.equal(skillUsage("light_zone", STYLES.get(DEFAULT_STYLE)!), '{"skill":"light_zone","zone":"interior"}  put light blocks you carry on the floor of your home\'s room; "zone":"area" does the ground around your home and your areas near it; "block" picks which you carry');
  assert.doesNotMatch(skillUsage("light_zone", STYLES.get(DEFAULT_STYLE)!), /spacing|\d+ blocks/u, "the line shows no spacing");
});

test("store_items takes items with an optional count, up to 12 kinds as drop_item does, and no other field", () => {
  assert.deepEqual(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }, { item: "dirt", count: 10 }] }), { skill: "store_items", items: [{ item: "cobblestone" }, { item: "dirt", count: 10 }] });
  const kinds = (count: number) => Array.from({ length: count }, (_, index) => ({ item: `item_${index}` }));
  assert.equal(stepSchema.safeParse({ skill: "store_items", items: kinds(12) }).success, true, "12 kinds");
  assert.equal(stepSchema.safeParse({ skill: "store_items", items: kinds(13) }).success, false, "a 13th kind");
  for (const bad of [{ skill: "store_items" }, { skill: "store_items", items: [] }, { skill: "store_items", item: "dirt" }, { skill: "store_items", items: [{ item: "dirt", count: 0 }] }, { skill: "store_items", items: [{ item: "dirt" }], x: 1 }]) {
    assert.equal(stepSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.ok((SKILL_NAMES as readonly string[]).includes("store_items"));
  assert.deepEqual(SKILL_TRAITS.store_items, {});
  assert.equal(describeStep({ skill: "store_items", items: [{ item: "cobblestone" }, { item: "dirt", count: 10 }] }), "store all cobblestone, 10 dirt at home");
});

test("the get_items line says it first takes from the chests the bot knows within the chest fetch range, the constant's number (spec D3.3)", () => {
  const usage = skillUsage("get_items", STYLES.get(DEFAULT_STYLE)!);
  assert.ok(usage.includes(`keep carried items, then return here; it first takes what the chests you know of within ${CHEST_FETCH_RANGE} blocks hold; it fetches within`), usage);
  assert.equal(CHEST_FETCH_RANGE, 1024);
});

test("the store_items line says what the code does, in the spec's words", () => {
  assert.equal(skillUsage("store_items", STYLES.get(DEFAULT_STYLE)!), '{"skill":"store_items","items":[{"item":"<item id>","count":<n>}, ...]}  walk home and put items you carry into a chest there (no "count": all of that item), so they are kept, not buried; with no chest there with room, it places a chest you carry inside your home, or beside it on your plot');
});

test("use_on takes an animal and an item, refuses any other field, is a listed skill and is described (plan 2026-12-14-animal-farm-shearing f4)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "use_on", animal: "sheep", item: "shears" }), { skill: "use_on", animal: "sheep", item: "shears" });
  for (const bad of [{ skill: "use_on" }, { skill: "use_on", animal: "sheep" }, { skill: "use_on", item: "shears" }, { skill: "use_on", animal: "Sheep", item: "shears" }, { skill: "use_on", animal: "sheep", item: "shears", count: 2 }, { skill: "use_on", animal: "sheep", item: "shears", within: {} }]) {
    assert.equal(stepSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.ok((SKILL_NAMES as readonly string[]).includes("use_on"));
  assert.deepEqual(SKILL_TRAITS.use_on, {});
  assert.equal(describeStep({ skill: "use_on", animal: "sheep", item: "shears" }), "use shears on sheep");
});

test("the use_on line is the plan's exact words: a fact about the call, no advice", () => {
  const usage = skillUsage("use_on", STYLES.get(DEFAULT_STYLE)!);
  assert.equal(usage, '{"skill":"use_on","animal":"<id>","item":"<id>"}  use a carried item on grown ones of that kind near you; what you get back is yours');});

test("a breed step parses an animal and an optional food, refuses any other field, is a listed skill and describes itself (plan 2026-12-14-animal-breeding Task 10)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "breed", animal: "cow" }), { skill: "breed", animal: "cow" });
  assert.deepEqual(stepSchema.parse({ skill: "breed", animal: "cow", food: "wheat" }), { skill: "breed", animal: "cow", food: "wheat" });
  for (const bad of [{ skill: "breed" }, { skill: "breed", food: "wheat" }, { skill: "breed", animal: "Cow" }, { skill: "breed", animal: "cow", count: 2 }, { skill: "breed", animal: "cow", within: {} }]) {
    assert.equal(stepSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.ok((SKILL_NAMES as readonly string[]).includes("breed"));
  assert.deepEqual(SKILL_TRAITS.breed, {});
  assert.equal(describeStep({ skill: "breed", animal: "cow" }), "breed cow");
  assert.equal(describeStep({ skill: "breed", animal: "cow", food: "wheat" }), "breed cow with wheat");
});

test("a breed step takes in:\"pen\" (the pen's own animals), refuses any other place, and describes it (plan 2026-12-19-l6-review-b-fixes Task 10, s1 F1)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "breed", animal: "cow", in: "pen" }), { skill: "breed", animal: "cow", in: "pen" });
  assert.deepEqual(stepSchema.parse({ skill: "breed", animal: "cow", food: "wheat", in: "pen" }), { skill: "breed", animal: "cow", food: "wheat", in: "pen" });
  for (const bad of [{ skill: "breed", animal: "cow", in: "wall" }, { skill: "breed", animal: "cow", in: "" }, { skill: "breed", animal: "cow", in: null }]) {
    assert.equal(stepSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.equal(describeStep({ skill: "breed", animal: "cow", in: "pen" }), "breed cow in the pen");
  assert.equal(describeStep({ skill: "breed", animal: "cow", food: "wheat", in: "pen" }), "breed cow with wheat in the pen");
});

test("the breed line is the plan's exact words (its prompt placement is asserted in llm-mind-budget.test.ts)", () => {
  assert.equal(
    skillUsage("breed", STYLES.get(DEFAULT_STYLE)!),
    '{"skill":"breed","animal":"<id>"}  feed two grown ones of that kind their food: a baby comes; add "in":"pen" to feed the two inside your pen (two grown there), else the two near you',
  );
});

test("the farm line has no item names and no ripening clause (the room the breed line takes; plan 2026-12-14-animal-breeding Task 10)", () => {
  const usage = skillUsage("farm", STYLES.get(DEFAULT_STYLE)!);
  assert.ok(usage.includes("tilled and planted with the crop item;"), usage);
  // Plan 2026-12-20-farm-by-home-a2 Task T3: a harvest is planted from its seed, so the line asks for one or more carried, not a harvest.
  assert.ok(usage.includes("needs a hoe, one or more of the crop item (a harvest is planted from its seed: no harvest needed) and a bucket"), usage);
  for (const gone of ["wheat_seeds", "carrot", "potato", "beetroot_seeds", "ripen"]) assert.ok(!usage.includes(gone), `${gone} is still in: ${usage}`);
  // Plan 2026-12-20-farm-by-home Task t2: the farm line says a farm goes by your home, within the home area's reach.
  assert.ok(usage.includes("on a plot touching your land:"), usage);
  // Plan 2026-12-22-one-farm-per-order Task 1 step 5: no size of the plot, and no line offers "none" (the schema reads it as not given).
  assert.doesNotMatch(usage, /13 x 13|none/u);
});

test("\"none\" in beside or side of farm and pen reads as not given; any other side is still refused (plan 2026-12-22-one-farm-per-order Task 1 step 1)", () => {
  const farm = stepSchema.parse({ skill: "farm", crop: "wheat_seeds", beside: "farm 1", side: "none" });
  assert.ok(farm.skill === "farm");
  assert.equal(farm.beside, "farm 1");
  assert.equal(farm.side, undefined);
  const bare = stepSchema.parse({ skill: "farm", crop: "wheat_seeds", beside: "none" });
  assert.ok(bare.skill === "farm");
  assert.equal(bare.beside, undefined);
  const pen = stepSchema.parse({ skill: "pen", do: "build", size: 5, beside: "none", side: "north" });
  assert.ok(pen.skill === "pen");
  assert.equal(pen.beside, undefined);
  assert.equal(pen.side, "north");
  assert.equal(stepSchema.safeParse({ skill: "farm", side: "up" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 5, side: "up" }).success, false);
});

test("the pen line is the plan's exact words and shows in the work prompt only when the work call offers it (lines.pen) (plan 2026-12-14-animal-farm-pen a8)", () => {
  const usage = skillUsage("pen", STYLES.get(DEFAULT_STYLE)!);
  // Plan 2026-12-19-animal-farm-pen-a4 f2: one form per `do` (the line was 255 characters, plan 2026-12-14-animal-farm-herd e5 with `bring`).
  assert.equal(usage, '{"skill":"pen","do":"build","size":<5-9>,"beside":"<plot>","side":"<direction>"}  build (or mend and shut) your pen touching your land, at a place of the room line ("beside" its plot, "side" its direction; none: its first), from fences and 2 gates you carry ("animal":"<id>": the pen for that kind only); {"skill":"pen","do":"bring","animal":"<id>"}  bring leads in that kind near you, its food held; {"skill":"pen","do":"cull","animal":"<id>","keep":<n>}  cull kills its grown ones beyond keep');
  // Plan 2026-12-22-one-farm-per-order-a2 task a2-8: how a pen of one kind is asked stands on the line, not in the built
  // pen's answer. "the pen", not "a new pen": with that kind's pen standing the same step mends it.
  assert.equal(`- ${usage}`.length, 496);
  for (const [step, told] of [
    [{ skill: "pen", do: "bring", animal: "cow" }, "pen bring cow"],
    [{ skill: "pen", do: "cull", animal: "cow", keep: 2 }, "pen cull cow keep 2"],
    [{ skill: "pen", do: "cull", animal: "cow" }, "pen cull cow"],
    [{ skill: "pen", do: "build", size: 5 }, "pen build size 5"],
    [{ skill: "pen", do: "release" }, "release your pen"],
  ] as const) assert.equal(describeStep(step), told);
  const persona = testPersona();
  assert.ok(workSystemPrompt(persona, false, false, true, false, { pen: true }).includes(`- ${usage}`), "pen offered: the line");
  assert.ok(!workSystemPrompt(persona, false, false, true, false, { pen: false }).includes(usage), "pen not offered: no line");
});

test("the pen line names the gates a new pen takes (plan 2026-12-19-l6-review-b-fixes Task 13, s2 S2)", () => {
  const gates = planPen({ x: 0, y: 0, z: 0 }, "north", PEN_SIZES.min).gates.length;
  const usage = skillUsage("pen", STYLES.get(DEFAULT_STYLE)!);
  assert.ok(usage.includes(`from fences and ${gates} gates you carry (`), usage);
});

test("a refused pen step names the fields to drop or the field it needs (plan 2026-12-19-animal-farm-pen-a4 f1)", () => {
  const cases: readonly (readonly [Record<string, unknown>, string])[] = [
    [{ skill: "pen", do: "build", animal: "cow", size: 5, keep: 1 }, "pen build takes size (5-9), beside, side, animal only: remove keep"],
    [{ skill: "pen", do: "bring", animal: "cow", size: 3 }, "pen bring takes animal only: remove size"],
    [{ skill: "pen", do: "cull", animal: "cow", size: 3 }, "pen cull takes animal, keep only: remove size"],
    [{ skill: "pen", do: "release", animal: "cow", size: 5 }, "pen release takes animal only: remove size"],
    [{ skill: "pen", do: "build" }, "pen build needs size (5-9)"],
  ];
  for (const [raw, line] of cases) {
    const parsed = stepSchema.safeParse(raw);
    assert.equal(parsed.success, false, JSON.stringify(raw));
    const text = describeStepError(raw, parsed.error!);
    assert.ok(text.split("\n").some((row) => row.replace(/^✖ /u, "") === line), `${JSON.stringify(raw)} -> ${text}`);
  }
  const buildRefusal = describeStepError({ skill: "pen", do: "build", animal: "cow", size: 5, keep: 1 }, stepSchema.safeParse({ skill: "pen", do: "build", animal: "cow", size: 5, keep: 1 }).error!);
  for (const other of ["cull", "bring", "release"]) assert.ok(!buildRefusal.includes(other), `${other} in: ${buildRefusal}`);
  // The accepted forms keep their old shape (the refine's rules, now in PEN_FORMS).
  for (const ok of [{ skill: "pen", do: "build", size: 5 }, { skill: "pen", do: "bring", animal: "cow" }, { skill: "pen", do: "cull", animal: "cow" }, { skill: "pen", do: "cull", animal: "cow", keep: 2 }, { skill: "pen", do: "release" }]) {
    assert.equal(stepSchema.safeParse(ok).success, true, JSON.stringify(ok));
  }
});

test("build and release take a kind; their words name it (plan 2026-12-21-several-pens Task 4a, rows j and l)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "build", size: 5, animal: "cow" }), { skill: "pen", do: "build", size: 5, animal: "cow" });
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "release", animal: "cow" }), { skill: "pen", do: "release", animal: "cow" });
  assert.equal(describeStep({ skill: "pen", do: "build", size: 5, animal: "cow" }), "pen build size 5 animal cow");
  assert.equal(describeStep({ skill: "pen", do: "release", animal: "cow" }), "release your cow pen");
  assert.equal(describeStep({ skill: "pen", do: "release" }), "release your pen");
  // Plan a6 p2: the offer starts at the smallest size a bring can use (5): sizes 3 and 4 hold no animal and are refused, as is 10.
  for (const size of [3, 4, 10]) assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size }).success, false, `size ${size}`);
});

test("a refused field whose value is a skill name says that skill: its line when offered, else that it is not offered now (plan 2026-12-19-animal-farm-pen-a4 f3)", () => {
  const penLine = skillUsage("pen", STYLES.get(DEFAULT_STYLE)!);
  const offered = new Map<string, string>([["pen", penLine]]);
  const pen = { skill: "build", structure: "pen", size: "3" };
  const penError = stepSchema.safeParse(pen).error!;
  assert.match(describeStepError(pen, penError, offered), new RegExp(`pen is a skill: ${penLine.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u"));
  assert.match(describeStepError(pen, penError), /pen is a skill that is not offered now: pick one of the listed skills$/u);
  // A value that is no skill name keeps the old text exactly.
  const castle = { skill: "build", structure: "castle" };
  const castleError = stepSchema.safeParse(castle).error!;
  assert.equal(describeStepError(castle, castleError, offered), z.prettifyError(castleError));
  assert.equal(describeStepError(castle, castleError), z.prettifyError(castleError));
});
