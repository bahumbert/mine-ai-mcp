// The fences and fence gates a no-pen line reads (plan 2026-12-23 r62-fixes Task 4, spec D4): read only while no pen is kept and an animal is near.
import assert from "node:assert/strict";
import test from "node:test";
import { SKILL_NAMES } from "../actions.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { prepareGoalInput } from "./goal-input.ts";
import { FENCED } from "./pen-census-fixtures.test.ts";
import { checkShelterOffer, coveredForNight } from "./shelter-ground.ts";
import { centre, coveredStarter, homeRig, HOUSE, INNER } from "../shelter/home-shelter-fixtures.test.ts";
import { HOME_SHELTER_FORM, SHELTER_FORM, situationView } from "./situation-options.ts";
import { AgentMemory } from "./agent-memory.ts";
import { caringFor, digAt, type OpportunitySource } from "./house-opportunities.ts";
import { DIG_ROLE } from "../building/blueprint.ts";
import { chooseSite, planTemplate, siteAt } from "../building/plan.ts";
import { BodyDown } from "../body-down.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { GameFacts } from "./game-facts.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { templateFor } from "../building/templates.ts";
import { standsAsTemporary } from "../skills/skill-fixtures.test.ts";
import type { CarriedStack, BotSnapshot } from "../runtime-client.ts";

const FENCE: CarriedStack = { name: "oak_fence", count: 22 };
const GATE: CarriedStack = { name: "oak_fence_gate", count: 2 };
const COW = { name: "cow", hostile: false, count: 2, distance: 9 };
const PEN_PARTS_LOG = "could not work out what pen parts it carries";
const DOOR = { x: 0, y: 64, z: 2 };
const SIGN = { x: 1, y: 65, z: 2 };
const DOOR_KEY = "0,64,2";
const SIGN_KEY = "1,65,2";

interface Rig {
  readonly runtime: FakeRuntime;
  readonly memory: AgentMemory;
  readonly logs: string[];
  readonly source: OpportunitySource;
  readonly snapshot: BotSnapshot;
}

function rig(mobs: BotSnapshot["mobs"] = [COW]): Rig {
  const runtime = new FakeRuntime();
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  const logs: string[] = [];
  const memory = new AgentMemory({ runtime, log: (line) => logs.push(line), persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const snapshot: BotSnapshot = { ...runtime.snapshot, inventory: [FENCE, GATE], mobs };
  const source: OpportunitySource = { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: (line) => logs.push(line), self: "self" };
  return { runtime, memory, logs, source, snapshot };
}

/** A small home (a starter) at DOOR, its record hung as given; with `claimed`, its sign is claimed at SIGN. */
function smallHome(hung?: boolean, claimed = false) {
  const house = {
    template: "small-home-europe", family: "europe", door: DOOR, facing: "north" as const, materials: { wall: "dirt", roof: "dirt" }, starter: true,
    ...(hung === undefined ? {} : { hung }),
    ...(claimed ? { claim: { position: SIGN, facing: "north" as const, attach: "ground" as const, placed: true } } : {}),
  };
  return { name: "home", door: DOOR, facing: "north" as const, dimension: "overworld", min: { x: -2, y: 64, z: 2 }, max: { x: 2, y: 67, z: 6 }, house };
}

/** Every read that names a fence fails, so a line in the log shows the carried-parts read was made (and failed). */
function failingFences(runtime: FakeRuntime): void {
  const original = runtime.blockKinds.bind(runtime);
  runtime.blockKinds = async (names) => {
    if (names.includes("oak_fence")) throw new Error("no kinds");
    return original(names);
  };
}

test("an animal near and no pen: the carried fences and gates are read (plan 2026-12-23 r62-fixes T4, spec D4)", async () => {
  const { source, snapshot } = rig();
  const { carriedPen } = await caringFor(source, snapshot, 1);
  assert.deepEqual(carriedPen, { fences: 22, gates: 2 });
});

// The control for the two "no read" asserts below: the failing read is logged when an animal is near and no pen is kept.
test("no animal near, or a pen kept: the carried parts are not read, none carried (plan 2026-12-23 r62-fixes T4, spec D4)", async () => {
  const noAnimal = rig([]);
  failingFences(noAnimal.runtime);
  assert.deepEqual((await caringFor(noAnimal.source, noAnimal.snapshot, 1)).carriedPen, { fences: 0, gates: 0 });
  assert.equal(noAnimal.logs.some((line) => line.includes(PEN_PARTS_LOG)), false, "no animal: no read");

  const kept = rig();
  await kept.memory.savePen(FENCED);
  failingFences(kept.runtime);
  assert.deepEqual((await caringFor(kept.source, kept.snapshot, 1)).carriedPen, { fences: 0, gates: 0 });
  assert.equal(kept.logs.some((line) => line.includes(PEN_PARTS_LOG)), false, "a pen is kept: no read");
});

// Spec 2026-12-24-small-homes D2: a line always names one. A hung small home with no sign carried and no wood near still names the family's first sign.
test("a hung small home with no sign carried and no wood near: the sign hint names the first sign of the family (spec 2026-12-24-small-homes D2)", async () => {
  const { runtime, memory, source, snapshot } = rig([]);
  runtime.itemFamilies = { sign: ["oak_sign"] };
  runtime.world.set(DOOR_KEY, "oak_door");
  memory.setHome(smallHome(true));
  const { needs } = await caringFor(source, snapshot, 1);
  const sign = needs.find((need) => need.kind === "home_sign");
  assert.match(sign?.text ?? "", /your small home has no sign, so nobody else knows it is yours: craft_item makes a oak_sign from what you carry, get_items fetches what is short, then/u);
});

// Spec 2026-12-24-small-homes D2: "has a door" is a fact of the home record; a loaded cell of the world corrects the record, an unloaded one keeps it.
test("a loaded door cell decides whether the small home's door hint shows, an unloaded one keeps the record (spec 2026-12-24-small-homes D2, plan test 6)", async () => {
  for (const { hung, cell, shown } of [
    { hung: true, cell: "oak_door", shown: false },
    { hung: false, cell: "oak_door", shown: false },
    { hung: true, cell: "air", shown: true },
    { hung: false, cell: "unloaded", shown: true },
    { hung: true, cell: "unloaded", shown: false },
  ]) {
    const { runtime, memory, source, snapshot } = rig([]);
    runtime.itemFamilies = { wooden_door: ["oak_door"] };
    if (cell === "unloaded") runtime.unloadedCells.add(DOOR_KEY);
    else if (cell !== "air") runtime.world.set(DOOR_KEY, cell);
    memory.setHome(smallHome(hung));
    const { needs } = await caringFor(source, snapshot, 1);
    const text = needs.find((need) => need.kind === "home_door")?.text;
    assert.equal(text?.startsWith("your small home has no door: craft_item makes a oak_door from what you carry, get_items fetches what is short, then") ?? false, shown, `hung ${hung}, cell ${cell}: ${text ?? "no hint"}`);
    assert.equal(text !== undefined, shown, `hung ${hung}, cell ${cell}`);
  }
});

test("a claimed sign whose cell is unloaded keeps the record and shows no sign hint (spec 2026-12-24-small-homes D2)", async () => {
  const { runtime, memory, source, snapshot } = rig([]);
  runtime.itemFamilies = { sign: ["oak_sign"] };
  runtime.world.set(DOOR_KEY, "oak_door");
  runtime.unloadedCells.add(SIGN_KEY);
  memory.setHome(smallHome(true, true));
  const { needs } = await caringFor(source, snapshot, 1);
  assert.equal(needs.some((need) => need.kind === "home_sign"), false);
});

// The cells at the home's coordinates in another dimension are not the home's, and `build` there would start a second home.
test("in another dimension than its small home's, the bot reads none of its cells and gets no door or sign hint (spec 2026-12-24-small-homes D2)", async () => {
  const { runtime, memory, source, snapshot } = rig([]);
  runtime.itemFamilies = { wooden_door: ["oak_door"], sign: ["oak_sign"] };
  memory.setHome(smallHome(true, true));
  const { needs } = await caringFor(source, { ...snapshot, dimension: "the_nether" }, 1);
  assert.deepEqual(needs.filter((need) => need.kind === "home_door" || need.kind === "home_sign"), []);
});

// A later call of the build step remembers the house again under its name: the newest note is what the house is now.
test("with no home record, the newest note of the small home decides: hung since the first note, its door cell unloaded, no door hint (spec 2026-12-24-small-homes D2)", async () => {
  const { runtime, memory, source, snapshot } = rig([]);
  runtime.itemFamilies = { wooden_door: ["oak_door"] };
  runtime.unloadedCells.add(DOOR_KEY);
  for (const hung of [false, true]) memory.learnPlace({ name: "home", detail: "", own: true, house: { ...smallHome(hung).house, dimension: "overworld" } });
  const { needs } = await caringFor(source, snapshot, 1);
  assert.equal(needs.some((need) => need.kind === "home_door"), false);
});

// Spec 2026-12-24-small-homes D2: a sign is chosen as a door is, so the wood near decides, not the family's order.
test("a hung small home with no sign and no planks, one wood's logs near: the sign hint names that wood's sign (spec 2026-12-24-small-homes D2, plan test 6)", async () => {
  const { runtime, memory, source, snapshot } = rig([]);
  runtime.itemFamilies = { sign: ["birch_sign", "oak_sign"] };
  runtime.recipes = {
    oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] },
    birch_planks: { makes: 4, needs: [{ item: "birch_log", count: 1 }] },
    crafting_table: { makes: 1, needs: [{ item: "oak_planks", count: 4 }] },
    oak_sign: { makes: 3, needs: [{ item: "oak_planks", count: 6 }, { item: "stick", count: 1 }] },
    birch_sign: { makes: 3, needs: [{ item: "birch_planks", count: 6 }, { item: "stick", count: 1 }] },
  };
  runtime.world.set(DOOR_KEY, "oak_door");
  runtime.world.set("2,64,0", "oak_log");
  memory.setHome(smallHome(true));
  const sticks = [{ name: "stick", count: 1 }];
  runtime.snapshot = { ...runtime.snapshot, inventory: sticks };
  const { needs } = await caringFor(source, { ...snapshot, inventory: sticks }, 1);
  assert.match(needs.find((need) => need.kind === "home_sign")?.text ?? "", /craft_item makes a oak_sign from what you carry, get_items fetches what is short, then/u);
});

// Spec 2026-12-24-small-homes D2: the sign hint shows only once the door hangs, and not when the claimed sign already stands.
test("a claimed sign that stands in the world gives no sign hint; one that does not stand gives it (spec 2026-12-24-small-homes D2)", async () => {
  const standing = rig([]);
  standing.runtime.itemFamilies = { sign: ["oak_sign"] };
  standing.runtime.blockTags = { ...standing.runtime.blockTags, oak_sign: ["standing_signs"] };
  standing.runtime.world.set(DOOR_KEY, "oak_door");
  standing.runtime.world.set(SIGN_KEY, "oak_sign");
  standing.memory.setHome(smallHome(true, true));
  const standingNeeds = (await caringFor(standing.source, standing.snapshot, 1)).needs;
  assert.equal(standingNeeds.some((need) => need.kind === "home_sign"), false);

  const missing = rig([]);
  missing.runtime.itemFamilies = { sign: ["oak_sign"] };
  missing.runtime.world.set(DOOR_KEY, "oak_door");
  missing.memory.setHome(smallHome(true, true));
  const missingNeeds = (await caringFor(missing.source, missing.snapshot, 1)).needs;
  assert.match(missingNeeds.find((need) => need.kind === "home_sign")?.text ?? "", /your small home has no sign, so nobody else knows it is yours: craft_item makes a oak_sign from what you carry, get_items fetches what is short, then/u);
});

// Review 2026-12-24 level6-fixes s5 S5: the build takes a block for a ground it cannot keep, so a hint without it was refused there.
test("the no-house hint counts a block for a ground that cannot be kept, at the site it names; a ground not loaded says nothing more", async () => {
  // Where the bot stands (no site surveyed) and at the first surveyed site: the ground under the door that the step would build.
  const spots = [
    { name: "where it stands", rows: [] as number[][], ground: "0,63,2" },
    { name: "at the surveyed site", rows: [[0, 0, 64, 0, 0, 0, 8, 8]], ground: "8,63,5" },
  ];
  const grounds = [
    { block: "sand", blocks: 27 },
    { block: "air", blocks: 27 },
    { block: "grass_block", blocks: 26 },
    { block: "unloaded", blocks: 26 },
  ];
  for (const spot of spots) {
    for (const { block, blocks } of grounds) {
      const { runtime, source, snapshot } = rig([]);
      runtime.queryBotData = async (sql) => (sql.includes("frontier_chunk_ground") ? spot.rows : []);
      if (block === "unloaded") runtime.unloadedCells.add(spot.ground);
      else runtime.world.set(spot.ground, block);
      const { needs } = await caringFor(source, { ...snapshot, inventory: [{ name: "dirt", count: 26 }] }, 1);
      const text = needs.find((need) => need.kind === "home")?.text ?? "";
      const said = blocks === 26 ? "and you carry the 26 full blocks a small home takes (26 usable)" : "a small home takes 27 full blocks of any kind, you carry 26: fetch 1 more";
      assert.ok(text.includes(said), `${spot.name}, ${block}: ${text}`);
    }
  }
});

const HALF_BUILT = /your small home is half built, finish it with /u;

// The same condition as the surveyed site: the old half-built home's step is not told while the move picks sites.
test("a half-built small home is not told while a mover's partner is online, unless it is the move's own; a mover with it is told no surveyed site", async () => {
  const bruno = (x: number, partnerOnline = true) => ({ partner: "Bruno", door: { x, y: 64, z: 2 }, partnerOnline, dimension: "overworld" });
  for (const [name, move, told] of [
    ["no move", null, true],
    ["the partner away", bruno(200, false), true],
    ["moving", bruno(200), false],
    ["moving, the half-built home is the move's own", bruno(21), true],
  ] as const) {
    const { runtime, memory, source, snapshot } = rig([]);
    runtime.queryBotData = async (sql) => (sql.includes("frontier_chunk_ground") ? [[0, 0, 64, 0, 0, 0, 8, 8]] : []);
    memory.building.unfinished = { kind: "small europe home", template: "small-home-europe", site: { door: DOOR, facing: "north" }, part: 1, owner: memory.username, dimension: "overworld" };
    const village = { opportunityFacts: () => undefined, coveredWork: () => new Set<never>(), agreedWork: () => null, pendingMove: () => move };
    const { needs } = await caringFor({ ...source, village }, { ...snapshot, inventory: [{ name: "dirt", count: 30 }] }, 1);
    const text = needs.find((need) => need.kind === "home")?.text ?? "";
    assert.equal(HALF_BUILT.test(text), told, `${name}: ${text}`);
    // A mover told nothing of the old home is offered a new one, with no site: its build picks one beside the partner.
    if (!told) assert.match(text, /full blocks a small home takes/u, `${name}: ${text}`);
    if (!told) assert.doesNotMatch(text, /"x":/u, `${name}: ${text}`);
  }
});

// Join review B4: a site surveyed round the bot has nothing to do with the partner it agreed to move beside.
test("a mover with no house is told no surveyed site while the partner is online: its build picks the site beside them", async () => {
  for (const [partnerOnline, sited] of [[true, false], [false, true]] as const) {
    const { runtime, source, snapshot } = rig([]);
    runtime.queryBotData = async (sql) => (sql.includes("frontier_chunk_ground") ? [[0, 0, 64, 0, 0, 0, 8, 8]] : []);
    const village = { opportunityFacts: () => undefined, coveredWork: () => new Set<never>(), agreedWork: () => null, pendingMove: () => ({ partner: "Bruno", door: null, partnerOnline }) };
    const { needs } = await caringFor({ ...source, village }, { ...snapshot, inventory: [{ name: "dirt", count: 30 }] }, 1);
    const text = needs.find((need) => need.kind === "home")?.text ?? "";
    assert.match(text, /a small home takes|the 26 full blocks a small home takes/u, text);
    assert.equal(/"x":/u.test(text), sited, `partner online ${partnerOnline}: ${text}`);
    assert.doesNotMatch(text, /where you stand/u, "no site is not the same as no room here");
  }
});

// Review S1's other site: the build keeps no distance from the partner, so the hint must not keep it either.
test("a mover with no house whose partner is away is told the sites beside their land, and no walk away from it", async () => {
  for (const moving of [true, false]) {
    const { runtime, memory, source, snapshot } = rig([]);
    runtime.queryBotData = async (sql) => (sql.includes("frontier_chunk_ground") ? [[0, 0, 64, 0, 0, 0, 8, 8]] : []);
    runtime.seedLand({ home: { x: 40, y: 64, z: 0 }, owner: "Bruno", seen: true });
    memory.areas.push(...runtime.areas);
    const village = { opportunityFacts: () => undefined, coveredWork: () => new Set<never>(), agreedWork: () => null, pendingMove: () => (moving ? { partner: "Bruno", door: null, partnerOnline: false } : null) };
    const { needs } = await caringFor({ ...source, village }, { ...snapshot, inventory: [{ name: "dirt", count: 30 }] }, 1);
    const text = needs.find((need) => need.kind === "home")?.text ?? "";
    assert.equal(/"x":8,"y":64,"z":5/u.test(text), moving, `moving ${moving}: ${text}`);
    assert.equal(/walk away from it to build/u.test(text), !moving, `moving ${moving}: ${text}`);
  }
});

test("the no-house hint shows with no own home and is absent once an older normal house is the home (spec 2026-12-24-small-homes D2)", async () => {
  const noHome = rig([]);
  const shown = await caringFor(noHome.source, noHome.snapshot, 1);
  assert.match(shown.needs.find((need) => need.kind === "home")?.text ?? "", /^you have no house of your own yet/u);

  const olderHome = rig([]);
  const door = { x: 40, y: 64, z: 2 };
  olderHome.memory.setHome({ name: "home", door, facing: "north", dimension: "overworld", min: { x: 38, y: 64, z: 0 }, max: { x: 42, y: 67, z: 6 }, house: { size: "small", style: "medieval", door, facing: "north", materials: { wall: "cobblestone" } } });
  const kept = await caringFor(olderHome.source, olderHome.snapshot, 1);
  assert.equal(kept.needs.some((need) => need.kind === "home"), false);
});

test("with a normal house unfinished and no own house, the line offers the small home, a crafting table not counted as its blocks (spec 2026-12-24-small-homes D2, plan test 7)", async () => {
  const { runtime, memory, source, snapshot } = rig([]);
  runtime.itemFamilies = { station: ["crafting_table"] };
  const site = { door: { x: 40, y: 64, z: 2 }, facing: "north" as const };
  memory.building.unfinished = { kind: "small medieval house", site, part: 1 };
  const { needs } = await caringFor(source, { ...snapshot, inventory: [{ name: "dirt", count: 30 }, { name: "crafting_table", count: 1 }] }, 1);
  assert.match(needs.find((need) => need.kind === "home")?.text ?? "", /^you have no house of your own yet, and you carry the 26 full blocks a small home takes \(30 usable\): \{"skill":"build"/u);
});

// Any other step than the one at its door would start a second home, the half-built one kept only as `previous`.
test("a half-built small home of its own gives only the step that finishes it; another player's, or one in another dimension, keeps the offer of a new one (spec 2026-12-24-small-homes D2)", async () => {
  const hint = async (owner: (username: string) => string | undefined, dimension: string) => {
    const { memory, source, snapshot } = rig([]);
    const named = owner(memory.username);
    memory.building.unfinished = { kind: "small europe home", template: "small-home-europe", site: { door: DOOR, facing: "north" }, part: 0, dimension, ...(named === undefined ? {} : { owner: named }) };
    const { needs } = await caringFor(source, snapshot, 1);
    return needs.find((need) => need.kind === "home")?.text ?? "";
  };
  const finish = `you have no house of your own yet: your small home is half built, finish it with {"skill":"build","template":"small-home-europe","x":0,"y":64,"z":2,"own":true}`;
  assert.equal(await hint((username) => username.toUpperCase(), "overworld"), finish);
  assert.equal(await hint(() => undefined, "minecraft:overworld"), finish);
  assert.match(await hint(() => "SomeoneElse", "overworld"), /^you have no house of your own yet: a small home takes 26 /u);
  assert.match(await hint((username) => username, "the_nether"), /^you have no house of your own yet: a small home takes 26 /u);
});

// `get_items` of an item already carried is no next step.
test("a small home whose door or sign is carried is told to hang it, not to get it (spec 2026-12-24-small-homes D2)", async () => {
  const step = `{"skill":"build","template":"small-home-europe","own":true,"x":0,"y":64,"z":2}`;
  for (const { item, family, hung, kind, text } of [
    { item: "oak_door", family: { wooden_door: ["oak_door"] }, hung: false, kind: "home_door", text: `your small home has no door: you carry oak_door, hang it with ${step}` },
    { item: "oak_sign", family: { sign: ["oak_sign"] }, hung: true, kind: "home_sign", text: `your small home has no sign, so nobody else knows it is yours: you carry oak_sign, hang it with ${step}` },
  ]) {
    const { runtime, memory, source, snapshot } = rig([]);
    runtime.itemFamilies = family;
    if (hung) runtime.world.set(DOOR_KEY, "oak_door");
    memory.setHome(smallHome(hung));
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: item, count: 1 }] };
    const { needs } = await caringFor(source, { ...snapshot, inventory: [{ name: item, count: 1 }] }, 1);
    assert.equal(needs.find((need) => need.kind === kind)?.text, text);
  }
});

test("a failed read of the carried parts gives none and a log line (plan 2026-12-23 r62-fixes T4, spec D4)", async () => {
  const { runtime, logs, source, snapshot } = rig();
  failingFences(runtime);
  const { carriedPen } = await caringFor(source, snapshot, 1);
  assert.deepEqual(carriedPen, { fences: 0, gates: 0 });
  assert.ok(logs.some((line) => line.includes(PEN_PARTS_LOG)), `logged: ${logs.join(" | ")}`);
});

// The door line's night ending and the night menu's shut-in (spec 2026-12-24-small-homes D2a): the same scene asked of both.
/** The doorway of the small home at DOOR, lower first. */
const DOORWAY = [DOOR_KEY, "0,65,2"] as const;
const CLOSES = `; tonight ${HOME_SHELTER_FORM} closes it`;
const short = (blocks: number) => `; tonight you need ${blocks} more ${blocks === 1 ? "block" : "blocks"} to close it`;
/** An open wall or roof cell, with the build that fills it: the sentence of the door line and of the night question. */
const breach = (cell: string) => `the wall at ${cell} is open; {"skill":"build","template":"small-home-europe","own":true,"x":0,"y":64,"z":2} fills the wall`;
const open = (cell: string) => `; tonight ${breach(cell)}`;

interface Night {
  /** Cobblestone carried. */
  readonly blocks?: number;
  /** The bot's distance from the door, along x. */
  readonly distance?: number;
  readonly closed?: boolean;
  readonly unloaded?: boolean;
  readonly hung?: boolean;
  readonly day?: boolean;
  readonly players?: BotSnapshot["players"];
  readonly mobs?: BotSnapshot["mobs"];
  readonly hostiles?: BotSnapshot["hostiles"];
  /** Blocks put over the standing home, by cell: air opens a wall, `oak_door` or a torch fills a doorway cell. */
  readonly put?: Readonly<Record<string, string>>;
  readonly unloadedCell?: string;
  /** A shut-in failed earlier tonight. */
  readonly failed?: boolean;
}

/** The small home's walls, floor and roof standing round its room, as its record was built. */
function standingHome(runtime: FakeRuntime): void {
  for (const cell of planTemplate(templateFor("small-home-europe")!, siteAt(DOOR, null, "north"), {}, {}, [], { door: false, sign: false }).cells) {
    if (cell.role !== DIG_ROLE) runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
  }
}

/** A rig at night beside its small home with no door; `doorwayReads` counts the reads of the doorway (its upper cell is in no other). */
function nightRig(night: Night) {
  const made = rig([]);
  const { runtime, memory, snapshot } = made;
  runtime.itemFamilies = { wooden_door: ["oak_door"] };
  runtime.blockKindOverrides = { torch: { fullCube: false } };
  memory.setHome(smallHome(night.hung));
  standingHome(runtime);
  if (night.closed === true) for (const key of DOORWAY) runtime.world.set(key, "oak_planks");
  if (night.unloaded === true) for (const key of DOORWAY) runtime.unloadedCells.add(key);
  if (night.unloadedCell !== undefined) runtime.unloadedCells.add(night.unloadedCell);
  for (const [key, block] of Object.entries(night.put ?? {})) runtime.world.set(key, block);
  const blocks = night.blocks ?? 2;
  runtime.snapshot = {
    ...snapshot, position: { x: 0.5 + (night.distance ?? 3), y: 64, z: 0.5 }, inventory: blocks > 0 ? [{ name: "cobblestone", count: blocks }] : [],
    players: night.players ?? [], mobs: night.mobs ?? [], ...(night.hostiles !== undefined && { hostiles: night.hostiles }),
    clock: night.day === true ? { phase: "day", timeOfDay: 6_000, minutesUntilChange: 5 } : { phase: "night", timeOfDay: 13_000, minutesUntilChange: 5 },
  };
  const reads = () => runtime.cellsRead.filter((cells) => cells.some(({ x, y, z }) => `${x},${y},${z}` === DOORWAY[1])).length;
  const source: OpportunitySource = { ...made.source, shutIn: { boldness: "steady", reserved: () => new Set<string>() }, ...(night.failed === true && { shutInFailed: () => true }) };
  return { ...made, source, doorwayReads: reads };
}

/** The night menu after its read of the home; `marks` takes each correction of the home record it makes. */
async function nightMenu({ runtime, memory, source }: ReturnType<typeof nightRig>, owed?: () => ReturnType<typeof owedToTom>, marks: boolean[] = []) {
  const view = situationView({
    info: { kind: "night", cause: "night", raisedAt: 0 }, snapshot: runtime.snapshot, places: memory.knownPlaces(), objective: null, ordinary: null,
    pushed: false, skills: SKILL_NAMES, boldness: "steady", deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000, ...(source.shutInFailed !== undefined && { shutInFailed: true }),
  });
  return checkShelterOffer(view, { runtime, areas: [], reserved: () => new Set<string>(), ...(owed !== undefined && { owed }), signal: new AbortController().signal, onHomeHung: (_door, _dimension, hung) => { marks.push(hung); } });
}

/** Whether the night menu, after its read of the doorway, lists the shut-in. */
const menuShutsIn = async (scene: ReturnType<typeof nightRig>, owed?: () => ReturnType<typeof owedToTom>): Promise<boolean> =>
  (await nightMenu(scene, owed)).options.some(({ form }) => form === HOME_SHELTER_FORM);

test("an open wall is named in the night question with the build that fills it, the home doorless or hung", async () => {
  for (const [name, night] of [["doorless", {}], ["hung", { hung: true, put: { [DOOR_KEY]: "oak_door", "0,65,2": "oak_door", "-1,64,2": "air" } }]] as const) {
    const view = await nightMenu(nightRig({ put: { "-1,64,2": "air" }, ...night }));
    assert.ok(view.facts.includes(`your small home: ${breach("-1 64 2")}`), `${name}: ${view.facts.join("; ")}`);
    assert.ok(view.options.some(({ form }) => form === SHELTER_FORM), name);
  }
});

/** A menu step: a listed option (`label`) or a hidden one (`text`). */
type MenuStep = { readonly form: string; readonly label?: string; readonly text?: string };

/** The "go home" step: listed as "go home" when the shut-in is not offered, else hidden with its reason. */
const isGoHome = ({ label, text }: MenuStep) => label === "go home" || (text?.startsWith("go home:") ?? false);

/** The form of the "go home" step of a night menu. */
const goHomeWalk = (menu: { readonly options: readonly MenuStep[]; readonly withheld?: readonly MenuStep[] }) =>
  [...menu.options, ...(menu.withheld ?? [])].find(isGoHome)?.form;

/** The menu with the "go home" form set aside: only that form differs between the two menus compared below. */
const withoutGoHomeForm = <T extends { readonly options: readonly MenuStep[]; readonly withheld?: readonly MenuStep[] }>(menu: T) => ({
  ...menu,
  options: menu.options.map((step) => (isGoHome(step) ? { ...step, form: "" } : step)),
  ...(menu.withheld === undefined ? {} : { withheld: menu.withheld.map((step) => (isGoHome(step) ? { ...step, form: "" } : step)) }),
});

test("a home recorded hung whose door is gone: the night menu is the doorless home's, and the record is corrected", async () => {
  for (const [name, night] of [["two blocks", {}], ["one block", { blocks: 1 }], ["a shut-in failed", { failed: true }]] as const) {
    const menu = async (hung: boolean) => {
      const marks: boolean[] = [];
      // What the read was told of the home is spent once the menu is checked.
      const { homeCheck: _spent, ...checked } = await nightMenu(nightRig({ ...night, hung }), undefined, marks);
      return { checked, marks };
    };
    const [gone, doorless] = [await menu(true), await menu(false)];
    // The hidden walk is the one form the two differ in. A home recorded hung walks to its inner cell: its door is gone, that cell
    // is still free floor inside the home. The doorless home walks to its door cell.
    assert.deepEqual([goHomeWalk(gone.checked), goHomeWalk(doorless.checked)], ['{"skill":"go_to","x":0,"y":64,"z":3}', '{"skill":"go_to","x":0,"y":64,"z":2}'], name);
    assert.deepEqual(withoutGoHomeForm(gone.checked), withoutGoHomeForm(doorless.checked), name);
    assert.deepEqual([gone.marks, doorless.marks], [[false], []], name);
  }
});

test("bedtime with a dig running: a hung home whose door is gone has the doorless home's facts, the dig listed", async () => {
  const menu = async (hung: boolean) => {
    const { runtime, memory } = nightRig({ hung });
    const view = situationView({
      info: { kind: "bedtime", cause: "bedtime", raisedAt: 0 }, snapshot: runtime.snapshot, places: memory.knownPlaces(), objective: null, ordinary: null,
      pushed: false, skills: SKILL_NAMES, boldness: "steady", deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000, sheltering: true,
    });
    return checkShelterOffer(view, { runtime, areas: [], reserved: () => new Set<string>(), signal: new AbortController().signal });
  };
  const [gone, doorless] = [await menu(true), await menu(false)];
  assert.ok(gone.options.some(({ form }) => form === HOME_SHELTER_FORM));
  assert.ok(gone.facts.some((fact) => fact.includes("dig_shelter included")), gone.facts.join("; "));
  assert.deepEqual(gone.facts, doorless.facts);
});

/** What the door line says after its step: the night ending, or nothing. */
async function doorLineEnding({ source, runtime }: ReturnType<typeof nightRig>): Promise<string> {
  const { needs } = await caringFor(source, runtime.snapshot, 1);
  const text = needs.find((need) => need.kind === "home_door")?.text ?? "";
  const at = text.indexOf("; tonight");
  return at === -1 ? "" : text.slice(at);
}

const PLAYER_IN_ROOM = [{ username: "Bob", position: { x: 0.5, y: 64, z: 3.5 } }];
const ZOMBIE_IN_DOORWAY = [{ name: "zombie", hostile: true, count: 1, distance: 3, position: { x: 0.5, y: 64, z: 2.5 } }];

for (const [name, night, offered, ending] of [
  ["two blocks for two open cells", {}, true, CLOSES],
  ["a shut-in that failed tonight: the line names the plain dig too", { failed: true }, true, `${CLOSES} (it failed earlier tonight: ${SHELTER_FORM} digs in instead)`],
  ["one block for two open cells", { blocks: 1 }, false, short(1)],
  ["no block for two open cells", { blocks: 0 }, false, short(2)],
  ["no block and the doorway closed", { blocks: 0, closed: true }, true, CLOSES],
  ["no block and the doorway not loaded", { blocks: 0, unloaded: true }, false, short(2)],
  ["a home too far", { distance: 400 }, false, ""],
  ["a player in the room", { players: PLAYER_IN_ROOM }, false, ""],
  ["a zombie in the doorway", { mobs: ZOMBIE_IN_DOORWAY }, false, ""],
  ["a door the record says is hung, standing", { hung: true, put: { [DOOR_KEY]: "oak_door", "0,65,2": "oak_door" } }, false, ""],
  ["a door the record says is hung, gone", { hung: true }, true, CLOSES],
  ["a door the record says is hung, gone, one block", { hung: true, blocks: 1 }, false, short(1)],
  // A hung home not loaded keeps its menu, the stay behind the door (plan 2026-12-25-vg1-homes T1b); the line is a doorless home's.
  ["a door the record says is hung, the doorway not loaded", { hung: true, unloaded: true }, true, ""],
  ["a wall open", { put: { "-1,64,2": "air" } }, false, open("-1 64 2")],
  ["the roof open", { put: { "0,66,3": "air" } }, false, open("0 66 3")],
  ["a wall not loaded", { put: { "-1,64,2": "air" }, unloadedCell: "-1,64,2" }, true, CLOSES],
  ["a door the record does not know", { put: { [DOOR_KEY]: "oak_door", "0,65,2": "oak_door" } }, false, ""],
  ["a door in the upper cell only", { put: { "0,65,2": "oak_door" } }, false, ""],
  ["a torch in the doorway and two blocks", { put: { [DOOR_KEY]: "torch" } }, true, CLOSES],
  ["a torch in the doorway and one block", { blocks: 1, put: { [DOOR_KEY]: "torch" } }, false, short(1)],
  ["a zombie in the room behind a nearer one outside", { mobs: [{ name: "zombie", hostile: true, count: 2, distance: 2, position: { x: 2.5, y: 64, z: 1.5 } }], hostiles: [{ name: "zombie", position: { x: 2.5, y: 64, z: 1.5 } }, { name: "zombie", position: { x: 0.5, y: 64, z: 3.5 } }] }, false, ""],
] as const) test(`the night menu and the door line agree: ${name}`, async () => {
  const scene = nightRig(night);
  assert.equal(await menuShutsIn(scene), offered);
  assert.equal(await doorLineEnding(scene), ending);
});

// A small home built before the roof covered its door (plan 2027-01-01-small-home-door-roof Task 1) has air over it: the
// night menu, the door line and the cover check answer for it as for a home with that cell filled.
for (const filled of [false, true]) {
  const which = filled ? "filled" : "empty";
  test(`the cell over the door ${which}: the night menu offers the shut-in, the door line says it closes the home, no wall is open`, async () => {
    using _covered = coveredStarter();
    // The standing home is built from the covered starter: the empty case opens the cell.
    const night = { put: { "0,66,2": filled ? "oak_planks" : "air" } };
    const view = await nightMenu(nightRig(night));
    assert.ok(view.options.some(({ form }) => form === HOME_SHELTER_FORM), view.facts.join("; "));
    assert.equal(view.facts.some((fact) => fact.startsWith("your small home: ")), false, view.facts.join("; "));
    assert.equal(await doorLineEnding(nightRig(night)), CLOSES);
  });

  test(`the cell over the door ${which}: a bot shut in its home is covered for the night`, async () => {
    using _covered = coveredStarter();
    const r = homeRig();
    for (const key of ["0,64,0", "0,65,0"]) r.runtime.world.set(key, "oak_planks");
    if (filled) r.runtime.world.set("0,66,0", "oak_planks");
    const places = [{ name: "home", detail: "", own: true, house: HOUSE }];
    assert.equal(await coveredForNight(r.runtime, places, centre(INNER)), true);
  });
}

test("the door line reads the doorway only at night, for a close small home with no door", async () => {
  for (const [name, night, reads] of [["by day", { day: true }, 0], ["far", { distance: 400 }, 0], ["a door hung", { hung: true, put: { [DOOR_KEY]: "oak_door", "0,65,2": "oak_door" } }, 0], ["close at night", {}, 1]] as const) {
    const scene = nightRig(night);
    await doorLineEnding(scene);
    assert.equal(scene.doorwayReads(), reads, name);
  }
  const unable = nightRig({});
  const { shutIn: _none, ...without } = unable.source;
  assert.equal(await doorLineEnding({ ...unable, source: without }), "", "a bot that cannot dig_shelter is told of no shut-in");
  assert.equal(unable.doorwayReads(), 0);
});

test("a doorway read that fails leaves the night ending out and keeps the door line, with a log line", async () => {
  const scene = nightRig({});
  const cellsAt = scene.runtime.cellsAt.bind(scene.runtime);
  scene.runtime.cellsAt = (cells) => cells[1]?.y === 65 ? Promise.reject(new Error("[READ_FAILED] no answer")) : cellsAt(cells);
  const { needs } = await caringFor(scene.source, scene.runtime.snapshot, 1);
  const text = needs.find((need) => need.kind === "home_door")?.text ?? "";
  assert.match(text, /^your small home has no door: craft_item makes a oak_door from what you carry, get_items fetches what is short, then/u);
  assert.equal(text.includes("tonight"), false, text);
  assert.ok(scene.logs.some((line) => line.includes("[READ_FAILED]")), scene.logs.join(" | "));
});

test("the goal prompt's door line names the shut-in only for a persona that can dig_shelter", async () => {
  for (const [skills, named] of [[undefined, true], [SKILL_NAMES.filter((name) => name !== "dig_shelter"), false]] as const) {
    const scene = nightRig({});
    const persona = { ...testPersona(), ...(skills === undefined ? {} : { skills }) };
    const { shutIn: _set, ...source } = scene.source;
    const input = await prepareGoalInput(source, scene.runtime.snapshot, persona, () => 0);
    const text = input.caring.find((need) => need.kind === "home_door")?.text ?? "";
    assert.equal(text.endsWith(CLOSES), named, text);
  }
});

const owedToTom = (item: string, count: number) => [{ item, count, partner: "Tom", tradeId: "t1" }];

test("the night menu and the door line leave out stations and owed blocks together", async () => {
  for (const [owed, offered, ending] of [[0, true, CLOSES], [1, false, short(1)]] as const) {
    const scene = nightRig({});
    scene.runtime.itemFamilies = { wooden_door: ["oak_door"], station: ["crafting_table"] };
    scene.runtime.snapshot = { ...scene.runtime.snapshot, inventory: [{ name: "crafting_table", count: 3 }, { name: "cobblestone", count: 2 }] };
    const promised = () => (owed === 0 ? [] : owedToTom("cobblestone", owed));
    assert.equal(await menuShutsIn(scene, promised), offered, `menu, ${owed} owed`);
    assert.equal(await doorLineEnding({ ...scene, source: { ...scene.source, owed: promised } }), ending, `door line, ${owed} owed`);
  }
});

// The door line through the goal input, which builds the real reserved kinds.
for (const [name, blocks, owedCount, shuts, ending] of [
  ["both carried blocks owed", 2, 2, false, short(2)],
  ["one of two owed", 2, 1, false, short(1)],
  ["two of four owed", 4, 2, true, CLOSES],
] as const) test(`blocks owed to a trade are not counted for the doorway, by the door line as by the night menu: ${name}`, async () => {
  const scene = nightRig({ blocks });
  const owed = () => owedToTom("cobblestone", owedCount);
  const { shutIn: _set, ...source } = scene.source;
  const input = await prepareGoalInput({ ...source, owed }, scene.runtime.snapshot, testPersona(), () => 0);
  const text = input.caring.find((need) => need.kind === "home_door")?.text ?? "";
  assert.equal(text.endsWith(ending), true, text);
  assert.equal(await menuShutsIn(scene, owed), shuts);
});

test("the only door and sign carried are owed to a trade: the home's lines say to get one, not to hang it", async () => {
  for (const [item, family, hung, kind] of [["oak_door", "wooden_door", false, "home_door"], ["oak_sign", "sign", true, "home_sign"]] as const) {
    const { runtime, memory, source, snapshot } = rig([]);
    runtime.itemFamilies = { [family]: [item] };
    if (hung) runtime.world.set(DOOR_KEY, "oak_door");
    memory.setHome(smallHome(hung));
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: item, count: 1 }] };
    const { needs } = await caringFor({ ...source, owed: () => owedToTom(item, 1) }, { ...snapshot, inventory: [{ name: item, count: 1 }] }, 1);
    assert.match(needs.find((need) => need.kind === kind)?.text ?? "", new RegExp(`: craft_item makes a ${item} from what you carry, get_items fetches what is short, then `, "u"), kind);
  }
});

test("after the move, with the respawn point still a bed in the small home, the home's needs name that bed", async () => {
  const { runtime, memory, source, snapshot } = rig([]);
  memory.learnPlace({ name: "the small home you built", detail: "door 0 64 2", own: true, house: smallHome(true).house });
  const door = { x: 20, y: 64, z: 20 };
  memory.setHome({ ...smallHome(), door, min: { x: 18, y: 64, z: 18 }, max: { x: 22, y: 67, z: 22 }, house: { template: "medieval-medium", family: "europe", door, facing: "north", materials: {} } });
  const respawn = { kind: "bed" as const, position: { x: 0, y: 64, z: 3 }, distance: 20 };
  runtime.snapshot = { ...runtime.snapshot, respawn };
  const { needs } = await caringFor(source, { ...snapshot, respawn, bedItem: "white_bed" }, 1);
  assert.match(needs.find((need) => need.kind === "home_bed")?.text ?? "", /^your bed is still in your small home at 0 64 2, /u);
  // A carried bed is slept on as it is; one a trade is owed is not hers to place.
  const carrying = { ...snapshot, respawn, bedItem: "white_bed", inventory: [{ name: "red_bed", count: 1, families: ["bed"] }] };
  const line = async (owed: number) => (await caringFor({ ...source, owed: () => (owed === 0 ? [] : owedToTom("red_bed", owed)) }, carrying, 1)).needs.find((need) => need.kind === "home_bed")?.text ?? "";
  assert.match(await line(0), /: you carry a bed, \{"skill":"sleep","home":true\}$/u);
  assert.match(await line(1), /: craft_item makes a white_bed from what you carry, get_items fetches what is short \(\{"skill":"get_items","items":\[\{"item":"white_bed","count":1\}\]\}\), then /u);
});

test("the small home's line and a temporary house's shortfall count only the blocks no trade is owed", async () => {
  const fresh = rig([]);
  const carrying = { ...fresh.snapshot, inventory: [{ name: "dirt", count: 30 }] };
  const { needs } = await caringFor({ ...fresh.source, owed: () => owedToTom("dirt", 10) }, carrying, 1);
  assert.match(needs.find((need) => need.kind === "home")?.text ?? "", /, you carry 20: /u);

  const { runtime, memory, source, snapshot } = rig([]);
  const house = { template: "medieval-small", family: "europe", door: DOOR, facing: "north" as const, materials: { wall: "dirt" } };
  const wall = templateFor("medieval-small")!.palette.wall!;
  memory.learnPlace({ name: "the house you built", detail: "door 0 64 2 facing north", own: true, house });
  standsAsTemporary(runtime, house);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: wall, count: 400 }] };
  const short = async (owed: ReturnType<typeof owedToTom>) => (await caringFor({ ...source, owed: () => owed }, snapshot, 1)).houseFacts.temporaryHouse?.shortfall.map((line) => line.item) ?? [];
  assert.deepEqual(await short([]), []);
  assert.deepEqual(await short(owedToTom(wall, 400)), [wall]);
});

/** A rig whose bot stands at `position`, with the 3-block rise of the small home's door column under it (the dig test of house-facts). */
function digRig(position = { x: 0.5, y: 64, z: 0.5 }) {
  const made = rig();
  const plan = planTemplate(templateFor("small-home-europe")!, chooseSite(position, null));
  for (const y of [64, 65, 66]) made.runtime.world.set(`${plan.site.door.x},${y},${plan.site.door.z}`, "dirt");
  return { ...made, snapshot: { ...made.snapshot, position }, template: templateFor("small-home-europe")! };
}

test("what a build here digs is read where the bot stands: a rise only at a site elsewhere is not counted (plan 2026-12-25 T10, step 2)", async () => {
  const made = rig();
  const template = templateFor("small-home-europe")!;
  // The rise sits at the origin's house; the bot stands 40 blocks away, where a build would dig nothing.
  for (const y of [64, 65, 66]) made.runtime.world.set(`0,${y},2`, "dirt");
  const dig = await digAt(made.source, { ...made.snapshot, position: { x: 40.5, y: 64, z: 40.5 } }, template);
  assert.ok(dig === null || dig?.blocks === 0, JSON.stringify(dig));
});

test("the dig read is kept 60 s and while the bot stays within 16 blocks in its dimension, and re-read past any of the three (plan T10, step 2)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { source, snapshot, template, runtime } = digRig();
  const reads = () => runtime.viewReads.box;
  const first = await digAt(source, snapshot, template);
  const afterFirst = reads();
  await clock.advance(59_000);
  assert.equal(await digAt(source, snapshot, template), first, "59 s later: the kept read");
  assert.equal(reads(), afterFirst, "59 s later: no read");
  await clock.advance(1_000);
  await digAt(source, snapshot, template);
  assert.ok(reads() > afterFirst, "60 s later: re-read");
  const kept = reads();
  await digAt(source, { ...snapshot, position: { ...snapshot.position, x: snapshot.position.x + 15 } }, template);
  assert.equal(reads(), kept, "15 blocks away: the kept read");
  await digAt(source, { ...snapshot, position: { ...snapshot.position, x: snapshot.position.x + 16 } }, template);
  assert.ok(reads() > kept, "16 blocks away: re-read");
  const again = reads();
  const atKept = { ...snapshot, position: { ...snapshot.position, x: snapshot.position.x + 16 } };
  await digAt(source, { ...atKept, dimension: "the_nether" }, template);
  assert.ok(reads() > again, "another dimension at the kept spot: re-read");
});

test("the dig read is kept while the bot's height stays within 1 block, and re-read past it (review 2026-12-25 vg1 r2 #6)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // Under the ground of the house's box at y 50, then on the surface at y 64 and the same x and z: the deep read is not told there.
  const { source, snapshot, template, runtime } = digRig({ x: 0.5, y: 50, z: 0.5 });
  const at = (y: number) => ({ ...snapshot, position: { ...snapshot.position, y } });
  const deep = await digAt(source, at(50), template);
  const kept = runtime.viewReads.box;
  for (const y of [49, 51]) assert.equal(await digAt(source, at(y), template), deep, `1 block from the read, y ${y}: the kept read`);
  assert.equal(runtime.viewReads.box, kept, "no read within 1 block");
  for (const y of [52, 48]) {
    const before = runtime.viewReads.box;
    await digAt(source, at(y), template);
    assert.ok(runtime.viewReads.box > before, `2 blocks from the last read, y ${y}: re-read`);
    await digAt(source, at(50), template);
  }
  const surface = await digAt(source, at(64), template);
  const fresh = digRig({ x: 0.5, y: 64, z: 0.5 });
  assert.deepEqual(surface, await digAt(fresh.source, at(64), template), "what a read made there says");
  assert.notDeepEqual(surface, deep, "not the dig of the other height");
});

test("a failed dig read is logged and left out, and a body lost during it is thrown on (plan T10, step 2)", async () => {
  const failed = digRig();
  failed.runtime.blocksIn = async () => { throw new Error("no box"); };
  assert.equal(await digAt(failed.source, failed.snapshot, failed.template), undefined);
  assert.ok(failed.logs.some((line) => line.includes("could not read what a house here digs")), failed.logs.join("; "));
  const down = digRig();
  down.runtime.blocksIn = async () => { throw new BodyDown(null, new Error("body lost")); };
  await assert.rejects(digAt(down.source, down.snapshot, down.template), BodyDown);
});

