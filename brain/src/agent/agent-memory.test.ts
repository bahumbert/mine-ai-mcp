// Tests of what the agent remembers: places, farms, notes of earlier runs, and the activity time the goal tier sees.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { recallWallBuilt } from "../apart-notes.ts";
import { readOnce } from "./start-reads.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { memoryNote, recall, type KnownFarm, type KnownHerd, type KnownPen, type PenCensus } from "../memory.ts";
import { plotBox } from "../../../src/world/plots.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { findOpportunities } from "../opportunities.ts";
import { areaKey, type BotSnapshot, type KnownContainer, type Position, type ProtectedArea, type SignClaimFact } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { villageRowsSeenBy } from "../testing-land.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, testPersona, until } from "../testing.ts";
import { AgentMemory, HOME_AREA_READ_MS } from "./agent-memory.ts";
import { cellsIn, DIM, EAST_WALL, HOME, HOST, MEMBER_HOME, plotRow, wallUp, world } from "../village/wall-fixtures.test.ts";
import { wallSite } from "../village/wall-site.ts";
import { herdsOf, learnHerd } from "./herd-store.ts";
import { keepNoteIds } from "../test-support/fake-note-ids.ts";
import { FENCED, cowsRead, fencedRuntime, holdQueue, penMemory } from "./pen-census-fixtures.test.ts";
import { censusNow } from "./pen-census.ts";
import { opportunitiesFor } from "./house-opportunities.ts";
import { queryBotData } from "../../../src/actions/query-bot-data/query-bot-data.ts";
import { QUERY_BOT_DATA_MAX_ROWS } from "../../../src/bot-data/query-result.ts";
import { temporaryBotData } from "../../../src/test-support/bot-data.js";
import { say, agentFor, journaledAgent, clockedAgentFor, clockedJournaledAgent, clockUntil } from "./agent-fixtures.test.ts";

/** Moves the installed clock on to `ms` of monotonic time (the clock only goes forward: a case that starts again makes its own clock). */
async function clockTo(clock: FakeClock, ms: number): Promise<void> {
  await clock.advance(ms - clock.now(), 1_000);
}

// T9 (plan 2026-11-29-build-engine-stages-order-registry-a1): an unfinished wall is named by its start, not a door.
test("an unfinished wall is named in the places by its start, and its step resumes it", () => {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  memory.building.unfinished = { kind: "stone wall", template: "stone-wall", structure: "wall", site: { door: { x: 10, y: 64, z: 3 }, facing: "east" }, part: 1, prepared: true, materials: {} };
  const place = memory.knownPlaces().find((known) => known.name === "your unfinished stone wall");
  assert.equal(place?.detail, 'start 10 64 3; {"skill":"build","structure":"wall","template":"stone-wall","x":10,"y":64,"z":3,"facing":"east"} walks there and goes on with it');
});

test("a second shelter replaces the first: one hole is kept, and no place line names it", async () => {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  memory.rememberShelter({ x: 0, y: 64, z: 0, depth: 3, roofed: true });
  memory.rememberShelter({ x: 9, y: 70, z: -4, depth: 2, roofed: false });
  const { at, ...kept } = memory.shelter!;
  assert.deepEqual(kept, { x: 9, y: 70, z: -4, depth: 2, roofed: false });
  assert.ok(Number.isFinite(Date.parse(at)), "stamped with a wall-clock time");
  await until(() => runtime.notes.length === 2);
  assert.ok(runtime.notes.every((note) => note.context.startsWith("brain memory: shelter ")), "saved as shelter notes");
  assert.deepEqual(memory.knownPlaces(), []);
  // One shelter note per bot: the older note is deleted once the newer one is saved, never the newer one.
  const deletes = () => runtime.submitted.filter((call) => call.tool === "note_delete").map((call) => call.input.note_ids);
  await until(() => deletes().length > 0);
  assert.ok(deletes().every((ids) => JSON.stringify(ids) === "[1]"), `deleted ${JSON.stringify(deletes())}`);
});

const BUILDER = { loves: "building", likes: "farming", dislikes: "mob_combat", hates: "mining" } as const;

test("the persona journal keeps every preference and omits empty feelings", (t) => {
  const { events } = journaledAgent(t, new FakeRuntime(), {
    preferences: { loves: ["building", "farming"], likes: [], dislikes: ["mining"], hates: [] },
  });
  const entry = events.find((event) => event.kind === "persona");
  assert.deepEqual(entry?.kind === "persona" ? entry.preferences : null, { loves: ["building", "farming"], dislikes: ["mining"] });
});

test("the persona journal says whether family-safe chat is on", (t) => {
  const chatSafetyOf = (settings: Partial<ReturnType<typeof testPersona>["settings"]>) => {
    const { events } = journaledAgent(t, new FakeRuntime(), { settings: { ...testPersona().settings, ...settings } });
    const entry = events.find((event) => event.kind === "persona");
    return entry?.kind === "persona" ? entry.chatSafety : undefined;
  };
  assert.equal(chatSafetyOf({}), true);
  assert.equal(chatSafetyOf({ chatSafety: false }), false);
});

test("farm near time counts sampled intervals and leaves gaps and dimensions far or unknown", async () => {
  const farm: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: -1, y: 63, z: -1 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", state: { planted: 8, ripe: 0, empty: 0 } };
  const cases = [
    { name: "two near readings within the gap count near", samples: [[0, 10], [1.5, 30]], near: 1.5, unknown: 0 },
    { name: "a 6-min step near the farm counts near", samples: Array.from({ length: 13 }, (_, i) => [i / 2, 40]), near: 6, unknown: 0 },
    { name: "a 6-min step 300 blocks away counts far", samples: Array.from({ length: 13 }, (_, i) => [i / 2, i === 0 || i === 12 ? 10 : 300]), near: 0, unknown: 0 },
    { name: "a gap with no sample is not near", samples: [[0, 10], [20, 10]], near: 0, unknown: 20 },
    { name: "a reading far from the farm counts nothing near", samples: [[0, 10], [1, 300]], near: 0, unknown: 0 },
    { name: "a reading in another dimension is far", samples: [[0, 10], [1, 10]], dimension: "the_nether", near: 0, unknown: 0 },
    { name: "reach is horizontal and relative to the negative chunk centre", samples: [[0, 120], [1, 120]], near: 1, unknown: 0 },
    { name: "a gap at the limit counts near", samples: [[0, 10], [2, 30]], near: 2, unknown: 0 },
  ];
  for (const row of cases) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = new FakeRuntime();
    const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
    memory.learnFarm(farm);
    for (const [minutes, distance] of row.samples) {
      await clockTo(clock, minutes! * 60_000);
      memory.notePosition({ x: -8 + distance!, y: 200, z: -8 }, row.dimension ?? "overworld", minutes! * 60_000);
    }
    assert.deepEqual(memory.nearMinutes(farm), { near: row.near, unknown: row.unknown, since: row.samples.at(-1)![0] }, row.name);
  }
});

test("a stage-less tend keeps no old estimate, restarts the tally and leaves missing time unknown", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const farm: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 0, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", firstRipeIn: 30, state: { planted: 8, ripe: 0, empty: 0 } };
  memory.learnFarm(farm);
  memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", 0);
  await clockTo(clock, 60_000);
  memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", 60_000);
  assert.equal(memory.nearMinutes(farm)?.near, 1);
  const tended = { ...farm, firstRipeIn: undefined, tendedAt: "t1" };
  memory.learnFarm(tended);
  assert.deepEqual(memory.nearMinutes(memory.farms[0]!), { near: 0, unknown: 0, since: 0 });
  assert.equal(memory.farms[0]?.firstRipeIn, undefined, "replacement keeps no first-ripe estimate");
  await clockTo(clock, 210_000);
  assert.deepEqual(memory.nearMinutes(memory.farms[0]!), { near: 0, unknown: 2.5, since: 2.5 }, "a long unsampled tail is unknown");
  const old = memory.farms[0]!;
  runtime.notes = [memoryNote({ kind: "farm", farm })];
  const restarted = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  await restarted.recallMemory();
  restarted.notePosition({ x: 8, y: 64, z: 8 }, "overworld", 210_000);
  assert.equal(restarted.nearMinutes(restarted.farms[0]!), null, "restart after the tend gives unknown");
  memory.learnFarm({ ...farm, dimension: undefined });
  assert.equal(memory.nearMinutes(memory.farms[0]!), null, "a farm with no dimension gives unknown");
  for (let i = 1; i <= 4; i++) memory.learnFarm({ ...farm, centre: { ...farm.centre, x: i * 20 } });
  assert.equal(memory.farms.length, 4);
  assert.equal(memory.nearMinutes(old), null, "a trimmed farm's tally is dropped");
});

test("after a release and a restart, recall names no farm of the old land and keeps the farm beside it", async () => {
  const runtime = new FakeRuntime();
  const farmAt = (x: number): KnownFarm => ({ crop: "wheat_seeds", size: 3, centre: { x, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", state: { planted: 8, ripe: 0, empty: 0 } });
  const old = { x: 0, y: 64, z: 0 };
  runtime.notes = [
    memoryNote({ kind: "farm", farm: farmAt(17) }),
    memoryNote({ kind: "farm", farm: farmAt(30) }),
    memoryNote({ kind: "haul", oldDoor: old, carried: [], released: { doors: [old], centres: [old, { x: 17, y: 64, z: 0 }] } }),
  ];
  const restarted = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  await restarted.recallMemory();
  assert.deepEqual(restarted.farms.map((farm) => farm.centre.x), [30]);
});

test("after a release and a restart, set_home names no house of the old land: its home and its noted place are not recalled", async () => {
  const runtime = new FakeRuntime();
  const old = { x: 0, y: 64, z: 0 };
  const oldHome: HomeRecord = { ...homeA, door: old, house: { ...homeA.house, door: old, dimension: "overworld" } };
  const oldPlace: KnownPlace = { name: "the old house", detail: "door 0 64 0 facing north", own: true, house: oldHome.house };
  runtime.notes = [
    memoryNote({ kind: "home", home: oldHome }),
    memoryNote({ kind: "place", place: oldPlace }),
    memoryNote({ kind: "haul", oldDoor: old, carried: [], released: { doors: [old], centres: [old] } }),
  ];
  const restarted = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  await restarted.recallMemory();
  assert.equal(restarted.home, null);
  assert.deepEqual(restarted.places.filter((place) => place.house !== undefined), []);
});

test("a cancelled tend keeps all 25 near-minutes and the next reading continues that tally", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const farm: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 0, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", firstRipeIn: 30, paceFresh: true, state: { planted: 8, ripe: 0, empty: 0, stage: 3, ripeAge: 7 } };
  memory.learnFarm(farm);
  for (let minute = 0; minute <= 25; minute += 1) {
    await clockTo(clock, minute * 60_000);
    memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", clock.now());
  }
  memory.learnFarm({ ...farm, paceFresh: false });
  const cancelled = memory.farms[0]!;
  assert.deepEqual(memory.nearMinutes(cancelled), { near: 25, unknown: 0, since: 25 });
  assert.equal(cancelled.paceFresh, false);
  await clock.advance(60_000, 1_000);
  memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", clock.now());
  assert.deepEqual(memory.nearMinutes(cancelled), { near: 26, unknown: 0, since: 26 });
  assert.equal(memory.nearMinutes(farm), null, "only the current farm object owns the tally");
});

test("a tend cannot reuse a position read before a long gap as a fresh near baseline", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", 0);
  await clockTo(clock, 119_000);
  const farm: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 0, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", state: { planted: 8, ripe: 0, empty: 0 } };
  memory.learnFarm(farm);
  await clock.advance(60_000, 1_000);
  memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", clock.now());
  assert.deepEqual(memory.nearMinutes(farm), { near: 0, unknown: 1, since: 1 });
});

test("a tend after the reminder removes it and restarts the sampled tally", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "wooden_hoe", count: 1 }] };
  runtime.dropSources = { wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }] };
  runtime.tendBefore = { "wheat age 4": 6, "wheat age 7 ripe": 2 };
  runtime.tendAfter = { crops: { "wheat age 4": 6, "wheat age 0": 2 }, emptyFarmland: 0, dryFarmland: 0, ripeAge: { wheat: 7 }, water: 1 };
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, body);
  const at = new Date().toISOString();
  memory.learnFarm({ crop: "wheat_seeds", size: 3, centre: { x: 0, y: 63, z: 0 }, madeAt: at, tendedAt: at, dimension: runtime.snapshot.dimension, firstRipeIn: 30, state: { planted: 8, ripe: 0, empty: 0, stage: 2, ripeAge: 7 } });
  memory.notePosition(runtime.snapshot.position, runtime.snapshot.dimension, clock.now());
  for (let minute = 1; minute <= 30; minute++) {
    await clock.advance(60_000, 60_000);
    memory.notePosition(runtime.snapshot.position, runtime.snapshot.dimension, clock.now());
  }
  const hints = () => findOpportunities({
    now: Date.now(), snapshot: runtime.snapshot, farms: memory.farms, nearMinutes: (farm) => memory.nearMinutes(farm),
    unfinished: null, ownHome: true, temporaryHouse: null,
  });
  assert.match(hints()[0]?.text ?? "", /first crops should be ripe by now/u);
  const detail = memory.knownPlaces()[0]!.detail;
  assert.ok(detail.endsWith("; stage 2.0/7; tend 30 min ago"), detail);
  assert.doesNotMatch(detail, /pace|near|~/u);
  const result = await clock.settle(runStep({ skill: "farm", size: 3 }, {
    runtime, body, signal: new AbortController().signal, farms: memory.farms, rememberFarm: (farm) => memory.learnFarm(farm),
  }), 1_000);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(runtime.submitted.some((call) => call.tool === "tend_crops"));
  assert.deepEqual(memory.nearMinutes(memory.farms[0]!), { near: 0, unknown: 0, since: 0 });
  assert.deepEqual(hints(), []);
});

test("a house the agent built becomes a known place, with its roof, for what comes next", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.blockTags = { ...runtime.blockTags, air: ["air"] };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL_HOUSE, players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }] };
  const { agent, chat, action, mind, stop } = clockedAgentFor(clock, runtime);
  try {
    // Claim visits also request sign text before narration (D7, 2026-11-16); keep its replies separate.
    mind.signLines = async () => [];
    chat.reply({ say: "Sure.", route: "act", request: "build Steve a small house" }, { say: "Done!" });
    action.reply({ step: { skill: "build" } }, { done: "built the house" });
    await clock.settle(agent.handle(say("Steve", "build me a house")), 10_000);
    await clockUntil(clock, () => runtime.said.length === 2);
    assert.match(action.requests[0]?.[1]?.content ?? "", /- Places you know: none\./u);

    chat.reply({ say: "Up I go.", route: "act", request: "go to the roof of the house" }, { say: "Nice view." });
    action.reply({ step: { skill: "go_to", x: -4, y: 70, z: 0 } }, { done: "on the roof" });
    await clock.settle(agent.handle(say("Steve", "go to the roof")), 10_000);
    await clockUntil(clock, () => runtime.said.length === 4);
    const places = "- Places you know: the small medieval house you built for Steve (door -2 64 0 facing east; stand on its roof at -4 70 0).";
    assert.ok(chat.requests.some((turns) => (turns[1]?.content ?? "").includes(places)), "the chat tier knows it");
    assert.ok((action.requests[2]?.[1]?.content ?? "").includes(places), "the work tier knows it");
    assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate").at(-1)?.input, { x: -4, y: 70, z: 0, range: 1 });
    assert.ok(runtime.notes.some((note) => note.context.startsWith("brain memory: place ")), "saved as a memory note");
  } finally { await stop(); }
});

test("recalled farms keep old wording or show their stage and dry farmland without near time", async (t) => {
  for (const growth of [{}, { stage: 3, ripeAge: 7, dry: 2 }]) {
    const runtime = new FakeRuntime();
    runtime.notes = [memoryNote({ kind: "farm", farm: { crop: "wheat_seeds", size: 9, centre: { x: 4, y: 63, z: 6 }, madeAt: "2026-10-02T20:00:00.000Z", tendedAt: "2026-10-02T20:00:00.000Z", state: { planted: 80, ripe: 0, empty: 0, ...growth } } })];
    const { planner } = agentFor(t, runtime, { goal: "live well" });
    planner.reply({ objective: "rest a while" });
    await until(() => planner.requests.length === 1);
    const prompt = planner.requests[0]?.[1]?.content ?? "";
    if (growth.stage === undefined) {
      assert.match(prompt, /your wheat_seeds farm \(9x9 around 4 63 6; 80 planted, 0 ripe, 0 empty when you last tended it, [^)]* ago; farming it again harvests what is ripe and replants it\)/u);
    } else {
      assert.match(prompt, /your wheat_seeds farm \(9x9 around 4 63 6; 80 planted\/0 ripe\/0 empty; stage 3\.0\/7; tend \d+ min ago; 2 dry farmland/u);
      assert.match(prompt, /2 dry farmland \(grows slower; water within 4 blocks hydrates it\)/u);
    }
  }
});

test("memories an earlier run saved as notes come back: places, its own last objectives, an unfinished house", async (t) => {
  const runtime = new FakeRuntime();
  const house = { kind: "small medieval house", site: { door: { x: 5, y: 64, z: 5 }, facing: "north" as const }, part: 2 };
  runtime.notes = [
    memoryNote({ kind: "place", place: { name: "the old hut", detail: "door 1 64 1 facing south" } }),
    memoryNote({ kind: "place", place: { name: "the small medieval house you built for Steve", detail: "door -2 64 0 facing east" } }),
    memoryNote({ kind: "own_objective", outcome: "collect 16 oak_log: done (collected 16 oak_log)" }),
    memoryNote({ kind: "unfinished_house", house }),
    memoryNote({ kind: "unfinished_house", house: null }),
    memoryNote({ kind: "unfinished_house", house }),
  ];
  const { planner } = agentFor(t, runtime, { goal: "build yourself a base" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  const prompt = planner.requests[0]?.[1]?.content ?? "";
  assert.match(prompt, /the old hut \(door 1 64 1 facing south\); the small medieval house you built for Steve/u);
  assert.match(prompt, /collect 16 oak_log: done/u);
  // The memories, then the newest shelter note (none saved here), then the wall cells it placed (none either: the start's own
  // read of them, `recallWallCells`), then its activity notes, to forget those older than its last hour of play.
  // Then the home survey's two site reads: the no-house line shows with an unfinished normal house too (spec 2026-12-24-small-homes D2, O8).
  assert.equal(runtime.queries.length, 6);
  assert.deepEqual(recall(runtime.notes.map((note) => note.context).reverse(), { places: 1, lately: 5, farms: 4, times: 10 }).unfinished, house);
  assert.deepEqual(recall(runtime.notes.map((note) => note.context).reverse(), { places: 1, lately: 5, farms: 4, times: 10 }).places.map((place) => place.name), ["the small medieval house you built for Steve"]);
});

test("the goal tier sees what could use doing and how the last hour went, time recalled from an earlier run", async (t) => {
  const runtime = new FakeRuntime();
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  runtime.notes = [
    memoryNote({ kind: "activity_time", time: { activity: "mining", ended: minutesAgo(90), minutes: 30 } }),
    memoryNote({ kind: "activity_time", time: { activity: "farming", ended: minutesAgo(20), minutes: 12 } }),
    memoryNote({ kind: "activity_time", time: { activity: "building", ended: minutesAgo(5), minutes: 4 } }),
  ];
  runtime.snapshot = { ...runtime.snapshot, food: 15, inventory: [{ name: "oak_log", count: 4 }, { name: "stone_pickaxe", count: 1, durability: { remaining: 5, maximum: 131 } }, { name: "wooden_sword", count: 1 }, { name: "wooden_axe", count: 1 }, { name: "red_bed", count: 1 }] };
  runtime.recipes = { spruce_stairs: { makes: 4, needs: [{ item: "spruce_planks", count: 6 }] } };
  const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval", preferences: { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  const [system, request] = [planner.requests[0]?.[0]?.content ?? "", planner.requests[0]?.[1]?.content ?? ""];
  assert.match(system, /You love farming and like building; you dislike fighting monsters and hate mining\./u);
  // The last hour of play, not of the clock: mining that ended 90 min ago is still in it (spec 2026-10-04).
  assert.match(request, /How you spent the last hour: mining 30 min, farming 12 min, building 4 min\./u);
  // The ones for the activities drawn come first (a random draw here), so the order is not asserted.
  assert.match(request, /Things that could use doing, by what they are for: \n- \(/u);
  assert.match(request, /- \(caring\) your stone_pickaxe has 5 uses left/u);
  // With no house of its own the small home's blocks are one count, and the step names the starter (spec 2026-12-24-small-homes D2).
  assert.match(request, /- \(caring\) you have no house of your own yet: a small home takes 26 full blocks of any kind, you carry \d+: fetch \d+ more \(soil or stone\), then \{"skill":"build","template":"small-home-europe","own":true\}/u);
  assert.doesNotMatch(request, /a house of your own needs/u);
  assert.doesNotMatch(request, /- \(farming\) you have no farm yet/u);
});

test("what a use gave is noted, comes back in the next run, and the newest use of a kind is its learned clause (plan 2026-12-14-animal-farm-shearing f4)", async () => {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  assert.deepEqual(memory.animalLearned(), {}, "nothing learned yet");
  memory.learnAnimalUse({ animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 3 }] });
  memory.learnAnimalUse({ animal: "cow", item: "bucket", gained: [{ item: "milk_bucket", count: 1 }] });
  await until(() => runtime.notes.length === 2);
  assert.ok(runtime.notes.every((note) => note.context.startsWith("brain memory: animal_use ")));
  assert.deepEqual(memory.animalLearned(), { sheep: "shears gave white_wool", cow: "bucket gave milk_bucket" });
  const restarted = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  await restarted.recallMemory();
  assert.deepEqual(restarted.animalLearned(), { sheep: "shears gave white_wool", cow: "bucket gave milk_bucket" });
  restarted.learnAnimalUse({ animal: "sheep", item: "iron_axe", gained: [{ item: "mutton", count: 1 }] });
  assert.deepEqual(restarted.animalLearned().sheep, "iron_axe gave mutton", "the newest use of the kind");
});

test("the wall cells it placed are recalled after a restart, so the next note keeps them", async () => {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const cells = [{ x: -10, y: 64, z: -10, block: "cobblestone" }, { x: -10, y: 65, z: -10, block: "cobblestone" }];
  runtime.notes = [memoryNote({ kind: "village_built", cells })];
  const restarted = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  await restarted.recallMemory();
  assert.deepEqual(restarted.wall.built, cells);
});

test("the same item on the same animal is kept once, newest; eight uses are kept and a ninth forgets the oldest (T10)", () => {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  memory.learnAnimalUse({ animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 3 }] });
  memory.learnAnimalUse({ animal: "sheep", item: "shears", gained: [{ item: "mutton", count: 1 }] });
  assert.equal(memory.animalUses.length, 1, "one use per animal and item");
  assert.deepEqual(memory.animalLearned(), { sheep: "shears gave mutton" });
  const kinds = Array.from({ length: 9 }, (_, index) => `animal_${index}`);
  for (const animal of kinds.slice(0, 7)) memory.learnAnimalUse({ animal, item: "tool", gained: [{ item: "drop", count: 1 }] });
  assert.deepEqual(Object.keys(memory.animalLearned()).sort(), ["animal_0", "animal_1", "animal_2", "animal_3", "animal_4", "animal_5", "animal_6", "sheep"], "eight kept: all of them");
  for (const animal of kinds.slice(7)) memory.learnAnimalUse({ animal, item: "tool", gained: [{ item: "drop", count: 1 }] });
  assert.equal(memory.animalUses.length, 8);
  assert.equal(memory.animalLearned().sheep, undefined, "the oldest use went first");
  assert.equal(memory.animalLearned().animal_8, "tool gave drop", "the newest stays");
});

test("a done use_on step that gave wool is noted; one that gave nothing writes no note and keeps the older one", async (t) => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.use_on_animals = { result: { animal: "sheep", item: "shears", used: 1, gained: [{ item: "white_wool", count: 2 }], onGround: 0, unchanged: 0, worn: 1, unknown: 0 } };
  const { planner, action } = agentFor(t, runtime, { goal: "live well" });
  planner.reply({ objective: "shear the sheep" }, { objective: "rest a while" });
  action.reply({ step: { skill: "use_on", animal: "sheep", item: "shears" } }, { done: "sheared" });
  await until(() => planner.requests.length === 2);
  const notes = () => runtime.notes.filter((note) => note.context.startsWith("brain memory: animal_use "));
  await until(() => notes().length === 1);
  assert.match(notes()[0]?.context ?? "", /"gained":\[\{"item":"white_wool","count":2\}\]/u);
  runtime.succeedNext.use_on_animals = { result: { animal: "sheep", item: "shears", used: 1, gained: [], onGround: 0, unchanged: 1, worn: 0, unknown: 0 } };
  action.reply({ step: { skill: "use_on", animal: "sheep", item: "shears" } }, { done: "again" });
  planner.reply({ objective: "rest again" });
  await until(() => runtime.submitted.filter((call) => call.tool === "use_on_animals").length === 2);
  await until(() => planner.requests.length === 3);
  assert.equal(notes().length, 1, "an empty use writes nothing and clears nothing");
});

test("a hunt after a noted use tells the model what the use takes, while the used item is carried (plan 2026-12-14-animal-farm-shearing f5)", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "shears", count: 1 }] };
  runtime.succeedNext.use_on_animals = { result: { animal: "sheep", item: "shears", used: 1, gained: [{ item: "white_wool", count: 2 }], onGround: 0, unchanged: 0, worn: 1, unknown: 0 } };
  const { planner, action } = agentFor(t, runtime, { goal: "live well" });
  planner.reply({ objective: "get wool" }, { objective: "rest a while" });
  action.reply({ step: { skill: "use_on", animal: "sheep", item: "shears" } }, { step: { skill: "hunt", mob: "sheep", drop: "white_wool", count: 1 } }, { done: "got wool" });
  await until(() => planner.requests.length === 2);
  const seen = action.requests.map((request) => request[1]?.content ?? "").join("\n");
  assert.match(seen, /shears: use_on takes white_wool without a kill/u, "the hunt's answer carries the learned fact");
});

test("each finished step counts towards its activity, for the next goal call", async (t) => {
  const runtime = new FakeRuntime();
  const { planner, action } = agentFor(t, runtime, { goal: "live well" });
  planner.reply({ objective: "get some stone" }, { objective: "rest a while" });
  action.reply({ step: { skill: "collect_block", block: "stone", count: 2 } }, { done: "got stone" });
  await until(() => planner.requests.length === 2);
  assert.match(planner.requests[1]?.[1]?.content ?? "", /How you spent the last hour: mining under a minute\./u);
  assert.match(planner.requests[0]?.[1]?.content ?? "", /How you spent the last hour: nothing yet\./u);
});

test("an own objective carries the purpose the goal tier gave; every step under it counts for it, its gathering included", async (t) => {
  const runtime = new FakeRuntime();
  const { events, planner, action } = journaledAgent(t, runtime, { goal: "live well" });
  planner.reply({ objective: "get logs for my house", for: "building" }, { objective: "rest", for: "none" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 2 } }, { done: "got logs" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished"));
  const own = events.find((event) => event.kind === "objective" && event.event === "own");
  assert.equal(own?.kind === "objective" ? own.purpose : "missing", "building");
  const step = events.find((event) => event.kind === "step");
  assert.ok(step?.kind === "step" && step.purpose === "building" && step.activity === "woodcutting", "cut for building");
});

test("a wall step the open-wall hint leads to records activity building and the purpose its objective gave (walls Task 15 step 2)", async (t) => {
  const runtime = new FakeRuntime();
  const { events, planner, action } = journaledAgent(t, runtime, { goal: "live well" });
  planner.reply({ objective: "close the gap in the village wall", for: "building" }, { objective: "rest", for: "none" });
  action.reply({ step: { skill: "wall", stretch: "north 40,12", block: "cobblestone" } }, { done: "placed a stretch" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished"));
  const step = events.find((event) => event.kind === "step");
  assert.ok(step?.kind === "step" && step.activity === "building" && step.purpose === "building", "the wall step counts as building for the objective's purpose");
});

test("an objective that runs a house or farm step is for that work from then on, whatever the goal tier labelled it (run 11)", async (t) => {
  const runtime = new FakeRuntime();
  const { events, planner, action } = journaledAgent(t, runtime, { goal: "live well" });
  planner.reply({ objective: "get stone for my house", for: "mining" }, { objective: "rest", for: "none" });
  action.reply(
    { step: { skill: "collect_block", block: "stone", count: 1 } },
    { step: { skill: "improve_house" } },
    { step: { skill: "collect_block", block: "stone", count: 2 } },
    { done: "got stone" },
  );
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished"));
  assert.deepEqual(events.flatMap((event) => event.kind === "step" ? [event.purpose] : []), ["mining", "building", "building"]);
});

test("a goal reply with no usable \"for\" has no purpose", async (t) => {
  const runtime = new FakeRuntime();
  const { events, planner, action } = journaledAgent(t, runtime, { goal: "live well" });
  planner.reply({ objective: "get stone", for: "knitting" }, { objective: "rest" });
  action.reply({ step: { skill: "collect_block", block: "stone", count: 1 } }, { done: "got stone" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished"));
  const own = events.find((event) => event.kind === "objective" && event.event === "own");
  assert.equal(own?.kind === "objective" ? own.purpose : "missing", null);
  const step = events.find((event) => event.kind === "step");
  assert.ok(step?.kind === "step" && step.purpose === null);
});

test("a request's purpose is the work the chat tier named; \"none\" is no purpose", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, events, chat, action } = journaledAgent(t, runtime, { preferences: { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } });
  chat.reply({ work: "mining", say: "Ugh.", route: "act", request: "mine 2 stone" }, { say: "Done." }, { work: "none", say: "Sure.", route: "act", request: "say hi to Tom" }, { say: "Done." });
  action.reply({ step: { skill: "collect_block", block: "stone", count: 2 } }, { done: "2 stone" }, { done: "said hi" });
  await agent.handle(say("Steve", "mine me 2 stone"));
  await until(() => events.filter((event) => event.kind === "objective" && event.event === "finished").length === 1);
  await agent.handle(say("Steve", "say hi to Tom"));
  await until(() => events.filter((event) => event.kind === "objective" && event.event === "finished").length === 2);
  assert.deepEqual(events.flatMap((event) => event.kind === "objective" && event.event === "taken" ? [[event.text, event.purpose]] : []), [["mine 2 stone", "mining"], ["say hi to Tom", null]]);
  const step = events.find((event) => event.kind === "step");
  assert.ok(step?.kind === "step" && step.purpose === "mining");
});

test("work the chat tier names that a skill does is the purpose: raising animals, now that use_on does it (plan 2026-12-14-animal-farm-shearing f4)", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, events, chat, action } = journaledAgent(t, runtime, { preferences: { loves: "ranching", likes: "building", dislikes: "mob_combat", hates: "mining" } });
  chat.reply({ work: "raising animals", say: "Fine.", route: "act", request: "mine 2 stone" }, { say: "Done." });
  action.reply({ step: { skill: "collect_block", block: "stone", count: 2 } }, { done: "2 stone" });
  await agent.handle(say("Steve", "mine me 2 stone"));
  await until(() => events.filter((event) => event.kind === "objective" && event.event === "finished").length === 1);
  assert.deepEqual(events.flatMap((event) => event.kind === "objective" && event.event === "taken" ? [event.purpose] : []), ["ranching"]);
  const step = events.find((event) => event.kind === "step");
  assert.ok(step?.kind === "step" && step.purpose === "ranching");
});

test("the goal call draws two activities by their chances and tells the goal tier; the journal keeps the draw", async (t) => {
  const runtime = new FakeRuntime();
  runtime.notes = [memoryNote({ kind: "home", home: homeA })];
  const { events, planner } = journaledAgent(t, runtime, { goal: "live well", preferences: BUILDER }, { random: () => 0 });
  planner.reply({ objective: "build a house", for: "building" }, { objective: "rest" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "own"));
  assert.match(planner.requests[0]?.[1]?.content ?? "", /Right now you feel most like building, or else farming\./u);
  assert.match(planner.requests[0]?.[0]?.content ?? "", /one of building, reshaping ground, farming, mining, cutting wood, digging dirt, sand, gravel and clay, foraging, exploring, crafting, cooking/u);
  assert.match(planner.requests[0]?.[0]?.content ?? "", /What you can do: [^\n]*\bfarm\b/u);
  const own = events.find((event) => event.kind === "objective" && event.event === "own");
  assert.ok(own?.kind === "objective");
  assert.deepEqual(own.drawn, ["building", "farming"]);
  assert.equal(own.purpose, "building");
  assert.equal(own.chances?.length, 5, "the top five");
  assert.deepEqual(own.chances?.slice(0, 2).map((entry) => entry.activity), ["building", "farming"]);
  assert.ok(own.chances?.every((entry, index, all) => index === 0 || all[index - 1]!.chance >= entry.chance));
  assert.deepEqual(own.eligible, ["building", "farming", "terraforming", "woodcutting", "digging", "foraging", "exploring", "crafting", "cooking", "caring", "mining"]);
  assert.deepEqual(own.multipliers, { loves: 2, likes: 1.5, neutral: 1, dislikes: 0.6, hates: 0.3 });
});

test("an activity the last hour went to for is less likely, by purpose: cutting logs for a house counts against building", async (t) => {
  const runtime = new FakeRuntime();
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  runtime.notes = [memoryNote({ kind: "home", home: homeA }), memoryNote({ kind: "activity_time", time: { activity: "woodcutting", purpose: "building", ended: minutesAgo(5), minutes: 30 } })];
  const { events, planner } = journaledAgent(t, runtime, { goal: "live well", preferences: BUILDER }, { random: () => 0 });
  planner.reply({ objective: "tend my farm", for: "farming" }, { objective: "rest" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "own"));
  const own = events.find((event) => event.kind === "objective" && event.event === "own");
  assert.ok(own?.kind === "objective");
  // Building: 2 × (1 − 30/60) = 1 against farming 1.5, so farming is now the likeliest.
  assert.deepEqual(own.drawn?.[0], "farming");
  const chance = (activity: string) => own.chances?.find((entry) => entry.activity === activity)?.chance ?? NaN;
  assert.ok(Math.abs(chance("building") / chance("farming") - 1 / 1.5) < 1e-9);
  // Eleven available activities: building 1, farming 1.5, mining (hated) 0.3, woodcutting 0.5 (its 30 min count for the
  // work too, spec 2026-12-16-l6-explore-enough D4), seven neutral at 1: total 10.3.
  assert.ok(Math.abs(chance("farming") - 1.5 / 10.3) < 1e-9);
});

test("only what a skill of the persona can do is drawn, and an animal in sight makes hunting available", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, mobs: [{ name: "cow", hostile: false, count: 2, distance: 9 }] };
  const { events, planner } = journaledAgent(t, runtime, { goal: "live well", skills: ["build", "hunt"], settings: { ...testPersona().settings, feelingMultipliers: { loves: 0, likes: 3, neutral: 4, dislikes: 0.6, hates: 0.3 } } }, { random: () => 0 });
  planner.reply({ objective: "build" }, { objective: "rest" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "own"));
  const own = events.find((event) => event.kind === "objective" && event.event === "own");
  assert.ok(own?.kind === "objective");
  assert.deepEqual(own.chances?.map((entry) => entry.activity).sort(), ["building", "hunting"]);
  assert.deepEqual(own.eligible, ["building", "hunting"]);
  assert.deepEqual(own.multipliers, { loves: 0, likes: 3, neutral: 4, dislikes: 0.6, hates: 0.3 });
});

test("with no house the goal tier is told what a small one takes and how many full blocks she carries", async (t) => {
  const runtime = new FakeRuntime();
  runtime.notBlocks = new Set(["bread", "wooden_sword", "wooden_pickaxe", "wooden_axe", "red_bed"]);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 150 }, { name: "cobblestone", count: 64 }, { name: "oak_door", count: 1 }, { name: "bread", count: 4 }, { name: "wooden_sword", count: 1, families: ["sword"] }, { name: "wooden_pickaxe", count: 1, families: ["pickaxe"] }, { name: "wooden_axe", count: 1, families: ["axe"] }, { name: "red_bed", count: 1, families: ["bed"] }], foods: [{ name: "bread", count: 4, points: 5, saturation: 6 }] };
  runtime.recipes = { spruce_stairs: { makes: 4, needs: [{ item: "spruce_planks", count: 6 }] } };
  const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  const request = planner.requests[0]?.[1]?.content ?? "";
  // The dirt and cobblestone she carries (214) are the full blocks counted; the door, food and tools are not (spec D2).
  assert.match(request, /- \(caring\) you have no house of your own yet, and you carry the 26 full blocks a small home takes \(214 usable\): \{"skill":"build","template":"small-home-europe","own":true\} builds it, for safe nights on land of your own\n/u);
});

test("a temporary own house is a home: the goal tier sees what is temporary and what improving it needs", async (t) => {
  const runtime = new FakeRuntime();
  const place = {
    name: "the small medieval house you built", detail: "door 0 64 2 facing north", own: true,
    house: { size: "small" as const, style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north" as const, materials: { wall: "dirt" } },
  };
  runtime.notes = [memoryNote({ kind: "place", place })];
  const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  const request = planner.requests[0]?.[1]?.content ?? "";
  assert.match(request, /- \(building\) your house at door 0 64 2 is temporary: wall dirt \(the house's own: oak_planks\)/u);
  assert.match(request, /improving your house needs \d+ more oak_planks/u);
  assert.doesNotMatch(request, /no house of your own/u);
});

/** Another's house 30 blocks east of the fake's default position, as `signClaims` answers it (spec 2026-11-25-sign-claims D7). */
function tomsHouse(runtime: FakeRuntime): SignClaimFact {
  const { x, y, z } = runtime.snapshot.position;
  return { owner: "Tom", kind: "structure", pending: false, dimension: runtime.snapshot.dimension, min: { x: x + 27, y, z: z - 3 }, max: { x: x + 33, y: y + 5, z: z + 3 }, sign: { x: x + 26, y: y + 1, z }, lines: ["Tom", "keep out"] };
}

test("refreshClaims writes the village row of a member's house on the bot's home land, and releases no row", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: { x: 0, y: 64, z: 0 }, owner: "Ayla" });
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.areas.push(...(await runtime.protectedRegions()));
  const snapshot = await runtime.status();
  memory.home = { ...homeA, door: { x: 0, y: 64, z: 0 }, dimension: snapshot.dimension, house: { ...homeA.house, door: { x: 0, y: 64, z: 0 }, dimension: snapshot.dimension, claim: PLACED_CLAIM } };
  const dirksHouse: SignClaimFact = { owner: "Dirk", kind: "structure", pending: false, dimension: snapshot.dimension, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 }, sign: { x: 19, y: 65, z: 0 }, lines: ["Dirk", "keep out"], door: { x: 21, y: 64, z: 0 } };
  runtime.claims = [dirksHouse];
  await memory.refreshClaims(snapshot);
  assert.equal(runtime.areas.filter((area) => area.owner === "Dirk" && area.village === true).length, 1, "Dirk's house is written as a village row");
  const rows = runtime.areas.length;
  runtime.claims = [];
  await memory.refreshClaims({ ...snapshot, dimension: "minecraft:the_nether" });
  assert.equal(runtime.areas.length, rows, "a Nether snapshot, with no claim left, removes no row");
  assert.equal(runtime.submitted.some((call) => call.tool === "unprotect_region"), false);
});

/** The claim of a home whose sign is placed (what claim-visit learns once the sign is written). */
const PLACED_CLAIM = { position: { x: 19, y: 65, z: 0 }, facing: "north" as const, attach: "wall" as const, placed: true };

test("refreshClaims: an unsigned home writes no village row, and the row comes once its claim sign is learned", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: { x: 0, y: 64, z: 0 }, owner: "Ayla" });
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.areas.push(...(await runtime.protectedRegions()));
  const snapshot = await runtime.status();
  const door = { x: 0, y: 64, z: 0 };
  memory.home = { ...homeA, door, dimension: snapshot.dimension, house: { ...homeA.house, door, dimension: snapshot.dimension } };
  runtime.claims = [{ owner: "Dirk", kind: "structure", pending: false, dimension: snapshot.dimension, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 }, sign: { x: 19, y: 65, z: 0 }, lines: ["Dirk", "keep out"], door: { x: 21, y: 64, z: 0 } }];
  await memory.refreshClaims(snapshot);
  assert.equal(runtime.areas.filter((area) => area.owner === "Dirk").length, 0, "the home's sign is not placed yet: no row");
  memory.learnPlace({ name: homeA.name, detail: "door 0 64 0 facing north", own: true, home: true, house: { ...homeA.house, door, dimension: snapshot.dimension, claim: PLACED_CLAIM } });
  await memory.refreshClaims(snapshot);
  assert.equal(runtime.areas.filter((area) => area.owner === "Dirk" && area.village === true).length, 1, "the learned placed claim signs the home: the row is written");
});

/** Dirk's house on the home at (0,64,0), as `signClaims` answers it in `dimension`. */
function dirksHouseIn(dimension: string): SignClaimFact {
  return { owner: "Dirk", kind: "structure", pending: false, dimension, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 }, sign: { x: 19, y: 65, z: 0 }, lines: ["Dirk", "keep out"], door: { x: 21, y: 64, z: 0 } };
}

/** An agent whose home on (0,64,0) is signed, with Dirk's house written as a village row by a first read. */
async function memberRowWritten(runtime: FakeRuntime): Promise<{ memory: AgentMemory; snapshot: BotSnapshot }> {
  runtime.seedLand({ home: { x: 0, y: 64, z: 0 }, owner: "Ayla" });
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.areas.push(...(await runtime.protectedRegions()));
  const snapshot = await runtime.status();
  memory.home = { ...homeA, door: { x: 0, y: 64, z: 0 }, dimension: snapshot.dimension, house: { ...homeA.house, door: { x: 0, y: 64, z: 0 }, dimension: snapshot.dimension, claim: PLACED_CLAIM } };
  runtime.claims = [dirksHouseIn(snapshot.dimension)];
  await memory.refreshClaims(snapshot);
  assert.equal(runtime.areas.filter((area) => area.owner === "Dirk" && area.village === true).length, 1, "the first read writes Dirk's village row");
  runtime.submitted.length = 0;
  return { memory, snapshot };
}

test("a failed claim read removes no village row: Dirk's row stays and no unprotect is sent", async () => {
  const runtime = new FakeRuntime();
  const { memory, snapshot } = await memberRowWritten(runtime);
  const read = runtime.signClaims.bind(runtime);
  runtime.signClaims = async () => { throw new Error("database is locked"); };
  await memory.refreshClaims(snapshot);
  await memory.refreshClaims(snapshot);
  runtime.signClaims = read;
  assert.equal(runtime.areas.filter((area) => area.owner === "Dirk" && area.village === true).length, 1, "a failed read leaves Dirk's village row");
  assert.equal(runtime.submitted.some((call) => call.tool === "unprotect_region"), false, "and it releases nothing");
});

test("200 nearer claims that leave out a member's house remove none of its row", async () => {
  const runtime = new FakeRuntime();
  const { memory, snapshot } = await memberRowWritten(runtime);
  // The read answers at most 200 claims, nearest first: a member's house beyond them is not in the list, and no other claim touches the land.
  runtime.claims = Array.from({ length: 200 }, (_, i) => ({ owner: `Nearer${i}`, kind: "structure", pending: false, dimension: snapshot.dimension, min: { x: 1000 + i, y: 64, z: 0 }, max: { x: 1002 + i, y: 66, z: 2 }, sign: { x: 999 + i, y: 65, z: 0 }, lines: [`Nearer${i}`, "keep out"], door: { x: 1001 + i, y: 64, z: 0 } }));
  assert.equal((await memory.refreshClaims(snapshot)).length, 200, "the read answers the 200 nearer claims");
  assert.equal(runtime.areas.filter((area) => area.owner === "Dirk" && area.village === true).length, 1, "Dirk's village row stays");
  assert.equal(runtime.submitted.some((call) => call.tool === "unprotect_region"), false, "and it releases nothing");
});

test("a failed claim read keeps the last list and logs once", async () => {
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const memory = new AgentMemory({ runtime, log: (line) => logs.push(line), persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const read = runtime.signClaims.bind(runtime);
  const house = tomsHouse(runtime);
  runtime.claims = [house];
  const snapshot = await runtime.status();
  assert.deepEqual(await memory.refreshClaims(snapshot), [house]);
  let failing = true;
  runtime.signClaims = async (self, at) => { if (failing) throw new Error("database is locked"); return read(self, at); };
  const failed = () => logs.filter((line) => line.startsWith("could not read others' sign claims"));
  assert.deepEqual(await memory.refreshClaims(snapshot), [house], "the first failure keeps the last list");
  assert.deepEqual(await memory.refreshClaims(snapshot), [house], "a second failure keeps it too");
  assert.equal(failed().length, 1);
  assert.deepEqual(memory.claims, [house]);
  failing = false;
  runtime.claims = [];
  assert.deepEqual(await memory.refreshClaims(snapshot), [], "a read that works again replaces the list");
  failing = true;
  await memory.refreshClaims(snapshot);
  assert.equal(failed().length, 2, "a failure after a good read is logged again");
});

test("a failed claim read after a portal keeps none of the other dimension's claims", async () => {
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const overworld = await runtime.status();
  const read = runtime.signClaims.bind(runtime);
  const house = tomsHouse(runtime);
  const netherHut = { ...tomsHouse(runtime), owner: "Nyx", dimension: "the_nether" };
  runtime.claims = [house, netherHut]; // the fake's read keeps both: the SQL's dimension filter is proved in runtime-client.test.ts
  await memory.refreshClaims(overworld);
  runtime.signClaims = async () => { throw new Error("database is locked"); };
  const nether = { ...overworld, dimension: "minecraft:the_nether" };
  assert.deepEqual(await memory.refreshClaims(nether), [netherHut], "only the claims of where it stands now are kept");
  assert.deepEqual(memory.claims, [netherHut], "a skill's context holds no other dimension's box");
  runtime.signClaims = read;
});

/** Tom's house as `peerRegions` answers it: another bot's area, `regionId` -1, held by Tom, near the bot. */
function tomsArea(runtime: FakeRuntime): ProtectedArea {
  const { x, y, z } = runtime.snapshot.position;
  return { regionId: -1, holder: "Tom", label: "Tom's house", owner: "Tom", min: { x: x + 1, y, z: z - 2 }, max: { x: x + 7, y: y + 4, z: z + 2 } };
}

test("the model's area list holds her own areas and the other bots' near her; her own list stays hers only", async () => {
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const own: ProtectedArea = { regionId: 4, label: "the patch", owner: "Ayla", min: { x: 0, y: 60, z: 0 }, max: { x: 9, y: 80, z: 8 } };
  memory.areas.push(own);
  const toms = tomsArea(runtime);
  runtime.peers = [toms];
  const snapshot = await runtime.status();
  assert.deepEqual(await memory.areasToShow(snapshot), [own, toms]);
  assert.deepEqual(memory.areas, [own], "the release and consent checks read her own areas only");
});

test("a failed peer read keeps her own areas, and a read asks around her position with radius 96", async () => {
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const own: ProtectedArea = { regionId: 4, label: "the patch", owner: "Ayla", min: { x: 0, y: 60, z: 0 }, max: { x: 9, y: 80, z: 8 } };
  memory.areas.push(own);
  const snapshot = await runtime.status();
  const answer = runtime.peerRegions.bind(runtime);
  runtime.peerRegions = async (center, radius) => {
    runtime.peerReads.push({ center, radius });
    throw new Error("[view_protected_regions] the database is locked");
  };
  assert.deepEqual(await memory.areasToShow(snapshot), [own], "a failed read keeps her own areas and never rejects");
  assert.deepEqual(runtime.peerReads, [{ center: snapshot.position, radius: 96 }], "the read is around her position, radius 96");
  runtime.peerRegions = answer;
  runtime.peers = [];
  assert.deepEqual(await memory.areasToShow(snapshot), [own], "an area past 96 blocks, which the tool leaves out, is not shown: her own only");
});

test("chat input carries claims", async (t) => {
  const runtime = new FakeRuntime();
  runtime.claims = [tomsHouse(runtime)];
  const { agent, chat } = agentFor(t, runtime);
  chat.reply({ spoken_to: ["Ayla"], say: "", route: "ignore", request: "" });
  await agent.handle(say("Steve", "Ayla, whose house is that?"));
  const prompt = (chat.requests[0] ?? []).map((turn) => turn.content).join("\n");
  assert.match(prompt, /claimed by "Tom"/u);
});

test("the goal tier's input carries claims", async (t) => {
  const runtime = new FakeRuntime();
  runtime.claims = [tomsHouse(runtime)];
  const { planner } = agentFor(t, runtime, { goal: "live well" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  assert.match((planner.requests[0] ?? []).map((turn) => turn.content).join("\n"), /claimed by "Tom"/u);
});

// The home record (plan 2026-12-11-l5-home-record Task 2): its place replaces the learned one, matched by door and dimension.
const MEDIEVAL = { size: "small" as const, style: "medieval", facing: "north" as const };
const DOOR_A = { x: 0, y: 64, z: 2 };
const DOOR_B = { x: 20, y: 64, z: 2 };
const homeA: HomeRecord = { name: "the small medieval house you built", door: DOOR_A, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 }, house: { ...MEDIEVAL, door: DOOR_A, materials: { wall: "dirt" }, dimension: "overworld" } };
const placeA: KnownPlace = { name: homeA.name, detail: "door 0 64 2 facing north", own: true, house: homeA.house };
const placeB: KnownPlace = { name: "the small medieval house you built for Steve", detail: "door 20 64 2 facing north", own: true, house: { ...MEDIEVAL, door: DOOR_B, materials: {}, dimension: "overworld" } };

test("a farm is offered with a house or a known farm, not with neither", () => {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  assert.equal(memory.farmOffered(), false);
  memory.places.push({ ...placeA, own: false }, { name: "shelter", detail: "hole", own: true });
  assert.equal(memory.farmOffered(), false);
  memory.places.push(placeA);
  assert.equal(memory.farmOffered(), true);
  memory.places.length = 0;
  memory.home = homeA;
  assert.equal(memory.farmOffered(), true);
  memory.home = null;
  memory.farms.push({ crop: "wheat_seeds", size: 3, centre: { x: 0, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } });
  assert.equal(memory.farmOffered(), true);
});

test("a bot with no house and no farm gets no farming draw or farm capability", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { events, planner, stop } = clockedJournaledAgent(clock, runtime, { goal: "live well", preferences: BUILDER }, { random: () => 0 });
  planner.reply({ objective: "rest a while" });
  try {
    await clockUntil(clock, () => events.some((event) => event.kind === "objective" && event.event === "own"));
    const system = planner.requests[0]?.[0]?.content;
    const request = planner.requests[0]?.[1]?.content;
    assert.ok(system);
    assert.ok(request);
    assert.doesNotMatch(system, /What you can do: [^\n]*\bfarm\b/u);
    assert.doesNotMatch(request, /then farm/u);
    const own = events.find((event) => event.kind === "objective" && event.event === "own");
    assert.ok(own?.kind === "objective");
    assert.ok(own.eligible && !own.eligible.includes("farming"));
    assert.ok(own.drawn && !own.drawn.includes("farming"));
  } finally { await stop(); }
});

test("an event's first work prompt has no farm line without a house", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { agent, action, stop } = clockedAgentFor(clock, runtime);
  const decisions = agent["situations"];
  action.reply({ done: "carry on" });
  try {
    decisions.raise({ kind: "low_health", cause: "low health", raisedAt: 0, health: 4 }, { ...runtime.snapshot, health: 4 });
    await clock.settle(decisions.settled(), 10_000);
    const system = action.requests[0]?.[0]?.content;
    assert.ok(system);
    assert.doesNotMatch(system, /"skill":"farm"/u);
  } finally { decisions.stopFor(null); await stop(); }
});

test("queued event work reads the current farm offer", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { agent, action, mind, stop } = clockedAgentFor(clock, runtime);
  const decisions = agent["situations"];
  const next = mind.next.bind(mind);
  let release!: () => void;
  let first = false;
  const held = new Promise<void>((resolve) => { release = resolve; });
  mind.next = async (input, signal) => {
    if (input.situation?.info.kind === "low_health") {
      first = true;
      await held;
      return { kind: "done", summary: "carry on" };
    }
    return next(input, signal);
  };
  action.reply({ done: "carry on" });
  try {
    decisions.raise({ kind: "low_health", cause: "low health", raisedAt: 0, health: 4 }, { ...runtime.snapshot, health: 4 });
    await clockUntil(clock, () => first);
    decisions.raise({ kind: "respawn", cause: "respawn", raisedAt: 0 }, runtime.snapshot);
    agent["memory"].places.push(placeA);
    release();
    await clock.settle(decisions.settled(), 10_000);
    const system = action.requests[0]?.[0]?.content;
    assert.ok(system);
    assert.match(system, /"skill":"farm"/u);
  } finally { release(); decisions.stopFor(null); await stop(); }
});

test("hidden farm refuses an explicit step, then a completed own house offers it on the next work call", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.blockTags = { ...runtime.blockTags, air: ["air"] };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL_HOUSE, players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }] };
  const { agent, chat, action, mind, stop } = clockedAgentFor(clock, runtime);
  mind.signLines = async () => [];
  chat.reply({ say: "Working.", route: "act", request: "build yourself a house" }, { say: "Done." });
  action.reply({ step: { skill: "farm" } }, { step: { skill: "build", structure: "house", size: "small", own: true } }, { done: "finished" });
  try {
    await clock.settle(agent.handle(say("Steve", "build yourself a house")), 10_000);
    await clockUntil(clock, () => runtime.said.length === 2);
    const first = action.requests[0]?.[0]?.content;
    const next = action.requests[2]?.[0]?.content;
    assert.ok(first);
    assert.ok(next);
    assert.doesNotMatch(first, /"skill":"farm"/u);
    assert.match(action.requests[1]?.at(-1)?.content ?? "", /a new farm needs a house of your own first: build one \(a temporary one counts\), then farm again/u);
    assert.match(next, /"skill":"farm"/u);
    assert.ok(agent["memory"].farmOffered());
  } finally { await stop(); }
});

const homeEntry = (home: HomeRecord): KnownPlace => ({ name: `your home: ${home.name}`, detail: `door ${home.door.x} ${home.door.y} ${home.door.z} facing ${home.facing}`, own: true, home: true, house: home.house });
const memoryWith = (runtime = new FakeRuntime()) => new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));

test("the home replaces its own place: one entry named home, the other own house as it was, matched by door", () => {
  const sameNameB: KnownPlace = { ...placeB, name: homeA.name };
  const cases: [string, KnownPlace][] = [["two houses with other names", placeB], ["two houses with one name", sameNameB]];
  for (const [name, other] of cases) {
    const memory = memoryWith();
    memory.learnPlace(placeA);
    memory.learnPlace(other);
    memory.setHome(homeA);
    const entries = memory.knownPlaces();
    assert.deepEqual(entries, [other, homeEntry(homeA)], name);
    assert.deepEqual(entries.at(-1)?.house?.materials, { wall: "dirt" }, `${name}: the record's materials`);
  }
});

test("the home survives eight newer places and stays improvable", () => {
  const memory = memoryWith();
  memory.learnPlace(placeA);
  memory.setHome(homeA);
  for (let index = 0; index < 8; index++) memory.learnPlace({ name: `hut ${index}`, detail: "somewhere" });
  assert.deepEqual(memory.knownPlaces().filter((place) => place.home === true), [homeEntry(homeA)]);
  assert.equal(memory.houseToImprove()?.house?.door.x, DOOR_A.x);
  assert.equal(memory.houseToImprove()?.home, true);
});

test("newer places drop other places, never a house of its own; a house's older note gives way to its newer one", () => {
  const memory = memoryWith();
  const hut = (index: number): KnownPlace => ({ name: `hut ${index}`, detail: "somewhere" });
  const sameNameB: KnownPlace = { ...placeB, name: placeA.name };
  memory.learnPlace(placeA);
  memory.learnPlace(sameNameB);
  for (let index = 0; index < 9; index++) memory.learnPlace(hut(index));
  assert.deepEqual(memory.places, [placeA, sameNameB, ...[3, 4, 5, 6, 7, 8].map(hut)], "eight places, the oldest huts gone");
  const improved: KnownPlace = { ...placeA, detail: "improved", house: { ...placeA.house!, materials: {}, dimension: "minecraft:overworld" } };
  memory.learnPlace(improved);
  assert.deepEqual(memory.places, [sameNameB, ...[3, 4, 5, 6, 7, 8].map(hut), improved]);
  // A later note of that door that is no kept one (another player's, say) takes no house of its own out of the list.
  const { own: _own, ...theirs } = improved;
  memory.learnPlace(theirs);
  assert.deepEqual(memory.places.filter((place) => place.house?.door.x === placeA.house!.door.x), [improved, theirs]);
});

test("with more houses of its own than the places it keeps, none is dropped and the newest place is still learned", () => {
  const memory = memoryWith();
  const house = (x: number): KnownPlace => ({ ...placeA, name: `house ${x}`, house: { ...placeA.house!, door: { x, y: 64, z: 2 } } });
  const owned = Array.from({ length: 9 }, (_, index) => house(20 * index));
  for (const place of owned) memory.learnPlace(place);
  memory.learnPlace({ name: "a ruin", detail: "north" });
  assert.deepEqual(memory.places, [...owned, { name: "a ruin", detail: "north" }]);
});

test("a start reads back its home and every house of its own, past newer notes than a query returns by rows or by bytes", async (t) => {
  const { username } = testPersona();
  const data = temporaryBotData({ botId: username, closeAfter: t });
  const house = (x: number): KnownPlace => ({ ...placeA, house: { ...placeA.house!, door: { x, y: 64, z: 2 } } });
  const note = (place: KnownPlace) => memoryNote({ kind: "place", place }).context;
  const filler = (size: number) => `brain memory: relation:Theo {"gist":"${"x".repeat(size)}"}`;
  // Oldest first: the home, one house noted once, the other noted more often than a query returns rows, huts, and long notes past the byte cap.
  const contexts = [
    memoryNote({ kind: "home", home: homeA }).context, note(house(40)),
    ...Array.from({ length: QUERY_BOT_DATA_MAX_ROWS + 10 }, () => note(house(80))),
    ...Array.from({ length: 9 }, (_, index) => note({ name: `hut ${index}`, detail: "north" })),
    ...Array.from({ length: 60 }, () => filler(1500)),
  ];
  data.transaction((database) => {
    const insert = database.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES (?, 'memory', ?, '2026-12-11T00:00:00.000Z', 'overworld', 0, 64, 0, NULL)");
    for (const context of contexts) insert.run(username, context);
  });
  const runtime = new FakeRuntime();
  let truncated = false;
  runtime.queryBotData = async (sql) => {
    const read = await queryBotData(data, { sql });
    truncated ||= read.truncated;
    return read.rows;
  };
  const memory = memoryWith(runtime);
  assert.notEqual(await memory.recallMemory(), null);
  assert.equal(truncated, true, "the answer was cut");
  assert.deepEqual(memory.places.filter((place) => place.own === true).map((place) => place.house?.door.x), [40, 80]);
  assert.deepEqual(memory.home?.door, homeA.door);
});

test("a finished home is no house to improve: the temporary own house is", () => {
  const memory = memoryWith();
  const finished: HomeRecord = { ...homeA, house: { ...homeA.house, materials: {} } };
  const temporary: KnownPlace = { ...placeB, name: "the hut you built", house: { ...MEDIEVAL, door: DOOR_B, materials: { wall: "dirt" }, dimension: "overworld" } };
  memory.setHome(finished);
  memory.learnPlace(temporary);
  assert.deepEqual(memory.houseToImprove(), temporary);
  assert.equal(memory.hasOwnHome(), true);
});

test("an improved house does not hide a temporary one of its name at another door", () => {
  const memory = memoryWith();
  const temporary: KnownPlace = { ...placeB, name: "the hut you built", house: { ...MEDIEVAL, door: DOOR_B, materials: { wall: "dirt" }, dimension: "overworld" } };
  const improved: KnownPlace = { ...temporary, house: { ...MEDIEVAL, door: { ...DOOR_B, x: 40 }, materials: {}, dimension: "overworld" } };
  memory.learnPlace(temporary);
  memory.learnPlace(improved);
  assert.deepEqual(memory.temporaryHouse(), temporary);
});

test("a learned copy of the home's door is the home's place only in the home's dimension", () => {
  const memory = memoryWith();
  const sameDimension: KnownPlace = { name: "the old copy", detail: "door 0 64 2 facing north", own: true, house: { ...MEDIEVAL, door: DOOR_A, materials: {}, dimension: "minecraft:overworld" } };
  const nether: KnownPlace = { name: "the nether copy", detail: "door 0 64 2 facing north", own: true, house: { ...MEDIEVAL, door: DOOR_A, materials: {}, dimension: "the_nether" } };
  memory.learnPlace(sameDimension);
  memory.learnPlace(nether);
  memory.setHome(homeA);
  assert.deepEqual(memory.knownPlaces(), [nether, homeEntry(homeA)]);
});

test("a learned temporary copy of a finished home's door is no house to improve", () => {
  const memory = memoryWith();
  const temporary: KnownPlace = { name: "the hut you built", detail: "door 0 64 2 facing north", own: true, house: { ...MEDIEVAL, door: DOOR_A, materials: { wall: "dirt" }, dimension: "overworld" } };
  memory.learnPlace(temporary);
  memory.setHome({ ...homeA, house: { ...homeA.house, materials: {} } });
  assert.equal(memory.houseToImprove(), null);
  assert.equal(memory.hasOwnHome(), true);
});

test("a home note comes back on a restart: recallMemory wires it in", async () => {
  const runtime = new FakeRuntime();
  runtime.notes = [memoryNote({ kind: "home", home: homeA }), memoryNote({ kind: "place", place: placeA }), memoryNote({ kind: "place", place: placeB })];
  const restarted = memoryWith(runtime);
  await restarted.recallMemory();
  assert.deepEqual(restarted.home, homeA);
});

test("a restart brings back the hole it dug: recallMemory sets its shelter from the newest shelter note", async () => {
  const runtime = new FakeRuntime();
  const hole = { x: 0, y: 64, z: 0, depth: 3, roofed: true, at: "2026-12-22T10:00:00.000Z" };
  runtime.notes = [memoryNote({ kind: "shelter", hole })];
  const restarted = memoryWith(runtime);
  await restarted.recallMemory();
  assert.deepEqual(restarted.shelter, hole);
});

test("a memory read stopped at its shelter query changes nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.notes = [memoryNote({ kind: "home", home: homeA }), memoryNote({ kind: "place", place: placeA })];
  const restarted = memoryWith(runtime);
  let reads = 0;
  const recalled = await restarted.recallMemory(async (_what, read) => (++reads === 1 ? { done: true, value: await read() } : { done: false }));
  assert.equal(recalled, null);
  assert.deepEqual([restarted.home, restarted.places], [null, []]);
});

test("the home cut from the places still counts as an own home: no 'no house of your own' line; temporary it is still to improve, finished it is not", async (t) => {
  for (const [temporary, finished] of [[true, false], [false, true]] as const) {
    const runtime = new FakeRuntime();
    runtime.notes = [memoryNote({ kind: "home", home: finished ? { ...homeA, house: { ...homeA.house, materials: {} } } : homeA })];
    const memory = memoryWith(runtime);
    await memory.recallMemory();
    assert.deepEqual(memory.places, [], "no place note is left for the home");
    assert.equal(memory.hasOwnHome(), true);
    const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval" });
    planner.reply({ objective: "rest a while" });
    await until(() => planner.requests.length === 1);
    const request = planner.requests[0]?.[1]?.content ?? "";
    assert.doesNotMatch(request, /no house of your own/u);
    if (temporary) assert.match(request, /- \(building\) your house at door 0 64 2 is temporary: wall dirt \(the house's own: oak_planks\)/u);
    else assert.doesNotMatch(request, /is temporary/u);
  }
});

// The home's chests and bed (plan 2026-12-11-l5-home-record Task 4): read at most once per 30 s, kept when a read fails.
class ThrowingContainers extends FakeRuntime {
  failing = false;
  override async knownContainers(owner: string, near: Position, within: number, dimension: string): Promise<readonly KnownContainer[]> {
    if (this.failing) throw new Error("bot data is busy");
    return super.knownContainers(owner, near, within, dimension);
  }
}

test("the home's chests are read at most once per 30 s, the first read at once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.containers = [{ x: 0, y: 64, z: 4, blockName: "chest", slotCount: 27, usedSlots: 5 }];
  const memory = memoryWith(runtime);
  memory.setHome(homeA);
  const snapshot = { ...runtime.snapshot };
  await memory.refreshHome(runtime, snapshot, monotonicNow());
  assert.equal(runtime.containerQueries.length, 1, "the first read at once");
  await clockTo(clock, 29_999);
  await memory.refreshHome(runtime, snapshot, monotonicNow());
  assert.equal(runtime.containerQueries.length, 1, "no read inside 30 s");
  await clockTo(clock, 30_000);
  await memory.refreshHome(runtime, snapshot, monotonicNow());
  assert.equal(runtime.containerQueries.length, 2, "a read again at 30 s");
  assert.deepEqual(runtime.containerQueries[0], { owner: testPersona().username, dimension: "overworld" });
  memory.setHome({ ...homeA, name: "the hut you built", door: DOOR_B, house: { ...homeA.house, door: DOOR_B } });
  await memory.refreshHome(runtime, snapshot, monotonicNow());
  assert.equal(runtime.containerQueries.length, 3, "a new home read at once, not after the old home's 30 s");
});

/** A member's land: the bot's own home plot on DOOR_A, and Dirk's farm against its south side (a village row, as its store holds another's). */
function memberRows(): ProtectedArea[] {
  const row = (regionId: number, kind: "home" | "farm", owner: string, centre: Position): ProtectedArea => ({ regionId, label: `${owner} ${kind}`, owner, ...plotBox(kind, centre), plot: { kind, centre }, landId: 1, dimension: "overworld" });
  const self = testPersona().username;
  return villageRowsSeenBy(self, [row(1, "home", self, DOOR_A), row(2, "farm", "Dirk", { ...DOOR_A, z: DOOR_A.z + 17 })]);
}

test("a member's village wall is read on the home's refresh: a failed read goes to the memory's log, a good one saves a village_wall note", async () => {
  const runtime = new FakeRuntime();
  runtime.areas = memberRows();
  const read = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async () => { throw new Error("view_blocks failed"); };
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  await memory.recallAreas(readOnce);
  memory.setHome(homeA);
  // A whole start time: a fraction of the running clock plus 300 s can round to a hair under the period.
  const now = 1_000;
  await memory.refreshHome(runtime, { ...runtime.snapshot }, now);
  assert.ok(lines.includes("could not read your village wall: Error: view_blocks failed"));
  runtime.blocksIn = read;
  // The wall's next pass is due 300 s later (HOME_AREA_READ_MS).
  await memory.refreshHome(runtime, { ...runtime.snapshot }, now + 300_000);
  assert.ok(runtime.notes.some((note) => note.context.startsWith("brain memory: village_wall ")), "the wall's note is saved");
});

test("a member's open village wall reaches the goal hints once the home's refresh has read it (walls Task 15)", async () => {
  const runtime = new FakeRuntime();
  runtime.areas = memberRows();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  await memory.recallAreas(readOnce);
  memory.setHome(homeA);
  const houseFacts = { smallHome: null, temporaryHouse: null };
  const source = { memory, runtime, facts: undefined as never, style: undefined, self: testPersona().username, log: () => undefined };
  const wallLines = async (wallSkill = true) => opportunitiesFor(source, await runtime.status(), [], { needs: [], houseFacts, carriedPen: { fences: 0, gates: 0 } }, undefined, wallSkill).filter((hint) => hint.text.startsWith("your village's wall is open"));
  assert.deepEqual(await wallLines(), [], "no wall read yet");
  await memory.refreshHome(runtime, { ...runtime.snapshot }, monotonicNow());
  assert.equal((await wallLines()).length, 1, "the open wall's line");
  assert.deepEqual(await wallLines(false), [], "a persona without the wall skill gets no wall line");
});

test("a member's work call names the wall stretches it can build, whatever its own taste for building (walls Task 16)", async (t) => {
  const runtime = new FakeRuntime();
  runtime.areas = memberRows();
  runtime.notes = [memoryNote({ kind: "home", home: homeA })];
  // Enough cobblestone for any stretch and a gate for any gap: the list says so (walls plan Task 18b).
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 640 }, { name: "oak_fence_gate", count: 8 }] };
  runtime.blockTags = { oak_fence_gate: ["fence_gates"] };
  runtime.blockKindOverrides = { oak_fence_gate: { fullCube: false } };
  const dislikes = { loves: [], likes: [], dislikes: ["building" as const], hates: [] };
  const { agent, planner, action } = journaledAgent(t, runtime, { goal: "live well", preferences: dislikes });
  // The goal call is held until the home's refresh has read the wall, so the work call comes after it.
  const release = planner.hold();
  planner.reply({ objective: "close the gap in the village wall", for: "building" }, { objective: "rest", for: "none" });
  action.reply({ done: "nothing to do" });
  await until(() => agent["memory"].wall.facts !== undefined);
  release();
  await until(() => action.requests.length > 0);
  assert.match(action.requests[0]?.[1]?.content ?? "", /^- Wall: .*"[^"]+" \(\d+ long, takes \d+ (?:blocks?|fence gates?), nothing to fetch\), step for a /mu);
  assert.doesNotMatch(action.requests[0]?.[1]?.content ?? "", /more to fetch/u);
});

test("wall cells a step could not see are read on the home's refresh and saved as the bot's own", async () => {
  const runtime = new FakeRuntime();
  runtime.areas = memberRows();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  await memory.recallAreas(readOnce);
  memory.setHome(homeA);
  const cell = { x: DOOR_A.x, y: DOOR_A.y, z: DOOR_A.z - 4, block: "cobblestone" };
  runtime.world.set(areaKey(cell.x, cell.y, cell.z), "cobblestone");
  memory.wall.unsettled = [cell];
  await memory.refreshHome(runtime, { ...runtime.snapshot }, monotonicNow());
  assert.deepEqual(memory.wall.built, [cell]);
  assert.ok(runtime.notes.some((note) => note.context.startsWith("brain memory: village_built ")), "the note of the bot's cells is saved");
});

test("from the rows the store gives two members to a build's keep: the bot's own home, the member's house written from its claim, the wall read (Task 24)", async () => {
  const runtime = new FakeRuntime();
  // The fake's own name is "self": it refuses a village row of it as the store does, so the bot is called so too.
  const persona = testPersona({ username: "self" });
  const snapshot = await runtime.status();
  await runtime.protectPlot({ kind: "home", centre: DOOR_A, label: "home", reason: "test" });
  // Dirk's house 21 blocks east of the bot's door: its home plot touches the bot's.
  const door = { ...DOOR_A, x: DOOR_A.x + 21 };
  runtime.claims = [{ owner: "Dirk", kind: "structure", pending: false, dimension: snapshot.dimension, min: { ...door, x: door.x - 1 }, max: { x: door.x + 1, y: door.y + 3, z: door.z + 1 }, sign: { ...door, x: door.x - 2 }, lines: ["Dirk", "keep out"], door }];
  runtime.world.set(areaKey(0, 64, -8), "cobblestone");
  runtime.world.set(areaKey(0, 65, -8), "cobblestone");
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  const memory = new AgentMemory({ runtime, log: () => undefined, persona }, body);
  await memory.recallAreas(readOnce);
  memory.setHome({ ...homeA, house: { ...homeA.house, claim: PLACED_CLAIM } });
  assert.deepEqual(body.wallCells?.(), [], "no wall read yet: no cells");
  await memory.refreshClaims(snapshot);
  assert.deepEqual(runtime.areas.map((area) => [area.owner, area.village ?? false]), [["self", false], ["Dirk", true]], "the rows as the store holds them");
  await memory.refreshHome(runtime, { ...runtime.snapshot }, monotonicNow());
  await body.act("build_structure", { blocks: [{ x: 5, y: 64, z: 5, block_name: "stone" }] }, "test");
  const keep = runtime.submitted.find((call) => call.tool === "build_structure")?.input.keep as Position[] | undefined;
  for (const y of [64, 65]) assert.ok(keep?.some((cell) => cell.x === 0 && cell.y === y && cell.z === -8), `the standing cell at y ${y} is kept`);
});

test("the home's entry names its bed and chests once read, keeps the last read when a read fails, and logs one line per failure streak", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new ThrowingContainers();
  runtime.snapshot = { ...runtime.snapshot, respawn: { kind: "bed", position: { x: 0, y: 64, z: 3 }, distance: 2 } };
  runtime.containers = [{ x: 0, y: 64, z: 4, blockName: "chest", slotCount: 27, usedSlots: 5 }];
  const logs: string[] = [];
  const memory = new AgentMemory({ runtime, log: (line) => logs.push(line), persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.setHome(homeA);
  const homeDetail = () => memory.knownPlaces().find((place) => place.home === true)?.detail;
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const read = "door 0 64 2 facing north; temporary: wall dirt; your bed there is your respawn point; chests there: 1 (5 of 27 slots used)";
  assert.equal(homeDetail(), read);
  runtime.failing = true;
  await clockTo(clock, 30_000);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(homeDetail(), read, "the last read kept after a failed one");
  await clockTo(clock, 60_000);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(homeDetail(), read, "still kept after a second failure");
  assert.equal(logs.filter((line) => line.startsWith("could not read the chests of your home")).length, 1, "one line for the failure streak");
  runtime.failing = false;
  await clockTo(clock, 90_000);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(homeDetail(), read, "a read that works again keeps the same detail");
  assert.equal(logs.filter((line) => line.startsWith("could not read the chests of your home")).length, 1, "no new line after the streak ends");
});


test("a home record of the same house (improve_house, set_home again) keeps its read: bed and chests stay named, and it is not read again inside 30 s", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, respawn: { kind: "bed", position: { x: 0, y: 64, z: 3 }, distance: 2 } };
  runtime.containers = [{ x: 0, y: 64, z: 4, blockName: "chest", slotCount: 27, usedSlots: 5 }];
  const memory = memoryWith(runtime);
  memory.setHome(homeA);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  memory.setHome({ ...homeA, house: { ...homeA.house, materials: { wall: "dirt", roof: "oak_planks" } } });
  assert.equal(memory.knownPlaces().find((place) => place.home === true)?.detail, "door 0 64 2 facing north; temporary: wall dirt, roof oak_planks; your bed there is your respawn point; chests there: 1 (5 of 27 slots used)");
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(runtime.containerQueries.length, 1, "the same house is not read again inside 30 s");
});

test("the agent keeps the pen once its note is saved, keeps the older one when the save fails, and has it back after a restart (plan 2026-12-14-animal-farm-pen a6)", async () => {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  const pen: KnownPen = { state: "building", box: { min: { x: -2, y: 63, z: -5 }, max: { x: 2, y: 65, z: -1 } }, gate: { x: 0, y: 64, z: -1 }, facing: "north", size: 3, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: { x: 0, y: 64, z: 0 } };
  const ready: KnownPen = { ...pen, state: "ready", regionId: 7 };
  assert.deepEqual(memory.pens, []);
  assert.equal(await memory.savePen(pen), true);
  assert.deepEqual(memory.pens, [pen]);
  assert.deepEqual(runtime.notes.map((note) => note.context.startsWith("brain memory: pens ")), [true], "the pens note is the one kind written");
  runtime.failures.note_save = "[NOTE_FAILED] disk full";
  assert.equal(await memory.savePen(ready), false);
  assert.deepEqual(memory.pens, [pen], "the unsaved pen is not kept");
  delete runtime.failures.note_save;
  assert.equal(await memory.dropPen(pen), true);
  assert.deepEqual(memory.pens, []);
  const restarted = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  runtime.notes = [memoryNote({ kind: "pen", pen: ready })];
  await restarted.recallMemory();
  assert.deepEqual(restarted.pens, [ready]);
});

const COW_HERD: KnownHerd = { animal: "cow", x: 100, y: 64, z: 200, dimension: "overworld", bredAt: "2026-12-19T10:00:00.000Z", adultsNear: 2, youngNear: 1 };

test("a failed note save keeps the herd and logs (plan 2026-12-14-animal-breeding T11)", async () => {
  const runtime = new FakeRuntime();
  const lines: string[] = [];
  const log = (line: string) => void lines.push(line);
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  runtime.failures.note_save = "[NOTE_FAILED] disk full";
  learnHerd(memory, COW_HERD, log);
  await until(() => lines.some((line) => line.startsWith("could not save a memory (")));
  assert.deepEqual(herdsOf(memory), [COW_HERD], "the herd is kept though its note was not saved");
  assert.ok(lines.some((line) => /could not save a memory \(.*disk full/u.test(line)), lines.join("\n"));
});

test("a restart restores the herds, oldest first, and saves nothing (plan 2026-12-14-animal-breeding T11)", async () => {
  const runtime = new FakeRuntime();
  runtime.notes = [0, 100, 200].map((x) => memoryNote({ kind: "herd", ...COW_HERD, x }));
  const restarted = memoryWith(runtime);
  await restarted.recallMemory();
  assert.deepEqual(herdsOf(restarted).map((herd) => herd.x), [0, 100, 200], "oldest first, as the notes were saved");
  assert.equal(runtime.submitted.filter((call) => call.tool === "note_save").length, 0, "restoring saves no note");
  learnHerd(restarted, { ...COW_HERD, x: 105, adultsNear: 7 }, () => undefined);
  learnHerd(restarted, { ...COW_HERD, x: 900 }, () => undefined);
  learnHerd(restarted, { ...COW_HERD, x: 1900 }, () => undefined);
  assert.deepEqual(herdsOf(restarted).map((herd) => herd.x), [200, 105, 900, 1900], "after the restart a breed in a known spot replaces it and a new one pushes the oldest out");
});

test("a two-gate pen is saved and read back with gates 2, and an old one-gate note reads back with gates absent (plan 2026-12-19 animal-farm-capture-a2 b0)", async () => {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  const pen: KnownPen = { state: "ready", box: { min: { x: -2, y: 63, z: -5 }, max: { x: 2, y: 65, z: -1 } }, gate: { x: 0, y: 64, z: -1 }, gates: 2, facing: "north", size: 3, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: { x: 0, y: 64, z: 0 }, regionId: 7 };
  assert.equal(await memory.savePen(pen), true);
  const restarted = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  runtime.notes = [memoryNote({ kind: "pen", pen })];
  await restarted.recallMemory();
  assert.deepEqual(restarted.pens, [pen]);
  assert.equal(restarted.pens[0]?.gates, 2);
  const { gates: _gates, ...old } = pen;
  const oldRuntime = new FakeRuntime();
  const oldAgent = new AgentMemory({ runtime: oldRuntime, log, persona: testPersona() }, new Body(oldRuntime, log, INSTANT_TYPING));
  oldRuntime.notes = [memoryNote({ kind: "pen", pen: old })];
  await oldAgent.recallMemory();
  assert.deepEqual(oldAgent.pens, [old]);
  assert.equal("gates" in oldAgent.pens[0]!, false, "an old note has no gates key");
});

test("the census and the one before it read back after a restart (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const census = { seenAt: "2026-12-19T10:00:00.000Z", changedAt: "2026-12-19T09:00:00.000Z", animals: [{ name: "cow", adults: 1, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 };
  const withCensus: KnownPen = { ...FENCED, census, previous: { ...census, animals: [{ name: "cow", adults: 3, young: 0 }] } };
  const runtime = new FakeRuntime();
  const log = () => undefined;
  runtime.notes = [memoryNote({ kind: "pen", pen: withCensus })];
  const restarted = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  await restarted.recallMemory();
  assert.deepEqual(restarted.pens, [withCensus]);
});

const PEN_B: KnownPen = { ...FENCED, gate: { x: 20, y: 64, z: -1 }, animal: "cow" };
const CENSUS_LIMITS = { places: 0, lately: 0, farms: 0, times: 0 };
const CENSUS: PenCensus = { seenAt: "t1", changedAt: "t1", animals: [{ name: "cow", adults: 2, young: 0 }], gateOpen: true, gateMissing: 0, gone: 0 };

test("a pen note saved while a census of another pen is read: the read is refused, and both pens are kept on disk (plan 2026-12-21-several-pens D1 row h)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory, body } = penMemory(runtime);
  assert.equal(await memory.savePen(FENCED), true);
  const release = await holdQueue(runtime, body);
  const saving = memory.savePen(PEN_B);
  const notesBefore = runtime.notes.length;
  const read = await censusNow(memory, runtime, () => undefined);
  assert.deepEqual(read, { kind: "failed", error: "the pen note is being saved" });
  assert.equal(runtime.notes.length, notesBefore, "nothing queued by the refused read");
  await release();
  assert.equal(await saving, true);
  assert.deepEqual(memory.pens, [FENCED, PEN_B]);
  assert.deepEqual(recall([runtime.notes.at(-1)!.context], CENSUS_LIMITS).pens, [FENCED, PEN_B]);
});

test("a pen note saved while another pen note is being saved is refused and logged; the first save keeps its pens (plan 2026-12-21-several-pens D1 row i)", async () => {
  const runtime = fencedRuntime();
  const { memory, logs, body } = penMemory(runtime);
  assert.equal(await memory.savePen(FENCED), true);
  const release = await holdQueue(runtime, body);
  const first = memory.savePen(PEN_B);
  const second = await memory.savePen({ ...PEN_B, gate: { x: 40, y: 64, z: -1 } });
  assert.equal(second, false);
  assert.ok(logs.some((line) => line.includes("a pen note is already being saved")), logs.join("\n"));
  await release();
  assert.equal(await first, true);
  assert.deepEqual(memory.pens, [FENCED, PEN_B]);
});

test("a census of a pen changed with nothing being saved is kept at once, and its note follows when the body frees (plan 2026-12-21-several-pens D1 row j)", async () => {
  const runtime = fencedRuntime();
  const { memory, body } = penMemory(runtime);
  assert.equal(await memory.savePen(FENCED), true);
  assert.equal(await memory.savePen(PEN_B), true);
  const release = await holdQueue(runtime, body);
  const censused: KnownPen = { ...FENCED, census: CENSUS };
  memory.saveCensus(censused);
  assert.deepEqual(memory.pens, [censused, PEN_B], "kept at once, before its note is written");
  await release();
  await until(() => runtime.notes.length === 3);
  assert.deepEqual(recall([runtime.notes.at(-1)!.context], CENSUS_LIMITS).pens, [censused, PEN_B]);
});

test("a pen dropped while its note fails to save stays in the list, and the failure is logged (plan 2026-12-21-several-pens D1 row k)", async () => {
  const runtime = fencedRuntime();
  const { memory, logs } = penMemory(runtime);
  assert.equal(await memory.savePen(FENCED), true);
  assert.equal(await memory.savePen(PEN_B), true);
  runtime.failures.note_save = "[NOTE_FAILED] disk full";
  assert.equal(await memory.dropPen(FENCED), false);
  assert.deepEqual(memory.pens, [FENCED, PEN_B]);
  assert.ok(logs.some((line) => line.startsWith("could not save the note of your pen")), logs.join("\n"));
});

/** A bot with a home, then moved to `door` (200 blocks east), its old home's rows kept, and a member's farm beside the new one. */
function movedMemory(): { readonly memory: AgentMemory; readonly runtime: FakeRuntime } {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: { x: 0, y: 64, z: 0 }, farms: [{ x: 17, y: 63, z: 0 }], owner: "Ayla" });
  const door = { x: 200, y: 64, z: 0 };
  runtime.seedLand({ home: door, owner: "Ayla" });
  const landId = runtime.areas.at(-1)!.regionId;
  runtime.areas.push({ regionId: 300, label: "Theo's farm", owner: "Theo", min: { x: 211, y: 59, z: -6 }, max: { x: 223, y: 73, z: 6 }, plot: { kind: "farm", centre: { x: 217, y: 63, z: 0 } }, landId, dimension: "overworld", village: true });
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.areas.push(...runtime.areas);
  memory.home = { ...homeA, door, dimension: "overworld", moved: true };
  return { memory, runtime };
}

const notedAt = (x: number): KnownFarm => ({ crop: "wheat_seeds", size: 3, centre: { x, y: 63, z: 0 }, madeAt: "t0", tendedAt: new Date(0).toISOString(), dimension: "minecraft:overworld", state: { planted: 8, ripe: 2, empty: 0 } });

test("after a move, the known places and the hints name no old farm, and a member's farm is told as theirs (move-in Task 7)", async () => {
  const { memory, runtime } = movedMemory();
  memory.farms.push(notedAt(17), notedAt(217));
  const farms = memory.knownPlaces().filter((place) => place.name.includes("farm"));
  assert.deepEqual(farms.map((place) => place.name), [`"Theo"'s wheat_seeds farm`]);
  const houseFacts = { smallHome: null, temporaryHouse: null };
  const source = { memory, runtime, facts: undefined as never, style: undefined, self: "Ayla", log: () => {} };
  const hints = opportunitiesFor(source, await runtime.status(), ["farming"], { needs: [], houseFacts, carriedPen: { fences: 0, gates: 0 } }).map((hint) => hint.text).filter((text) => text.includes("farm"));
  assert.equal(hints.length, 1, hints.join("\n"));
  assert.match(hints[0]!, /^"Theo"'s wheat_seeds farm /u);
});

test("a member's farm noted never pushes one of four own farms out of mind, in the run or after a restart (move-in Task 7)", async () => {
  const runtime = new FakeRuntime();
  const own = [-17, -34, -51, -68].map((x) => ({ x, y: 63, z: 0 }));
  runtime.seedLand({ home: { x: 0, y: 64, z: 0 }, farms: own, owner: "Ayla" });
  const member = { x: 17, y: 63, z: 0 };
  runtime.areas.push({ regionId: 300, label: "Theo's farm", owner: "Theo", min: { x: 11, y: 59, z: -6 }, max: { x: 23, y: 73, z: 6 }, plot: { kind: "farm", centre: member }, landId: runtime.areas[0]!.regionId, dimension: "overworld", village: true });
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.areas.push(...runtime.areas);
  for (const centre of [...own, member]) memory.learnFarm({ ...notedAt(centre.x), dimension: "overworld" });
  const held = (farms: readonly KnownFarm[]) => farms.map((farm) => farm.centre.x).sort((a, b) => a - b);
  assert.deepEqual(held(memory.farms), [-68, -51, -34, -17, 17]);
  await until(() => runtime.notes.length >= 5);
  const restarted = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  await restarted.recallMemory();
  await restarted.recallAreas(readOnce);
  assert.deepEqual(held(restarted.farms), [-68, -51, -34, -17, 17]);
  restarted.learnFarm({ ...notedAt(-85), dimension: "overworld" });
  assert.deepEqual(held(restarted.farms), [-85, -68, -51, -34, 17], "an own farm over the four drops the oldest own one");
});

test("after a restart, members' farms tended since never push an own farm out (move-in Task 7 review)", async () => {
  const runtime = new FakeRuntime();
  const own = [-17, -34, -51, -68];
  const theirs = [17, 34, 51, 68, 85];
  runtime.seedLand({ home: { x: 0, y: 64, z: 0 }, farms: own.map((x) => ({ x, y: 63, z: 0 })), owner: "Ayla" });
  const landId = runtime.areas[0]!.regionId;
  theirs.forEach((x, index) => runtime.areas.push({ regionId: 300 + index, label: "Theo's farm", owner: "Theo", min: { x: x - 6, y: 59, z: -6 }, max: { x: x + 6, y: 73, z: 6 }, plot: { kind: "farm", centre: { x, y: 63, z: 0 } }, landId, dimension: "overworld", village: true }));
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.areas.push(...runtime.areas);
  for (const x of [...own, ...theirs]) memory.learnFarm({ ...notedAt(x), dimension: "overworld" });
  await until(() => runtime.notes.length >= 9);
  const restarted = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  await restarted.recallMemory();
  assert.deepEqual(restarted.farms.map((farm) => farm.centre.x).filter((x) => x < 0).sort((a, b) => a - b), [-68, -51, -34, -17]);
});

test("dropping a pen that is not in the list answers true and writes no note (plan 2026-12-21-several-pens D1 row o)", async () => {
  const runtime = fencedRuntime();
  const { memory } = penMemory(runtime);
  assert.equal(await memory.savePen(FENCED), true);
  const before = runtime.notes.length;
  assert.equal(await memory.dropPen(PEN_B), true);
  assert.equal(runtime.notes.length, before, "nothing written");
  assert.deepEqual(memory.pens, [FENCED]);
});

test("a pen is dropped by its key: the pen named is taken out, the other stays in memory and on disk (plan 2026-12-21-several-pens D1 row n)", async () => {
  const runtime = fencedRuntime();
  const { memory } = penMemory(runtime);
  const far: KnownPen = { ...FENCED, gate: { x: 300, y: 64, z: -1 } };
  const building: KnownPen = { ...FENCED, state: "building", gate: { x: 5, y: 64, z: -1 }, animal: "pig" };
  assert.equal(await memory.savePen(far), true);
  assert.equal(await memory.savePen(building), true);
  assert.equal(await memory.dropPen(far), true, "a release drops the pen it names");
  assert.deepEqual(memory.pens, [building], "only the pen named is dropped, the other stays");
  assert.deepEqual(recall([runtime.notes.at(-1)?.context ?? ""], CENSUS_LIMITS).pens, [building], "and the note on disk holds it alone");
});

/** A wall cell of the bot's own, `dx` blocks east of its door. */
const wallCell = (dx: number) => ({ x: DOOR_A.x + dx, y: DOOR_A.y, z: DOOR_A.z - 4, block: "cobblestone" });
const builtNotes = (runtime: FakeRuntime) => runtime.notes.filter((note) => note.context.startsWith("brain memory: village_built "));
const builtSaves = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "note_save" && String(call.input.context).startsWith("brain memory: village_built ")).length;
/** The cells of the newest wall-cells note, west first. */
const notedCells = (runtime: FakeRuntime) => [...recallWallBuilt([[1, builtNotes(runtime).at(-1)?.context ?? ""]])].sort((a, b) => a.x - b.x);

/** A member's memory, started from `runtime`'s notes, whose home refresh saves each wall cell `place` puts in the world. */
async function wallMember(runtime: FakeRuntime) {
  runtime.areas = memberRows();
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  keepNoteIds(runtime);
  await memory.recallMemory();
  await memory.recallAreas(readOnce);
  memory.setHome(homeA);
  const place = async (dx: number) => {
    const cell = wallCell(dx);
    runtime.world.set(areaKey(cell.x, cell.y, cell.z), cell.block);
    memory.wall.unsettled = [cell];
    await memory.refreshHome(runtime, { ...runtime.snapshot }, monotonicNow());
  };
  return { memory, lines, place };
}

/** Makes the next `times` queries whose SQL holds `part` fail; returns how to end the failures. */
function failQueries(runtime: FakeRuntime, part: string, times: number): () => void {
  const query = runtime.queryBotData.bind(runtime);
  let left = times;
  runtime.queryBotData = async (sql) => {
    if (left > 0 && sql.includes(part)) {
      left -= 1;
      throw new Error("database is locked");
    }
    return query(sql);
  };
  return () => { left = 0; };
}

test("a start whose wall-cells read failed reads the note again before the next save, which holds old and new cells", async () => {
  const runtime = new FakeRuntime();
  runtime.notes = [memoryNote({ kind: "village_built", cells: [wallCell(-2)] })];
  // The one query of a start that names village_built is the read of the notes kept apart.
  failQueries(runtime, "village_built", 1);
  const { place } = await wallMember(runtime);
  const asked: string[] = [];
  const query = runtime.queryBotData.bind(runtime);
  runtime.queryBotData = async (sql) => {
    asked.push(sql);
    return query(sql);
  };
  await place(0);
  await until(() => builtSaves(runtime) === 1);
  assert.deepEqual(notedCells(runtime), [wallCell(-2), wallCell(0)]);
  assert.equal(asked.some((sql) => sql.includes("brain memory: shelter ")), false, "the save reads the wall cells alone");
});

test("while the wall-cells note cannot be read nothing is saved over it; the cells are kept and saved once it reads", async () => {
  const runtime = new FakeRuntime();
  runtime.notes = [memoryNote({ kind: "village_built", cells: [wallCell(-2)] })];
  const readAgain = failQueries(runtime, "", Number.POSITIVE_INFINITY);
  const { lines, place } = await wallMember(runtime);
  const unread = () => lines.filter((line) => line.startsWith("could not read the note of your wall cells")).length;
  await place(0);
  await until(() => unread() === 1 || builtSaves(runtime) > 0);
  await place(1);
  await until(() => unread() === 2 || builtSaves(runtime) > 1);
  assert.equal(builtSaves(runtime), 0, "nothing is written over the unread list");
  assert.deepEqual(notedCells(runtime), [wallCell(-2)]);
  readAgain();
  await place(2);
  await until(() => builtSaves(runtime) === 1);
  assert.deepEqual(notedCells(runtime), [wallCell(-2), wallCell(0), wallCell(1), wallCell(2)]);
});

test("three saves of the wall cells leave one note, holding them all", async () => {
  const runtime = new FakeRuntime();
  const { place } = await wallMember(runtime);
  for (const dx of [0, 1, 2]) {
    await place(dx);
    await until(() => builtSaves(runtime) === dx + 1 && builtNotes(runtime).length === 1);
  }
  assert.deepEqual(notedCells(runtime), [wallCell(0), wallCell(1), wallCell(2)]);
  assert.ok(runtime.notes.some((note) => note.context.startsWith("brain memory: home ")), "no other note is deleted");
});

test("a save of the wall cells that fails deletes no older note; the next save holds its cells and forgets the old ones", async () => {
  const runtime = new FakeRuntime();
  runtime.notes = [memoryNote({ kind: "village_built", cells: [wallCell(-3)] }), memoryNote({ kind: "village_built", cells: [wallCell(-2)] })];
  const { lines, place } = await wallMember(runtime);
  await until(() => runtime.notes.some((note) => note.context.startsWith("brain memory: home ")));
  runtime.failNext.note_save = { error: "disk full" };
  await place(0);
  await until(() => lines.includes("could not save a memory (failed): disk full"));
  assert.equal(runtime.submitted.some((call) => call.tool === "note_delete"), false);
  await place(1);
  await until(() => builtNotes(runtime).length === 1);
  assert.deepEqual(notedCells(runtime), [wallCell(-2), wallCell(0), wallCell(1)]);
});

test("a recalled village_built note gives a cut gate in the wall's facts through the home's refresh (walls Task 28)", async () => {
  const self = testPersona().username;
  const runtime = world();
  runtime.areas = [plotRow(self, "home", HOST, 1, 1, false), MEMBER_HOME];
  const read = { source: runtime, self, dimension: DIM, at: HOST, home: HOME, areas: runtime.areas, claims: [], lightBlock: "torch" };
  const own = [...wallSite(read)!.line.filter((column) => column.x <= 9), ...EAST_WALL];
  wallUp(runtime, own);
  runtime.notes = [memoryNote({ kind: "village_built", cells: cellsIn(own) })];
  const memory = memoryWith(runtime);
  await memory.recallMemory();
  await memory.recallAreas(readOnce);
  memory.setHome(HOME);
  const snapshot = { ...runtime.snapshot, position: HOST, dimension: DIM };
  for (let pass = 0; pass < 12 && memory.wall.facts?.complete !== true; pass += 1) await memory.refreshHome(runtime, snapshot, pass * HOME_AREA_READ_MS);
  assert.deepEqual(memory.wall.facts?.gates.filter((gate) => gate.cut === true).map((gate) => gate.id), ["gate north 0,-10"]);
});
