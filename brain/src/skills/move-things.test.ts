// move_things (collaboration S2b, spec D8 steps 1-3): one trip from the old house's chests to the new home, what the haul
// note keeps of it, and every way a trip ends early. The chests are played over the shared runtime fake (chest-fixtures).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import type { HomeRecord } from "../mind.ts";
import type { CarriedStack, ForegroundState, KnownContainer, Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import type { HaulNote } from "../village/notes.ts";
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
  const villageMove = { pendingMove: () => null, moveDone: () => {}, haulNote: () => note, saveHaul: (next: HaulNote) => { note = next; saved.push(next); } };
  const home = setup.home === undefined ? HOME : setup.home;
  const context = contextFor(runtime, { self: "Dirk", home: () => home, villageMove, ...(setup.signal !== undefined && { signal: setup.signal }) });
  return { runtime, saved, context, note: () => note };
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
  assert.match(detailOf(result), /your old chests hold nothing more$/u);
  assert.deepEqual(actions(world.runtime), ["inspect 2,-2", "withdraw 2,-2", "navigate", "deposit 199,-1"]);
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

test("with no free slot it says so before any walk", async () => {
  const full = Array.from({ length: 36 }, (_, index) => stack(`dirt_${index}`, 1));
  const world = trip({ inventory: full });
  const result = await run(world);
  assert.equal(result.status, "failed");
  assert.equal(detailOf(result), "your pockets are full: store_items or drop_item first, then move_things again");
  assert.deepEqual(world.runtime.submitted, []);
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

test("a chest of the new home, and a container outside the old boxes, are not old chests", async () => {
  const chests = [chest({ x: 15, y: 64, z: 0 }, { gold_ingot: 9 }), chest(NEW_CHEST, { apple: 1 })];
  const world = trip({ chests });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(detailOf(result), "no chest of yours stands on your old land: nothing to carry");
  assert.deepEqual(world.runtime.submitted, []);
});

test("a known chest that is gone counts as empty", async () => {
  const world = trip({ chests: [chest(NEW_CHEST)], containers: [known(chest(OLD_CHEST, { cobblestone: 64 }))] });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(detailOf(result), "your old chests hold nothing: nothing to carry");
  assert.deepEqual(actions(world.runtime), ["inspect 2,-2"]);
});

test("a withdraw that moves nothing is told with its cause, and leaves no haul", async () => {
  const world = trip();
  beforeChest(world, "withdraw", () => { world.runtime.failNext.use_container = { error: "[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: cobblestone 0/64." }; });
  const result = await run(world);
  assert.equal(result.status, "failed");
  assert.equal(detailOf(result), "could not take from the chest at x=2 y=64 z=-2: [CONTAINER_BATCH_INCOMPLETE] Observed item transfers: cobblestone 0/64.; your old chests still hold 64 cobblestone, 3 torch (in 1 of them): send move_things again for them");
  assert.deepEqual(world.note()?.carried, []);
});

test("an old chest that cannot be opened is told, and the next one is taken", async () => {
  const chests = [chest(OLD_CHEST, { cobblestone: 64 }), chest(OLD_CHEST_2, { torch: 3 }), chest(NEW_CHEST)];
  const world = trip({ chests });
  beforeChest(world, "inspect", (input) => {
    if (input.x === OLD_CHEST.x) world.runtime.failNext.use_container = { error: "[CONTAINER_UNREACHABLE] Pathfinder could not reach the container: no path." };
  });
  const result = await run(world);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /could not open the chest at x=2 y=64 z=-2: \[CONTAINER_UNREACHABLE\]/u);
  assert.match(detailOf(result), /your old chests still hold 64 cobblestone \(in 1 of them\)/u);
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
    status: "done", carried: [], sent: [...TAKE, ...STORE],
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
