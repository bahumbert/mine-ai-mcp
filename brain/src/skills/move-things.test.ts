// move_things (collaboration S2b, spec D8 steps 1-4): one trip from the old house's chests to the new home, what the haul
// note keeps of it, the old land given back once every old chest is read and empty, the journal lines of a trip, and every
// way a trip ends early. The chests are played over the shared runtime fake (chest-fixtures).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import type { HomeRecord } from "../mind.ts";
import type { KnownPen } from "../memory.ts";
import type { CarriedStack, ForegroundState, KnownContainer, Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { penForStep } from "./pen-choice.ts";
import { haulNoteSchema, type HaulNote } from "../village/notes.ts";
import { homeAt, plotRow } from "../village/village-fixtures.test.ts";
import { chest, type Chest, itemsOf, known, playChests } from "./chest-fixtures.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const OLD: Position = { x: 0, y: 64, z: 0 };
const NEW: Position = { x: 200, y: 64, z: 0 };
const OLD_CHEST: Position = { x: 2, y: 64, z: -2 };
const OLD_CHEST_2: Position = { x: -2, y: 64, z: -2 };
const NEW_CHEST: Position = { x: 199, y: 64, z: -1 };
const HOME: HomeRecord = { ...homeAt(NEW), moved: true };
const RELEASED = { doors: [], centres: [] };
/** A settled action that something else cancelled: a reflex or an event took the body. */
const CUT = { state: "settled", status: "cancelled", error: "cancelled by caller" } as const;

const haulOf = (carried: HaulNote["carried"] = [], oldDoor: Position | null = OLD): HaulNote => ({ kind: "haul", oldDoor, carried, released: RELEASED });
const stack = (name: string, count: number): CarriedStack => ({ name, count });
const COBBLE = (count: number) => stack("cobblestone", count);
const AXE = stack("iron_axe", 1);
const TAKEN = [{ item: "cobblestone", count: 64 }, { item: "torch", count: 3 }];
const rows = (): ProtectedArea[] => [plotRow(1, "home", OLD, "Dirk"), { ...plotRow(2, "home", NEW, "Dirk"), landId: 2 }];

interface Trip {
  readonly runtime: FakeRuntime;
  /** Every haul note saved, oldest first. */
  readonly saved: HaulNote[];
  /** Every village journal line the trip wrote (`hauled`, `old_land_released`), oldest first. */
  readonly journaled: { readonly event: string; readonly detail: string }[];
  readonly context: SkillContext;
  note(): HaulNote | null;
}

interface Setup {
  readonly inventory?: readonly CarriedStack[];
  /** The chests of the world: the known rows are made of them unless `containers` says otherwise. */
  readonly chests?: readonly Chest[];
  readonly containers?: readonly KnownContainer[];
  /** The recalled note; default: a move whose old door is {@link OLD}, nothing carried. */
  readonly note?: HaulNote | null;
  readonly home?: HomeRecord | null;
  readonly signal?: AbortSignal;
  readonly areas?: ProtectedArea[];
  /** The pens the bot keeps (`context.pens`); default none. */
  readonly pens?: readonly KnownPen[];
}

/** A moved bot, Dirk, at its new home, with an old home plot holding the chests of the world. */
function trip(setup: Setup = {}): Trip {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 200.5, y: 64, z: 1.5 }, inventory: [...(setup.inventory ?? [])], chestItem: "chest" };
  runtime.areas.push(...(setup.areas ?? rows()));
  const chests = setup.chests ?? [chest(OLD_CHEST, { cobblestone: 64, torch: 3 }), chest(NEW_CHEST)];
  runtime.containers = [...(setup.containers ?? chests.map(known))];
  playChests(runtime, chests);
  let note: HaulNote | null = setup.note === undefined ? haulOf() : setup.note;
  const saved: HaulNote[] = [];
  const journaled: { event: string; detail: string }[] = [];
  const villageMove = { pendingMove: () => null, moveDone: () => {}, haulNote: () => note, saveHaul: (next: HaulNote) => { note = next; saved.push(next); }, journalHaul: (event: { readonly event: string; readonly detail?: string }) => { journaled.push({ event: event.event, detail: event.detail ?? "" }); } };
  const home = setup.home === undefined ? HOME : setup.home;
  const context = contextFor(runtime, { self: "Dirk", home: () => home, pens: () => setup.pens ?? [], villageMove, ...(setup.signal !== undefined && { signal: setup.signal }) });
  return { runtime, saved, journaled, context, note: () => note };
}

const run = (world: Trip): Promise<SkillResult> => runStep(stepSchema.parse({ skill: "move_things" }), world.context);
const detailOf = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);
const actions = (runtime: FakeRuntime) => runtime.submitted.map(({ tool, input }) => tool === "use_container" ? `${input.operation} ${input.x},${input.z}` : tool);
const held = (runtime: FakeRuntime) => Object.fromEntries(runtime.snapshot.inventory.map(({ name, count }) => [name, count]));
const withdraws = (runtime: FakeRuntime) => actions(runtime).filter((call) => call.startsWith("withdraw"));

/** Runs `change` before each `operation` on a chest reaches the fake. */
function beforeChest(world: Trip, operation: string, change: (input: Readonly<Record<string, unknown>>) => void): void {
  const submit = world.runtime.submit;
  world.runtime.submit = async (tool, input) => {
    if (tool === "use_container" && input.operation === operation) change(input);
    return submit(tool, input);
  };
}

/** Runs `change` once each `operation` on a chest has taken effect; what it returns is answered over the fake's state. */
function afterChest(world: Trip, operation: string, change: () => Partial<ForegroundState> | void): void {
  const submit = world.runtime.submit;
  world.runtime.submit = async (tool, input) => {
    const settled = await submit(tool, input);
    if (tool !== "use_container" || input.operation !== operation) return settled;
    return { ...settled, ...change() } as ForegroundState;
  };
}

test("one trip takes what the old chest holds, walks home, stores it and leaves no haul; the note names it before the withdraw", async () => {
  const chests = [chest(OLD_CHEST, { cobblestone: 64, torch: 3 }), chest(NEW_CHEST)];
  const world = trip({ chests });
  let notedAtWithdraw: HaulNote["carried"] | undefined;
  beforeChest(world, "withdraw", () => { notedAtWithdraw = world.note()?.carried; });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(chests[0]!.holds.size, 0);
  assert.deepEqual(Object.fromEntries(chests[1]!.holds), { cobblestone: 64, torch: 3 });
  assert.deepEqual(world.runtime.snapshot.inventory, []);
  assert.deepEqual(world.note()?.carried, []);
  assert.deepEqual(notedAtWithdraw, TAKEN);
  assert.match(detailOf(result), /^took 64 cobblestone, 3 torch from your old chests; stored 64 cobblestone, 3 torch in your home chest at /u);
  assert.match(detailOf(result), /your old chests hold nothing more; released your old land \(1 plot\)$/u);
  assert.deepEqual(actions(world.runtime), ["inspect 2,-2", "withdraw 2,-2", "navigate", "deposit 199,-1", "unprotect_region"]);
});

// What comes out of the old house's chests is the bot's stock, on an order too (plan 2026-12-25-collab-after-trust Task 1b).
test("what a trip takes out of the old chests is told as stock", async () => {
  const world = trip();
  const told: unknown[] = [];
  const result = await runStep(stepSchema.parse({ skill: "move_things" }), { ...world.context, tookStock: (items) => told.push(...items) });
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(told, TAKEN);
});

test("a bot with no old land is refused before any action: no move, no noted door, no home, or gone back to its old house", async () => {
  for (const setup of [{ home: { ...homeAt(NEW) } }, { note: haulOf([], null) }, { note: null }, { home: null }, { home: { ...homeAt(OLD), moved: true } }] as const) {
    const world = trip(setup);
    const result = await run(world);
    assert.equal(result.status, "failed", JSON.stringify(setup));
    assert.match(detailOf(result), /^you have no old house to empty: move_things is only for a house you moved out of/u);
    assert.deepEqual(world.runtime.submitted, []);
  }
});

test("a bot in another dimension than its home is refused before any action", async () => {
  const world = trip();
  world.runtime.snapshot = { ...world.runtime.snapshot, dimension: "minecraft:the_nether" };
  const result = await run(world);
  assert.equal(result.status, "failed");
  assert.equal(detailOf(result), "your home is in minecraft:overworld: go there first, then move_things again");
  assert.deepEqual(world.runtime.submitted, []);
});

test("what an earlier trip carried is stored before any old chest is opened", async () => {
  const world = trip({ inventory: [stack("bread", 5)], note: haulOf([{ item: "bread", count: 5 }]) });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(actions(world.runtime).slice(0, 3), ["navigate", "deposit 199,-1", "inspect 2,-2"]);
  assert.match(detailOf(result), /stored 5 bread in your home chest at .*took 64 cobblestone, 3 torch/u);
});

test("the only axe or bed stays carried and leaves the note; so does an item no longer carried", async () => {
  const chests = [chest(OLD_CHEST, { red_bed: 1 }), chest(NEW_CHEST)];
  const world = trip({ inventory: [AXE], note: haulOf([{ item: "iron_axe", count: 1 }, { item: "bread", count: 5 }]), chests });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /kept 1 iron_axe: your only axe/u);
  assert.match(detailOf(result), /kept 1 red_bed: your only bed/u);
  assert.deepEqual(world.note()?.carried, []);
  assert.deepEqual(held(world.runtime), { iron_axe: 1, red_bed: 1 });
  assert.equal(actions(world.runtime).some((call) => call.startsWith("deposit")), false);
});

test("with no free slot and an old chest still holding something, it says what the chests hold and have unread, walks nowhere and releases nothing", async () => {
  const { items: _items, ...bare } = known(chest(OLD_CHEST_2));
  const seen = chest(OLD_CHEST, { cobblestone: 64, torch: 3 });
  for (const [containers, held] of [
    [[known(seen)], "as last seen, your old chests hold 64 cobblestone, 3 torch (in 1 of them)"],
    [[known(seen), bare], "as last seen, your old chests hold 64 cobblestone, 3 torch (in 1 of them); 1 of them not looked into yet"],
  ] as const) {
    const world = trip({ inventory: FULL(), containers, areas: [...rows(), BOX(3)] });
    const result = await run(world);
    assert.equal(result.status, "failed");
    assert.equal(detailOf(result), `${held}; your pockets are full: store_items or drop_item first, then move_things again`);
    assert.deepEqual(actions(world.runtime), []);
    assert.deepEqual(regionIds(world.runtime), [1, 2, 3]);
  }
});

test("one free slot and a part stack of the item take a whole stack and the part's room", async () => {
  const carried = [COBBLE(32), ...Array.from({ length: 34 }, (_, index) => stack(`dirt_${index}`, 1))];
  const world = trip({ inventory: carried, chests: [chest(OLD_CHEST, { cobblestone: 200 }), chest(NEW_CHEST)] });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /^took 96 cobblestone from your old chests/u);
  assert.match(detailOf(result), /your old chests still hold 104 cobblestone \(in 1 of them\)/u);
});

test("two old chests and slots for one: the nearest is taken, what remains is counted and the step goes on", async () => {
  const filler = Array.from({ length: 35 }, (_, index) => stack(`dirt_${index}`, 1));
  // The far chest is listed first: only the sort by distance takes the near one.
  const chests = [chest(OLD_CHEST_2, { cobblestone: 64 }), chest(OLD_CHEST, { cobblestone: 64 }), chest(NEW_CHEST)];
  const world = trip({ inventory: filler, chests });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(withdraws(world.runtime).length, 1);
  assert.deepEqual([Object.fromEntries(chests[0]!.holds), Object.fromEntries(chests[1]!.holds)], [{ cobblestone: 64 }, {}]);
  assert.match(detailOf(result), /your old chests still hold 64 cobblestone \(in 1 of them\): send move_things again for them$/u);
});

test("trips that take the same load each name another part, so three of them are no stuck step", async () => {
  const filler = Array.from({ length: 35 }, (_, index) => stack(`dirt_${index}`, 1));
  const chests = [chest(OLD_CHEST, { cobblestone: 256 }), chest(NEW_CHEST)];
  const world = trip({ inventory: filler, chests });
  const parts: (string | undefined)[] = [];
  for (let trips = 0; trips < 3; trips++) {
    world.runtime.containers = chests.map(known);
    const result = await run(world);
    assert.equal(result.status, "done", detailOf(result));
    parts.push(result.status === "done" ? result.goesOn : undefined);
  }
  assert.equal(new Set(parts).size, 3, JSON.stringify(parts));
  assert.equal(parts.includes(undefined), false);
});

for (const [name, item, worn] of [
  ["armour", "iron_chestplate", { armour: { worn: [{ slot: "torso", item: "iron_chestplate" }], carried: [] } }],
  ["the off-hand", "shield", { offHand: { name: "shield", count: 1 } }],
] as const) {
  test(`a hauled piece put on since (${name}) leaves the note and the trip goes on`, async () => {
    const world = trip({ inventory: [stack(item, 1)], note: haulOf([{ item, count: 1 }]) });
    world.runtime.snapshot = { ...world.runtime.snapshot, ...worn };
    // A deposit of a worn piece, as the game answers it.
    beforeChest(world, "deposit", (input) => {
      if (!itemsOf(input).some((entry) => entry.item_name === item)) return;
      world.runtime.failNext.use_container = { error: `[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: ${item} 0/1 ([CONTAINER_ITEM_WORN] ${item} is worn).` };
    });
    const result = await run(world);
    assert.equal(result.status, "done", detailOf(result));
    assert.deepEqual(world.note()?.carried, []);
    assert.deepEqual(withdraws(world.runtime), ["withdraw 2,-2"]);
  });
}

test("another owner's chest on an old plot is never opened", async () => {
  const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest(OLD_CHEST_2, { gold_ingot: 9 }), chest(NEW_CHEST)];
  const world = trip({ chests });
  const query = world.runtime.queryBotData.bind(world.runtime);
  const { x, y, z } = OLD_CHEST_2;
  world.runtime.queryBotData = async (sql) => sql.includes("FROM observed_claims") ? [["Theo", "structure", x, y, z, x, y, z, null, null, null, "2026-01-01T00:00:00Z"]] : query(sql);
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(actions(world.runtime).filter((call) => call.endsWith(" -2,-2")), []);
  assert.deepEqual(Object.fromEntries(chests[1]!.holds), { gold_ingot: 9 });
});

test("a chest of the new home, and a container outside the old boxes, are not old chests: the old land is released", async () => {
  const chests = [chest({ x: 15, y: 64, z: 0 }, { gold_ingot: 9 }), chest(NEW_CHEST, { apple: 1 })];
  const world = trip({ chests });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(detailOf(result), "no chest of yours stands on your old land: nothing to carry; released your old land (1 plot)");
  assert.deepEqual(unprotected(world.runtime), [1]);
});

/** A pen on a pen plot (15 wide) at x -17, which touches the old home plot (21 wide) on its west side, with 4 animals last counted. */
const OLD_PEN: KnownPen = {
  state: "ready", box: { min: { x: -19, y: 64, z: -1 }, max: { x: -15, y: 67, z: 1 } }, gate: { x: -15, y: 64, z: 0 }, facing: "east", size: 3, dimension: "overworld", madeAt: "t0", homeDoor: OLD, regionId: 5,
  census: { seenAt: "t1", changedAt: "t1", animals: [{ name: "cow", adults: 2, young: 1 }, { name: "sheep", adults: 1, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 },
};
/** An old land of two plots, the home's and the pen's, its one known chest gone (so empty). */
const penned = (setup: Setup = {}): Trip => trip({ chests: [chest(NEW_CHEST, { apple: 1 })], containers: [known(chest(OLD_CHEST, { cobblestone: 64 }))], areas: [...rows(), plotRow(5, "pen", { x: -17, y: 64, z: 0 }, "Dirk")], pens: [OLD_PEN], ...setup });
/** The note as a restart reads it back from the memory. */
const restarted = (note: HaulNote | null): HaulNote => haulNoteSchema.parse(JSON.parse(JSON.stringify(note)));

test("a trip that would release and finds animals in an old pen says so and releases nothing; the next one, after a restart too, releases", async () => {
  const world = penned();
  const first = await run(world);
  assert.equal(first.status, "done", detailOf(first));
  assert.equal(detailOf(first), "your old chests hold nothing: nothing to carry; your old pens hold 3 cow, 1 sheep at gate x=-15 y=64 z=0, so your old land is not given up yet: {\"skill\":\"pen\",\"do\":\"cull\",\"animal\":\"<id>\",\"keep\":<n>} kills the grown ones beyond keep for their drops (go_to that gate first: it acts on the pen within 48 blocks of you that holds the most grown ones of that kind), or send move_things again: once your old chests are empty it gives the land up and the animals still there stay");
  // Sent from the old gate, the named step takes the old pen, not one kept at the new home.
  const named = /\{"skill":"pen"[^}]*\}/u.exec(detailOf(first))![0].replace("<id>", "cow").replace("<n>", "0");
  const atNewHome: KnownPen = { ...OLD_PEN, gate: { x: 205, y: 64, z: 0 } };
  assert.equal(penForStep([atNewHome, OLD_PEN], stepSchema.parse(JSON.parse(named)), { position: { x: -15, y: 64, z: 0 }, dimension: "overworld" }), OLD_PEN);
  assert.deepEqual(unprotected(world.runtime), []);
  assert.deepEqual(world.note()?.released, RELEASED);

  const next = penned({ note: restarted(world.note()) });
  const second = await run(next);
  assert.equal(second.status, "done", detailOf(second));
  assert.equal(detailOf(second), "your old chests hold nothing: nothing to carry; 4 animals in your old pens stay there; released your old land (2 plots)");
  assert.deepEqual([...unprotected(next.runtime)].sort(), [1, 5]);
});

test("a trip that cannot release yet does not count as telling: the first one that would release still releases nothing", async () => {
  const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest(NEW_CHEST)];
  const areas = [...rows(), plotRow(5, "pen", { x: -17, y: 64, z: 0 }, "Dirk")];
  const world = trip({ chests, areas, pens: [OLD_PEN] });
  beforeChest(world, "inspect", () => { world.runtime.failNext.use_container = { error: "[CONTAINER_UNREACHABLE] Pathfinder could not reach the container: no path." }; });
  await run(world);
  const next = trip({ chests, areas, pens: [OLD_PEN], note: restarted(world.note()) });
  const second = await run(next);
  assert.equal(second.status, "done", detailOf(second));
  assert.match(detailOf(second), /your old land is not given up yet/u);
  assert.deepEqual(unprotected(next.runtime), []);
});

test("a pen of another dimension on the same columns holds no animal of the old land: the land is released at once", async () => {
  const world = penned({ pens: [{ ...OLD_PEN, dimension: "minecraft:the_nether" }] });
  const result = await run(world);
  assert.equal(detailOf(result), "your old chests hold nothing: nothing to carry; released your old land (2 plots)");
});

test("a known chest that is gone counts as empty", async () => {
  const world = trip({ chests: [chest(NEW_CHEST)], containers: [known(chest(OLD_CHEST, { cobblestone: 64 }))] });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(detailOf(result), "your old chests hold nothing: nothing to carry; released your old land (1 plot)");
  assert.deepEqual(actions(world.runtime), ["inspect 2,-2", "unprotect_region"]);
});

test("a withdraw that moves nothing is told with its cause, and leaves no haul", async () => {
  const world = trip();
  beforeChest(world, "withdraw", () => { world.runtime.failNext.use_container = { error: "[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: cobblestone 0/64." }; });
  const result = await run(world);
  assert.equal(result.status, "failed");
  assert.equal(detailOf(result), "could not take from the chest at x=2 y=64 z=-2: [CONTAINER_BATCH_INCOMPLETE] Observed item transfers: cobblestone 0/64.; your old chests still hold 64 cobblestone, 3 torch (in 1 of them): send move_things again for them");
  assert.deepEqual(world.note()?.carried, []);
});

test("an old chest that cannot be opened is told, the next one is taken, and the old land is kept", async () => {
  const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest(OLD_CHEST_2, { torch: 3 }), chest(NEW_CHEST)];
  const world = trip({ chests, areas: [...rows(), BOX(3)] });
  beforeChest(world, "inspect", (input) => {
    if (input.x === OLD_CHEST.x) world.runtime.failNext.use_container = { error: "[CONTAINER_UNREACHABLE] Pathfinder could not reach the container: no path." };
  });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /could not open the chest at x=2 y=64 z=-2: \[CONTAINER_UNREACHABLE\]/u);
  assert.match(detailOf(result), /your old chests still hold 64 cobblestone \(in 1 of them\)/u);
  assert.deepEqual(unprotected(world.runtime), []);
  assert.deepEqual(regionIds(world.runtime), [1, 2, 3]);
  assert.deepEqual(world.note()?.released, RELEASED);
});

test("no room at home fails the trip, keeps the haul in the note and says so", async () => {
  const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest(NEW_CHEST, {}, 27)];
  const world = trip({ chests });
  world.runtime.containers[1] = { ...NEW_CHEST, blockName: "chest", slotCount: 27, usedSlots: 27 };
  const result = await run(world);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /no chest in your home has room and you carry none.*move_things again/u);
  assert.deepEqual(world.note()?.carried, [{ item: "cobblestone", count: 64 }]);
  assert.deepEqual(held(world.runtime), { cobblestone: 64 });
});

// Another bot or a player fills the home chest between the trip's read of it and its deposit.
for (const [what, inside, went] of [["all of it", { dirt: 64 }, 0], ["all but one stack's room", { cobblestone: 40 }, 24]] as const) {
  test(`a home chest that fills ${what} before the deposit: the trip fails, the note keeps what did not go in, and the next one stores it`, async () => {
    const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest(NEW_CHEST, {}, 1)];
    const world = trip({ chests });
    beforeChest(world, "deposit", () => { for (const [item, count] of Object.entries(inside)) chests[1]!.holds.set(item, count); });
    const result = await run(world);
    const rest = 64 - went;
    assert.equal(result.status, "failed", detailOf(result));
    assert.match(detailOf(result), /move_things again/u);
    assert.deepEqual(world.note()?.carried, [{ item: "cobblestone", count: rest }]);
    assert.deepEqual(held(world.runtime), { cobblestone: rest });
    assert.deepEqual(world.journaled.map(({ detail }) => detail), went === 0 ? [] : [`carried ${went} cobblestone from your old house to your home`]);
    chests[1]!.holds.clear();
    const next = trip({ chests, note: world.note(), inventory: world.runtime.snapshot.inventory });
    const after = await run(next);
    assert.equal(after.status, "done", detailOf(after));
    assert.deepEqual([chests[1]!.holds.get("cobblestone"), held(next.runtime), next.note()?.carried], [rest, {}, []]);
  });
}

test("a stop after a withdraw keeps the haul, and the next trip stores the smaller of the note and the inventory", async () => {
  const controller = new AbortController();
  const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest(NEW_CHEST)];
  const world = trip({ chests, signal: controller.signal });
  afterChest(world, "withdraw", () => { controller.abort(); });
  assert.deepEqual(await run(world), { status: "stopped" });
  assert.deepEqual(world.note()?.carried, [{ item: "cobblestone", count: 64 }]);
  // Used 54 of them meanwhile: the next trip stores the 10 left, never more.
  world.runtime.addItem("cobblestone", -54);
  const next = trip({ chests, note: world.note(), inventory: world.runtime.snapshot.inventory });
  const result = await run(next);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(chests[1]!.holds.get("cobblestone"), 10);
  assert.deepEqual(next.note()?.carried, []);
});

const TAKE = ["inspect 2,-2", "withdraw 2,-2"];
const STORE = ["navigate", "deposit 199,-1"];

/** A way a trip is cut: what it ends as, what the note keeps and what was sent. */
interface Cut {
  readonly name: string;
  readonly setup?: Setup;
  arrange(world: Trip, controller: AbortController): void;
  readonly status: SkillResult["status"];
  readonly carried: HaulNote["carried"];
  readonly sent: readonly string[];
  readonly says?: RegExp;
  readonly never?: RegExp;
}

const CUTS: readonly Cut[] = [
  {
    name: "a death after a withdraw",
    arrange(world) {
      let dead = false;
      world.context.body.beforeSubmit = async () => dead;
      afterChest(world, "withdraw", () => { dead = true; });
    },
    status: "failed", carried: TAKEN, sent: TAKE,
  },
  {
    name: "a walk home that fails after a withdraw",
    arrange(world) { world.runtime.failures.navigate = "no path"; },
    status: "failed", carried: TAKEN, sent: [...TAKE, "navigate"],
    says: /could not walk to your home .*go_to it, then send move_things again/u, never: /store again|store_items/u,
  },
  {
    name: "a reflex during a withdraw",
    arrange(world) { afterChest(world, "withdraw", () => CUT); },
    status: "failed", carried: TAKEN, sent: TAKE,
    says: /the body was taken: a reflex or an event cut it short; send move_things again when it is over/u,
  },
  {
    name: "a reflex after the home deposit stored all of it",
    arrange(world) { afterChest(world, "deposit", () => CUT); },
    status: "done", carried: [], sent: [...TAKE, ...STORE, "unprotect_region"],
    says: /stored 64 cobblestone, 3 torch in your home/u, never: /store_items|store again|remembered/u,
  },
  {
    name: "a stop during the home deposit of this trip's haul",
    arrange(world, controller) { afterChest(world, "deposit", () => { controller.abort(); }); },
    status: "stopped", carried: [], sent: [...TAKE, ...STORE],
  },
  {
    name: "a stop during the home deposit of an earlier haul",
    setup: { inventory: [stack("bread", 5)], note: haulOf([{ item: "bread", count: 5 }]) },
    arrange(world, controller) { afterChest(world, "deposit", () => { controller.abort(); }); },
    status: "stopped", carried: [], sent: STORE,
  },
];

for (const cut of CUTS) {
  test(`a trip cut by ${cut.name} keeps in the note only what is still carried`, async () => {
    const controller = new AbortController();
    const world = trip({ ...cut.setup, signal: controller.signal });
    cut.arrange(world, controller);
    const result = await run(world);
    assert.equal(result.status, cut.status, detailOf(result));
    assert.deepEqual(world.note()?.carried, cut.carried);
    assert.deepEqual(actions(world.runtime), cut.sent);
    if (cut.says !== undefined) assert.match(detailOf(result), cut.says);
    if (cut.never !== undefined) assert.doesNotMatch(detailOf(result), cut.never);
  });
}

/**
 * A home claimed from a player: no plan of it. Its box is what the claim gives: the room's walls joined with the 9 x 9
 * plot on the door (`claimOfSign`), or, with no room read, the door cell alone.
 */
function claimedHome(claim: "room" | "area"): HomeRecord {
  const { template: _template, size: _size, style: _style, ...house } = HOME.house;
  const box = claim === "room" ? { min: { x: NEW.x - 4, y: 60, z: -4 }, max: { x: NEW.x + 4, y: 74, z: 4 } } : { min: NEW, max: NEW };
  return { ...HOME, ...box, house };
}

/** Walls two blocks high round the inside `from`..`to` (x, z) behind the door at {@link NEW}, which faces south. */
function walls(runtime: FakeRuntime, from: readonly [number, number], to: readonly [number, number]): void {
  for (let x = from[0] - 1; x <= to[0] + 1; x += 1) for (let z = from[1] - 1; z <= to[1] + 1; z += 1) {
    if (x >= from[0] && x <= to[0] && z >= from[1] && z <= to[1]) continue;
    for (const y of [64, 65]) runtime.world.set(`${x},${y},${z}`, "oak_planks");
  }
  for (const y of [64, 65]) runtime.world.set(`${NEW.x},${y},${NEW.z}`, "oak_door");
}

const CARRIED_CHEST: CarriedStack = { name: "chest", count: 1, families: ["storage"] };

/** A trip home to a claimed house: `claim` as above, `inner` the walled floor behind its door (absent: no walls). */
function claimedTrip(claim: "room" | "area", setup: Setup, inner?: readonly [readonly [number, number], readonly [number, number]]): Trip {
  const world = trip({ home: claimedHome(claim), ...setup });
  world.runtime.itemFamilies = { storage: ["chest"] };
  if (inner !== undefined) walls(world.runtime, ...inner);
  return world;
}

const ROOM_INSIDE = [[199, -3], [201, -1]] as const;
/** A hut of one floor cell, the one in front of the door: no chest may stand there. */
const HUT_INSIDE = [[200, -1], [200, -1]] as const;
const placedAt = (world: Trip) => world.runtime.submitted.filter((call) => call.tool === "place_block").map(({ input }) => [input.x, input.y, input.z]);

// Review S2: the old chest was emptied into the pockets for good, and each later trip told a step that cannot work.
test("a claimed house that can take no load has nothing taken from the old chests, and keeps the old land", async () => {
  const cases = [
    ["no room read", "area", [CARRIED_CHEST], undefined, /no free floor cell in a closed room behind its door/u],
    ["no walls", "room", [CARRIED_CHEST], undefined, /no free floor cell in a closed room behind its door/u],
    ["one floor cell, at the door", "room", [CARRIED_CHEST], HUT_INSIDE, /no free floor cell in a closed room behind its door/u],
    ["no chest carried", "room", [], ROOM_INSIDE, /you carry none: craft_item makes one chest from what you carry, get_items fetches what is short/u],
  ] as const;
  for (const [name, claim, inventory, inner, why] of cases) {
    const world = claimedTrip(claim, { chests: [chest(OLD_CHEST, { cobblestone: 64, diamond: 5 })], inventory }, inner);
    for (let trips = 0; trips < 2; trips += 1) {
      const result = await run(world);
      assert.equal(result.status, "failed", `${name}: ${detailOf(result)}`);
      assert.match(detailOf(result), why, name);
      assert.match(detailOf(result), /nothing was taken .*your old chests still hold 64 cobblestone, 5 diamond \(in 1 of them\)$/u, name);
      assert.doesNotMatch(detailOf(result), /send move_things again for them|clear a floor cell/u, name);
    }
    // A home that is loaded from here is judged without a walk.
    assert.deepEqual([withdraws(world.runtime), placedAt(world), unprotected(world.runtime), actions(world.runtime).includes("navigate")], [[], [], [], false], name);
  }
});

test("a claimed house takes the load into a chest a player set there, which no row knows", async () => {
  for (const claim of ["area", "room"] as const) {
    const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest(NEW_CHEST)];
    const world = claimedTrip(claim, { chests, containers: [known(chests[0]!)] });
    world.runtime.world.set(`${NEW_CHEST.x},${NEW_CHEST.y},${NEW_CHEST.z}`, "chest");
    const result = await run(world);
    assert.equal(result.status, "done", `${claim}: ${detailOf(result)}`);
    assert.deepEqual(Object.fromEntries(chests[1]!.holds), { cobblestone: 64 }, claim);
    assert.match(detailOf(result), /released your old land/u, claim);
  }
});

test("a claimed house with no room read and old chests that hold nothing gives its old land back", async () => {
  const world = claimedTrip("area", { chests: [chest(OLD_CHEST)] });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /released your old land/u);
});

const storeOwn = (world: Trip): Promise<SkillResult> => runStep(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }] }), world.context);

test("store_items at a claimed house takes a chest a player set there, else says the way out", async () => {
  const load = stack("cobblestone", 8);
  const set = claimedTrip("area", { chests: [chest(NEW_CHEST)], containers: [], inventory: [load] });
  set.runtime.world.set(`${NEW_CHEST.x},${NEW_CHEST.y},${NEW_CHEST.z}`, "chest");
  assert.equal((await storeOwn(set)).status, "done");

  for (const [name, inventory, noFreeCell] of [["no chest carried", [load], true], ["a chest carried", [load, CARRIED_CHEST], true]] as const) {
    const world = claimedTrip("area", { chests: [], containers: [], inventory });
    const result = await storeOwn(world);
    assert.equal(result.status, "failed", name);
    assert.match(detailOf(result), /no free floor cell in a closed room behind its door takes one; a player can set a chest on your home plot, or make another house of yours your home \(set_home\), or drop_item what you need least$/u, name);
    assert.equal(result.status === "failed" && result.noFreeCell === true, noFreeCell, name);
    assert.deepEqual(placedAt(world), [], name);
  }
});

test("store_items at a claimed room with no chest carried says how to get one, and keeps no no-free-cell", async () => {
  const world = claimedTrip("room", { chests: [], containers: [], inventory: [stack("cobblestone", 8)] }, ROOM_INSIDE);
  const result = await storeOwn(world);
  assert.match(detailOf(result), /you carry none: craft_item makes one chest from what you carry, get_items fetches what is short/u);
  assert.equal(result.status === "failed" && result.noFreeCell === true, false);
});

// From far off the home is not loaded: it is looked at from its door before anything is said or taken.
test("a claimed home that is not loaded from the old house is looked at from its door first", async () => {
  const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest(NEW_CHEST)];
  const world = claimedTrip("area", { chests, containers: [known(chests[0]!)] });
  const cell = `${NEW_CHEST.x},${NEW_CHEST.y},${NEW_CHEST.z}`;
  world.runtime.world.set(cell, "unloaded");
  const submit = world.runtime.submit;
  world.runtime.submit = async (tool, input) => {
    if (tool === "navigate" && world.runtime.world.get(cell) === "unloaded") world.runtime.world.set(cell, "chest");
    return submit(tool, input);
  };
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(actions(world.runtime)[0], "navigate");
  assert.deepEqual(Object.fromEntries(chests[1]!.holds), { cobblestone: 64 });
});

test("a claimed home that cannot be walked to for that look has nothing taken for it", async () => {
  const chests = [chest(OLD_CHEST, { cobblestone: 64 })];
  const world = claimedTrip("area", { chests });
  world.runtime.world.set(`${NEW_CHEST.x},${NEW_CHEST.y},${NEW_CHEST.z}`, "unloaded");
  world.runtime.failNext.navigate = { error: "[NO_PATH] no path" };
  const result = await run(world);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /could not walk to your home .*\[NO_PATH\] no path; go_to it, then send move_things again$/u);
  assert.deepEqual(withdraws(world.runtime), []);
});

test("a claimed house's carried chest is set inside its walls, on a solid floor, never beside the door", async () => {
  // Farthest from the door first, then x; the second case takes the floor from under the first choice.
  for (const [hole, at] of [[undefined, [199, 64, -3]], ["199,63,-3", [201, 64, -3]]] as const) {
    const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest({ x: at[0], y: at[1], z: at[2] })];
    const world = claimedTrip("room", { chests, containers: [known(chests[0]!)], inventory: [CARRIED_CHEST] }, ROOM_INSIDE);
    if (hole !== undefined) world.runtime.world.set(hole, "air");
    const result = await run(world);
    assert.equal(result.status, "done", detailOf(result));
    assert.deepEqual(placedAt(world), [at]);
    assert.match(detailOf(result), /stored 64 cobblestone in your home chest at .*; placed it there/u);
  }
});

/** A second house of Dirk's begun on a plot joined to the old home's, east of its door. */
const HALF_BUILT: UnfinishedHouse = { kind: "small medieval house", site: { door: { x: 21, y: 64, z: 0 }, facing: "north" }, part: 1, prepared: true, materials: {}, owner: "Dirk", dimension: "overworld" };
const withSecondPlot = (): ProtectedArea[] => [...rows(), plotRow(3, "home", HALF_BUILT.site.door, "Dirk")];
const GAVE_UP_HALF_BUILT = "gave up your unfinished small medieval house at x=21 y=64 z=0, on the land given back: it is no longer tracked, what stands there stays";

// Review S3: the bot walked back to land it had given up and went on building there.
test("giving the old land back gives up an unfinished house of the bot's own on it, noted now or kept as the previous one", async () => {
  const elsewhere: UnfinishedHouse = { ...HALF_BUILT, site: { door: NEW, facing: "north" } };
  const { previous: _none, ...other } = elsewhere;
  for (const [note, left] of [[HALF_BUILT, null], [{ ...HALF_BUILT, previous: other }, other], [{ ...elsewhere, previous: HALF_BUILT }, elsewhere], [{ ...HALF_BUILT, owner: "Ayla" }, { ...HALF_BUILT, owner: "Ayla" }], [{ ...HALF_BUILT, dimension: "the_nether" }, { ...HALF_BUILT, dimension: "the_nether" }]] as const) {
    const world = trip({ areas: withSecondPlot() });
    const building: { unfinished: UnfinishedHouse | null } = { unfinished: note };
    const result = await runStep(stepSchema.parse({ skill: "move_things" }), { ...world.context, building });
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), /released your old land \(2 plots\)/u);
    assert.deepEqual(building.unfinished, left, detailOf(result));
    const told = /gave up your unfinished small medieval house at x=21 y=64 z=0, on the land given back: it is no longer tracked, what stands there stays/u;
    assert.equal(told.test(detailOf(result)), JSON.stringify(note) !== JSON.stringify(left), detailOf(result));
  }
});

test("a give-back that fails midway keeps the unfinished house whose plot still stands", async () => {
  const world = trip({ areas: withSecondPlot() });
  world.runtime.unprotectRegion = async () => ({ status: "failed", error: "[NOT_OWNER] the region is not yours." });
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: HALF_BUILT };
  const result = await runStep(stepSchema.parse({ skill: "move_things" }), { ...world.context, building });
  assert.equal(result.status, "failed", detailOf(result));
  assert.equal(building.unfinished, HALF_BUILT);
});

test("a read that throws (containers, claims or regions) fails with nothing changed", async () => {
  const breakers: readonly ((runtime: FakeRuntime) => void)[] = [
    (runtime) => { runtime.knownContainers = async () => { throw new Error("bot data is down"); }; },
    (runtime) => { const query = runtime.queryBotData.bind(runtime); runtime.queryBotData = async (sql) => { if (sql.includes("FROM observed_claims")) throw new Error("bot data is down"); return query(sql); }; },
    (runtime) => { runtime.protectedRegions = async () => { throw new Error("bot data is down"); }; },
  ];
  for (const broken of breakers) {
    const world = trip({ inventory: [stack("bread", 5)], note: haulOf([{ item: "bread", count: 5 }]) });
    broken(world.runtime);
    const result = await run(world);
    assert.equal(result.status, "failed");
    assert.match(detailOf(result), /^could not read your land and chests \(.*\): nothing was moved; send move_things again$/u);
    assert.deepEqual(world.runtime.submitted, []);
    assert.deepEqual(world.saved, []);
  }
});

// ---- the old land is released once every old chest is read and empty (spec D8 step 4) ----

const BOX = (regionId: number): ProtectedArea => ({ regionId, label: "chest", owner: "Dirk", min: { x: -1, y: 63, z: -1 }, max: { x: 1, y: 70, z: 1 }, dimension: "overworld" });
const FULL = (): CarriedStack[] => Array.from({ length: 36 }, (_, index) => stack(`dirt_${index}`, 1));
/** The regions the fake's unprotect was asked for, in order. */
const unprotected = (runtime: FakeRuntime): number[] => runtime.submitted.filter((call) => call.tool === "unprotect_region").map((call) => call.input.region_id as number);
const regionIds = (runtime: FakeRuntime): number[] => runtime.areas.map((area) => area.regionId);

test("once every old chest is read and empty, the old boxes then the old plots are released, and the note names the door and the centres", async () => {
  const world = trip({ areas: [...rows(), BOX(3)] });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(unprotected(world.runtime), [3, 1]);
  assert.deepEqual(regionIds(world.runtime), [2]);
  assert.deepEqual(world.note()?.released, { doors: [OLD], centres: [OLD] });
  assert.match(detailOf(result), /; released your old land \(1 plot, 1 box\)$/u);
});

test("a full pack does not hold the release back when every old chest reads empty", async () => {
  const world = trip({ inventory: FULL(), chests: [chest(OLD_CHEST), chest(NEW_CHEST)], areas: rows() });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(unprotected(world.runtime), [1]);
});

test("a double chest whose halves show one holding is taken once, and the old land is released", async () => {
  // (unverified: stopgap for the double-chest contract check, not written yet; it waits for that check, or for Task 18's live read of a double chest. Both halves answer one holding here.)
  const shared = new Map([["cobblestone", 64]]);
  const chests: Chest[] = [{ at: OLD_CHEST, holds: shared, slots: 54 }, { at: OLD_CHEST_2, holds: shared, slots: 54 }, chest(NEW_CHEST)];
  const world = trip({ chests, areas: rows() });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(withdraws(world.runtime).length, 1);
  assert.deepEqual(held(world.runtime), {});
  assert.equal(chests[2]!.holds.get("cobblestone"), 64);
  assert.match(detailOf(result), /^took 64 cobblestone from your old chests/u);
  assert.deepEqual(unprotected(world.runtime), [1]);
});

test("worn armour and the off-hand are not pockets: with them in the inventory a free slot still takes a stack", async () => {
  const carried: CarriedStack[] = [{ ...stack("iron_chestplate", 1), location: "torso" }, { ...stack("shield", 1), location: "off-hand" }, ...Array.from({ length: 34 }, (_, index) => stack(`dirt_${index}`, 1))];
  const world = trip({ inventory: carried, chests: [chest(OLD_CHEST, { cobblestone: 64 }), chest(NEW_CHEST)], areas: rows() });
  world.runtime.snapshot = { ...world.runtime.snapshot, armour: { worn: [{ slot: "torso", item: "iron_chestplate" }], carried: [] }, offHand: { name: "shield", count: 1 } };
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /^took 64 cobblestone from your old chests/u);
});

test("a release that fails midway leaves the rest for the next trip, which reads the chests of what is left again", async () => {
  const world = trip({ areas: [...rows(), BOX(3)] });
  const release = world.runtime.unprotectRegion.bind(world.runtime);
  world.runtime.unprotectRegion = async (regionId) => {
    if (regionId !== 1) return release(regionId);
    world.runtime.submitted.push({ tool: "unprotect_region", input: { region_id: regionId } });
    return { status: "failed", error: "[INTERNAL] the store is down." };
  };
  const first = await run(world);
  assert.equal(first.status, "failed", detailOf(first));
  assert.match(detailOf(first), /the store is down/u);
  assert.deepEqual(regionIds(world.runtime), [1, 2]);
  world.runtime.unprotectRegion = release;
  const before = actions(world.runtime).length;
  const second = await run(world);
  assert.equal(second.status, "done", detailOf(second));
  assert.deepEqual(regionIds(world.runtime), [2]);
  assert.deepEqual(world.note()?.released, { doors: [OLD], centres: [OLD] });
  assert.ok(actions(world.runtime).slice(before).includes("inspect 2,-2"), JSON.stringify(actions(world.runtime).slice(before)));
});

// ---- reads that are cut short, the pack and the old chests, the give-back's answers, the journal, the stop ----

test("a chest read cut short (not complete) fails the trip before any action", async () => {
  const world = trip({ inventory: [stack("bread", 5)], note: haulOf([{ item: "bread", count: 5 }]) });
  const known = world.runtime.knownContainers.bind(world.runtime);
  world.runtime.readKnownContainers = async (owner, near, within, dimension) => ({ values: await known(owner, near, within, dimension), complete: false });
  const result = await run(world);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /^could not read your land and chests \(.*\): nothing was moved; send move_things again$/u);
  assert.deepEqual(world.runtime.submitted, []);
});

test("a protected-area read cut short (not complete) fails the trip before any action", async () => {
  const world = trip({ inventory: [stack("bread", 5)], note: haulOf([{ item: "bread", count: 5 }]) });
  const regions = world.runtime.protectedRegions.bind(world.runtime);
  world.runtime.readProtectedRegions = async () => ({ values: await regions(), complete: false });
  const result = await run(world);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /^could not read your land and chests \(.*\): nothing was moved; send move_things again$/u);
  assert.deepEqual(world.runtime.submitted, []);
  assert.deepEqual(world.saved, []);
});

test("two old plots: every old chest is read before the first plot is given back", async () => {
  // A farm plot (13 wide) at x -17 touches the old home plot on its west side: one old land of two plots, the chest on the farm.
  const farm = plotRow(3, "farm", { x: -17, y: 64, z: 0 }, "Dirk");
  const world = trip({ chests: [chest({ x: -15, y: 64, z: 0 }, { torch: 3 }), chest(NEW_CHEST)], areas: [...rows(), farm] });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  const firstRelease = actions(world.runtime).indexOf("unprotect_region");
  assert.ok(actions(world.runtime).slice(0, firstRelease).includes("inspect -15,0"), JSON.stringify(actions(world.runtime)));
  assert.deepEqual(unprotected(world.runtime), [3, 1]);
});

test("a known chest with no contents read yet, that cannot be looked into, keeps the old land", async () => {
  const { items: _items, ...bare } = known(chest(OLD_CHEST, { cobblestone: 64 }));
  const world = trip({ chests: [chest(OLD_CHEST, { cobblestone: 64 }), chest(NEW_CHEST)], containers: [bare, known(chest(NEW_CHEST))], areas: rows() });
  beforeChest(world, "inspect", () => { world.runtime.failNext.use_container = { error: "[CONTAINER_UNREACHABLE] Pathfinder could not reach the container: no path." }; });
  const result = await run(world);
  assert.match(detailOf(result), /1 of your old chests was not looked into/u);
  assert.deepEqual(unprotected(world.runtime), []);
  assert.deepEqual(world.note()?.released, RELEASED);
});

test("a full pack after the first chest: the second known chest is not opened and is counted as still holding", async () => {
  const filler = Array.from({ length: 35 }, (_, index) => stack(`dirt_${index}`, 1));
  const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest(OLD_CHEST_2, { torch: 3 }), chest(NEW_CHEST)];
  const world = trip({ inventory: filler, chests, areas: rows() });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(actions(world.runtime).includes("inspect -2,-2"), false, JSON.stringify(actions(world.runtime)));
  assert.match(detailOf(result), /your old chests still hold 3 torch \(in 1 of them\)/u);
  assert.deepEqual(unprotected(world.runtime), []);
});

test("a give-back that throws is told, the note keeps the plot's centre, and nothing more is released", async () => {
  const world = trip({ areas: [...rows(), BOX(3)] });
  const release = world.runtime.unprotectRegion.bind(world.runtime);
  world.runtime.unprotectRegion = async (regionId) => {
    if (regionId === 1) throw new Error("[INTERNAL] the store is down.");
    return release(regionId);
  };
  const result = await run(world);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /could not confirm giving back your old land \(.*the store is down/u);
  // Unknown whether the store released it: the note keeps the plot, and the next trip finds it released or releases it again.
  assert.deepEqual(world.note()?.released, { doors: [OLD], centres: [OLD] });
  // The box went first (boxes before plots); the plot whose answer was cut is still there.
  assert.deepEqual(regionIds(world.runtime), [1, 2]);
});

test("a give-back the server refuses leaves the plot's centre out of the note, so the next trip releases it again", async () => {
  const world = trip({ areas: rows() });
  const release = world.runtime.unprotectRegion.bind(world.runtime);
  world.runtime.unprotectRegion = async (regionId) => {
    if (regionId !== 1) return release(regionId);
    world.runtime.submitted.push({ tool: "unprotect_region", input: { region_id: regionId } });
    return { status: "failed", error: "[NOT_OWNER] the region is not yours." };
  };
  const result = await run(world);
  assert.equal(result.status, "failed", detailOf(result));
  assert.deepEqual(world.note()?.released, { doors: [], centres: [] });
});

test("the journal gets one hauled line for a trip that stored something, and old_land_released once the land is given back", async () => {
  const world = trip({ areas: [...rows(), BOX(3)] });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(world.journaled.map(({ event }) => event), ["hauled", "old_land_released"]);
  assert.match(world.journaled[0]!.detail, /64 cobblestone, 3 torch/u);
  assert.equal(world.journaled[1]!.detail, "released your old land (1 plot, 1 box)");
});

test("a trip that releases nothing journals no old_land_released line", async () => {
  const world = trip({ areas: rows() });
  beforeChest(world, "inspect", () => { world.runtime.failNext.use_container = { error: "[CONTAINER_UNREACHABLE] Pathfinder could not reach the container: no path." }; });
  const result = await run(world);
  assert.equal(result.status, "failed", detailOf(result));
  assert.deepEqual(world.journaled.map(({ event }) => event), []);
  assert.deepEqual(unprotected(world.runtime), []);
});

test("a plot refused after a box was released counts the box in what was released so far", async () => {
  const world = trip({ areas: [...rows(), BOX(3)] });
  const release = world.runtime.unprotectRegion.bind(world.runtime);
  world.runtime.unprotectRegion = async (regionId) => (regionId === 3 ? await release(regionId) : { status: "failed", error: "[NOT_OWNER] the region is not yours." });
  const result = await run(world);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /could not give back your old land \(released so far: 1 box\): \[NOT_OWNER\]/u);
});

test("a stop during the give-back ends the trip as stopped and says what was released: the plot after the cut stays, and the next trip releases it", async () => {
  const controller = new AbortController();
  const world = trip({ areas: [...rows(), BOX(3)], signal: controller.signal });
  const release = world.runtime.unprotectRegion.bind(world.runtime);
  world.runtime.unprotectRegion = async (regionId) => {
    const outcome = await release(regionId);
    if (regionId === 3) controller.abort();
    return outcome;
  };
  const result = await run(world);
  assert.deepEqual(result, { status: "stopped", gaveUp: "stopped giving back your old land (released so far: 1 box): send move_things again" });
  assert.deepEqual(regionIds(world.runtime), [1, 2]);
  const again = trip({ areas: world.runtime.areas, note: world.note() });
  const next = await run(again);
  assert.equal(next.status, "done", detailOf(next));
  assert.deepEqual(regionIds(again.runtime), [2]);
});

// Task 4 review note: the house was given up and the model was told nothing.
test("a stop during the give-back says the plots released so far and the unfinished house given up with them", async () => {
  const controller = new AbortController();
  const world = trip({ areas: withSecondPlot(), signal: controller.signal });
  const release = world.runtime.unprotectRegion.bind(world.runtime);
  world.runtime.unprotectRegion = async (regionId) => {
    const outcome = await release(regionId);
    controller.abort();
    return outcome;
  };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: HALF_BUILT };
  const result = await runStep(stepSchema.parse({ skill: "move_things" }), { ...world.context, building });
  assert.deepEqual(result, { status: "stopped", gaveUp: `stopped giving back your old land (released so far: 1 plot): send move_things again; ${GAVE_UP_HALF_BUILT}` });
  assert.equal(building.unfinished, null);
});

/** A second house of Dirk's, begun on the old home plot itself. */
const ON_OLD_PLOT: UnfinishedHouse = { ...HALF_BUILT, kind: "wooden house", site: { door: { x: 3, y: 64, z: 3 }, facing: "north" } };

test("two unfinished houses given up together are both named", async () => {
  const world = trip({ areas: withSecondPlot() });
  const { previous: _none, ...second } = ON_OLD_PLOT;
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: { ...HALF_BUILT, previous: second } };
  const result = await runStep(stepSchema.parse({ skill: "move_things" }), { ...world.context, building });
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(building.unfinished, null);
  assert.match(detailOf(result), /; gave up your unfinished small medieval house at x=21 y=64 z=0 and your unfinished wooden house at x=3 y=64 z=3, on the land given back: they are no longer tracked, what stands there stays$/u);
});

test("an areas read that fails once the last plot is released does not keep the unfinished house there", async () => {
  const world = trip({ areas: withSecondPlot() });
  const release = world.runtime.unprotectRegion.bind(world.runtime);
  world.runtime.unprotectRegion = async (regionId) => {
    const outcome = await release(regionId);
    if (regionId === 1) world.runtime.protectedRegions = async () => { throw new Error("bot data is down"); };
    return outcome;
  };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: HALF_BUILT };
  const result = await runStep(stepSchema.parse({ skill: "move_things" }), { ...world.context, building });
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(detailOf(result).endsWith(GAVE_UP_HALF_BUILT), detailOf(result));
  assert.equal(building.unfinished, null);
});

test("a door plot released with its answer cut and no read after it: the next trip finishes the house note", async () => {
  const world = trip({ areas: rows() });
  const release = world.runtime.unprotectRegion.bind(world.runtime);
  const read = world.runtime.protectedRegions;
  world.runtime.unprotectRegion = async (regionId) => {
    await release(regionId);
    world.runtime.protectedRegions = async () => { throw new Error("bot data is down"); };
    throw new Error("the answer was lost");
  };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: ON_OLD_PLOT };
  const step = () => runStep(stepSchema.parse({ skill: "move_things" }), { ...world.context, building });
  const first = await step();
  assert.equal(first.status, "failed", detailOf(first));
  assert.equal(building.unfinished, ON_OLD_PLOT, "not known to be released");

  world.runtime.protectedRegions = read;
  const second = await step();
  assert.deepEqual(second, { status: "done", detail: "gave up your unfinished wooden house at x=3 y=64 z=3, on the land given back: it is no longer tracked, what stands there stays" });
  assert.equal(building.unfinished, null);
});
