// Tests of the home's light read before goal calls (plan 2026-12-11-l6-light-at-home Task 5, spec D5-D6): its cadence, range, failures, craft clause and cost.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { caringFor } from "./house-opportunities.ts";
import { GameFacts } from "./game-facts.ts";
import { planTemplate } from "../building/plan.ts";
import { classicTemplate, type ClassicSize } from "../building/templates.ts";
import type { HomeRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { McpBotRuntime, type BotSnapshot, type CarriedStack, type CraftingNeeds, type Position, type ProtectedArea, type ToolClient } from "../runtime-client.ts";
import { plotBox, type PlotKind } from "../../../src/world/plots.ts";
import { houseBox } from "../building/house-site.ts";
import { roomBox, roomCells } from "../skills/light-plan.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { AgentMemory, HOME_AREA_READ_MS, HOME_LIGHT_READ_MS } from "./agent-memory.ts";
import { junkHint, neededItems } from "../inventory-room.ts";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const keyOf = ({ x, y, z }: Position) => `${x},${y},${z}`;
const DOOR = at(0, 64, 0);

/** A medieval small house facing north, door at (0, 64, 0): its room is x -1..1, z 1..3 (floor y 63), one grid point. */
function homeOf(size: ClassicSize = "small"): HomeRecord {
  const template = classicTemplate("medieval", size)!;
  const { min, max } = houseBox(planTemplate(template, { door: DOOR, facing: "north" }).batches.flat());
  return { name: "your home", door: DOOR, facing: "north", dimension: "overworld", min, max, house: { size, style: "medieval", door: DOOR, facing: "north", materials: {} } };
}
const HOME = homeOf();
const torches = (count: number): CarriedStack[] => [{ name: "torch", count }];
const isRoomBox = (min: Position, max: Position) => keyOf(min) === keyOf(roomBox(HOME).min) && keyOf(max) === keyOf(roomBox(HOME).max);

/** A unit of the village wall a member reads beside the light: a strip 3 columns wide (its columns and one on each side). */
const isWallStrip = (min: Position, max: Position) => Math.min(max.x - min.x, max.z - min.z) === 2;

interface Rig {
  readonly runtime: FakeRuntime;
  readonly memory: AgentMemory;
  readonly logs: string[];
  /** The light's box reads so far: of the room, and of anything else (the area). */
  reads(): { interior: number; area: number };
  /** One goal call's home refresh at `now` (the monotonic clock), the bot as `bot` says. */
  refresh(bot?: Partial<BotSnapshot>): Promise<void>;
  /** Puts a torch in every cell of the room: the interior is lit. */
  lightRoom(): void;
}

function rig(inventory: CarriedStack[] = torches(12), options: { home?: HomeRecord | null; lightBlock?: string } = {}): Rig {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: at(0, 64, -5), dimension: "overworld", inventory };
  const boxes: { min: Position; max: Position }[] = [];
  const read = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => { boxes.push({ min, max }); return read(min, max); };
  const logs: string[] = [];
  // An invented light block the fake has no data for: it gives light (14, as a torch) only when a test names it.
  if (options.lightBlock !== undefined) runtime.blockKindOverrides = { [options.lightBlock]: { emitLight: 14 } };
  const persona = testPersona({ settings: { ...testPersona().settings, light: { block: options.lightBlock ?? "torch" } } });
  const memory = new AgentMemory({ runtime, log: (line) => logs.push(line), persona }, new Body(runtime, () => undefined, INSTANT_TYPING));
  if (options.home !== null) memory.setHome(options.home ?? HOME);
  return {
    runtime, memory, logs,
    reads: () => ({ interior: boxes.filter(({ min, max }) => isRoomBox(min, max)).length, area: boxes.filter(({ min, max }) => !isRoomBox(min, max) && !isWallStrip(min, max)).length }),
    refresh: (bot = {}) => memory.refreshHome(runtime, { ...runtime.snapshot, ...bot }, monotonicNow()),
    lightRoom: () => { for (const cell of roomCells(HOME)) runtime.world.set(keyOf(cell), "torch"); },
  };
}

/** Moves the installed clock on to `ms` of monotonic time. */
const clockTo = (clock: FakeClock, ms: number) => clock.advance(ms - clock.now(), 1_000);

test("cadence: the room is read once a minute, the area only once the room is lit and every 5 minutes, and a placed light reads both at the next call", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const lights = rig();
  assert.equal(lights.memory.homeLight(), null, "nothing read yet");
  await lights.refresh();
  assert.deepEqual(lights.reads(), { interior: 1, area: 0 }, "the first call reads the room; the area waits for a lit room");
  assert.deepEqual(lights.memory.homeLight(), { interiorUncovered: 1, areaUncovered: null, village: false, block: { name: "torch", count: 12 }, lightBlock: "torch", craft: "" });
  await clockTo(clock, HOME_LIGHT_READ_MS - 1);
  await lights.refresh();
  assert.equal(lights.reads().interior, 1, "59 999 ms: no new read");
  await clockTo(clock, HOME_LIGHT_READ_MS);
  lights.lightRoom();
  await lights.refresh();
  assert.deepEqual(lights.reads(), { interior: 2, area: 1 }, "60 000 ms: the room again; it is lit, so the area is read at once");
  const lit = lights.memory.homeLight();
  assert.equal(lit?.interiorUncovered, 0);
  assert.ok((lit?.areaUncovered ?? -1) > 0, "a plain home's ring has points with no light");
  await clockTo(clock, HOME_LIGHT_READ_MS * 2);
  await lights.refresh();
  assert.deepEqual(lights.reads(), { interior: 3, area: 1 }, "the area keeps its own 5 minutes");
  await clockTo(clock, HOME_LIGHT_READ_MS + HOME_AREA_READ_MS - 1);
  await lights.refresh();
  assert.equal(lights.reads().area, 1, "299 999 ms after the area read: none");
  await clockTo(clock, HOME_LIGHT_READ_MS + HOME_AREA_READ_MS);
  await lights.refresh();
  assert.equal(lights.reads().area, 2, "300 000 ms after the area read: again");
  const before = lights.reads();
  lights.memory.markHomeLightStale();
  await lights.refresh();
  assert.deepEqual(lights.reads(), { interior: before.interior + 1, area: before.area + 1 }, "a stale light reads the room and the area at the next call");
  await lights.refresh();
  assert.deepEqual(lights.reads(), { interior: before.interior + 1, area: before.area + 1 }, "and once");
});

test("a room that gets dark again is read as dark at the next minute and the area is not read while it is", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const lights = rig();
  lights.lightRoom();
  await lights.refresh();
  assert.ok((lights.memory.homeLight()?.areaUncovered ?? -1) > 0);
  for (const cell of roomCells(HOME)) lights.runtime.world.delete(keyOf(cell));
  await clockTo(clock, HOME_LIGHT_READ_MS);
  await lights.refresh();
  assert.equal(lights.memory.homeLight()?.interiorUncovered, 1, "a torch that is gone is read as gone");
  assert.deepEqual(lights.reads(), { interior: 2, area: 1 }, "the area is not read while the room is dark");
});

test("the block count is the bot's at each call, with no new read", async () => {
  const lights = rig(torches(12));
  await lights.refresh();
  await lights.refresh({ inventory: torches(5) });
  assert.deepEqual(lights.memory.homeLight()?.block, { name: "torch", count: 5 });
  assert.equal(lights.reads().interior, 1);
  await lights.refresh({ inventory: [] });
  assert.equal(lights.memory.homeLight()?.block, null, "none carried");
});

test("range: a door 48 blocks away (horizontal) is read, 49 is not and keeps the last result; another dimension is never read", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const far = rig();
  await far.refresh({ position: at(0, 64, -49) });
  assert.deepEqual(far.reads(), { interior: 0, area: 0 }, "49 blocks away: not read");
  assert.equal(far.memory.homeLight(), null);
  const edge = rig();
  await edge.refresh({ position: at(0, 64, -48) });
  assert.equal(edge.reads().interior, 1, "48 blocks away: read");
  const kept = edge.memory.homeLight();
  await clockTo(clock, HOME_LIGHT_READ_MS);
  await edge.refresh({ position: at(0, 64, -49) });
  assert.equal(edge.reads().interior, 1, "out of range at the next read: no read");
  assert.deepEqual(edge.memory.homeLight(), kept, "the last result is kept");
  const nether = rig();
  await nether.refresh({ dimension: "the_nether" });
  assert.deepEqual(nether.reads(), { interior: 0, area: 0 });
  assert.equal(nether.memory.homeLight(), null);
  const none = rig(torches(12), { home: null });
  await none.refresh();
  assert.equal(none.memory.homeLight(), null, "no home record");
});

/** The test home's land: its home plot on the door (region 1) and a pen plot of the same land at (0, 64, -40) (region 2). */
function landRows(): ProtectedArea[] {
  const row = (regionId: number, kind: PlotKind, centre: Position, landId: number | null): ProtectedArea => {
    const box = plotBox(kind, centre);
    return { regionId, label: kind, owner: "Ayla", min: box.min, max: box.max, plot: { kind, centre }, landId, dimension: "overworld" };
  };
  return [row(1, "home", DOOR, null), row(2, "pen", at(0, 64, -40), 1)];
}

test("area: a home with land plots reads the area from the land's reach, 60 blocks from the door and 20 from a plot; the room is not read there (plan 2026-12-22-level6-leftovers-brain Task 7)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const lights = rig();
  lights.memory.areas.push(...landRows());
  lights.lightRoom();
  await lights.refresh();
  assert.deepEqual(lights.reads(), { interior: 1, area: 1 }, "at the door: the lit room and its area");
  await clockTo(clock, HOME_AREA_READ_MS);
  await lights.refresh({ position: at(0, 64, -60) });
  assert.deepEqual(lights.reads(), { interior: 1, area: 2 }, "60 blocks from the door, 13 from the pen plot's box: the area again, the room not");
  assert.equal(lights.memory.lightBlockKept(1), "torch", "the uncovered area is kept from the land's reach");
  await clockTo(clock, HOME_AREA_READ_MS * 2);
  await lights.refresh({ position: at(0, 64, -95) });
  assert.deepEqual(lights.reads(), { interior: 1, area: 3 }, "48 blocks from the pen plot's box: read");
  await clockTo(clock, HOME_AREA_READ_MS * 3);
  await lights.refresh({ position: at(0, 64, -96) });
  assert.deepEqual(lights.reads(), { interior: 1, area: 3 }, "49 blocks from the pen plot's box: not read");
  assert.equal(lights.memory.lightBlockKept(1), null, "beyond the land's reach: nothing kept");
  await lights.refresh({ position: at(0, 64, -60), dimension: "the_nether" });
  assert.deepEqual(lights.reads(), { interior: 1, area: 3 }, "another dimension: the land is not read");
  assert.equal(lights.memory.lightBlockKept(1), null, "another dimension: nothing kept");
});

test("area: a dark room at the door is not read from the land: no area read, and no block kept away from the door (plan 2026-12-22-level6-leftovers-brain Task 7)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const lights = rig();
  lights.memory.areas.push(...landRows());
  await lights.refresh();
  assert.deepEqual(lights.reads(), { interior: 1, area: 0 }, "at the door: the dark room is read, no area");
  await clockTo(clock, HOME_AREA_READ_MS);
  await lights.refresh({ position: at(0, 64, -60) });
  assert.deepEqual(lights.reads(), { interior: 1, area: 0 }, "60 blocks from the door: no area read while the room is dark");
  assert.equal(lights.memory.lightBlockKept(1), null, "away from the door: nothing kept");
});

test("a failed box read or one with unloaded cells keeps the last result and is logged once per streak", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const lights = rig();
  const failures = () => lights.logs.filter((line) => /light of your home/u.test(line)).length;
  await lights.refresh();
  const kept = lights.memory.homeLight();
  assert.equal(kept?.interiorUncovered, 1);
  const good = lights.runtime.blocksIn.bind(lights.runtime);
  lights.runtime.blocksIn = async () => { throw new Error("view_blocks is busy"); };
  lights.lightRoom();
  await clockTo(clock, HOME_LIGHT_READ_MS);
  await lights.refresh();
  await clockTo(clock, HOME_LIGHT_READ_MS * 2);
  await lights.refresh();
  assert.deepEqual(lights.memory.homeLight(), kept, "a failed read keeps the last result");
  assert.equal(failures(), 1, "two failures in a row: one line");
  lights.runtime.blocksIn = good;
  lights.runtime.world.set(keyOf(roomCells(HOME)[0]!), "unloaded");
  await clockTo(clock, HOME_LIGHT_READ_MS * 3);
  await lights.refresh();
  assert.deepEqual(lights.memory.homeLight(), kept, "an unloaded cell in the room keeps the last result too");
  assert.equal(failures(), 1, "the unloaded read joins the streak");
  lights.runtime.world.set(keyOf(roomCells(HOME)[0]!), "torch");
  await clockTo(clock, HOME_LIGHT_READ_MS * 4);
  await lights.refresh();
  assert.equal(lights.memory.homeLight()?.interiorUncovered, 0, "a good read replaces the result");
  lights.runtime.blocksIn = async () => { throw new Error("again"); };
  await clockTo(clock, HOME_LIGHT_READ_MS * 5);
  await lights.refresh();
  assert.equal(failures(), 2, "a new streak logs again");
});

test("a box read that answers fewer cells than the box (a chunk not loaded) is no read", async () => {
  const lights = rig();
  const good = lights.runtime.blocksIn.bind(lights.runtime);
  lights.runtime.blocksIn = async (min, max) => {
    const read = await good(min, max);
    const blocks = new Map(read.blocks);
    blocks.delete(keyOf(roomCells(HOME)[0]!));
    return { ...read, blocks };
  };
  await lights.refresh();
  assert.equal(lights.memory.homeLight(), null, "no first result from a read with a cell missing");
  assert.equal(lights.logs.filter((line) => /light of your home/u.test(line)).length, 1);
});

test("area on a village's land: the bot's farm joined to the village's home by contact is read from its land's reach, 70 blocks from the door (plan 2026-12-23-collab-s5-walls T1)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const lights = rig();
  const plot = (regionId: number, kind: PlotKind, centre: Position, owner: string): ProtectedArea => {
    const box = plotBox(kind, centre);
    return { regionId, label: kind, owner, min: box.min, max: box.max, plot: { kind, centre }, landId: regionId, dimension: "overworld" };
  };
  lights.memory.areas.push(plot(1, "home", DOOR, "Ayla"), { ...plot(2, "home", at(0, 64, -21), "Dirk"), village: true }, plot(3, "farm", at(0, 64, -38), "Ayla"));
  lights.lightRoom();
  await lights.refresh();
  assert.equal(lights.memory.homeLight()?.village, true, "the home's land holds a village row");
  assert.deepEqual(lights.reads(), { interior: 1, area: 1 }, "at the door: the lit room and its area");
  await clockTo(clock, HOME_AREA_READ_MS);
  await lights.refresh({ position: at(0, 64, -80) });
  assert.deepEqual(lights.reads(), { interior: 1, area: 2 }, "80 blocks from the door, 36 from the bot's farm: read (the old reach from the door's plot alone, 70 blocks, would not be)");
});

const craftOf = (answer: Partial<CraftingNeeds> | "throws") => async (): Promise<CraftingNeeds> => {
  if (answer === "throws") throw new Error("planner down");
  return { status: "ready", missing: [], ...answer };
};

test("the craft clause when no torch is carried: ready, the missing materials, or no way; asked once per read, never while one is carried", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  for (const [answer, clause] of [
    [{ status: "ready" }, "craft_item torch makes 1 from what you carry"],
    [{ status: "missing_materials", missing: [{ item: "coal", count: 1 }] }, `{"skill":"get_items","items":[{"item":"torch","count":1}]} gets the 1 coal and makes them`],
    [{ status: "missing_materials", missing: [{ item: "coal", count: 1 }, { item: "stick", count: 2 }] }, `{"skill":"get_items","items":[{"item":"torch","count":1}]} gets the 1 coal, 2 stick and makes them`],
    [{ status: "missing_materials", missing: [] }, "you carry no torch"],
    [{ status: "planner_failed" }, "you carry no torch"],
    [{ status: "uncraftable" }, "you carry no torch"],
    ["throws", "you carry no torch"],
  ] as const) {
    const lights = rig([]);
    const asked: unknown[] = [];
    lights.runtime.craftingNeeds = async (items) => { asked.push(items); return craftOf(answer)(); };
    await lights.refresh();
    await lights.refresh();
    const facts = lights.memory.homeLight();
    assert.equal(facts?.block, null);
    assert.equal(facts?.craft, clause, JSON.stringify(answer));
    assert.deepEqual(asked, [[{ item: "torch", count: 1 }]], "the count the zone needs, asked once for two calls inside one read");
  }
  const carried = rig(torches(3));
  let asked = 0;
  carried.runtime.craftingNeeds = async () => { asked += 1; return craftOf({})(); };
  await carried.refresh();
  assert.equal(asked, 0, "a torch is carried: no craft read");
  assert.equal(carried.memory.homeLight()?.craft, "", "no craft clause");
});

test("torches used up between two reads: the craft clause is worked out at the next call, not a minute later", async () => {
  const lights = rig(torches(3));
  lights.runtime.craftingNeeds = craftOf({ status: "ready" });
  await lights.refresh();
  assert.equal(lights.memory.homeLight()?.craft, "", "a torch is carried: no craft clause");
  await lights.refresh({ inventory: [] });
  assert.equal(lights.reads().interior, 1, "no new read");
  assert.equal(lights.memory.homeLight()?.craft, "craft_item torch makes 1 from what you carry");
});

// The ready clause names craft_item: that step makes the torch from the carried coal and stick, spending them, collecting nothing.
test("the craft clause for a ready torch names craft_item, and that step makes the torch from the carried coal and stick", async () => {
  const lights = rig([]);
  lights.runtime.craftingNeeds = craftOf({ status: "ready" });
  await lights.refresh();
  const clause = lights.memory.homeLight()?.craft ?? "";
  const skill = /^(craft_item|get_items) /u.exec(clause)?.[1];
  assert.equal(skill, "craft_item", clause);
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { torch: { makes: 4, needs: [{ item: "coal", count: 1 }, { item: "stick", count: 1 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No coal_ore within 64 blocks.";
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "coal", count: 1 }, { name: "stick", count: 1 }] };
  const result = await runStep(stepSchema.parse({ skill, item: "torch", count: 1 }), { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok((runtime.snapshot.inventory.find((stack) => stack.name === "torch")?.count ?? 0) >= 1, "the step makes at least one torch (the game yields the recipe's multiple; the fake adds the count asked)");
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "coal")?.count ?? 0, 0);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "stick")?.count ?? 0, 0);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 0);
});

test("the zone read runs the runtime's own methods on the runtime itself, so a lost session it meets is recorded there", async () => {
  // A method run on a stand-in object would write its reconnect state (client, lost) to the stand-in, which is thrown away.
  const lights = rig();
  const receivers: unknown[] = [];
  lights.runtime.protectedRegions = async function (this: unknown) { receivers.push(this); return []; };
  await lights.refresh();
  assert.equal(lights.memory.homeLight()?.interiorUncovered, 1, "the read was made");
  assert.ok(receivers.length > 0);
  assert.ok(receivers.every((receiver) => receiver === lights.runtime), "every call of the read has the runtime as `this`");
});

test("the light block's kind is asked once per memory, whatever the reads", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const lights = rig();
  const asked: (readonly string[])[] = [];
  const kinds = lights.runtime.blockKinds.bind(lights.runtime);
  lights.runtime.blockKinds = async (names) => { asked.push(names); return kinds(names); };
  await lights.refresh();
  await clockTo(clock, HOME_LIGHT_READ_MS);
  await lights.refresh();
  assert.equal(lights.reads().interior, 2, "two reads");
  assert.deepEqual(asked, [["torch"]]);
});

test("a light block that gives too little light (or none) is no read: logged, no need", async () => {
  const lights = rig([{ name: "cobblestone", count: 4 }]);
  const persona = testPersona();
  const weak = new AgentMemory({ runtime: lights.runtime, log: (line) => lights.logs.push(line), persona: { ...persona, settings: { ...persona.settings, light: { block: "cobblestone" } } } }, new Body(lights.runtime, () => undefined, INSTANT_TYPING));
  weak.setHome(HOME);
  await weak.refreshHome(lights.runtime, lights.runtime.snapshot, monotonicNow());
  assert.equal(weak.homeLight(), null);
  assert.ok(lights.logs.some((line) => /light of your home/u.test(line) && /cobblestone/u.test(line)), lights.logs.join("\n"));
});

test("one area read of a small house with no other area costs the counted number of view_blocks calls, and the read gives the hint", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const lights = rig();
  let viewBlocks = 0;
  const client: ToolClient = { close: async () => {}, callTool: async ({ name }) => {
    if (name === "view_blocks") viewBlocks += 1;
    return { structuredContent: { response: { format: "json", data: { result: { blocks: { box: null, find: null } } } } } };
  } };
  const mcp = McpBotRuntime.over(client, "Ayla");
  const good = lights.runtime.blocksIn.bind(lights.runtime);
  // The runtime's own slicing counts the calls; the fake answers the cells.
  lights.runtime.blocksIn = async (min, max) => {
    if (!isRoomBox(min, max)) await mcp.blocksIn(min, max);
    return good(min, max);
  };
  lights.lightRoom();
  await lights.refresh();
  assert.ok((lights.memory.homeLight()?.areaUncovered ?? -1) > 0, lights.logs.join("\n"));
  assert.equal(viewBlocks, AREA_READ_VIEW_BLOCKS, "view_blocks calls of one area read of the ring of 8 around the small house");
});

/** Counted 2026-12-12 on this test's first run: 18 slices (the plan's estimate was 18: 3 x 3 columns, 2 slices high). */
const AREA_READ_VIEW_BLOCKS = 18;

function caringSource(runtime: FakeRuntime, memory: AgentMemory) {
  return { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: "self" };
}

test("caringFor gives the light need once the home is read: the inside line, then the area line after a lit room", async () => {
  const lights = rig();
  const lineOf = async (inventory: CarriedStack[] = torches(12)) => {
    const snapshot = { ...lights.runtime.snapshot, inventory };
    return (await caringFor(caringSource(lights.runtime, lights.memory), snapshot, 1)).needs.find((need) => need.kind === "home_light");
  };
  const inside = await lineOf();
  assert.match(inside?.text ?? "", /^your home has no light inside: .*\{"skill":"light_zone","zone":"interior"\} places your torch \(you carry 12\)$/u, "the exact texts are the finder tests'");
  assert.equal(inside?.urgency, 0.55);
  lights.lightRoom();
  lights.memory.markHomeLightStale();
  const area = await lineOf();
  assert.match(area?.text ?? "", /^\d+ spots of your home's area have no light near them: monsters can spawn there in the dark; \{"skill":"light_zone","zone":"area"\} places your torch \(you carry 12\)$/u);
  assert.equal(area?.urgency, 0.45);
  const none = rig(torches(12), { home: null });
  assert.equal((await caringFor(caringSource(none.runtime, none.memory), none.runtime.snapshot, 1)).needs.some((need) => need.kind === "home_light"), false, "no home, no light need");
  const bare = rig([]);
  bare.runtime.craftingNeeds = craftOf({ status: "ready" });
  const { needs } = await caringFor(caringSource(bare.runtime, bare.memory), bare.runtime.snapshot, 1);
  assert.equal(needs.find((need) => need.kind === "home_light")?.text, "your home has no light inside: monsters can spawn in it in the dark; craft_item torch makes 1 from what you carry", "no torch carried: the craft clause");
});

test("lightBlockKept: the light block is kept at the home while the raised need shows, at the weight that shows it; not at a low weight, not far from home (plan 2026-12-11-l6-light-at-home-a1 Task 11)", async () => {
  const near = rig();
  await near.refresh();
  assert.equal(near.memory.lightBlockKept(1), "torch", "the unlit room, the neutral weight: kept");
  assert.equal(near.memory.lightBlockKept(0.5), null, "the same need at a low caring weight: not shown, not kept");
  const far = rig();
  await far.refresh({ position: at(0, 64, -100) });
  assert.equal(far.memory.lightBlockKept(1), null, "far from the home: no read there, nothing kept");
});

test("lightBlockKept: a read taken at the home is dropped out of range, out of its dimension, and returns at the home (plan 2026-12-11-l6-light-at-home-a1 Task 11)", async () => {
  const bot = rig();
  await bot.refresh();
  assert.equal(bot.memory.lightBlockKept(1), "torch", "at the home: kept");
  await bot.refresh({ position: at(0, 64, -100) });
  assert.equal(bot.memory.lightBlockKept(1), null, "far: the read at the home is no longer kept");
  await bot.refresh({ position: at(0, 64, -5), dimension: "the_nether" });
  assert.equal(bot.memory.lightBlockKept(1), null, "in the nether, at the home's coordinates: not kept");
  await bot.refresh();
  assert.equal(bot.memory.lightBlockKept(1), "torch", "back at the home in the overworld: kept again");
});

test("lightBlockKept: the bounds of the inside need (0.4 / 0.55) and of the area need (0.4 / 0.45) at the weight (plan 2026-12-11-l6-light-at-home-a1 Task 11)", async () => {
  const inside = rig();
  await inside.refresh();
  assert.equal(inside.memory.lightBlockKept(0.73), "torch", "inside: 0.73 x 0.55 = 0.4015, shown");
  assert.equal(inside.memory.lightBlockKept(0.72), null, "inside: 0.72 x 0.55 = 0.396, not shown");
  const area = rig();
  area.lightRoom();
  await area.refresh();
  assert.equal(area.memory.lightBlockKept(0.89), "torch", "area: 0.89 x 0.45 = 0.4005, shown");
  assert.equal(area.memory.lightBlockKept(0.88), null, "area: 0.88 x 0.45 = 0.396, not shown");
});

test("lightBlockKept: both counts 0 (room and area lit) -> null, and the junk hint still lists the torches as before (plan 2026-12-11-l6-light-at-home-a1 Task 11, control 4)", async () => {
  const bot = rig();
  bot.lightRoom();
  // A torch in every cell of the box round the house: the area read finds no unlit point.
  for (let x = HOME.min.x - 8; x <= HOME.max.x + 8; x += 1) for (let y = HOME.min.y - 2; y <= HOME.max.y + 2; y += 1) for (let z = HOME.min.z - 8; z <= HOME.max.z + 8; z += 1) bot.runtime.world.set(keyOf(at(x, y, z)), "torch");
  await bot.refresh();
  const light = bot.memory.homeLight();
  assert.equal(light?.interiorUncovered, 0, "the room is lit: count 0");
  assert.equal(light?.areaUncovered, 0, "the area is lit: count 0");
  assert.equal(bot.memory.lightBlockKept(1), null, "both counts 0: nothing kept");
  const { snapshot } = bot.runtime;
  assert.match(junkHint(snapshot, neededItems(snapshot, {})), /torch/u, "the torches are listed as junk, as before the change");
});

test("lightBlockKept: the persona's light block is the one kept: lantern is kept, torch is not (plan 2026-12-11-l6-light-at-home-a1 Task 11, test 7)", async () => {
  const bot = rig(torches(12), { lightBlock: "lantern" });
  await bot.refresh();
  assert.equal(bot.memory.lightBlockKept(1), "lantern", "the persona's block is kept");
  assert.notEqual(bot.memory.lightBlockKept(1), "torch", "the torch is not kept under a lantern persona");
});

/** The village's rows of the test home's land: the home (region 1), a village home (region 2) and a farm of the same owner (region 3). */
function villageRows(): ProtectedArea[] {
  const row = (regionId: number, kind: PlotKind, centre: Position, owner: string): ProtectedArea => {
    const box = plotBox(kind, centre);
    return { regionId, label: kind, owner, min: box.min, max: box.max, plot: { kind, centre }, landId: regionId, dimension: "overworld" };
  };
  return [row(1, "home", DOOR, "Ayla"), { ...row(2, "home", at(0, 64, -21), "Dirk"), village: true }, row(3, "farm", at(0, 64, -38), "Ayla")];
}

/** The `village_unlit` notes the runtime saved, in order, with their lists (plan 2026-12-23-collab-s5-walls Task 2). */
function unlitNotes(runtime: FakeRuntime): { spots: Position[]; noPlace: Position[] }[] {
  const prefix = "brain memory: village_unlit ";
  return runtime.notes.filter(({ context }) => context.startsWith(prefix)).map(({ context }) => JSON.parse(context.slice(prefix.length)) as { spots: Position[]; noPlace: Position[] });
}

test("village_unlit: a member's area read saves its unlit spots once per change of the lists (plan 2026-12-23-collab-s5-walls Task 2)", async () => {
  const lights = rig();
  lights.memory.areas.push(...villageRows());
  lights.lightRoom();
  await lights.refresh();
  await flush();
  const [first] = unlitNotes(lights.runtime);
  assert.equal(unlitNotes(lights.runtime).length, 1, "the area read of a member saves one note");
  assert.equal(first?.spots.length, lights.memory.homeLight()?.areaUncovered, "the note's spots are the uncovered points the area read counted");
  assert.ok((first?.spots.length ?? 0) > 0, "the plain home's ring has spots with no light");
  lights.memory.markHomeLightStale();
  await lights.refresh();
  await flush();
  assert.equal(unlitNotes(lights.runtime).length, 1, "the same lists again: no second note");
  lights.runtime.world.set(keyOf(first!.spots[0]!), "torch");
  lights.memory.markHomeLightStale();
  await lights.refresh();
  await flush();
  const notes = unlitNotes(lights.runtime);
  assert.equal(notes.length, 2, "a torch on a spot changes the lists: a second note");
  assert.ok(!notes[1]!.spots.some((spot) => keyOf(spot) === keyOf(first!.spots[0]!)), "the second note no longer lists the spot the torch took");
});

test("village_unlit: a home off every village's land saves no note; its area is read all the same", async () => {
  const lights = rig();
  lights.lightRoom();
  await lights.refresh();
  assert.deepEqual(lights.reads(), { interior: 1, area: 1 }, "the area is read");
  assert.deepEqual(unlitNotes(lights.runtime), [], "no village, no note");
});

test("village_unlit: a failed area read saves nothing and keeps the last result (plan 2026-12-23-collab-s5-walls Task 2)", async () => {
  const lights = rig();
  lights.memory.areas.push(...villageRows());
  lights.lightRoom();
  await lights.refresh();
  await flush();
  assert.equal(unlitNotes(lights.runtime).length, 1);
  const kept = lights.memory.homeLight();
  const good = lights.runtime.blocksIn.bind(lights.runtime);
  lights.runtime.blocksIn = async (min, max) => { if (!isRoomBox(min, max)) throw new Error("view_blocks is busy"); return good(min, max); };
  lights.memory.markHomeLightStale();
  await lights.refresh();
  await flush();
  assert.equal(unlitNotes(lights.runtime).length, 1, "the failed read saves no note");
  assert.deepEqual(lights.memory.homeLight(), kept, "and keeps the last result");
});

test("village_unlit: a member's area read with a cell not loaded saves no note and leaves the area count unread (plan 2026-12-23-collab-s5-walls Task 2)", async () => {
  const lights = rig();
  lights.memory.areas.push(...villageRows());
  lights.lightRoom();
  const good = lights.runtime.blocksIn.bind(lights.runtime);
  // The area's read answers one cell fewer than its box holds: a chunk the game did not load (the counting reads it as unread).
  lights.runtime.blocksIn = async (min, max) => {
    const read = await good(min, max);
    if (isRoomBox(min, max)) return read;
    return { ...read, blocks: new Map([...read.blocks].slice(1)) };
  };
  await lights.refresh();
  await flush();
  assert.ok(lights.logs.some((line) => /1 cells of the area are not loaded/u.test(line)), "the read is refused by the unread count, not by the zone read");
  assert.equal(lights.memory.homeLight()?.areaUncovered, null, "the area with an unloaded cell is not counted");
  assert.deepEqual(unlitNotes(lights.runtime), [], "no note for an area that was not read whole");
});
