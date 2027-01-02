// Tests raw caring needs before persona weighting.
import test from "node:test";
import assert from "node:assert/strict";
import { CARING_SHOW_AT, FIRST_TOOL_FAMILIES, WEAPON_FAMILIES, findCaringNeeds, rangedNeedFires, type CaringFacts, type ChestFacts, type HomeLightFacts } from "./caring-finders.ts";
import { caringHints, caringNeeds, chooseShown } from "./caring.ts";
import type { HomeRecord } from "./mind.ts";
import type { HaulNote } from "./village/notes.ts";
import { homeAt, plotRow } from "./village/village-fixtures.test.ts";
import { snapshotWith } from "./prompt-fixtures.ts";
import { vanillaItemFamilies } from "./testing.ts";
import type { MobSource } from "./gathering/mob-source.ts";
import type { SightingPlace } from "#src/world/sighting-words.js";
import type { BotSnapshot, KnownContainer, Position, ProtectedArea } from "./runtime-client.ts";
import { caringFor } from "./agent/house-opportunities.ts";
import { prepareGoalInput } from "./agent/goal-input.ts";
import type { SkillName } from "./actions.ts";
import { moveInLine, noHouseLine, offerLine } from "./agent/normal-house-offer.ts";
import { AgentMemory } from "./agent/agent-memory.ts";
import { GameFacts } from "./agent/game-facts.ts";
import { Body, INSTANT_TYPING } from "./body.ts";
import { FakeRuntime, testPersona } from "./testing.ts";
import type { HomeSite } from "./building/site-survey.ts";
import { stepSchema } from "./actions.ts";
import { runStep } from "./skills.ts";

test("the weapon and first-tool families are named once, in the order the finders read them", () => {
  assert.deepEqual(WEAPON_FAMILIES, ["sword", "axe"]);
  assert.deepEqual(FIRST_TOOL_FAMILIES, ["pickaxe", "axe"]);
});

const facts = (snapshot = snapshotWith([])): CaringFacts => ({ snapshot, ownHome: false, unfinished: false, ranged: null });
const need = (f: CaringFacts, kind: string) => findCaringNeeds(f).filter((entry) => entry.kind === kind);

test("a bed left in the small home after the move: a home need at 0.45 that always names a next step (spec D4)", () => {
  const moved = (item: string | null, carried = false) => ({ ...facts(), ownHome: true, oldBed: { at: { x: 0, y: 64, z: 2 }, kind: "medieval-medium", item, carried } });
  const fact = "your bed is still in your small home at 0 64 2, so you still respawn there";
  const sleep = `{"skill":"sleep","home":true}`;
  assert.deepEqual(need(moved("white_bed"), "home_bed"), [{ kind: "home_bed", urgency: 0.45, basic: false, text: `${fact}: craft_item makes one white_bed from what you carry, get_items fetches what is short ({"skill":"get_items","items":[{"item":"white_bed","count":1}]}), then ${sleep}` }]);
  // With one carried there is nothing to fetch, known item or not.
  for (const item of ["white_bed", null]) assert.deepEqual(need(moved(item, true), "home_bed").map((entry) => entry.text), [`${fact}: you carry a bed, ${sleep}`], String(item));
  assert.deepEqual(need(moved(null), "home_bed").map((entry) => entry.text), [`${fact}: get a bed of any colour with craft_item from what you carry, or get_items for what is short, then ${sleep}`]);
  assert.deepEqual(need(facts(), "home_bed"), []);
});

test("the normal house offer and moving in are home needs at 0.45: under weapon and armour, over the show line (spec 2026-12-24-small-homes D4)", () => {
  const step = `{"skill":"build","template":"medieval-small","own":true,"x":4,"y":64,"z":-9}`;
  const offer = { id: "medieval-small", materials: ["cobblestone"], step };
  const grow = { ...facts(), ownHome: true, normalHouse: { qualifying: [offer], best: null, beside: true } };
  assert.deepEqual(need(grow, "home_grow"), [{ kind: "home_grow", urgency: 0.45, basic: false, text: offerLine([offer]) }]);
  const none = { ...facts(), ownHome: true, normalHouse: { qualifying: [], best: { id: "medieval-small", family: "medieval", missing: ["sand"], short: 1 }, beside: true } };
  assert.deepEqual(need(none, "home_grow").map((entry) => entry.text), [noHouseLine({ id: "medieval-small", family: "medieval", missing: ["sand"], short: 1 })]);
  const move = { ...facts(), ownHome: true, moveIn: { kind: "medieval-small", at: { x: 4, y: 64, z: -9 } } };
  assert.deepEqual(need(move, "home_move"), [{ kind: "home_move", urgency: 0.45, basic: false, text: moveInLine("medieval-small", { x: 4, y: 64, z: -9 }) }]);
  // Under a day weapon (3.1 minutes to the change: 0.77) and armour carried but not worn (0.8), the offer sits between the show line and both.
  const day = { ...facts(), snapshot: { ...facts().snapshot, clock: { phase: "day" as const, minutesUntilChange: 3.1 } } };
  const weapon = need(day, "weapon")[0]!.urgency;
  const slots = ["head", "torso", "legs", "feet"];
  const full = { worn: slots.map((slot) => ({ slot, item: null })), carried: slots.map((slot) => ({ item: slot, count: 1, slot })) };
  const armour = need({ ...day, snapshot: { ...day.snapshot, armour: full } }, "armour_unworn")[0]!.urgency;
  const growUrgency = need(grow, "home_grow")[0]!.urgency;
  assert.ok(CARING_SHOW_AT < growUrgency && growUrgency < weapon && growUrgency < armour, `grow ${growUrgency}, weapon ${weapon}, armour ${armour}`);
});

test("tool upgrades need a home unless ready from what is carried, and say their reach", () => {
  // Registry-backed gain: src/actions/view-status/tool-upgrade.test.ts.
  const upgrade = { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot", "stick"], harvestGain: 12 };
  const base = facts({ ...snapshotWith([{ name: "stone_pickaxe", count: 1, families: ["pickaxe"] }]), toolUpgrade: { ...upgrade, tier: "unknown" } });
  assert.deepEqual(need(base, "tool_upgrade"), []);
  assert.deepEqual(need({ ...facts(), ownHome: true }, "tool_upgrade"), []);
  // A same tier with no harvest gain drops the harvest clause (the unknown wording).
  for (const [tier, harvestGain, text] of [
    ["lags", 12, "your stone_pickaxe lags your other tools: a iron_pickaxe (from iron_ingot, stick) would be better"],
    ["same", 12, "your tools share a tier: a iron_pickaxe (from iron_ingot, stick) harvests 12 more kinds of blocks than your stone_pickaxe"],
    ["same", 0, "a iron_pickaxe (from iron_ingot, stick) would improve your stone_pickaxe"],
    ["unknown", 12, "a iron_pickaxe (from iron_ingot, stick) would improve your stone_pickaxe"],
  ] as const) {
    const inventory = [...base.snapshot.inventory, ...(tier === "unknown" ? [] : [{ name: tier === "same" ? "stone_axe" : "iron_axe", count: 1, families: ["axe"] }])];
    assert.deepEqual(need({ ...base, ownHome: true, snapshot: { ...base.snapshot, inventory, toolUpgrade: { ...upgrade, tier, harvestGain } } }, "tool_upgrade"), [{ kind: "tool_upgrade", urgency: 0.55, basic: false, item: "iron_pickaxe", text }]);
  }
  for (const material of ["cobblestone", "cobbled_deepslate"]) {
    const toolUpgrade = { class: "pickaxe", item: "wooden_pickaxe", next: "stone_pickaxe", ingredients: [material, "stick"], harvestGain: 75, tier: "unknown" as const };
    const base = facts({ ...snapshotWith([{ name: "wooden_pickaxe", count: 1, families: ["pickaxe"] }]), toolUpgrade });
    assert.deepEqual(need(base, "tool_upgrade"), []);
    const result = need({ ...base, ownHome: true }, "tool_upgrade")[0];
    assert.equal(result?.item, "stone_pickaxe");
    assert.ok(result?.text.includes(material));
  }
});

test("a tool upgrade is said ready from what is carried, or its missing items named, with or without a home", () => {
  const upgrade = { class: "pickaxe", item: "wooden_pickaxe", next: "stone_pickaxe", ingredients: ["cobblestone", "stick"], harvestGain: 75, tier: "unknown" as const };
  const carrying = (extra: object) => facts({ ...snapshotWith([{ name: "wooden_pickaxe", count: 1, families: ["pickaxe"] }]), toolUpgrade: { ...upgrade, ...extra } });
  // No home: only a ready upgrade that needs no crafting table is worth a hint.
  assert.deepEqual(need(carrying({ ready: false, table: false, missing: [] }), "tool_upgrade"), []);
  assert.deepEqual(need(carrying({ ready: true, table: true, missing: [] }), "tool_upgrade"), []);
  assert.deepEqual(need(carrying({ ready: true, table: false, missing: [] }), "tool_upgrade"), [{ kind: "tool_upgrade", urgency: 0.4, basic: false, item: "stone_pickaxe", text: "a stone_pickaxe (from cobblestone, stick) would improve your wooden_pickaxe; ready from what you carry: craft_item stone_pickaxe makes it" }]);
  // With a home, on the unknown row: missing items are named, a ready upgrade that needs a table says so.
  const stone = { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot", "stick"], harvestGain: 12, tier: "unknown" as const };
  const homed = (extra: object) => ({ ...facts({ ...snapshotWith([{ name: "stone_pickaxe", count: 1, families: ["pickaxe"] }]), toolUpgrade: { ...stone, ...extra } }), ownHome: true });
  assert.deepEqual(need(homed({ ready: false, table: false, missing: [{ item: "iron_ingot", count: 3 }] }), "tool_upgrade"), [{ kind: "tool_upgrade", urgency: 0.55, basic: false, item: "iron_pickaxe", text: "a iron_pickaxe (from iron_ingot, stick) would improve your stone_pickaxe; missing: 3 iron_ingot" }]);
  assert.equal(need(homed({ ready: false, table: true, missing: [] }), "tool_upgrade")[0]?.text, "a iron_pickaxe (from iron_ingot, stick) would improve your stone_pickaxe");
  assert.deepEqual(need(homed({ ready: true, table: true, missing: [] }), "tool_upgrade"), [{ kind: "tool_upgrade", urgency: 0.55, basic: false, item: "iron_pickaxe", text: "a iron_pickaxe (from iron_ingot, stick) would improve your stone_pickaxe; ready from what you carry: craft_item iron_pickaxe makes it (needs a crafting table: with none near and no spare wood, get_items crafting_table first)" }]);
});

test("bare hands favour the home and bed pair and defer tools until an own home", () => {
  const kinds = findCaringNeeds(facts()).map(({ kind }) => kind);
  assert.deepEqual(findCaringNeeds(facts()).map(({ kind, urgency }) => [kind, urgency]), [["weapon", 0.77], ["food", 0.35], ["home", 0.75], ["bed", 0.75]]);
  // Both fire at 0.75: the home line comes first (finder order, the home-text trial of plan 2026-12-13-l6fix-home-texts).
  assert.ok(kinds.indexOf("home") < kinds.indexOf("bed"), `order: ${kinds.join(", ")}`);
  assert.deepEqual(need({ ...facts(), ownHome: true }, "tools")[0], { kind: "tools", urgency: 0.5, basic: true, text: "no pickaxe, no axe: stone and logs break slowly by hand; craft_item makes a missing tool from what you carry, get_items fetches what is short" });
  assert.equal(need({ ...facts(snapshotWith([{ name: "kit", count: 1, families: ["pickaxe", "axe"] }])), ownHome: true }, "tools").length, 0);
});

// The weapon hint names two steps: the one it names makes a sword from what is carried, spending it, collecting nothing.
test("a bag ready for a sword: the weapon hint names craft_item, and that step makes the sword from the carried planks and stick, collecting nothing", async () => {
  const bag = snapshotWith([{ name: "oak_planks", count: 2 }, { name: "stick", count: 1 }, { name: "crafting_table", count: 1 }]);
  const hint = need(facts(bag), "weapon")[0]?.text ?? "";
  assert.equal(hint, WEAPON_TEXT);
  const skill = /; (craft_item|get_items) /u.exec(hint)?.[1];
  assert.equal(skill, "craft_item", hint);
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { wooden_sword: { makes: 1, needs: [{ item: "oak_planks", count: 2 }, { item: "stick", count: 1 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.";
  runtime.snapshot = { ...runtime.snapshot, inventory: bag.inventory };
  const result = await runGearStep(runtime, JSON.stringify({ skill, item: "wooden_sword", count: 1 }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "wooden_sword")?.count, 1);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "oak_planks")?.count ?? 0, 0);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "stick")?.count ?? 0, 0);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 0);
});

// Guard, not a red proof: a bag short of every material, holding only a table. The step is read from the hint's "for what is short" part.
test("an empty bag but a table: the step the weapon hint names for what is short makes the wooden sword, collecting the logs it lacks", async () => {
  const hint = need(facts(snapshotWith([{ name: "crafting_table", count: 1 }])), "weapon")[0]?.text ?? "";
  const shortStep = /, (craft_item|get_items) fetches what is short/u.exec(hint)?.[1];
  assert.equal(shortStep, "get_items", hint);
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = {
    oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] },
    stick: { makes: 4, needs: [{ item: "oak_planks", count: 2 }] },
    wooden_sword: { makes: 1, needs: [{ item: "oak_planks", count: 2 }, { item: "stick", count: 1 }] },
  };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }] };
  const result = await runGearStep(runtime, JSON.stringify({ skill: shortStep, items: [{ item: "wooden_sword", count: 1 }] }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "wooden_sword")?.count, 1);
  assert.ok(runtime.submitted.filter((call) => call.tool === "collect_block").length > 0, "logs collected");
});

// The tools hint names two steps: the one it names makes the tool from what is carried, spending it, collecting nothing.
test("the step the tools hint names makes the pickaxe from the carried planks and sticks, collecting nothing", async () => {
  const hint = need({ ...facts(), ownHome: true }, "tools")[0]?.text ?? "";
  const skill = /; (craft_item|get_items) /u.exec(hint)?.[1];
  assert.equal(skill, "craft_item", hint);
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { wooden_pickaxe: { makes: 1, needs: [{ item: "oak_planks", count: 3 }, { item: "stick", count: 2 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.";
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 3 }, { name: "stick", count: 2 }, { name: "crafting_table", count: 1 }] };
  const result = await runGearStep(runtime, JSON.stringify({ skill, item: "wooden_pickaxe", count: 1 }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "wooden_pickaxe")?.count, 1);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "oak_planks")?.count ?? 0, 0);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 0);
});

// The tool upgrade's ready clause names craft_item: that step makes the iron pickaxe from the carried ingots and sticks, spending them, collecting nothing.
test("a ready tool upgrade: the hint names craft_item, and that step makes the iron pickaxe from the carried ingots and sticks, collecting nothing", async () => {
  const bag = snapshotWith([{ name: "stone_pickaxe", count: 1, families: ["pickaxe"] }, { name: "iron_ingot", count: 3 }, { name: "stick", count: 2 }, { name: "crafting_table", count: 1 }]);
  const toolUpgrade = { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot", "stick"], harvestGain: 12, tier: "unknown" as const, ready: true, table: true, missing: [] };
  const hint = need({ ...facts({ ...bag, toolUpgrade }), ownHome: true }, "tool_upgrade")[0]?.text ?? "";
  const skill = /ready from what you carry: (craft_item|get_items) /u.exec(hint)?.[1];
  assert.equal(skill, "craft_item", hint);
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { iron_pickaxe: { makes: 1, needs: [{ item: "iron_ingot", count: 3 }, { item: "stick", count: 2 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No iron_ore within 64 blocks.";
  runtime.snapshot = { ...runtime.snapshot, inventory: bag.inventory };
  const result = await runGearStep(runtime, JSON.stringify({ skill, item: "iron_pickaxe", count: 1 }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "iron_pickaxe")?.count, 1);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "iron_ingot")?.count ?? 0, 0);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "stick")?.count ?? 0, 0);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 0);
});

test("a ready tool upgrade with no table carried: the hint names get_items crafting_table first, not craft_item alone", () => {
  const bag = snapshotWith([{ name: "stone_pickaxe", count: 1, families: ["pickaxe"] }, { name: "iron_ingot", count: 3 }, { name: "stick", count: 2 }]);
  const toolUpgrade = { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot", "stick"], harvestGain: 12, tier: "unknown" as const, ready: true, table: true, missing: [] };
  const hint = need({ ...facts({ ...bag, toolUpgrade }), ownHome: true }, "tool_upgrade")[0]?.text ?? "";
  assert.match(hint, /get_items crafting_table first/u, hint);
});

// The bow the bag can make: its craft_item step makes it from the carried string and stick, spending them, collecting nothing.
test("a bag ready for a bow: the ranged hint names craft_item for the bow, and that step makes it from the carried string and stick, collecting nothing", async () => {
  const combat = { melee: null, bow: null, arrows: 0, shield: null };
  const ranged = { bow: { item: "bow", ingredients: ["string", "stick"], droppedBy: [] }, arrow: null, arrows: 0 };
  const bag = snapshotWith([{ name: "string", count: 3 }, { name: "stick", count: 3 }]);
  const hint = need({ ...facts({ ...bag, combat }), prefersRanged: true, ranged }, "ranged")[0]?.text ?? "";
  assert.ok(hint.includes("craft_item makes bow from what you carry, get_items fetches what is short"), hint);
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { bow: { makes: 1, needs: [{ item: "string", count: 3 }, { item: "stick", count: 3 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No tripwire_hook within 64 blocks.";
  runtime.snapshot = { ...runtime.snapshot, inventory: bag.inventory };
  const result = await runGearStep(runtime, JSON.stringify({ skill: "craft_item", item: "bow", count: 1 }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "bow")?.count, 1);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "string")?.count ?? 0, 0);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 0);
});

// The short half of the ranged text: a bag without the feather gets no craft_item step; its get_items step fetches the feather and crafts nothing from the flint and stick.
test("a short bag for arrows: the get_items half fetches the missing feather, and the carried flint and stick stay in the bag", async () => {
  const combat = { melee: null, bow: "bow-item", arrows: 0, shield: null };
  const ranged = { bow: null, arrow: { item: "arrow", ingredients: ["flint", "stick", "feather"], droppedBy: [] }, arrows: 0 };
  const bag = snapshotWith([{ name: "flint", count: 1 }, { name: "stick", count: 1 }]);
  const hint = need({ ...facts({ ...bag, combat }), prefersRanged: true, ranged }, "ranged")[0]?.text ?? "";
  assert.ok(hint.includes("get_items fetches what is short (from flint, stick, feather)"), hint);
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { arrow: { makes: 4, needs: [{ item: "flint", count: 1 }, { item: "stick", count: 1 }, { item: "feather", count: 1 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No gravel within 64 blocks.";
  runtime.snapshot = { ...runtime.snapshot, inventory: bag.inventory };
  const result = await runGearStep(runtime, JSON.stringify({ skill: "get_items", items: [{ item: "arrow", count: 4 }] }));
  assert.notEqual(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "arrow")?.count ?? 0, 0);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "flint")?.count, 1);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "stick")?.count, 1);
});

// The ranged hint names craft_item for arrows the bag can make: that step makes them from the carried flint, stick and feather, spending them, collecting nothing.
test("a bag ready for arrows: the ranged hint names craft_item for them, and that step makes arrows from the carried flint, stick and feather, collecting nothing", async () => {
  const combat = { melee: null, bow: "bow-item", arrows: 0, shield: null };
  const ranged = { bow: null, arrow: { item: "arrow", ingredients: ["flint", "stick", "feather"], droppedBy: [] }, arrows: 0 };
  const bag = snapshotWith([{ name: "flint", count: 1 }, { name: "stick", count: 1 }, { name: "feather", count: 1 }]);
  const hint = need({ ...facts({ ...bag, combat }), prefersRanged: true, ranged }, "ranged")[0]?.text ?? "";
  assert.ok(hint.includes("craft_item makes arrow from what you carry"), hint);
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { arrow: { makes: 4, needs: [{ item: "flint", count: 1 }, { item: "stick", count: 1 }, { item: "feather", count: 1 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No gravel within 64 blocks.";
  runtime.snapshot = { ...runtime.snapshot, inventory: bag.inventory };
  const result = await runGearStep(runtime, JSON.stringify({ skill: "craft_item", item: "arrow", count: 4 }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "arrow")?.count, 4);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "flint")?.count ?? 0, 0);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "stick")?.count ?? 0, 0);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "feather")?.count ?? 0, 0);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 0);
});

test("weapon follows combat, danger and old family data", () => {
  const base = facts();
  assert.equal(need({ ...base, prefersRanged: true }, "weapon").length, 0);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, clock: { phase: "day", minutesUntilChange: 3 } } }, "weapon")[0]?.urgency, 1);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, clock: { phase: "day", minutesUntilChange: 3.1 } } }, "weapon")[0]?.urgency, 0.77);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, inventory: [{ name: "tool", count: 1, families: ["axe"] }] } }, "weapon").length, 0);
  assert.match(need({ ...base, snapshot: { ...base.snapshot, combat: { melee: null, bow: "bow", arrows: 0, shield: null } } }, "weapon")[0]?.text ?? "", /your bow has no arrows/);
  const armed = { melee: "weapon", bow: null, arrows: 0, shield: null };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, combat: armed } }, "weapon").length, 0);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, clock: { phase: "night", minutesUntilChange: 8 } } }, "weapon")[0]?.urgency, 1);
  const mobs = [{ name: "mob", count: 1, distance: 4, hostile: true }];
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, mobs } }, "weapon")[0]?.urgency, 1);
  const partial = { ...base.snapshot, combat: armed, inventory: [{ name: "tool", count: 1, families: ["pickaxe"] }] };
  assert.equal(need({ ...base, ownHome: true, snapshot: partial }, "tools")[0]?.text, "no axe: stone and logs break slowly by hand; craft_item makes a missing tool from what you carry, get_items fetches what is short");
  assert.equal(need(facts(snapshotWith([{ name: "old", count: 1 }])), "weapon").length, 1);
});

test("ranged needs distinguish missing bow, low arrows and sufficient arrows", () => {
  const base = facts();
  const combat = { melee: null, bow: null, arrows: 0, shield: null };
  const ranged = { bow: { item: "bow-item", ingredients: ["wood", "string"] }, arrow: { item: "arrow-item", ingredients: ["flint", "stick"], droppedBy: ["skeleton"] }, arrows: 0 };
  const archer = { ...base, prefersRanged: true, ranged, snapshot: { ...base.snapshot, combat } };
  assert.deepEqual(need(archer, "ranged")[0], { kind: "ranged", urgency: 0.77, basic: true, text: "no bow: your stance prefers ranged; craft_item makes bow-item from what you carry, get_items fetches what is short (from wood, string); arrows (you carry 0) from flint, stick, or dropped by skeleton" });
  // With a melee weapon the missing bow waits behind the home, as before: she is not bare-handed.
  const blade = { ...archer, snapshot: { ...archer.snapshot, combat: { ...combat, melee: "stone_sword" } } };
  assert.equal(need(blade, "ranged")[0]?.urgency, 0.7);
  const low = { ...archer, snapshot: { ...archer.snapshot, combat: { ...combat, bow: "bow-item", arrows: 15 } } };
  assert.deepEqual(need(low, "ranged")[0], { kind: "ranged", urgency: 0.5, basic: false, text: "your bow-item has 15 arrows; craft_item makes arrow-item from what you carry, get_items fetches what is short (from flint, stick), or dropped by skeleton" });
  assert.equal(need({ ...low, snapshot: { ...low.snapshot, combat: { ...low.snapshot.combat, arrows: 16 } } }, "ranged").length, 0);
  assert.equal(need({ ...archer, ranged: null }, "ranged")[0]?.text, "no bow: your stance prefers ranged; arrows (you carry 0)");
  assert.equal(need({ ...archer, snapshot: { ...archer.snapshot, clock: { phase: "night", minutesUntilChange: 5 } } }, "ranged")[0]?.urgency, 0.9);
  assert.equal(need({ ...archer, prefersRanged: false }, "ranged").length, 0);
  const carriedBow = { ...combat, bow: "bow-item", arrows: 3 };
  assert.equal(need({ ...archer, ranged: null, snapshot: { ...archer.snapshot, combat: carriedBow } }, "ranged")[0]?.text, "your bow-item has 3 arrows; get more arrows");
  assert.equal(need({ ...archer, snapshot: { ...archer.snapshot, combat: undefined } }, "ranged").length, 0);
  assert.equal(rangedNeedFires({ ...archer.snapshot, combat: { ...combat, bow: "bow-item", arrows: 16 } }, true), false);
});

test("food urgency respects hunger and carried points boundaries", () => {
  const base = facts();
  const snapshot = { ...snapshotWith([]), foods: [{ name: "meal", count: 3, points: 8, saturation: 1 }] };
  const reserve = need({ ...facts(snapshot), foodReserve: 32 }, "food");
  assert.equal(reserve.length, 1);
  assert.match(reserve[0]!.text, /you carry food for 24 of the 32 hunger you keep/u);
  assert.equal(need(facts(snapshot), "food").length, 0);
  assert.equal(need({ ...facts({ ...snapshot, foods: [{ name: "meal", count: 4, points: 8, saturation: 1 }] }), foodReserve: 32 }, "food").length, 0);
  for (const [food, urgency] of [[6, 1], [7, 0.7], [14, 0.7], [15, 0.35]] as const) {
    assert.equal(need({ ...base, snapshot: { ...base.snapshot, food } }, "food")[0]?.urgency, urgency);
  }
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, foods: [{ name: "meal", count: 4, points: 5, saturation: 1 }] } }, "food").length, 0);
  const hungry = { ...base.snapshot, food: 5, foods: [{ name: "meal", count: 1, points: 19, saturation: 1 }], mobs: [{ name: "animal", count: 2, distance: 4, hostile: false }] };
  assert.equal(need({ ...base, snapshot: hungry }, "food")[0]?.text, "you carry food for 19 of the 20 hunger you keep (1 meal); your hunger is 5/20: you are starving, food comes before anything else; a new crop takes many minutes to grow, an animal near is quicker; animals in sight: 2 animal 4 blocks away");
  assert.equal(need({ ...base, snapshot: { ...hungry, foods: [{ name: "meal", count: 4, points: 5, saturation: 1 }] } }, "food").length, 0);
});

test("the food need names the animals in sight, and no villager", () => {
  const cow = { name: "cow", kind: "animal" as const, hostile: false, count: 1, distance: 4 };
  const villager = { name: "villager", kind: "passive" as const, hostile: false, count: 1, distance: 3 };
  const hungryWith = (mobs: BotSnapshot["mobs"]) => ({ ...facts(), snapshot: { ...snapshotWith([]), food: 12, foods: [], mobs } });
  assert.equal(need(hungryWith([cow]), "food")[0]?.text, "you carry no food; your hunger is 12/20; animals in sight: 1 cow 4 blocks away");
  assert.equal(need(hungryWith([villager]), "food")[0]?.text, "you carry no food; your hunger is 12/20");
  // The goal hint keeps its plain text: a young count and a breedable food stay out of it (spec D3, `animalsNearby`).
  const breedingChicken = { name: "chicken", kind: "animal" as const, hostile: false, count: 3, distance: 14.2, young: 1, breedable: { food: "wheat_seeds", carried: 2, adults: 2 } };
  assert.equal(need(hungryWith([breedingChicken]), "food")[0]?.text, "you carry no food; your hunger is 12/20; animals in sight: 3 chicken 14 blocks away");
});

test("the food need says how many animals in sight are in water (pf1)", () => {
  const sheep = { name: "sheep", kind: "animal" as const, hostile: false, count: 12, distance: 2, inWater: 12 };
  const text = need({ ...facts(), snapshot: { ...snapshotWith([]), food: 12, foods: [], mobs: [sheep] } }, "food")[0]?.text;
  assert.equal(text, "you carry no food; your hunger is 12/20; animals in sight: 12 sheep 2 blocks away (12 in water)");
});

test("the food need says what raw food cooks into and when the hunger reflex eats it", () => {
  const beef = { name: "beef", count: 3, points: 3, saturation: 1.8, cooksInto: { name: "cooked_beef", points: 8 } };
  const emergency = { allow: "emergency_only", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 } as const;
  const foodText = (extra: Partial<BotSnapshot>) => need(facts({ ...snapshotWith([]), food: 12, foods: [beef], ...extra }), "food")[0]?.text ?? "";
  assert.ok(foodText({ rawFood: emergency }).includes("raw food: 3 beef (cooked_beef 8 each); get_items cooks what you carry"));
  // The runtime reports registry food points and saturation (view-status-food.ts; 1.21.4).
  const chicken = { name: "chicken", count: 2, points: 2, saturation: 1.2, cooksInto: { name: "cooked_chicken", points: 6 } };
  assert.ok(foodText({ foods: [beef, chicken] }).includes("raw food: 3 beef (cooked_beef 8 each), 2 chicken (cooked_chicken 6 each); get_items cooks what you carry"));
  const kinds = Array.from({ length: 6 }, (_, index) => ({ name: `raw_${index}`, count: 1, points: 3, saturation: 1, cooksInto: { name: `cooked_${index}`, points: 8 } }));
  assert.ok(foodText({ foods: kinds }).includes("raw_1 (cooked_1 8 each), and 4 more; get_items cooks what you carry"));
  assert.ok(foodText({ rawFood: emergency }).includes("the hunger reflex eats raw food at hunger 6 or less, or below 10 health while hunger is under 18"));
  assert.ok(foodText({ rawFood: { ...emergency, allow: "never" } }).includes("the hunger reflex never eats raw food"));
  assert.ok(foodText({ rawFood: { ...emergency, allow: "always" } }).includes("eats raw food like any other"));
  assert.ok(foodText({}).includes("cooked_beef 8 each"));
  assert.ok(!foodText({}).includes("hunger reflex"));
  const bread = { ...snapshotWith([]), food: 12, foods: [{ name: "bread", count: 2, points: 5, saturation: 6, cooksInto: null }] };
  assert.equal(need(facts(bread), "food")[0]?.text, "you carry food for 10 of the 20 hunger you keep (2 bread); your hunger is 12/20");
});

test("armour only counts carried pieces for empty known slots", () => {
  const base = facts();
  const armour = { worn: [{ slot: "head", item: null }, { slot: "feet", item: "boots" }], carried: [{ item: "hat", count: 1, slot: "head" }, { item: "shoes", count: 1, slot: "feet" }, { item: "unknown", count: 1 }] };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, armour } }, "armour_unworn")[0]?.text, "you carry hat and wear nothing on head: equip wears them");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, armour: { ...armour, carried: armour.carried.slice(1) } } }, "armour_unworn").length, 0);
  const slots = ["head", "torso", "legs", "feet"];
  const full = { worn: slots.map((slot) => ({ slot, item: null })), carried: slots.map((slot) => ({ item: slot, count: 1, slot })) };
  assert.deepEqual(need({ ...base, snapshot: { ...base.snapshot, armour: full } }, "armour_unworn")[0], { kind: "armour_unworn", urgency: 0.8, basic: false, text: "you carry head, torso, legs, feet and wear nothing on head, torso, legs, feet: equip wears them" });
  const extra = { ...full, carried: [...full.carried, { item: "extra", count: 1, slot: "head" }] };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, armour: extra } }, "armour_unworn")[0]?.text.includes("extra"), false);
});

test("bed reports actual respawn and omits unknown distance", () => {
  const base = facts();
  const position = { x: 0, y: 64, z: 0 };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "world_spawn", position, distance: 912 } } }, "bed")[0]?.text, "you carry no bed; your respawn point is world spawn 912 blocks away");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "last_wake", position, distance: null } } }, "bed")[0]?.text, "you carry no bed; your respawn point is where you last respawned");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "world_spawn", position, distance: null } } }, "bed")[0]?.text, "you carry no bed; your respawn point is world spawn");
  assert.equal(need(base, "bed")[0]?.text, "you carry no bed");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "bed", position, distance: 5 } } }, "bed").length, 0);
});

const BED_BASE = "you carry no bed; your respawn point is world spawn 912 blocks away";
const BED_TAKES = "a white_bed takes 3 white_wool, 3 oak_planks";
const sheep = (loaded: number, sightings: readonly SightingPlace[] = []): MobSource => ({ mob: "sheep", chance: 1, hostile: false, loaded, sightings: [...sightings] });
const zombie: MobSource = { mob: "zombie", chance: 1, hostile: true, loaded: 1 };
const seenSheep: SightingPlace = { x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 1 };
/** The bed need's facts: a recipe whose wool comes from `from`, hunted through `hunt`, with `carriedWool` wool carried. */
function bedWith(from: MobSource, hunt: MobSource | null, carriedWool = 0): CaringFacts {
  const snapshot = snapshotWith(carriedWool > 0 ? [{ name: "white_wool", count: carriedWool }] : []);
  return {
    ...facts({ ...snapshot, respawn: { kind: "world_spawn", position: { x: 0, y: 64, z: 0 }, distance: 912 } }),
    bed: { item: "white_bed", ingredients: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }], mobs: [{ item: "white_wool", count: 3, from, hunt }] },
  };
}
const bedText = (f: CaringFacts) => need(f, "bed")[0]?.text;

test("the bed hint names the recipe and strongly recommends the hunt when the wool's mob is loaded or was seen", () => {
  assert.equal(bedText(bedWith(sheep(2), sheep(2))), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: 2 loaded; hunting sheep for the 3 white_wool is strongly recommended`);
  const seen = sheep(0, [seenSheep]);
  assert.equal(bedText(bedWith(seen, seen)), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: go_to X Z walks to one: a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you; hunting sheep for the 3 white_wool is strongly recommended`);
  assert.equal(bedText(bedWith(sheep(0), sheep(0))), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: none loaded`);
  assert.equal(bedText(bedWith(sheep(2), sheep(2), 2)), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: 2 loaded; hunting sheep for the 1 more white_wool is strongly recommended`);
  assert.equal(bedText(bedWith(sheep(2), sheep(2), 3)), `${BED_BASE}; ${BED_TAKES}; you carry the 3 white_wool`);
  assert.equal(bedText(bedWith(zombie, null)), `${BED_BASE}; ${BED_TAKES}; white_wool from zombie: 1 loaded`);
  // The from clause and the hunt are different species: the hunt is named, the first source's loaded count is not the hunt's.
  assert.equal(bedText(bedWith(zombie, sheep(2))), `${BED_BASE}; ${BED_TAKES}; white_wool from zombie: 1 loaded; hunting sheep for the 3 white_wool is strongly recommended`);
  // No mob source for the wool (the lookup failed): the recipe clause alone.
  const noMobs = { ...bedWith(sheep(2), sheep(2)), bed: { item: "white_bed", ingredients: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }], mobs: [] } };
  assert.equal(bedText(noMobs), `${BED_BASE}; ${BED_TAKES}`);
  // No recipe facts: the bed need keeps its old text.
  assert.equal(bedText({ ...bedWith(sheep(2), sheep(2)), bed: null }), BED_BASE);
  assert.equal(bedText({ ...facts(), bed: undefined }), "you carry no bed");
});

test("worn tools include the boundary and exclude healthier tools", () => {
  const base = facts(snapshotWith([
    { name: "one", count: 1, durability: { remaining: 16, maximum: 100 } },
    { name: "seventeen", count: 1, durability: { remaining: 17, maximum: 100 } },
    { name: "two", count: 1, durability: { remaining: 20, maximum: 200 } },
    { name: "healthy", count: 1, durability: { remaining: 21, maximum: 200 } },
  ]));
  assert.deepEqual(need(base, "tool_wear").map((entry) => entry.text), ["your one has 16 uses left", "your two has 20 uses left"]);
});

test("home urgency stays high after basics and carried bed suppresses bed", () => {
  const snapshot = { ...snapshotWith([{ name: "kit", count: 1, families: ["sword", "pickaxe", "axe", "bed"] }]), foods: [{ name: "meal", count: 4, points: 5, saturation: 1 }] };
  const base = facts(snapshot);
  assert.equal(need(base, "home")[0]?.urgency, 0.75);
  assert.equal(need(base, "bed").length, 0);
  // Unfinished: the no-house hint still fires (spec D2: a normal unfinished house does not hide it).
  assert.equal(need({ ...base, unfinished: true }, "home")[0]?.urgency, 0.75);
  assert.equal(need({ ...base, ownHome: true }, "home").length, 0);
  const noBed = { ...snapshot, inventory: snapshot.inventory.map((stack) => ({ ...stack, families: ["sword", "pickaxe", "axe"] })) };
  assert.equal(need(facts(noBed), "bed")[0]?.urgency, 0.75);
  assert.equal(need({ ...base, starter: starter(3) }, "home")[0]?.text, `${HOME_HEAD}: a small home takes 26 full blocks of any kind, you carry 3: fetch 23 more (soil or stone), then ${STEP()}`);
});

// What the home line says is dug first (N5, T10): the count and the layers of the dig, and liquid filled first.
test("the home line says what is dug before a home where the bot stands", () => {
  const home = (starterFacts: NonNullable<CaringFacts["starter"]>) => need({ ...facts(), starter: starterFacts }, "home")[0]?.text;
  const digged = "; with no x y z it is built where you stand: 180 blocks are dug first over 18 layers, and liquid there is filled first";
  assert.equal(home({ ...starter(31), dig: { blocks: 180, layers: 18, liquid: true } }), `${enoughLine(31, STEP())}${digged}`);
  // With a site named the same clause follows the step that names it: the clause is conditional on no x y z.
  const at = { x: 120, y: 70, z: -44 };
  assert.equal(home({ ...starter(31, at), dig: { blocks: 180, layers: 18, liquid: true } }), `${enoughLine(31, STEP(at))}${digged}`);
  assert.equal(home({ ...starter(18), dig: { blocks: 4, layers: 2, liquid: false } }), `${HOME_HEAD}: a small home takes 26 full blocks of any kind, you carry 18: fetch 8 more (soil or stone), then ${STEP()}; with no x y z it is built where you stand: 4 blocks are dug first over 2 layers`);
  // No blocks dug, no dig read, or a dig with no liquid: the line stays as it was, or says no liquid.
  assert.equal(home({ ...starter(31), dig: { blocks: 0, layers: 0, liquid: false } }), enoughLine(31, STEP()));
  assert.equal(home({ ...starter(31), dig: null }), enoughLine(31, STEP()));
});

const HOME_HEAD = "you have no house of your own yet";
/** The home line of a bot that carries the small home's 26 full blocks. */
const enoughLine = (carried: number, step: string) => `${HOME_HEAD}, and you carry the 26 full blocks a small home takes (${carried} usable): ${step} builds it, for safe nights on land of your own`;

test("the home hint names the best known sites after the small home's step, and the step carries the first one's coordinates", () => {
  const sites: HomeSite[] = [
    { door: { x: 120, y: 70, z: -44 }, spread: 1, wet: 0, trees: 3, room: 3, known: 8 },
    { door: { x: 8, y: 64, z: 5 }, spread: 0, wet: 4, trees: 0, room: 1, known: 2 },
  ];
  const snapshot = { ...snapshotWith([]), position: { x: 0, y: 64, z: 0 } };
  const text = need({ ...facts(snapshot), starter: starter(31, { x: 120, y: 70, z: -44 }), homeSites: sites }, "home")[0]?.text;
  assert.equal(text, `${enoughLine(31, STEP({ x: 120, y: 70, z: -44 }))}; best known sites: `
    + "128 blocks east at x=120 y=70 z=-44 (flat within 1, dry, 3 of 100 columns under trees, room to grow on 3 of 8 sides, 0 unexplored); "
    + "9 blocks south-east at x=8 y=64 z=5 (flat within 0, water in 4 of 100 columns, 0 of 100 columns under trees, room to grow on 1 of 8 sides, 6 unexplored)");
});

test("the home hint names the room around the bot's own chunk, after the sites", () => {
  const snapshot = { ...snapshotWith([]), position: { x: 0, y: 64, z: 0 } };
  const text = need({ ...facts(snapshot), homeHere: { room: 3, known: 4 } }, "home")[0]?.text;
  assert.ok(text?.endsWith("; here: room to grow on 3 of 8 sides, 4 unexplored"), String(text));
  assert.equal(need({ ...facts(snapshot), homeHere: null }, "home")[0]?.text.includes("here:"), false, "no here without an explored own chunk");
});

/** The home hint the goal tier builds for a bot carrying `inventory` (the shared fake: sand and gravel fall). */
async function homeHint(inventory: BotSnapshot["inventory"]): Promise<string | undefined> {
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const { needs } = await caringFor({ memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: "self" }, snapshotWith(inventory), 1);
  return needs.find((entry) => entry.kind === "home")?.text;
}

test("caringFor gives the home hint the small home's full blocks and the blocks she carries, the fetch named only when short", async () => {
  // Dirt and cobblestone count, sand falls and is no full block for a house: 37 + 107 carried.
  const covered = await homeHint([{ name: "dirt", count: 37 }, { name: "cobblestone", count: 107 }, { name: "sand", count: 500 }]);
  assert.equal(covered, enoughLine(144, STEP()), String(covered));
  // A door she carries is no full block: 140 cobblestone is all she counts.
  const withDoor = await homeHint([{ name: "cobblestone", count: 140 }, { name: "oak_door", count: 1 }]);
  assert.equal(withDoor, enoughLine(140, STEP()), String(withDoor));
  // A falling block is no full block for a house: none carried, so the fetch is named.
  const falling = await homeHint([{ name: "sand", count: 200 }]);
  assert.equal(falling, `${HOME_HEAD}: a small home takes 26 full blocks of any kind, you carry 0: fetch 26 more (soil or stone), then ${STEP()}`, String(falling));
});

/** The words when the old chests are known to hold things: `named` of them. */
const oldHomeText = (named: string) => `${named} of yours are still in the chests of your old house: move_things carries a load home`;
/** The words when no chest of the old land is known to hold anything: chests known empty, none known, or never opened. */
const OLD_LAND_TEXT = "your old house's land is still yours: move_things brings home anything in chests there, then gives the land up";
const COBBLE = { item: "cobblestone", count: 64 };
const IRON = { item: "iron_ingot", count: 12 };

test("the old house's need carries the spec's words and is shown beside two safety needs, in the house line (plan 2026-12-23-collab-s2b-needs Task 16)", () => {
  const text = oldHomeText("64 cobblestone, 12 iron_ingot");
  const moved = { ownHome: true, oldLandLeft: true, oldThings: [IRON, COBBLE] };
  assert.deepEqual(need({ ...facts(), ...moved }, "old_home"), [{ kind: "old_home", urgency: 0.7, basic: false, text }]);
  // A night with no weapon and no food left: two urgent needs fill the cap of two, and the house needs stand outside it.
  const starving = { ...snapshotWith([]), food: 0, foods: [], clock: { phase: "night" as const, minutesUntilChange: 8 } };
  const needs = caringNeeds({ ...facts(starving), ...moved }, 1);
  assert.equal(needs.find((entry) => entry.kind === "old_home")?.shown, true);
  assert.ok(caringHints(needs).some((hint) => hint.text.includes(text)));
});

test("the old house's need names at most three kinds of its things, the most first, and says when there are more (Task 17)", () => {
  const three = [{ item: "bread", count: 3 }, IRON, COBBLE];
  const textOf = (oldThings: readonly { readonly item: string; readonly count: number }[]) => need({ ...facts(), ownHome: true, oldLandLeft: true, oldThings }, "old_home")[0]?.text;
  assert.equal(textOf(three), oldHomeText("64 cobblestone, 12 iron_ingot, 3 bread"));
  assert.equal(textOf([{ item: "torch", count: 2 }, ...three]), oldHomeText("64 cobblestone, 12 iron_ingot, 3 bread and more"));
});

const OLD_DOOR = { x: 0, y: 64, z: 0 };
const NEW_DOOR = { x: 200, y: 64, z: 0 };

// A claimed house may have nowhere to put a load (`homeLack`): the need must not promise one comes home.
test("caringFor's old-house need says at a claimed home, one with no plan, that it may take no load", async () => {
  const textAt = async (house: HomeRecord["house"]) => {
    const runtime = new FakeRuntime();
    const persona = testPersona();
    const memory = new AgentMemory({ runtime, log: () => undefined, persona }, new Body(runtime, () => undefined, INSTANT_TYPING));
    memory.home = { ...homeAt(NEW_DOOR), moved: true, house };
    memory.areas.push(plotRow(1, "home", OLD_DOOR, persona.username), { ...plotRow(2, "home", NEW_DOOR, persona.username), landId: 2 });
    const note: HaulNote = { kind: "haul", oldDoor: OLD_DOOR, carried: [], released: { doors: [], centres: [] } };
    const village = { opportunityFacts: () => undefined, coveredWork: () => new Set<never>(), agreedWork: () => null, haulNote: () => note };
    const { needs } = await caringFor({ memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: persona.username, village }, snapshotWith([]), 1);
    return needs.find((entry) => entry.kind === "old_home")?.text;
  };
  const { template: _template, size: _size, style: _style, ...claimed } = homeAt(NEW_DOOR).house;
  assert.equal(await textAt(claimed), `${OLD_LAND_TEXT}; move_things says what to do if your claimed house cannot take a load`);
  assert.equal(await textAt(homeAt(NEW_DOOR).house), OLD_LAND_TEXT);
});

test("caringFor finds the old house's need only with a moved home, a noted old door and old land in this dimension (plan 2026-12-23-collab-s2b-needs Task 16)", async () => {
  const oldNeed = async (home: HomeRecord, oldDoor: Position | null | undefined, dimension = "overworld") => {
    const runtime = new FakeRuntime();
    const persona = testPersona();
    const memory = new AgentMemory({ runtime, log: () => undefined, persona }, new Body(runtime, () => undefined, INSTANT_TYPING));
    memory.home = home;
    memory.areas.push(plotRow(1, "home", OLD_DOOR, persona.username), { ...plotRow(2, "home", NEW_DOOR, persona.username), landId: 2 });
    const note: HaulNote | null = oldDoor === undefined ? null : { kind: "haul", oldDoor, carried: [], released: { doors: [], centres: [] } };
    const village = { opportunityFacts: () => undefined, coveredWork: () => new Set<never>(), agreedWork: () => null, haulNote: () => note };
    const snapshot = { ...snapshotWith([]), dimension };
    const { needs } = await caringFor({ memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: persona.username, village }, snapshot, 1);
    return needs.some((entry) => entry.kind === "old_home");
  };
  const moved: HomeRecord = { ...homeAt(NEW_DOOR), moved: true };
  assert.equal(await oldNeed(moved, OLD_DOOR), true);
  assert.equal(await oldNeed(homeAt(NEW_DOOR), OLD_DOOR), false, "the home did not move");
  assert.equal(await oldNeed(moved, undefined), false, "no haul note");
  assert.equal(await oldNeed(moved, null), false, "no old door noted");
  assert.equal(await oldNeed(moved, OLD_DOOR, "the_nether"), false, "another dimension");
});

// The old land is being given up: a finished house on it is no house to move back into, whether the land is still held or
// its plot is already released.
test("a moved small home is told to move into no house of its old land, the old door's or another on it", async () => {
  const beside = { x: 20, y: 64, z: 0 };
  const moveInTold = async (released: readonly Position[], house = beside) => {
    const runtime = new FakeRuntime();
    const persona = testPersona();
    const memory = new AgentMemory({ runtime, log: () => undefined, persona }, new Body(runtime, () => undefined, INSTANT_TYPING));
    memory.home = { ...homeAt(NEW_DOOR), moved: true, house: { template: "small-home-europe", family: "europe", starter: true, door: NEW_DOOR, facing: "north", materials: {}, dimension: "overworld" } };
    memory.learnPlace({ name: "House", detail: "", own: true, house: { template: "medieval-small", family: "europe", door: house, facing: "north", materials: {}, dimension: "overworld" } });
    memory.areas.push({ ...plotRow(2, "home", NEW_DOOR, persona.username), landId: 2 });
    if (released.length === 0) memory.areas.push(plotRow(1, "home", OLD_DOOR, persona.username), plotRow(3, "home", beside, persona.username));
    const note: HaulNote = { kind: "haul", oldDoor: OLD_DOOR, carried: [], released: { doors: [], centres: [...released] } };
    const village = { opportunityFacts: () => undefined, coveredWork: () => new Set<never>(), agreedWork: () => null, haulNote: () => note };
    const { needs } = await caringFor({ memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: persona.username, village }, snapshotWith([]), 1);
    return needs.some((entry) => entry.text.includes(`stands at ${house.x} ${house.y} ${house.z}`));
  };
  assert.equal(await moveInTold([]), false, "on the old land still held");
  assert.equal(await moveInTold([OLD_DOOR, beside]), false, "on a plot already released");
  assert.equal(await moveInTold([OLD_DOOR], { x: 100, y: 64, z: 0 }), true, "off the old land: still hers to move into");
});

test("caringFor names what the known chests of the old land held, each chest once and none of another's, and else says the land is still yours, a cut or failed read logged (plan 2026-12-23-collab-s2b-needs Task 17)", async () => {
  const chestAt = (door: Position, items?: readonly { readonly item: string; readonly count: number }[]): KnownContainer =>
    ({ x: door.x, y: door.y, z: door.z, blockName: "chest", slotCount: items === undefined ? null : 27, usedSlots: items?.length ?? 0, ...(items !== undefined && { items }) });
  const told = async (containers: readonly KnownContainer[], broken = false, prepare: (runtime: FakeRuntime) => void = () => undefined) => {
    const runtime = new FakeRuntime();
    const persona = testPersona();
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const memory = new AgentMemory({ runtime, log, persona }, new Body(runtime, log, INSTANT_TYPING));
    memory.home = { ...homeAt(NEW_DOOR), moved: true };
    // Two old plots: the old house's and a farm touching it, so one chest is read for each of them.
    memory.areas.push(plotRow(1, "home", OLD_DOOR, persona.username), plotRow(3, "farm", { x: 0, y: 64, z: 17 }, persona.username), { ...plotRow(2, "home", NEW_DOOR, persona.username), landId: 2 });
    runtime.containers = [...containers];
    if (broken) runtime.knownContainers = async () => { throw new Error("database is locked"); };
    prepare(runtime);
    const note: HaulNote = { kind: "haul", oldDoor: OLD_DOOR, carried: [], released: { doors: [], centres: [] } };
    const village = { opportunityFacts: () => undefined, coveredWork: () => new Set<never>(), agreedWork: () => null, haulNote: () => note };
    const { needs } = await caringFor({ memory, facts: new GameFacts(runtime, log), runtime, style: undefined, log, self: persona.username, village }, snapshotWith([]), 1);
    return { text: needs.find((entry) => entry.kind === "old_home")?.text, lines };
  };
  const cobble = [COBBLE];
  const OLD_HOME_TEXT = oldHomeText("64 cobblestone");
  assert.equal((await told([chestAt(OLD_DOOR, cobble)])).text, OLD_HOME_TEXT, "a chest both plots' reads list is counted once");
  const two = await told([chestAt(OLD_DOOR, [{ item: "cobblestone", count: 40 }]), chestAt({ ...OLD_DOOR, x: 1 }, [{ item: "cobblestone", count: 24 }, IRON])]);
  assert.equal(two.text, oldHomeText("64 cobblestone, 12 iron_ingot"), "the chests' counts add up");
  // A chest inside another's claim is theirs, by the rule move_things takes by.
  const theirs = await told([chestAt(OLD_DOOR, cobble)], false, (runtime) => {
    const query = runtime.queryBotData.bind(runtime);
    const { x, y, z } = OLD_DOOR;
    runtime.queryBotData = async (sql) => (sql.includes("FROM observed_claims") ? [["Theo", "structure", x, y, z, x, y, z, null, null, null, "2026-01-01T00:00:00Z"]] : query(sql));
  });
  assert.equal(theirs.text, OLD_LAND_TEXT, "another's chest holds none of its things");
  const cut = await told([chestAt(OLD_DOOR, cobble)], false, (runtime) => {
    const read = runtime.readKnownContainers.bind(runtime);
    runtime.readKnownContainers = async (...asked) => ({ ...await read(...asked), complete: false });
  });
  assert.equal(cut.text, OLD_LAND_TEXT, "a read cut short names nothing");
  assert.equal((await told([chestAt(OLD_DOOR, [])])).text, OLD_LAND_TEXT, "known empty");
  assert.equal((await told([])).text, OLD_LAND_TEXT, "no chest known");
  assert.equal((await told([chestAt(OLD_DOOR)])).text, OLD_LAND_TEXT, "never opened: contents unknown");
  assert.equal((await told([chestAt(NEW_DOOR, cobble)])).text, OLD_LAND_TEXT, "a chest at the new home is not on the old land");
  const failed = await told([chestAt(OLD_DOOR, cobble)], true);
  assert.equal(failed.text, OLD_LAND_TEXT, "a failed read claims nothing about things");
  assert.ok(failed.lines.some((line) => line.includes("could not read the chests of your old house: Error: database is locked")), failed.lines.join("\n"));
});

test("a persona without move_things is not told of the old house's need (plan 2026-12-23-collab-s2b-needs Task 16)", async () => {
  const told = async (skills?: readonly SkillName[]) => {
    const runtime = new FakeRuntime();
    const persona = testPersona(skills === undefined ? {} : { skills: [...skills] });
    const log = () => undefined;
    const memory = new AgentMemory({ runtime, log, persona }, new Body(runtime, log, INSTANT_TYPING));
    memory.home = { ...homeAt(NEW_DOOR), moved: true };
    memory.areas.push(plotRow(1, "home", OLD_DOOR, persona.username), { ...plotRow(2, "home", NEW_DOOR, persona.username), landId: 2 });
    const note: HaulNote = { kind: "haul", oldDoor: OLD_DOOR, carried: [], released: { doors: [], centres: [] } };
    const village = { opportunityFacts: () => undefined, coveredWork: () => new Set<never>(), agreedWork: () => null, haulNote: () => note };
    const { caring } = await prepareGoalInput({ memory, facts: new GameFacts(runtime, log), runtime, style: undefined, log, self: persona.username, village }, snapshotWith([]), persona, () => 0.5);
    return caring.some((entry) => entry.kind === "old_home");
  };
  assert.equal(await told(), true);
  assert.equal(await told(["go_to"]), false);
});

/** A shared fake runtime whose bot-data reads answer the survey's two shapes and count the survey reads: the sites (`homeSitesSql`: x, z, ground y, spread, wet, trees, room, known) and the here row (`homeHereSql`: room, known). */
function surveyedHome(): { readonly runtime: FakeRuntime; readonly memory: AgentMemory; readonly reads: () => number } {
  const runtime = new FakeRuntime();
  let reads = 0;
  runtime.queryBotData = async (sql) => {
    // The sites query is the only one ordered; one survey read runs it once.
    if (sql.includes("ORDER BY")) {
      reads += 1;
      return [[3, 2, 70, 1, 0, 4, 5, 6]];
    }
    return [[2, 5]];
  };
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  return { runtime, memory, reads: () => reads };
}

test("caringFor reads the site survey into the home hint only while the hint can fire", async () => {
  const snapshot = { ...snapshotWith([]), position: { x: 56, y: 70, z: 17 } };
  const homeless = surveyedHome();
  const { needs } = await caringFor({ memory: homeless.memory, facts: new GameFacts(homeless.runtime, () => undefined), runtime: homeless.runtime, style: undefined, log: () => undefined, self: "self" }, snapshot, 1);
  // The sites clause, then the here clause for the bot's own chunk (room 2, known 5).
  assert.ok(needs.find((entry) => entry.kind === "home")?.text.endsWith("; best known sites: 20 blocks south at x=56 y=70 z=37 (flat within 1, dry, 4 of 100 columns under trees, room to grow on 5 of 8 sides, 2 unexplored); here: room to grow on 2 of 8 sides, 3 unexplored"), String(needs.find((entry) => entry.kind === "home")?.text));
  // The step builds at the first site's door.
  assert.ok(needs.find((entry) => entry.kind === "home")?.text.includes(`then ${STEP({ x: 56, y: 70, z: 37 })}; `), String(needs.find((entry) => entry.kind === "home")?.text));
  assert.equal(homeless.reads(), 1);

  const housed = surveyedHome();
  housed.memory.learnPlace({ name: "the small house you built", detail: "door 0 64 2 facing north", own: true });
  const result = await caringFor({ memory: housed.memory, facts: new GameFacts(housed.runtime, () => undefined), runtime: housed.runtime, style: undefined, log: () => undefined, self: "self" }, snapshot, 1);
  assert.equal(result.needs.some((entry) => entry.kind === "home"), false);
  assert.equal(housed.reads(), 0, "a bot with a house of its own does not read the survey");
});

test("caringFor names no best known site when the only known site holds the bot's own stored home plot (self given)", async () => {
  const snapshot = { ...snapshotWith([]), position: { x: 56, y: 70, z: 17 } };
  const homeless = surveyedHome();
  // Ayla's home plot is stored on the one site the survey knows (door 56 70 37): nothing else is known to offer.
  homeless.runtime.seedLand({ home: { x: 56, y: 70, z: 37 }, owner: "Ayla" });
  const { needs } = await caringFor({ memory: homeless.memory, facts: new GameFacts(homeless.runtime, () => undefined), runtime: homeless.runtime, style: undefined, log: () => undefined, self: "Ayla" }, snapshot, 1);
  const home = needs.find((entry) => entry.kind === "home")?.text;
  assert.ok(home !== undefined, "the home hint still fires");
  assert.ok(!home.includes("best known sites"), home);
});

/** The items of a temporary home's shortfall with no source seen near, as `caringFor` reads them: `carried` planks and `logs` (four planks each) in the bag, `stored` planks in the home's chest. */
async function planksNotSeen(carried: number, stored: number, logs = 0): Promise<{ readonly short: number; readonly notSeen: readonly string[] | undefined }> {
  const runtime = new FakeRuntime();
  runtime.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
  const inventory = [{ name: "oak_planks", count: carried }, { name: "oak_log", count: logs }].filter((stack) => stack.count > 0);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 2, y: 64, z: 2 }, inventory };
  runtime.containers = [{ x: 1, y: 64, z: 1, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "oak_planks", count: stored }] }];
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const door = { x: 0, y: 64, z: 0 };
  memory.setHome({ name: "your home", door, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 }, house: { size: "small", style: "medieval", door, facing: "north", materials: { wall: "dirt" } } });
  const { houseFacts } = await caringFor({ memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: testPersona().username }, await runtime.status(), 1);
  const house = houseFacts.temporaryHouse;
  return { short: house?.shortfall.find(({ item }) => item === "oak_planks")?.count ?? 0, notSeen: house?.notSeen };
}

test("a temporary house's planks are counted once: the carried ones off the shortfall, the home chest's exact count against what is left", async () => {
  const none = await planksNotSeen(0, 0);
  assert.ok(none.short > 1, `the wall takes planks: ${none.short}`);
  assert.deepEqual(none.notSeen, ["oak_planks"]);
  // More than half is carried: what is left is less than what is carried, and still has no source.
  const carried = Math.ceil(none.short / 2) + 1;
  const half = await planksNotSeen(carried, 0);
  assert.equal(half.short, none.short - carried);
  assert.deepEqual(half.notSeen, ["oak_planks"]);
  // Under a full stack in the home's chest: counted as it is, enough for what is left, not for one more.
  const enough = await planksNotSeen(carried, none.short - carried);
  assert.deepEqual(enough.notSeen, []);
  const oneShort = await planksNotSeen(carried, none.short - carried - 1);
  assert.deepEqual(oneShort.notSeen, ["oak_planks"]);
});

test("planks are not said not seen near while the logs that make them are carried", async () => {
  assert.deepEqual((await planksNotSeen(0, 0, 64)).notSeen, []);
});

// Small home hints (spec 2026-12-24-small-homes D2, D5): the four states, the urgencies and the weights.
const SMALL_TEMPLATE = "small-home-europe";
const STEP = (at?: { readonly x: number; readonly y: number; readonly z: number }) => JSON.stringify({ skill: "build", template: SMALL_TEMPLATE, own: true, ...at });
const starter = (carried: number, at: { readonly x: number; readonly y: number; readonly z: number } | null = null) => ({ template: SMALL_TEMPLATE, blocks: 26, carried, at });
const night = (snapshot = snapshotWith([])): BotSnapshot => ({ ...snapshot, clock: { phase: "night", minutesUntilChange: null } } as BotSnapshot);

test("the no-house hint: a small home's blocks, the fetch when short, then its step (spec D2 table)", () => {
  const text = (carried: number) => need({ ...facts(), starter: starter(carried) }, "home")[0]?.text;
  assert.equal(text(31), enoughLine(31, STEP()));
  assert.equal(text(18), `${HOME_HEAD}: a small home takes 26 full blocks of any kind, you carry 18: fetch 8 more (soil or stone), then ${STEP()}`);
  // The boundary of the fetch: 25 carried is one short (fetch 1 more), 26 is enough (the step only).
  assert.equal(text(25), `${HOME_HEAD}: a small home takes 26 full blocks of any kind, you carry 25: fetch 1 more (soil or stone), then ${STEP()}`);
  assert.equal(text(26), enoughLine(26, STEP()));
});

test("a small home's door line says what tonight takes: the shut-in step, or the blocks still missing (spec D2a)", () => {
  const line = (tonightShort?: number | null) => need({ ...facts(), smallHome: { template: SMALL_TEMPLATE, at: null, door: "oak_door", sign: null, tonightShort } }, "home_door")[0]?.text;
  const day = `your small home has no door: craft_item makes one oak_door from what you carry, get_items fetches what is short, then ${STEP()}`;
  assert.equal(line(), day);
  assert.equal(line(null), day);
  assert.equal(line(0), `${day}; tonight {"skill":"dig_shelter","home":true} closes it`);
  assert.equal(line(1), `${day}; tonight you need 1 more block to close it`);
  assert.equal(line(2), `${day}; tonight you need 2 more blocks to close it`);
});

test("the small home's door and sign hints name the item to get, then its step (spec D2 table)", () => {
  const door = need({ ...facts(), smallHome: { template: SMALL_TEMPLATE, at: { x: 1, y: 64, z: 2 }, door: "oak_door", sign: null } }, "home_door");
  assert.deepEqual(door, [{ kind: "home_door", urgency: 0.75, basic: false, text: `your small home has no door: craft_item makes one oak_door from what you carry, get_items fetches what is short, then ${STEP({ x: 1, y: 64, z: 2 })}` }]);
  const sign = need({ ...facts(), smallHome: { template: SMALL_TEMPLATE, at: null, door: null, sign: "oak_sign" } }, "home_sign");
  assert.deepEqual(sign, [{ kind: "home_sign", urgency: 0.65, basic: false, text: `your small home has no sign, so nobody else knows it is yours: craft_item makes one oak_sign from what you carry, get_items fetches what is short, then ${STEP()}` }]);
  // A finished small home (door hung, sign hung) and a normal house of her own: no house hint.
  assert.deepEqual(need({ ...facts(), ownHome: true, smallHome: { template: SMALL_TEMPLATE, at: null, door: null, sign: null } }, "home_door"), []);
  assert.deepEqual(need({ ...facts(), ownHome: true }, "home"), []);
});

test("the small home's door and sign rank by urgency: a day weapon over the door, the sign under it, armour over all", () => {
  const day = snapshotWith([]);
  const withDoor = { ...facts(day), smallHome: { template: SMALL_TEMPLATE, at: null, door: "oak_door", sign: null } };
  const withSign = { ...facts(day), smallHome: { template: SMALL_TEMPLATE, at: null, door: null, sign: "oak_sign" } };
  assert.equal(need(withDoor, "weapon")[0]?.urgency, 0.77, "a weapon by day");
  assert.equal(need(withDoor, "home_door")[0]?.urgency, 0.75);
  assert.equal(need(withSign, "home_sign")[0]?.urgency, 0.65);
  assert.equal(need({ ...withDoor, snapshot: night() }, "weapon")[0]?.urgency, 1, "a weapon at night is the first");
  // Armour worn short, with the door hint also showing: the armour hint (0.8 by day with a home) comes over the door (0.75).
  const armour = { ...day, gearBetter: [{ item: "iron_chestplate", slot: "torso" as const, sourceSlot: null }] } as BotSnapshot;
  const withArmour = { ...facts(armour), ownHome: true, smallHome: { template: SMALL_TEMPLATE, at: null, door: "oak_door", sign: null } };
  assert.equal(need(withArmour, "armour_unworn")[0]?.urgency, 0.8, "armour worn short by day");
  assert.equal(need(withArmour, "home_door")[0]?.urgency, 0.75);
});

test("a small home's door leads the bed on the house line, as the home does (spec D5)", () => {
  const kinds = findCaringNeeds({ ...facts(), ownHome: true, smallHome: { template: SMALL_TEMPLATE, at: null, door: "oak_door", sign: null } }).map((entry) => entry.kind);
  assert.ok(kinds.indexOf("home_door") >= 0 && kinds.indexOf("home_door") < kinds.indexOf("bed"), `order: ${kinds.join(", ")}`);
});

test("the small home counts as a home for the armour and gear urgencies: 0.4 before it, 0.6 by day and 0.8 at night with it, shown", () => {
  const armour = { ...snapshotWith([]), gearCraftable: [{ item: "iron_chestplate", slot: "torso", table: false }] } as BotSnapshot;
  const gear = (f: CaringFacts) => caringNeeds(f, 1).filter((entry) => entry.kind === "gear_craftable").map(({ urgency, shown }) => [urgency, shown]);
  assert.deepEqual(gear(facts(armour)), [[0.4, true]], "no home: an armour piece is 0.4");
  assert.deepEqual(gear({ ...facts(armour), ownHome: true }), [[0.6, true]], "a home by day: 0.6");
  assert.deepEqual(gear({ ...facts(night(armour)), ownHome: true }), [[0.8, true]], "a home at night: 0.8");
});

test("at weight 0.5 the home's door is hidden (0.75 x 0.5 < 0.4) and a weapon at night still shows", () => {
  const door = { ...facts(), smallHome: { template: SMALL_TEMPLATE, at: null, door: "oak_door", sign: null } };
  const half = (f: CaringFacts, kind: string) => caringNeeds(f, 0.5).filter((entry) => entry.kind === kind).map((entry) => entry.shown);
  assert.deepEqual(half(door, "home_door"), [false]);
  assert.deepEqual(half({ ...facts(night()), smallHome: door.smallHome }, "weapon"), [true]);
});

// Owner: weapons and armour are never dropped for the home (measured: weapon first 79 % choose it, home first 74 %).
const SWORD = { name: "stone_sword", count: 1, families: ["sword"] };
const NO_BOW = { melee: null, bow: null, arrows: 0, shield: null };
const DOOR_NEEDED = { template: SMALL_TEMPLATE, at: null, door: "oak_door", sign: null };
const SIGN_NEEDED = { template: SMALL_TEMPLATE, at: null, door: null, sign: "oak_sign" };
const said = (f: CaringFacts, weight = 1) => caringNeeds(f, weight).filter((entry) => entry.shown).map((entry) => entry.kind);

test("a missing weapon by day is said before the home, its door and its sign, and the home still before the bed; a ranged bot with a sword keeps its bow line behind the home", () => {
  const rows: [string, CaringFacts, string[]][] = [
    ["no house", facts(), ["weapon", "home", "bed"]],
    ["a door missing", { ...facts(), ownHome: true, smallHome: DOOR_NEEDED }, ["weapon", "home_door", "bed", "tools"]],
    ["a sign missing", { ...facts(), ownHome: true, smallHome: SIGN_NEEDED }, ["weapon", "bed", "home_sign", "tools"]],
    ["a ranged bot with no weapon at all", { ...facts({ ...snapshotWith([]), combat: NO_BOW }), prefersRanged: true }, ["ranged", "home", "bed"]],
    ["a ranged bot with a sword and no bow", { ...facts({ ...snapshotWith([SWORD]), combat: { ...NO_BOW, melee: "stone_sword" } }), prefersRanged: true }, ["home", "bed", "ranged"]],
  ];
  for (const [name, f, order] of rows) assert.deepEqual(said(f), order, name);
});

// What the code does now, no spec decides it: `old_home` is a home kind, so its words join the small home's line and take none of the two other slots.
test("a small home with no door and things left in the old house: one house line carries the door's words and the old house's, and the weapon and tools lines keep both other slots (the join of main's one house line and the collaboration track's old_home need)", () => {
  const moved: CaringFacts = { ...facts(), ownHome: true, smallHome: DOOR_NEEDED, oldLandLeft: true, oldThings: [IRON, COBBLE] };
  assert.deepEqual(said(moved), ["weapon", "home_door", "bed", "old_home", "tools"]);
  const text = (kind: string) => need(moved, kind)[0]!.text;
  const house = `${text("home_door")}; ${text("bed")}; ${oldHomeText("64 cobblestone, 12 iron_ingot")}`;
  assert.deepEqual(caringHints(caringNeeds(moved, 1)).map((hint) => hint.text), [text("weapon"), house, text("tools")]);
});

test("the weapon's new place takes no need's slot: what else was said still is, and at a low caring weight the home is not said without it", () => {
  const armour = { ...snapshotWith([]), food: 12, gearBetter: [{ item: "iron_chestplate", slot: "torso" as const, sourceSlot: null }] };
  assert.deepEqual(said(facts(armour)), ["armour_unworn", "weapon", "home", "bed"], "armour stays over the weapon, whose second slot was the weapon's before the hunger's too");
  // 0.53 is where 0.77 reaches the show line and 0.75 does not: the weapon is said, never the home alone.
  assert.deepEqual(said(facts(), 0.53), ["weapon"]);
  assert.deepEqual(said(facts(), 0.54), ["weapon", "home", "bed"]);
});

test("the non-home needs shown are the same with and without the home, door and sign needs, for every subset of five", () => {
  const isOther = (kind: string) => !["home", "home_door", "home_sign", "bed", "chest", "home_light"].includes(kind);
  const shownOther = (f: CaringFacts) => caringNeeds(f, 1).filter((entry) => entry.shown && isOther(entry.kind)).map((entry) => entry.kind);
  // The home need fires with no own house, so "without" is the same needs with no house need among them.
  const shownWithNoHouseNeed = (f: CaringFacts) => chooseShown(findCaringNeeds(f).filter((entry) => isOther(entry.kind)), 1).filter((entry) => entry.shown).map((entry) => entry.kind);
  for (let mask = 0; mask < 32; mask += 1) {
    const hasWeapon = (mask & 1) !== 0, hasArmour = (mask & 2) !== 0, hasGear = (mask & 4) !== 0, hasFood = (mask & 8) !== 0, hasTool = (mask & 16) !== 0;
    const base = { ...snapshotWith(hasWeapon ? [{ name: "stone_sword", count: 1, families: ["sword"] }] : []), foods: hasFood ? [{ name: "bread", count: 10, points: 5, saturation: 1 }] : [] } as BotSnapshot;
    const snapshot = {
      ...base,
      gearBetter: hasArmour ? [{ item: "iron_helmet", slot: "head" as const, sourceSlot: null }] : [],
      gearCraftable: hasGear ? [{ item: "iron_leggings", slot: "legs", table: false }] : [],
      ...(hasTool && { inventory: [{ name: "stone_pickaxe", count: 1, families: ["pickaxe"] }] }),
    } as BotSnapshot;
    const plain = { ...facts(snapshot), ownHome: true };
    const expected = shownOther(plain);
    assert.deepEqual(shownOther({ ...plain, smallHome: { template: SMALL_TEMPLATE, at: null, door: "oak_door", sign: null } }), expected, `subset ${mask}: door`);
    assert.deepEqual(shownOther({ ...plain, smallHome: { template: SMALL_TEMPLATE, at: null, door: null, sign: "oak_sign" } }), expected, `subset ${mask}: sign`);
    const homeless = { ...facts(snapshot), starter: starter(26) };
    assert.ok(findCaringNeeds(homeless).some((entry) => entry.kind === "home"), `subset ${mask}: the home need fires`);
    assert.deepEqual(shownOther(homeless), shownWithNoHouseNeed(homeless), `subset ${mask}: home`);
  }
});

test("gearBetter entries fire armour_unworn with the equip best text, off-hand included, the hand entry left out", () => {
  const base = facts();
  const torso = [{ slot: "torso" as const, item: "iron_chestplate", sourceSlot: 3 }];
  assert.deepEqual(need({ ...base, snapshot: { ...base.snapshot, gearBetter: torso } }, "armour_unworn")[0], { kind: "armour_unworn", urgency: 0.8, basic: false, text: `you carry better gear than you wear: iron_chestplate: {"skill":"equip","best":true} wears it all` });
  const offHand = [{ slot: "off-hand" as const, item: "shield", sourceSlot: 5 }];
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, gearBetter: offHand } }, "armour_unworn")[0]?.text, `you carry better gear than you wear: shield: {"skill":"equip","best":true} wears it all`);
  const withHand = [{ slot: "hand" as const, item: "wooden_sword", sourceSlot: 1 }, { slot: "head" as const, item: "leather_helmet", sourceSlot: 2 }];
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, gearBetter: withHand } }, "armour_unworn")[0]?.text, `you carry better gear than you wear: leather_helmet: {"skill":"equip","best":true} wears it all`);
});

test("gearBetter drops the hand entry before the four-item cap, so a hand entry first still leaves four names", () => {
  const handFirst = [
    { slot: "hand" as const, item: "iron_sword", sourceSlot: 0 },
    { slot: "head" as const, item: "iron_helmet", sourceSlot: 1 },
    { slot: "torso" as const, item: "iron_chestplate", sourceSlot: 2 },
    { slot: "legs" as const, item: "iron_leggings", sourceSlot: 3 },
    { slot: "feet" as const, item: "iron_boots", sourceSlot: 4 },
    { slot: "off-hand" as const, item: "shield", sourceSlot: 5 },
  ];
  assert.equal(need({ ...facts(), snapshot: { ...snapshotWith([]), gearBetter: handFirst } }, "armour_unworn")[0]?.text, `you carry better gear than you wear: iron_helmet, iron_chestplate, iron_leggings, iron_boots: {"skill":"equip","best":true} wears it all`);
});

test("gearCraftable fires gear_craftable 0.6 by day, 0.8 at night", () => {
  const base = { ...facts(), ownHome: true };
  const gearCraftable = [{ slot: "torso" as const, item: "iron_chestplate", table: false }];
  const withClock = (clock: NonNullable<BotSnapshot["clock"]>, mobs: BotSnapshot["mobs"] = []) => ({ ...base, snapshot: { ...base.snapshot, gearCraftable, clock, mobs } });
  assert.equal(need(withClock({ phase: "day", minutesUntilChange: 3.1 }), "gear_craftable")[0]?.urgency, 0.6);
  assert.equal(need(withClock({ phase: "day", minutesUntilChange: 3 }), "gear_craftable")[0]?.urgency, 0.8);
  assert.equal(need(withClock({ phase: "night", minutesUntilChange: 8 }), "gear_craftable")[0]?.urgency, 0.8);
  assert.equal(need(withClock({ phase: "day", minutesUntilChange: 8 }, [{ name: "mob", count: 1, distance: 4, hostile: true }]), "gear_craftable")[0]?.urgency, 0.8);
  assert.deepEqual(need(withClock({ phase: "day", minutesUntilChange: 8 }), "gear_craftable")[0], { kind: "gear_craftable", urgency: 0.6, basic: false, text: "you can craft better gear from what you carry: iron_chestplate; craft_item makes it" });
  // Spec D2: an armour piece before a home shows at the show threshold (the torso entry is armour).
  for (const phase of ["day", "night"] as const) assert.equal(need({ ...withClock({ phase, minutesUntilChange: 8 }), ownHome: false }, "gear_craftable")[0]?.urgency, CARING_SHOW_AT);
});

test("before a home each contract slot: an armour slot shows at CARING_SHOW_AT, hand and off-hand stay 0.3, a mixed need is armour; a smelted piece shows too", () => {
  // The weapon need is not found (stone sword), so a hand entry stays in the hint.
  const armed = { ...snapshotWith([]), combat: { melee: "stone_sword", bow: null, arrows: 0, shield: null } };
  type Slot = NonNullable<BotSnapshot["gearCraftable"]>[number]["slot"];
  const cases: [Slot[], number][] = [
    [["head"], CARING_SHOW_AT],
    [["torso"], CARING_SHOW_AT],
    [["legs"], CARING_SHOW_AT],
    [["feet"], CARING_SHOW_AT],
    [["hand"], 0.3],
    [["off-hand"], 0.3],
    [["off-hand", "feet"], CARING_SHOW_AT],
  ];
  for (const [slots, expected] of cases) {
    const gearCraftable = slots.map((slot) => ({ slot, item: "iron_piece", table: false }));
    assert.equal(need(facts({ ...armed, gearCraftable }), "gear_craftable")[0]?.urgency, expected, slots.join(" + "));
  }
  assert.equal(need({ ...homedWith(pieceOf()), ownHome: false }, "gear_craftable")[0]?.urgency, CARING_SHOW_AT);
});

test("the cap still holds: the armour hint before a home is not shown beside two needs at 0.7", () => {
  const gearCraftable = [{ slot: "feet" as const, item: "iron_boots", table: false }];
  const needs = caringNeeds(facts({ ...snapshotWith([]), food: 12, gearCraftable }), 1);
  assert.equal(needs.find((entry) => entry.kind === "gear_craftable")?.weighted, CARING_SHOW_AT);
  assert.equal(needs.find((entry) => entry.kind === "gear_craftable")?.shown, false);
  // The house kinds (bed, home) take no place of the cap; the two other needs at 0.7 take it.
  assert.deepEqual(needs.filter((entry) => entry.shown).map((entry) => entry.kind).sort(), ["bed", "food", "home", "weapon"]);
});

test("the hand entry is left out of gear_craftable while the weapon need is found", () => {
  const base = facts();
  const gearCraftable = [{ slot: "hand" as const, item: "iron_sword", table: false }, { slot: "torso" as const, item: "iron_chestplate", table: false }];
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, gearCraftable } }, "gear_craftable")[0]?.text, "you can craft better gear from what you carry: iron_chestplate; craft_item makes it");
  const armed = { ...base.snapshot, combat: { melee: "stone_sword", bow: null, arrows: 0, shield: null } };
  assert.equal(need({ ...base, snapshot: { ...armed, gearCraftable } }, "gear_craftable")[0]?.text, "you can craft better gear from what you carry: iron_sword, iron_chestplate; craft_item makes one");
});

// The weapon hint names no item (no shovel can be called a weapon): it has the tools hint's form, craft_item for what is carried, get_items for what is short.
const WEAPON_TEXT = "no weapon: your fight reflex fights bare-handed; craft_item makes a sword or an axe from what you carry, get_items fetches what is short";
test("the weapon need names the same two steps whatever the hand holds: a ready hand craft is no reason to name an item", () => {
  const base = facts();
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, gearCraftable: [{ slot: "hand", item: "wooden_sword", table: false }] } }, "weapon")[0]?.text, WEAPON_TEXT);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, gearCraftable: [{ slot: "hand", item: "iron_shovel", table: false }] } }, "weapon")[0]?.text, WEAPON_TEXT);
});

test("gear_craftable keeps all six craftable entries, not only four", () => {
  const base = facts();
  const gearCraftable = [
    { slot: "head", item: "iron_helmet", table: false },
    { slot: "torso", item: "iron_chestplate", table: false },
    { slot: "legs", item: "iron_leggings", table: false },
    { slot: "feet", item: "iron_boots", table: false },
    { slot: "off-hand", item: "iron_shovel", table: false },
    { slot: "head", item: "diamond_helmet", table: true },
  ] as const;
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, gearCraftable: [...gearCraftable] } }, "gear_craftable")[0]?.text, "you can craft better gear from what you carry: iron_helmet, iron_chestplate, iron_leggings, iron_boots, iron_shovel, diamond_helmet (needs a crafting table); craft_item makes one");
});

type ArmourNext = NonNullable<BotSnapshot["armourNext"]>;
const pieceOf = (over: Partial<ArmourNext[number]> = {}): ArmourNext => [{ slot: "feet", item: "iron_boots", table: false, missing: [], smelt: [{ item: "raw_iron", count: 4 }], ...over }];
const homedWith = (armourNext: ArmourNext | undefined, gearCraftable?: BotSnapshot["gearCraftable"], clock?: BotSnapshot["clock"]): CaringFacts => ({ ...facts({ ...snapshotWith([]), armourNext, gearCraftable, clock }), ownHome: true });
const gearText = (f: CaringFacts) => need(f, "gear_craftable")[0]?.text;

test("a smelted piece alone is the benched text, its urgency 0.6 by day, 0.8 at night, CARING_SHOW_AT before a home", () => {
  assert.equal(gearText(homedWith(pieceOf())), "you can craft better gear once your 4 raw_iron are smelted: iron_boots; get_items smelts and makes it");
  assert.equal(need(homedWith(pieceOf()), "gear_craftable")[0]?.urgency, 0.6);
  assert.equal(need(homedWith(pieceOf(), undefined, { phase: "night", minutesUntilChange: 8 }), "gear_craftable")[0]?.urgency, 0.8);
  assert.equal(need({ ...homedWith(pieceOf()), ownHome: false }, "gear_craftable")[0]?.urgency, CARING_SHOW_AT);
});

test("craftable gear and the smelted piece share one line; the table words sit on the piece", () => {
  const craft = [{ slot: "torso" as const, item: "iron_chestplate", table: false }];
  assert.equal(gearText(homedWith(pieceOf(), craft)), "you can craft better gear from what you carry: iron_chestplate; craft_item makes it. get_items smelts 4 raw_iron for iron_boots");
  assert.equal(gearText(homedWith(pieceOf({ table: true }))), "you can craft better gear once your 4 raw_iron are smelted: iron_boots (needs a crafting table); get_items smelts and makes it");
});

/** A bare bot holding `inventory`, no iron near it: iron boots take four carried ingots, and an ingot is smelted from raw iron. */
function gearStepRuntime(inventory: BotSnapshot["inventory"]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { iron_boots: { makes: 1, needs: [{ item: "iron_ingot", count: 4 }] }, iron_helmet: { makes: 1, needs: [{ item: "iron_ingot", count: 5 }] } };
  runtime.smelting = { iron_ingot: ["raw_iron"] };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No iron_ore within 64 blocks.";
  runtime.snapshot = { ...runtime.snapshot, inventory };
  return runtime;
}

/** Runs the step the hint names, written as the hint writes it, on the fake's bag. */
async function runGearStep(runtime: FakeRuntime, written: string) {
  runtime.blockTags = { air: ["air"], ...runtime.blockTags };
  return runStep(stepSchema.parse(JSON.parse(written)), { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal });
}

const GEAR_STEP_CASES: { readonly label: string; readonly hint: () => string | undefined; readonly inventory: BotSnapshot["inventory"]; readonly spent: string }[] = [
  { label: "a piece ready from the bag", hint: () => gearText(homedWith(undefined, [{ slot: "feet", item: "iron_boots", table: false }])), inventory: [{ name: "iron_ingot", count: 4 }, { name: "crafting_table", count: 1 }], spent: "iron_ingot" },
  { label: "a piece to smelt first", hint: () => gearText(homedWith(pieceOf())), inventory: [{ name: "raw_iron", count: 4 }, { name: "coal", count: 1 }, { name: "furnace", count: 1 }, { name: "crafting_table", count: 1 }], spent: "raw_iron" },
];
// The step is read from the hint's own text, so the test fails on a hint that names the wrong step.
for (const gearCase of GEAR_STEP_CASES) {
  test(`the step the gear hint names makes the boots from ${gearCase.label}, spending the carried ${gearCase.spent}, collecting nothing`, async () => {
    const skill = /; (craft_item|get_items) /u.exec(gearCase.hint() ?? "")?.[1];
    assert.ok(skill !== undefined, gearCase.hint() ?? "no gear hint");
    const step = skill === "craft_item" ? { skill, item: "iron_boots", count: 1 } : { skill, items: [{ item: "iron_boots", count: 1 }] };
    const runtime = gearStepRuntime(gearCase.inventory);
    const result = await runGearStep(runtime, JSON.stringify(step));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "iron_boots")?.count, 1);
    assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === gearCase.spent)?.count ?? 0, 0, `${gearCase.spent} spent`);
    assert.equal(runtime.submitted.filter((call) => call.tool === "smelt_item").length, gearCase.spent === "raw_iron" ? 1 : 0);
    assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 0);
  });
}

test("two pieces ready from one bag: the step the hint names makes the first, and the second is no longer ready", async () => {
  const hint = gearText(homedWith(undefined, [{ slot: "feet", item: "iron_boots", table: false }, { slot: "head", item: "iron_helmet", table: false }]));
  assert.equal(hint, "you can craft better gear from what you carry: iron_boots, iron_helmet; craft_item makes one");
  const runtime = gearStepRuntime([{ name: "iron_ingot", count: 8 }, { name: "crafting_table", count: 1 }]);
  assert.equal((await runtime.craftingNeeds([{ item: "iron_helmet", count: 1 }])).status, "ready", "the helmet is ready before the boots are made");
  const first = await runGearStep(runtime, JSON.stringify({ skill: "craft_item", item: "iron_boots", count: 1 }));
  assert.equal(first.status, "done", JSON.stringify(first));
  // The fake crafts whatever the bag holds, so the second piece is read from the planner: 4 of the 8 ingots went to the boots, the helmet needs 5.
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "iron_ingot")?.count, 4);
  const helmet = await runtime.craftingNeeds([{ item: "iron_helmet", count: 1 }]);
  assert.notEqual(helmet.status, "ready", JSON.stringify(helmet));
});

test("the joined form with two pieces ready from the bag says makes one, and names the smelt for its own part", () => {
  assert.equal(gearText(homedWith(pieceOf(), [{ slot: "torso", item: "iron_chestplate", table: false }, { slot: "head", item: "iron_helmet", table: false }])), "you can craft better gear from what you carry: iron_chestplate, iron_helmet; craft_item makes one. get_items smelts 4 raw_iron for iron_boots");
});

test("two smelt entries are joined with and", () => {
  assert.equal(gearText(homedWith(pieceOf({ smelt: [{ item: "raw_iron", count: 4 }, { item: "raw_gold", count: 2 }] }))), "you can craft better gear once your 4 raw_iron and 2 raw_gold are smelted: iron_boots; get_items smelts and makes it");
});

test("no smelted part with a short ingredient, no smelt entry, no smelt field, no armourNext, or craftable gear for the same slot", () => {
  assert.equal(need(homedWith(pieceOf({ missing: [{ item: "iron_ingot", count: 1 }], smelt: [{ item: "raw_iron", count: 3 }] })), "gear_craftable").length, 0, "short");
  assert.equal(need(homedWith(pieceOf({ smelt: [] })), "gear_craftable").length, 0, "empty smelt");
  assert.equal(need(homedWith(pieceOf({ smelt: undefined })), "gear_craftable").length, 0, "older runtime");
  assert.equal(need(homedWith(undefined), "gear_craftable").length, 0, "no armourNext");
  assert.equal(need(homedWith([]), "gear_craftable").length, 0, "empty armourNext");
  assert.equal(gearText(homedWith(pieceOf(), [{ slot: "feet", item: "iron_boots", table: false }])), "you can craft better gear from what you carry: iron_boots; craft_item makes it", "same slot");
});

const CHEST_HEAD = "you have no chest at home: what you cannot carry gets buried; a chest keeps it with store_items";
const chestFacts = (craft: ChestFacts["craft"], item = "chest"): ChestFacts => ({ item, homeChests: 0, craft });
const homed = (extra: Partial<CaringFacts> = {}): CaringFacts => ({ ...facts(), ownHome: true, chest: chestFacts({ status: "ready" }), ...extra });

test("the chest need's ready text names the fact's item (the missing and other texts: caring.test.ts)", () => {
  assert.deepEqual(need(homed(), "chest"), [{ kind: "chest", urgency: 0.7, basic: false, text: `${CHEST_HEAD}; craft_item makes one chest from what you carry, get_items fetches what is short` }]);
  assert.equal(need(homed({ chest: chestFacts({ status: "ready" }, "barrel") }), "chest")[0]?.text, `${CHEST_HEAD}; craft_item makes one barrel from what you carry, get_items fetches what is short`, "the item is the fact's, never a name in the finder");
});

// The step the chest hint names makes the chest from the carried planks, spending them and collecting nothing.
test("a bag ready for a chest: the chest hint names craft_item, and that step makes the chest from the carried planks, collecting nothing", async () => {
  const bag = { ...homed().snapshot, inventory: [{ name: "oak_planks", count: 8 }, { name: "crafting_table", count: 1 }] };
  const hint = need(homed({ snapshot: bag }), "chest")[0]?.text ?? "";
  assert.equal(hint, `${CHEST_HEAD}; craft_item makes one chest from what you carry, get_items fetches what is short`);
  const skill = /; (craft_item|get_items) /u.exec(hint)?.[1];
  assert.equal(skill, "craft_item", hint);
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { chest: { makes: 1, needs: [{ item: "oak_planks", count: 8 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.";
  runtime.snapshot = { ...runtime.snapshot, inventory: bag.inventory };
  const result = await runGearStep(runtime, JSON.stringify({ skill, item: "chest", count: 1 }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "chest")?.count, 1);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "oak_planks")?.count ?? 0, 0);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 0);
});

test("the chest need fires only with an own home, no chest at home and no container carried", () => {
  assert.equal(need(homed(), "chest").length, 1);
  assert.equal(need({ ...homed(), ownHome: false }, "chest").length, 0, "no own home");
  assert.equal(need(homed({ chest: { ...chestFacts({ status: "ready" }), homeChests: 1 } }), "chest").length, 0, "a chest at home");
  assert.equal(need(homed({ chest: null }), "chest").length, 0, "no fact: the home read or the item is missing");
  const barrel = { ...homed().snapshot, inventory: [{ name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }] };
  assert.equal(need(homed({ snapshot: barrel }), "chest").length, 0, "a carried barrel (family storage) silences it");
});

// Red on the old code: the finder read the family container, which holds the hopper; a hopper is no chest at home (D3.6).
test("the chest need: a carried hopper does not silence it; a carried storage item (chest, barrel, shulker box) does", () => {
  const carrying = (name: string) => ({ ...homed().snapshot, inventory: [{ name, count: 1, families: vanillaItemFamilies(name) }] });
  assert.equal(need(homed({ snapshot: carrying("hopper") }), "chest").length, 1, "a hopper is not a storage container");
  for (const name of ["chest", "barrel", "shulker_box"]) assert.equal(need(homed({ snapshot: carrying(name) }), "chest").length, 0, `a carried ${name} silences it`);
});

const INSIDE = `your home has no light inside: monsters can spawn in it in the dark; {"skill":"light_zone","zone":"interior"} places your torch (you carry 12)`;
const AREA = (n: number) => `${n} spots of your home's area have no light near them: monsters can spawn there in the dark; {"skill":"light_zone","zone":"area"} places your torch (you carry 12)`;
const lightFacts = (extra: Partial<HomeLightFacts> = {}): HomeLightFacts => ({ interiorUncovered: 0, areaUncovered: null, block: { name: "torch", count: 12 }, lightBlock: "torch", craft: "get_items torch makes 4 from what you carry", ...extra });
const lit = (homeLight: HomeLightFacts | null | undefined) => need({ ...facts(), ownHome: true, homeLight }, "home_light");

test("the home light need: the interior line first at 0.55, else the area line naming its count at 0.45, never a spacing", () => {
  assert.deepEqual(lit(lightFacts({ interiorUncovered: 1 })), [{ kind: "home_light", urgency: 0.55, basic: false, text: INSIDE }]);
  assert.deepEqual(lit(lightFacts({ areaUncovered: 4 })), [{ kind: "home_light", urgency: 0.45, basic: false, text: AREA(4) }]);
  assert.deepEqual(lit(lightFacts({ areaUncovered: 1 })).map((entry) => entry.text), [AREA(1)], "one uncovered point is a need");
  assert.deepEqual(lit(lightFacts({ interiorUncovered: 2, areaUncovered: 4 })).map((entry) => entry.text), [INSIDE], "at most one line: the inside first");
  for (const entry of [...lit(lightFacts({ interiorUncovered: 3 })), ...lit(lightFacts({ areaUncovered: 9 }))]) assert.doesNotMatch(entry.text, /every \d|spacing|apart/u, "the model is never told a spacing");
});

test("the home light need fires nothing with no read, a lit interior and an area that is lit or not read", () => {
  assert.deepEqual(lit(undefined), [], "no facts");
  assert.deepEqual(lit(null), [], "no home or no read");
  assert.deepEqual(lit(lightFacts()), [], "interior 0, area not read");
  assert.deepEqual(lit(lightFacts({ areaUncovered: 0 })), [], "interior 0, area 0");
});

test("a light block not carried: the line offers the craft clause the reader worked out in place of the step", () => {
  const craft = "craft_item torch makes 3 from what you carry";
  assert.equal(lit(lightFacts({ interiorUncovered: 3, block: null, craft }))[0]?.text, `your home has no light inside: monsters can spawn in it in the dark; ${craft}`);
  assert.equal(lit(lightFacts({ areaUncovered: 5, block: null, craft: "you carry no torch" }))[0]?.text, "5 spots of your home's area have no light near them: monsters can spawn there in the dark; you carry no torch");
});

test("the area line on a village's land names the bot's part of the village's ground (plan 2026-12-23-collab-s5-walls Task 1)", () => {
  assert.equal(lit(lightFacts({ areaUncovered: 4, village: true }))[0]?.text, `4 spots of your part of the village's ground have no light near them: monsters can spawn there in the dark; {"skill":"light_zone","zone":"area"} places your torch (you carry 12)`);
  assert.equal(lit(lightFacts({ areaUncovered: 4, village: false }))[0]?.text, AREA(4), "no village: the home's area as before");
});

test("the home light need comes last in the finders' order, after the chest", () => {
  const both = { ...homed(), homeLight: lightFacts({ interiorUncovered: 1 }) };
  assert.deepEqual(findCaringNeeds(both).map((entry) => entry.kind).filter((kind) => kind === "chest" || kind === "home_light"), ["chest", "home_light"]);
});

/** The home hint of a bot at 0.5 64 0.5 carrying a cheap house's blocks and a door, the survey naming `sites`, `areas` known. */
async function hintNear(areas: readonly ProtectedArea[], sites: readonly (readonly number[])[] = []): Promise<string> {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async (sql) => (sql.includes("ORDER BY") ? sites : []);
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.areas.push(...areas);
  const snapshot = { ...snapshotWith([{ name: "cobblestone", count: 140 }, { name: "oak_door", count: 1 }]), position: { x: 0.5, y: 64, z: 0.5 } };
  const { needs } = await caringFor({ memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: "self" }, snapshot, 1);
  return needs.find((entry) => entry.kind === "home")?.text ?? "";
}

/** Ayla's seen land, its east edge at x `maxX`: the home plot of a house built at the hint's spot (door 0 64 2) has its west side at x -10. */
const seenTo = (maxX: number, extra: Partial<ProtectedArea> = {}): ProtectedArea =>
  ({ regionId: 1, label: "home", owner: "Ayla", seen: true, min: { x: maxX - 12, y: 60, z: -4 }, max: { x: maxX, y: 70, z: 8 }, ...extra });

test("with no known site, the home hint offers no ready step within 60 free blocks of another's land, and says where that land is", async () => {
  const plain = await hintNear([]);
  // The ready step is main's small home (spec 2026-12-24-small-homes D2): the cheap house from carried blocks is gone.
  assert.ok(plain.startsWith(enoughLine(140, STEP())), plain);
  const near = await hintNear([seenTo(-70)]);
  assert.ok(!near.includes(`"skill":"build"`), near);
  assert.ok(near.endsWith(`; no small home from what you carry where you stand: "Ayla"'s land lies 77 blocks west, and a house of yours keeps 60 free blocks from it; walk away from it to build`), near);
  assert.equal(await hintNear([seenTo(-71)]), plain, "60 free blocks away: the step as before");
  const on = await hintNear([seenTo(-10)]);
  assert.ok(on.endsWith(`; no small home from what you carry where you stand: its home plot would overlap "Ayla"'s land; walk away from it to build`), "one column of the plot: " + on);
  const touching = await hintNear([seenTo(-11)]);
  assert.ok(touching.includes(`"Ayla"'s land lies 18 blocks west`), "side by side: " + touching);
  assert.equal(await hintNear([seenTo(-70, { dimension: "the_nether" })]), plain, "another dimension's land");
  assert.equal(await hintNear([seenTo(-70, { owner: "self" })]), plain, "her own land");
});

test("the land named is the one of least free blocks to the home plot, then the nearest by its middle", async () => {
  const land = (owner: string, minX: number, maxX: number, regionId: number): ProtectedArea =>
    ({ regionId, label: "home", owner, seen: true, min: { x: minX, y: 60, z: -4 }, max: { x: maxX, y: 70, z: 8 } });
  // 40 free blocks east with its middle far; 55 free blocks west with its middle near.
  const gap = await hintNear([land("Small", -78, -66, 1), land("Wide", 51, 451, 2)]);
  assert.ok(gap.includes(`"Wide"'s land lies 251 blocks east`), gap);
  // Both 40 free blocks away: the nearer middle, whatever the row order.
  const tie = await hintNear([land("Far", -91, -51, 1), land("Near", 51, 71, 2)]);
  assert.ok(tie.includes(`"Near"'s land lies 61 blocks east`), tie);
});

test("a known site keeps the ready step at its door even where the bot stands beside another's land", async () => {
  const text = await hintNear([seenTo(-70)], [[20, 0, 64, 0, 0, 0, 0, 0]]);
  assert.ok(text.includes(STEP({ x: 328, y: 64, z: 5 })), text);
  assert.doesNotMatch(text, /no small home from what you carry where you stand/u);
});

