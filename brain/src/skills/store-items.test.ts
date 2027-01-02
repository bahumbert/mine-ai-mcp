// Tests of store_items: the walk home, the deposits into the home's chests, and the container it places when none has room (plan 2026-12-11-l6-storage-stock Task 2).
import assert from "node:assert/strict";
import test from "node:test";
import { sleepOutcomes } from "#src/actions/sleep/contract.js";
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { stepSchema } from "../actions.ts";
import { planTemplate } from "../building/plan.ts";
import { classicTemplate } from "../building/templates.ts";
import type { HomeRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import type { ProtectedArea } from "../runtime-types.ts";
import type { BotSnapshot as Snapshot, CarriedStack, ForegroundState, ForegroundTool, KnownContainer, Position } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime, vanillaItemFamilies } from "../testing.ts";
import { houseBox } from "../building/house-site.ts";
import { sleepEvidence } from "../shelter/bed-shelter-fixtures.test.ts";
import { granted } from "./claim-chest-fixtures.test.ts";
import { contextFor, owing } from "./skill-fixtures.test.ts";
import { warehouseMember } from "../village/village-fixtures.test.ts";
import { readUsableNoChest } from "../village/warehouse.ts";
import { CHEST_PLACE_TRIES } from "./store-deposit.ts";

const DOOR: Position = { x: 0, y: 64, z: 0 };
/** The small house at door (0, 64, 0) facing south: its interior runs x -1..1, z -1..-3 (the cell (0, -1) is the one in front of the door). */
function homeIn(dimension: string): HomeRecord {
  const template = classicTemplate(undefined, "small")!; // the default style's small house
  const { min, max } = houseBox(planTemplate(template, { door: DOOR, facing: "south" }).batches.flat());
  return { name: "your home", door: DOOR, facing: "south", dimension, min, max, house: { size: "small", style: template.classic!.style, door: DOOR, facing: "south", materials: {}, dimension } };
}
const HOME = homeIn("overworld");

/** The first three spots `chestSpots` gives in this house as each earlier one is tried (farthest from the door first, then none beside a tried one). */
const SPOTS: readonly Position[] = [{ x: -1, y: 64, z: -3 }, { x: 1, y: 64, z: -3 }, { x: 0, y: 64, z: -2 }];

const chestAt = (x: number, z: number, slots: Pick<KnownContainer, "slotCount" | "usedSlots"> = { slotCount: 27, usedSlots: 3 }): KnownContainer => ({ x, y: 64, z, blockName: "chest", ...slots });
const COBBLE = (count: number): CarriedStack => ({ name: "cobblestone", count });
const CHEST_STACK: CarriedStack = { name: "chest", count: 1, families: vanillaItemFamilies("chest") };
const STONE_PICKAXE: CarriedStack = { name: "stone_pickaxe", count: 1 };

/** Every deposit moves its items whole, as the game does, and a placed container stands in the world and leaves the inventory. */
function playTheGame(runtime: FakeRuntime): void {
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, -count);
  };
  runtime.succeedEffects.place_block = (input) => {
    runtime.addItem(String(input.block_name), -1);
    runtime.world.set(`${String(input.x)},${String(input.y)},${String(input.z)}`, String(input.block_name));
    runtime.containers.push({ x: Number(input.x), y: Number(input.y), z: Number(input.z), blockName: String(input.block_name), slotCount: null, usedSlots: 0 });
  };
}

function homeRuntime(inventory: CarriedStack[], containers: KnownContainer[] = [chestAt(-1, -1)], chestItem: string | null = "chest"): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory, chestItem };
  runtime.containers = containers;
  playTheGame(runtime);
  return runtime;
}

/** The next calls of `tool` settle failed, one error each in turn: the old one-shot `failNext` re-armed from its own effect. */
function failInTurn(runtime: FakeRuntime, tool: ForegroundTool, errors: readonly string[], status: "failed" | "partial" = "failed", effect?: () => void): void {
  let index = 0;
  const arm = (): void => {
    const error = errors[index++];
    if (error !== undefined) runtime.failNext[tool] = { error, status, effect: () => { effect?.(); arm(); } };
  };
  arm();
}

async function store(runtime: FakeRuntime, items: unknown[], options: { home?: HomeRecord | null; signal?: AbortSignal } = {}): Promise<SkillResult> {
  const step = stepSchema.parse({ skill: "store_items", items });
  const home = options.home === undefined ? HOME : options.home;
  return runStep(step, contextFor(runtime, { self: "Ayla", home: () => home, ...(options.signal !== undefined && { signal: options.signal }) }));
}

const tools = (runtime: FakeRuntime) => runtime.submitted.map((call) => call.tool);
const detailOf = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);
const calls = (runtime: FakeRuntime, tool: ForegroundTool) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
const target = (x: number, z: number) => ({ x, y: 64, z });
const DEPOSIT = { operation: "deposit" };

/** The home's own plot row (the land the bot keeps: `plots.ts`'s box of a home at the door), owned by the bot and in its dimension. */
const HOME_PLOT: ProtectedArea = { regionId: 1, label: "your home", owner: "Ayla", min: { x: -4, y: 60, z: -4 }, max: { x: 4, y: 70, z: 4 }, plot: { kind: "home", centre: DOOR }, landId: 1, dimension: "overworld" };

test("a bot with no home, or whose home is in another dimension, is refused before any action", async () => {
  const text = "you have no home: build your own house or set_home first (drop_item buries instead)";
  for (const home of [null, homeIn("the_nether")]) {
    const runtime = homeRuntime([COBBLE(64)]);
    assert.deepEqual(await store(runtime, [{ item: "cobblestone" }], { home }), { status: "failed", detail: text });
    assert.deepEqual(runtime.submitted, [], "no walk, no deposit");
  }
});

test("the last pickaxe is kept and the rest goes into the home chest: one walk, one deposit of the stone only", async () => {
  const runtime = homeRuntime([STONE_PICKAXE, COBBLE(64)], [chestAt(1, -2)]);
  const result = await store(runtime, [{ item: "stone_pickaxe" }, { item: "cobblestone" }]);
  assert.equal(result.status, "done");
  assert.deepEqual(tools(runtime), ["navigate", "use_container"]);
  assert.deepEqual(calls(runtime, "navigate"), [{ x: 0, y: 64, z: 0, range: 1 }]);
  assert.deepEqual(calls(runtime, "use_container"), [{ ...DEPOSIT, ...target(1, -2), items: [{ item_name: "cobblestone", count: 64 }] }]);
  assert.match(detailOf(result), /^stored 64 cobblestone in your home chest at x=1 y=64 z=-2/u);
  assert.match(detailOf(result), /kept 1 stone_pickaxe/u);
});

/** The fake, recording what each `knownContainers` question asked. */
class AskedContainers extends FakeRuntime {
  readonly asked: { near: Position; within: number }[] = [];
  override async knownContainers(owner: string, near: Position, within: number, dimension: string): Promise<readonly KnownContainer[]> {
    this.asked.push({ near, within });
    return super.knownContainers(owner, near, within, dimension);
  }
}

test("a full chest and a chest outside the box are passed over: the deposit goes to the one inside with room", async () => {
  const runtime = new AskedContainers();
  runtime.snapshot = { ...runtime.snapshot, inventory: [COBBLE(64)] };
  runtime.containers = [chestAt(-1, -1, { slotCount: 27, usedSlots: 27 }), chestAt(1, -3), chestAt(0, 3)];
  playTheGame(runtime);
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done");
  assert.deepEqual(calls(runtime, "use_container").map((call) => [call.x, call.z]), [[1, -3]]);
  assert.deepEqual(runtime.asked, [{ near: DOOR, within: 16 }], "the home's chests are read around its door, 16 blocks");
  assert.deepEqual(runtime.containerQueries.map((query) => query.owner), ["Ayla"]);
});

test("a count never takes more than is carried, and a smaller one moves exactly that", async () => {
  const runtime = homeRuntime([COBBLE(64), { name: "dirt", count: 30 }]);
  await store(runtime, [{ item: "cobblestone", count: 100 }, { item: "dirt", count: 10 }]);
  assert.deepEqual(calls(runtime, "use_container")[0]?.items, [{ item_name: "cobblestone", count: 64 }, { item_name: "dirt", count: 10 }]);
});

test("with no chest inside, a carried container is placed at the first spot, whatever it is called, and filled", async () => {
  const runtime = homeRuntime([COBBLE(64), { name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }], []);
  // The bot's own plot is there, so the beside-house spots exist too: the inside spot still comes first.
  runtime.areas = [HOME_PLOT];
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done");
  assert.deepEqual(tools(runtime), ["navigate", "place_block", "use_container"]);
  assert.deepEqual(calls(runtime, "place_block"), [{ block_name: "barrel", ...SPOTS[0] }]);
  assert.deepEqual(calls(runtime, "use_container")[0], { ...DEPOSIT, ...SPOTS[0], items: [{ item_name: "cobblestone", count: 64 }] });
  assert.match(detailOf(result), /^stored 64 cobblestone in your home chest at x=-1 y=64 z=-3; placed it there/u);
});

const PUT_DOWN = "put your chest down at your home at x=-1 y=64 z=-3; it is empty (store_items puts things into it)";

test("a chest placed for a chest step, with no chest in the home, is a done step: it is put down and empty", async () => {
  const runtime = homeRuntime([CHEST_STACK], []);
  const result = await store(runtime, [{ item: "chest", count: 1 }]);
  assert.deepEqual(result, { status: "done", detail: PUT_DOWN });
  assert.deepEqual(tools(runtime), ["navigate", "place_block"], "nothing is deposited: the chest stays empty");
});

test("a chest placed while a second asked item no chest takes stays in the bag: the deposit fails, the step is failed", async () => {
  const runtime = homeRuntime([CHEST_STACK, COBBLE(64)], []);
  failInTurn(runtime, "use_container", ["the chest refused the cobblestone"]);
  const result = await store(runtime, [{ item: "chest", count: 1 }, { item: "cobblestone" }]);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /^the chest refused the cobblestone; the chest you placed stands empty at x=-1 y=64 z=-3; still carrying 64 cobblestone/u);
});

test("a chest placed while a cobblestone that left the bag before the deposit was asked is not done", async () => {
  const runtime = homeRuntime([CHEST_STACK, COBBLE(64)], []);
  runtime.succeedEffects.navigate = () => runtime.addItem("cobblestone", -64);
  const result = await store(runtime, [{ item: "chest", count: 1 }, { item: "cobblestone" }]);
  assert.equal(result.status, "failed", "the target holds two items: a chest alone is not the whole step");
  assert.doesNotMatch(detailOf(result), /put your chest down/u);
});

test("a chest the home's chest refuses, then placed, is failed with the refusal, not put down", async () => {
  const runtime = homeRuntime([CHEST_STACK]);
  failInTurn(runtime, "use_container", ["the chest refused the chest"]);
  const result = await store(runtime, [{ item: "chest", count: 1 }]);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /^the chest refused the chest; the chest you placed stands empty at x=-1 y=64 z=-3/u);
});

test("a chest placed while a second chest stays in the bag, its deposit refused, is failed: not put down", async () => {
  const runtime = homeRuntime([{ ...CHEST_STACK, count: 2 }], []);
  failInTurn(runtime, "use_container", ["the placed chest refused the chest"]);
  const result = await store(runtime, [{ item: "chest", count: 1 }]);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /^the placed chest refused the chest; the chest you placed stands empty at x=-1 y=64 z=-3; still carrying 1 chest/u);
});

test("a chest placing refused at every spot is failed with the refusal, not done", async () => {
  const runtime = homeRuntime([CHEST_STACK], []);
  failInTurn(runtime, "place_block", ["a body stands there", "a body stands there", "a body stands there"]);
  const result = await store(runtime, [{ item: "chest", count: 1 }]);
  assert.deepEqual(result, { status: "failed", detail: "could not place a chest in your home: a body stands there; still carrying 1 chest" });
});

test("a full house puts its chest beside the house, outside the walls and never in the door's 3 x 3 columns, and the next store takes that chest", async () => {
  const runtime = homeRuntime([COBBLE(64), CHEST_STACK], [chestAt(-1, -1, { slotCount: 27, usedSlots: 27 })]);
  runtime.areas = [HOME_PLOT];
  for (let x = -1; x <= 1; x += 1) for (let z = -1; z >= -3; z -= 1) runtime.world.set(`${x},64,${z}`, "cobblestone");
  const result = await store(runtime, [{ item: "cobblestone" }]);
  const [placed] = calls(runtime, "place_block").map((call) => ({ x: Number(call.x), y: Number(call.y), z: Number(call.z) }));
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(calls(runtime, "place_block").length, 1, "one chest placed");
  // The ring cell nearest the door: beside the west wall's line (x -2), one row in front of the front wall, not in the door's 3 x 3 columns.
  assert.deepEqual(placed, { x: -2, y: 64, z: 1 });
  assert.deepEqual(calls(runtime, "use_container").map((call) => [call.x, call.y, call.z]), [[-2, 64, 1]]);
  // The next store takes the chest beside the house while it has room: it places no second chest.
  runtime.snapshot = { ...runtime.snapshot, inventory: [COBBLE(64)] };
  const next = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(next.status, "done", detailOf(next));
  assert.equal(calls(runtime, "place_block").length, 1, "no second chest");
  assert.deepEqual(calls(runtime, "use_container").map((call) => [call.x, call.y, call.z]), [[-2, 64, 1], [-2, 64, 1]]);
});

test("a full house whose own plot holds no cell beside it says that the cells beside were looked at too", async () => {
  // The plot is the house's inside only: no ring cell lies in it, so the cells beside the house are looked at and none is free.
  const insideOnly: ProtectedArea = { ...HOME_PLOT, min: { x: -1, y: 60, z: -3 }, max: { x: 1, y: 70, z: 0 } };
  const runtime = homeRuntime([COBBLE(64), CHEST_STACK], [chestAt(-1, -1, { slotCount: 27, usedSlots: 27 })]);
  runtime.areas = [insideOnly];
  for (let x = -1; x <= 1; x += 1) for (let z = -1; z >= -3; z -= 1) runtime.world.set(`${x},64,${z}`, "cobblestone");
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "failed", detailOf(result));
  assert.equal(calls(runtime, "place_block").length, 0);
  assert.match(detailOf(result), /^no free cell in your home or beside it on your plot to put the chest on: clear a floor cell inside the house, or a cell beside it, not in front of its door/u);
});

test("a full house with a plot it does not own, or in another dimension, or with another home's centre, has no free cell for the chest", async () => {
  const otherCentre: ProtectedArea = { ...HOME_PLOT, plot: { kind: "home", centre: { x: 9, y: 64, z: 9 } } };
  for (const area of [{ ...HOME_PLOT, owner: "Bob" }, { ...HOME_PLOT, dimension: "the_nether" }, otherCentre]) {
    const runtime = homeRuntime([COBBLE(64), CHEST_STACK], [chestAt(-1, -1, { slotCount: 27, usedSlots: 27 })]);
    runtime.areas = [area];
    for (let x = -1; x <= 1; x += 1) for (let z = -1; z >= -3; z -= 1) runtime.world.set(`${x},64,${z}`, "cobblestone");
    const result = await store(runtime, [{ item: "cobblestone" }]);
    assert.equal(calls(runtime, "place_block").length, 0, JSON.stringify(area.plot ?? area.owner));
    assert.equal(result.status, "failed", JSON.stringify(area.plot ?? area.owner));
    assert.match(detailOf(result), /no free cell/u);
  }
});

/**
 * The small house's back: a table at (-1, -3) and stone at (-1, -2), (0, -2), (1, -2); the one bed pair left is (0, -3) and (1, -3).
 * The record is `homeIn`'s classic small house, as in the other tests of this file; the europe starter (`small-home-europe`) is
 * not read here (review 2026-12-25 S2).
 */
function lastBedPairLeft(runtime: FakeRuntime): void {
  runtime.world.set("-1,64,-3", "crafting_table");
  for (const x of [-1, 0, 1]) runtime.world.set(`${x},64,-2`, "stone");
}

/** The two free cells of the row beside the door, filled. */
const DOOR_ROW_FULL: Record<string, string> = { "-1,64,-1": "stone", "1,64,-1": "stone" };
/** The back pair too: no free cell is left in the room. */
const ROOM_FULL: Record<string, string> = { ...DOOR_ROW_FULL, "0,64,-3": "stone", "1,64,-3": "stone" };
const NIGHT: Snapshot["clock"] = { phase: "night", minutesUntilChange: 5, timeOfDay: 18_000 };
/** A zombie this far from the bot, which the walk home leaves at the door (0, 64, 0). */
const zombieAt = (blocks: number): Snapshot["hostiles"] => [{ name: "zombie", position: { x: 0, y: 64, z: blocks } }];
/** Where the chest goes with the last pair left: what else stands in the house, whether the bot has its plot, the time and hostiles, the spot. */
const LAST_PAIR_CASES: readonly { readonly title: string; readonly blocks: Record<string, string>; readonly plot?: true; readonly snapshot?: Partial<Snapshot>; readonly spot: readonly [number, number] }[] = [
  // The night and a near hostile keep the bot in its room (plan 2026-12-25-vg1-review-fixes RF1a, the rule of `mayLeaveRoomForBed`).
  { title: "at night, with only the pair free, the chest stays inside: on the pair, not in the yard", blocks: DOOR_ROW_FULL, plot: true, snapshot: { clock: NIGHT }, spot: [1, -3] },
  { title: "by day with a hostile 8 blocks away, inside too", blocks: DOOR_ROW_FULL, plot: true, snapshot: { hostiles: zombieAt(8) }, spot: [1, -3] },
  { title: "by day with a hostile past the range, beside the house as by day", blocks: DOOR_ROW_FULL, plot: true, snapshot: { hostiles: zombieAt(8.5) }, spot: [-2, 1] },
  { title: "at night with the room full, the chest goes beside the house: no free cell is not said", blocks: ROOM_FULL, plot: true, snapshot: { clock: NIGHT }, spot: [-2, 1] },
  { title: "at night, with a cell that spares the pair, that cell as by day", blocks: {}, plot: true, snapshot: { clock: NIGHT }, spot: [-1, -1] },
  { title: "a chest leaves the last two cells a bed fits: beside the door, not on the back pair", blocks: {}, spot: [-1, -1] },
  { title: "with the row beside the door full too, the chest goes beside the house on the bot's plot, not on the back pair", blocks: DOOR_ROW_FULL, plot: true, spot: [-2, 1] },
  // Mutant: drop the bed clause: the chest goes beside the door.
  { title: "a bed in the room keeps no pair: the back corner as before", blocks: { "-1,64,-2": "white_bed" }, spot: [1, -3] },
  // Mutant: the read ends one block over the door (no upper bed read): the pair is kept, the chest goes beside the house (-2, 1).
  { title: "a bed in the room's upper cells (y 66, inside the house box) keeps no pair either: the back corner", blocks: { ...DOOR_ROW_FULL, "-1,66,-2": "white_bed" }, plot: true, spot: [1, -3] },
  // Mutant: no last fallback: the step fails with no free cell.
  { title: "with no plot and no cell that leaves the pair, the chest takes the first spot as before, no refusal", blocks: DOOR_ROW_FULL, spot: [1, -3] },
];

for (const { title, blocks, plot, snapshot, spot: [x, z] } of LAST_PAIR_CASES) {
  test(`in the small house, ${title}`, async () => {
    const runtime = homeRuntime([COBBLE(64), CHEST_STACK], []);
    runtime.snapshot = { ...runtime.snapshot, ...snapshot };
    if (plot === true) runtime.areas = [HOME_PLOT];
    lastBedPairLeft(runtime);
    for (const [cell, block] of Object.entries(blocks)) runtime.world.set(cell, block);
    const result = await store(runtime, [{ item: "cobblestone" }]);
    assert.equal(result.status, "done", detailOf(result));
    assert.deepEqual(calls(runtime, "place_block"), [{ block_name: "chest", x, y: 64, z }]);
    assert.deepEqual(calls(runtime, "use_container").map((call) => [call.x, call.z]), [[x, z]]);
  });
}

test(`a refused spot is left and the next one tried, none beside a tried one: after ${CHEST_PLACE_TRIES - 1} refusals the spot is placed and filled, after ${CHEST_PLACE_TRIES} the step ends with the last error, no further try, no deposit`, async () => {
  const refusal = (tryNumber: number) => `[PLACE_TARGET_OCCUPIED] The target cell contains player, which this action will not remove (try ${tryNumber}).`;
  for (const refusals of [CHEST_PLACE_TRIES - 1, CHEST_PLACE_TRIES]) {
    const runtime = homeRuntime([COBBLE(64), CHEST_STACK], []);
    failInTurn(runtime, "place_block", Array.from({ length: refusals }, (_, index) => refusal(index + 1)));
    const result = await store(runtime, [{ item: "cobblestone" }]);
    assert.deepEqual(calls(runtime, "place_block").map((call) => [call.x, call.z]), SPOTS.map((spot) => [spot.x, spot.z]), `${refusals} refusals: spots 0, 1, 2 in order`);
    if (refusals < CHEST_PLACE_TRIES) {
      assert.equal(result.status, "done");
      assert.deepEqual(calls(runtime, "use_container").map((call) => [call.x, call.z]), [[SPOTS[2]!.x, SPOTS[2]!.z]]);
    } else {
      assert.equal(result.status, "failed");
      assert.match(detailOf(result), /\(try 3\)/u);
      assert.equal(calls(runtime, "use_container").length, 0);
    }
  }
});

test("no usable chest and no container: refused before any walk, with the chest item the game data names", async () => {
  for (const [containers, chestItem, text] of [
    [[], "chest", "no chest in your home has room and you carry none: craft_item makes one chest from what you carry, get_items fetches what is short"],
    [[chestAt(-1, -1, { slotCount: 27, usedSlots: 27 })], "chest", "no chest in your home has room and you carry none: craft_item makes one chest from what you carry, get_items fetches what is short"],
    [[chestAt(6, 0)], "chest", "no chest in your home has room and you carry none: craft_item makes one chest from what you carry, get_items fetches what is short"],
    [[], "barrel", "no chest in your home has room and you carry none: craft_item makes one barrel from what you carry, get_items fetches what is short"],
    [[], null, "no chest in your home has room and you carry none"],
  ] as const) {
    const runtime = homeRuntime([COBBLE(64)], [...containers], chestItem);
    assert.deepEqual(await store(runtime, [{ item: "cobblestone" }]), { status: "failed", detail: text });
    assert.deepEqual(runtime.submitted, [], "no walk, no place");
  }
});

// Red on the old code: the refusal had no words for a furnace, which no step sets down (plan 2026-12-28-fix-missing-words Task 3, design 3).
test("a failed store whose furnace already went into a chest adds no furnace words", async () => {
  const runtime = homeRuntime([{ name: "furnace", count: 1 }, COBBLE(128), CHEST_STACK], [chestAt(-1, -1)]);
  failInTurn(runtime, "use_container", ["[CONTAINER_BATCH_INCOMPLETE] the chest filled"], "partial", () => { runtime.addItem("furnace", -1); runtime.addItem("cobblestone", -64); });
  failInTurn(runtime, "place_block", Array.from({ length: CHEST_PLACE_TRIES }, () => "[PLACE_BLOCK_REFUSED] the server refused"));
  const result = await store(runtime, [{ item: "furnace" }, { item: "cobblestone" }]);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /stored [^;]*furnace/u);
  assert.doesNotMatch(detailOf(result), /no step sets a furnace down/u);
});

test("a refused store of a carried furnace, with no chest in the home, adds the furnace words after the chest text; a stored furnace adds none", async () => {
  const furnace: CarriedStack = { name: "furnace", count: 1 };
  const refused = homeRuntime([COBBLE(64), furnace], [], "chest");
  assert.deepEqual(await store(refused, [{ item: "furnace" }]), { status: "failed", detail: "no chest in your home has room and you carry none: craft_item makes one chest from what you carry, get_items fetches what is short; no step sets a furnace down: get_items of a cooked or smelted item places it and uses it" });
  assert.deepEqual(refused.submitted, [], "no walk, no place");
  const stored = homeRuntime([furnace, CHEST_STACK], [chestAt(-1, -1)]);
  assert.deepEqual(await store(stored, [{ item: "furnace" }]), { status: "done", detail: "stored 1 furnace in your home chest at x=-1 y=64 z=-1; the inventory has room again: 35 of 36 slots free" });
});

// The refusal's craft clause names craft_item: that step makes the chest from the carried planks, spending them, collecting no log.
test("the chest refusal's craft step makes the chest from the carried planks, spending them, collecting nothing", async () => {
  const runtime = homeRuntime([COBBLE(64), { name: "oak_planks", count: 8 }], []);
  const refusal = detailOf(await store(runtime, [{ item: "cobblestone" }]));
  const skill = /: (craft_item|get_items) makes one chest/u.exec(refusal)?.[1];
  assert.equal(skill, "craft_item", refusal);
  runtime.simulateInventory = true;
  runtime.recipes = { chest: { makes: 1, needs: [{ item: "oak_planks", count: 8 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.";
  const result = await runStep(stepSchema.parse({ skill, item: "chest", count: 1 }), contextFor(runtime, { self: "Ayla", home: () => HOME }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "chest")?.count, 1);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "oak_planks")?.count ?? 0, 0);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 0);
});

// Red on the old code: it read the family container, so a carried hopper counted as a container to place (D3.6).
test("a carried hopper is no container: with only a hopper and no chest in the home, refused before any walk, with the chest text", async () => {
  const runtime = homeRuntime([COBBLE(64), { name: "hopper", count: 1, families: vanillaItemFamilies("hopper") }], []);
  assert.deepEqual(await store(runtime, [{ item: "cobblestone" }]), { status: "failed", detail: "no chest in your home has room and you carry none: craft_item makes one chest from what you carry, get_items fetches what is short" });
  assert.deepEqual(runtime.submitted, [], "no walk, no place");
});

// Red on the old code: the family container held the dropper and the dispenser, so either one counted as a container to place (D3.6).
test("a carried dropper or dispenser is no container either: with no chest in the home, refused before any walk", async () => {
  for (const name of ["dropper", "dispenser"]) {
    const runtime = homeRuntime([COBBLE(64), { name, count: 1, families: vanillaItemFamilies(name) }], []);
    assert.deepEqual(await store(runtime, [{ item: "cobblestone" }]), { status: "failed", detail: "no chest in your home has room and you carry none: craft_item makes one chest from what you carry, get_items fetches what is short" }, name);
    assert.deepEqual(runtime.submitted, [], "no walk, no place");
  }
});

// Red on the old code: the first container carried was the hopper, so the hopper was placed (D3.6: only a storage container is placed).
test("a hopper and a barrel carried, no chest in the home: the barrel is placed, never the hopper", async () => {
  const runtime = homeRuntime([COBBLE(64), { name: "hopper", count: 1, families: vanillaItemFamilies("hopper") }, { name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }], []);
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done");
  assert.deepEqual(calls(runtime, "place_block"), [{ block_name: "barrel", ...SPOTS[0] }]);
});

test("a chest that takes only part: the rest goes to the next chest, else into a placed container, else it is named as still carried", async () => {
  const half = (runtime: FakeRuntime) => failInTurn(runtime, "use_container", ["[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: cobblestone 64/128."], "partial", () => runtime.addItem("cobblestone", -64));
  const next = homeRuntime([COBBLE(128)], [chestAt(-1, -1), chestAt(1, -3)]);
  half(next);
  const second = await store(next, [{ item: "cobblestone" }]);
  assert.deepEqual(calls(next, "use_container").map((call) => [call.x, call.z, (call.items as { count: number }[])[0]?.count]), [[-1, -1, 128], [1, -3, 64]], "nearest the door first, then the rest");
  assert.match(detailOf(second), /^stored 128 cobblestone in your home chests at x=-1 y=64 z=-1, x=1 y=64 z=-3/u);

  const placed = homeRuntime([COBBLE(128), CHEST_STACK], [chestAt(-1, -1)]);
  half(placed);
  const third = await store(placed, [{ item: "cobblestone" }]);
  assert.deepEqual(tools(placed), ["navigate", "use_container", "place_block", "use_container"]);
  assert.match(detailOf(third), /^stored 128 cobblestone in your home chests at x=-1 y=64 z=-1, x=-1 y=64 z=-3; placed it there/u);

  const alone = homeRuntime([COBBLE(128)], [chestAt(-1, -1)]);
  half(alone);
  const last = await store(alone, [{ item: "cobblestone" }]);
  assert.equal(last.status, "done");
  assert.match(detailOf(last), /^stored 64 cobblestone in your home chest at x=-1 y=64 z=-1/u);
  assert.match(detailOf(last), /; still carrying 64 cobblestone/u);
});

test("deposits failing at every chest with nothing moved end the step with the last chest's error", async () => {
  const runtime = homeRuntime([COBBLE(64)], [chestAt(-1, -1), chestAt(1, -3)]);
  failInTurn(runtime, "use_container", ["[CONTAINER_TRANSFER_FAILED] Could not deposit: chest A", "[CONTAINER_TRANSFER_FAILED] Could not deposit: chest B"]);
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /\[CONTAINER_TRANSFER_FAILED\] Could not deposit: chest B/u);
  assert.equal(calls(runtime, "use_container").length, 2);
});

test("a failing walk home ends the step with its error and deposits nothing", async () => {
  const runtime = homeRuntime([COBBLE(64)]);
  runtime.failNext.navigate = { error: "[NAVIGATION_STOPPED] Pathfinder stopped: no path to the door." };
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "failed");
  assert.equal(detailOf(result), "could not walk to your home (door x=0 y=64 z=0): [NAVIGATION_STOPPED] Pathfinder stopped: no path to the door.; go_to it, then store again");
  assert.deepEqual(tools(runtime), ["navigate"]);
});

test("a floor with no free cell refuses the placing and says what to do, and a stored part is still named", async () => {
  const runtime = homeRuntime([COBBLE(64), CHEST_STACK], []);
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) runtime.world.set(`${x},64,${z}`, "white_bed");
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /no free cell in your home to put the chest on/u);
  assert.deepEqual(tools(runtime), ["navigate"], "no place_block was sent at a cell the world read shows taken");
});

test("a floor with no free cell says so in a field of the result, not only in its text; every other failure leaves the field out (review 2026-12-12 storage F1)", async () => {
  const noCell = homeRuntime([COBBLE(64), CHEST_STACK], []);
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) noCell.world.set(`${x},64,${z}`, "white_bed");
  assert.deepEqual(await store(noCell, [{ item: "cobblestone" }]), { status: "failed", detail: "no free cell in your home to put the chest on: clear a floor cell (it and the cell above must be empty) or build a bigger house; still carrying 64 cobblestone", noFreeCell: true });
  // A refusal of the game at a free cell is another failure: the home has room for the chest, so nothing is kept.
  const refused = homeRuntime([COBBLE(64), CHEST_STACK], []);
  failInTurn(refused, "place_block", Array.from({ length: CHEST_PLACE_TRIES }, () => "[PLACE_BLOCK_REFUSED] the server refused"));
  const result = await store(refused, [{ item: "cobblestone" }]);
  assert.match(detailOf(result), /^could not place a chest in your home: /u);
  assert.equal("noFreeCell" in result, false);
  assert.equal("noFreeCell" in await store(homeRuntime([COBBLE(64)], []), [{ item: "cobblestone" }]), false, "no chest to place at all");
});

test("only what is not carried, or only the last tool, leaves nothing to store: failed with the reasons, no walk", async () => {
  const runtime = homeRuntime([STONE_PICKAXE]);
  const kept = await store(runtime, [{ item: "stone_pickaxe" }, { item: "dirt" }]);
  assert.equal(kept.status, "failed");
  assert.match(detailOf(kept), /^nothing stored; kept 1 stone_pickaxe: your only pickaxe; you carry no dirt/u);
  assert.deepEqual(runtime.submitted, []);
});

// Aborts: each point ends the step with nothing more sent.
function abortAt(runtime: FakeRuntime, tool: ForegroundTool, how: "success" | "failure"): AbortSignal {
  const controller = new AbortController();
  if (how === "success") {
    const before = runtime.succeedEffects[tool];
    runtime.succeedEffects[tool] = (input) => { before?.(input); controller.abort(); };
  } else {
    runtime.failNext[tool] = { error: "cancelled by caller", effect: () => controller.abort() };
  }
  return controller.signal;
}

test("an abort during the walk, during the placing, after the placing and during the deposit each stop the step with nothing more sent", async () => {
  const cases: { name: string; tool: ForegroundTool; how: "success" | "failure"; carried: CarriedStack[]; chests: KnownContainer[]; sent: ForegroundTool[] }[] = [
    { name: "walk", tool: "navigate", how: "success", carried: [COBBLE(64)], chests: [chestAt(-1, -1)], sent: ["navigate"] },
    // A bed asked too: nothing went in, so the bed is not stood either.
    { name: "walk before the bed", tool: "navigate", how: "success", carried: [BED, COBBLE(64)], chests: [chestAt(-1, -1)], sent: ["navigate"] },
    { name: "place_block", tool: "place_block", how: "failure", carried: [COBBLE(64), CHEST_STACK], chests: [], sent: ["navigate", "place_block"] },
    { name: "after the placing", tool: "place_block", how: "success", carried: [COBBLE(64), CHEST_STACK], chests: [], sent: ["navigate", "place_block"] },
    { name: "deposit", tool: "use_container", how: "success", carried: [COBBLE(64)], chests: [chestAt(-1, -1)], sent: ["navigate", "use_container"] },
  ];
  for (const { name, tool, how, carried, chests, sent } of cases) {
    const runtime = homeRuntime(carried, chests);
    const result = await store(runtime, carried.map(({ name: item }) => ({ item })).filter(({ item }) => item !== "chest"), { signal: abortAt(runtime, tool, how) });
    assert.deepEqual(result, { status: "stopped" }, name);
    assert.deepEqual(tools(runtime), sent, name);
  }
});

test("a container placed and left empty by an abort is the next store's chest: it deposits there and places nothing", async () => {
  const runtime = homeRuntime([COBBLE(64), CHEST_STACK], []);
  const aborted = await store(runtime, [{ item: "cobblestone" }], { signal: abortAt(runtime, "place_block", "success") });
  assert.deepEqual(aborted, { status: "stopped" });
  assert.deepEqual(runtime.containers.map((known) => [known.x, known.z, known.slotCount]), [[SPOTS[0]!.x, SPOTS[0]!.z, null]], "the placed container stands in the world, never opened");
  const before = runtime.submitted.length;
  const again = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(again.status, "done");
  assert.deepEqual(runtime.submitted.slice(before).map((call) => call.tool), ["navigate", "use_container"]);
  assert.deepEqual(calls(runtime, "use_container").at(-1)?.x, SPOTS[0]!.x);
});

/** A survival reflex takes the body while `during` runs: the action ends `cancelled` with no abort of ours (the fake's cancel, `testing.ts`). */
class ReflexTakesTheBody extends FakeRuntime {
  constructor(private readonly during: ForegroundTool) {
    super();
    this.durations[during] = 1;
  }

  override async submit(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): Promise<ForegroundState> {
    const state = await super.submit(tool, input);
    if (tool === this.during && state.state === "pending") await this.cancel(state.actionId);
    return state;
  }

  /** The reflex lets go: later calls of the tool run to the end. */
  letGo(): void {
    this.durations[this.during] = 0;
  }
}

test("a reflex cancelling the walk, the placing or a deposit ends the step with the cancel, sends nothing after it, and a later store works (T13)", async () => {
  const cases: { during: ForegroundTool; carried: CarriedStack[]; chests: KnownContainer[]; sent: ForegroundTool[] }[] = [
    { during: "navigate", carried: [COBBLE(64)], chests: [chestAt(-1, -1)], sent: ["navigate"] },
    { during: "place_block", carried: [COBBLE(64), CHEST_STACK], chests: [], sent: ["navigate", "place_block"] },
    { during: "use_container", carried: [COBBLE(64)], chests: [chestAt(-1, -1), chestAt(1, -3)], sent: ["navigate", "use_container"] },
  ];
  for (const { during, carried, chests, sent } of cases) {
    const runtime = new ReflexTakesTheBody(during);
    runtime.snapshot = { ...runtime.snapshot, inventory: carried, chestItem: "chest" };
    runtime.containers = chests;
    playTheGame(runtime);
    const result = await store(runtime, [{ item: "cobblestone" }]);
    assert.equal(result.status, "failed", during);
    assert.match(detailOf(result), /cancelled by caller/u, during);
    assert.deepEqual(tools(runtime), sent, `${during}: nothing is sent after the cancel`);
    runtime.letGo();
    const later = await store(runtime, [{ item: "cobblestone" }]);
    assert.equal(later.status, "done", `${during}: the next store from this state finishes`);
  }
});

test("a placing that fails after some items went in, a chest placed and left empty, a full inventory and a floor with no cell are each said as they are", async () => {
  const half = (runtime: FakeRuntime) => failInTurn(runtime, "use_container", ["[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: cobblestone 64/128."], "partial", () => runtime.addItem("cobblestone", -64));
  const refused = "[PLACE_TARGET_OCCUPIED] The target cell contains white_bed, which this action will not remove.";
  const stored = homeRuntime([COBBLE(128), CHEST_STACK], [chestAt(-1, -1)]);
  half(stored);
  failInTurn(stored, "place_block", [refused, refused, refused]);
  const lateRefusal = await store(stored, [{ item: "cobblestone" }]);
  assert.equal(lateRefusal.status, "failed");
  assert.match(detailOf(lateRefusal), new RegExp(`^could not place a chest in your home: ${refused.replace(/[.[\]()]/gu, "\\$&")}; stored 64 cobblestone in your home chest at x=-1 y=64 z=-1 first; still carrying 64 cobblestone`, "u"));

  const empty = homeRuntime([COBBLE(64), CHEST_STACK], []);
  failInTurn(empty, "use_container", ["[CONTAINER_TRANSFER_FAILED] Could not deposit: the chest is out of reach"]);
  const standing = await store(empty, [{ item: "cobblestone" }]);
  assert.equal(standing.status, "failed");
  assert.match(detailOf(standing), /^\[CONTAINER_TRANSFER_FAILED\] Could not deposit: the chest is out of reach; the chest you placed stands empty at x=-1 y=64 z=-3; still carrying 64 cobblestone/u);

  const full = homeRuntime(Array.from({ length: 36 }, (_, index) => ({ name: `item_${index}`, count: 5 })));
  const stillFull = await store(full, [{ item: "item_0", count: 2 }]);
  assert.equal(stillFull.status, "done");
  assert.match(detailOf(stillFull), /; the inventory is still full(;|$)/u);

  const crowded = homeRuntime([COBBLE(128), CHEST_STACK], [chestAt(-1, -1)]);
  half(crowded);
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) crowded.world.set(`${x},64,${z}`, "white_bed");
  const noCell = await store(crowded, [{ item: "cobblestone" }]);
  assert.equal(noCell.status, "failed");
  assert.match(detailOf(noCell), /^no free cell in your home to put the chest on: .*; stored 64 cobblestone in your home chest at x=-1 y=64 z=-1 first; still carrying 64 cobblestone/u);
});

// The village's shared warehouse (`to: "warehouse"`, collaboration S3 D3): its chests are read from the world.

/** Ayla's warehouse with these containers standing at its middle's north, her bag and the game's answers. */
function shared(inventory: CarriedStack[], chests: readonly Position[] = [{ x: 1, y: 64, z: 14 }], options: Parameters<typeof warehouseMember>[0] = {}) {
  const { world, ayla } = warehouseMember(options);
  const runtime = ayla.runtime;
  runtime.snapshot = { ...runtime.snapshot, inventory, chestItem: "chest" };
  playTheGame(runtime);
  for (const chest of chests) runtime.world.set(`${chest.x},${chest.y},${chest.z}`, "chest");
  return { world, ayla, runtime };
}

/** The chest of Theo's a yes to a put names: outside the home. */
const THEIRS = { x: 10, y: 64, z: 10, blockName: "chest", items: [] };

/** A board on which Theo let Ayla put `items` into `places`. */
function letIn(items: readonly { item: string; count: number }[], places: readonly (typeof THEIRS)[] = [THEIRS]): ChestBoard {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of ["Ayla", "Theo"]) board.join(name);
  const at = monotonicNow();
  board.post({ owner: "Theo", asker: "Ayla", op: "put", items, say: "Room?", postedAt: at, dimension: "overworld" });
  board.answer("Theo", "Ayla", { lend: "yes", places }, at);
  return board;
}

/** A store_items with a board on which Theo let Ayla put items in; `room`: each answer `foundRoom` was given. */
async function storeLet(runtime: FakeRuntime, chestBoard: ChestBoard, extra: Partial<SkillContext> = {}, items: unknown[] = [{ item: "cobblestone" }]) {
  const room: boolean[] = [];
  const step = stepSchema.parse({ skill: "store_items", items });
  const result = await runStep(step, contextFor(runtime, { self: "Ayla", home: () => HOME, chestBoard, foundRoom: (found) => void room.push(found), ...extra }));
  return { result, room };
}

const deposits = (runtime: FakeRuntime) => calls(runtime, "use_container").filter((call) => call.operation === "deposit").map((call) => [call.x, call.z, (call.items as { count: number }[]).map(({ count }) => count)]);

test("store_items puts what a yes allows in the owner's chest first, the rest at home", async () => {
  const runtime = homeRuntime([COBBLE(8)]);
  const board = letIn([{ item: "cobblestone", count: 3 }]);
  granted(runtime, { cobblestone: 3 });
  const { result, room } = await storeLet(runtime, board);
  assert.deepEqual(tools(runtime), ["use_container", "use_container", "navigate", "use_container"]);
  assert.deepEqual(calls(runtime, "use_container").map((call) => call.operation), ["inspect", "deposit", "deposit"]);
  assert.deepEqual(deposits(runtime), [[10, 10, [3]], [-1, -1, [5]]]);
  assert.ok(runtime.queries.some((sql) => sql.includes("chest_grants") && sql.includes("operation = 'put'")), "the put rows are read, not the take rows");
  assert.equal(result.status, "done");
  assert.match(detailOf(result), /^put 3 cobblestone in "Theo"'s chest at x=10 y=64 z=10; stored 5 cobblestone in your home chest at x=-1 y=64 z=-1; /u);
  assert.deepEqual(room, [true]);
  // What went in is counted on the loan and nothing of it is Theo's to charge.
  assert.deepEqual(board.loansTo("Ayla").flatMap((loan) => [...loan.taken]), [["cobblestone", 3]]);
  assert.equal(board.takeHelped("Ayla").length, 1, "the first use of the yes is a help");
  assert.deepEqual([board.takenFrom("Theo"), board.takeLent("Theo", monotonicNow() + 600_000, 600_000)], [[], []]);
});

test("store_items with a bot's yes that named no chest stores at home", async () => {
  const runtime = homeRuntime([COBBLE(8)]);
  granted(runtime, { cobblestone: 3 });
  const { result } = await storeLet(runtime, letIn([{ item: "cobblestone", count: 3 }], []));
  assert.deepEqual(deposits(runtime), [[-1, -1, [8]]]);
  assert.equal(result.status, "done");
});

test("store_items with all allowed by a yes walks nowhere else, and the next one goes home: the leave is used up", async () => {
  const runtime = homeRuntime([COBBLE(3)]);
  granted(runtime, { cobblestone: 3 });
  const board = letIn([{ item: "cobblestone", count: 3 }]);
  const { result } = await storeLet(runtime, board);
  assert.deepEqual(tools(runtime), ["use_container", "use_container"]);
  assert.equal(result.status, "done");
  assert.match(detailOf(result), /^put 3 cobblestone in "Theo"'s chest at x=10 y=64 z=10; the inventory has room again: /u);
  // The next action from there: what is carried afterwards is stored at home, though a grant row were still read.
  const next = homeRuntime([COBBLE(8)]);
  granted(next, { cobblestone: 3 });
  const { result: after } = await storeLet(next, board);
  assert.deepEqual(deposits(next), [[-1, -1, [8]]]);
  assert.equal(after.status, "done");
});

test("store_items puts nothing more in a chest than the grant rows still allow, and nothing with no row", async () => {
  const more = homeRuntime([COBBLE(8)]);
  granted(more, { cobblestone: 2 });
  await storeLet(more, letIn([{ item: "cobblestone", count: 3 }]));
  assert.deepEqual(deposits(more)[0], [10, 10, [2]]);
  const none = homeRuntime([COBBLE(8)]);
  await storeLet(none, letIn([{ item: "cobblestone", count: 3 }]));
  assert.deepEqual(deposits(none), [[-1, -1, [8]]], "no row: home only");
});

test("store_items with a yes and no home puts what the yes allows and says why the rest is not stored", async () => {
  const runtime = homeRuntime([COBBLE(8)]);
  granted(runtime, { cobblestone: 3 });
  const { result } = await storeLet(runtime, letIn([{ item: "cobblestone", count: 3 }]), { home: () => null });
  assert.equal(result.status, "failed");
  assert.equal(detailOf(result), 'you have no home: build your own house or set_home first (drop_item buries instead); put 3 cobblestone in "Theo"\'s chest at x=10 y=64 z=10 first');
  assert.deepEqual(tools(runtime), ["use_container", "use_container"]);
});

test("a refused put in the owner's chest is said and the items are stored at home", async () => {
  const runtime = homeRuntime([COBBLE(8)]);
  granted(runtime, { cobblestone: 3 });
  const refusal = useContainerOutcomes.notYoursToPut("chest", THEIRS, "Theo");
  // The walk to it arrives; the deposit is refused.
  runtime.succeedNext.use_container = { result: {}, effect: () => { runtime.failNext.use_container = { error: refusal }; } };
  const { result } = await storeLet(runtime, letIn([{ item: "cobblestone", count: 3 }]));
  assert.deepEqual(deposits(runtime), [[10, 10, [3]], [-1, -1, [8]]]);
  assert.equal(result.status, "done");
  assert.ok(detailOf(result).includes(`; could not put into "Theo"'s chest at x=10 y=64 z=10: ${refusal}`), detailOf(result));
});

test("blocks spent on the walk to the owner's chest are not counted as put into it", async () => {
  const lost = homeRuntime([COBBLE(8)]);
  granted(lost, { cobblestone: 8 });
  const board = letIn([{ item: "cobblestone", count: 8 }]);
  // `use_container` walks to its chest itself: here the walk bridges with 4 blocks and never gets there.
  failInTurn(lost, "use_container", ["[CONTAINER_UNREACHABLE] no way"], "failed", () => lost.addItem("cobblestone", -4));
  const { result } = await storeLet(lost, board);
  assert.deepEqual(board.loansTo("Ayla").flatMap((loan) => [...loan.taken]), []);
  assert.deepEqual(deposits(lost), [[-1, -1, [4]]]);
  assert.match(detailOf(result), /^stored 4 cobblestone in your home chest .*; could not put into "Theo"'s chest at x=10 y=64 z=10: \[CONTAINER_UNREACHABLE\] no way/u);
  // A walk that arrives puts and counts only what the deposit moved.
  const arrived = homeRuntime([COBBLE(8)]);
  granted(arrived, { cobblestone: 8 });
  const lent = letIn([{ item: "cobblestone", count: 8 }]);
  arrived.succeedNext.use_container = { result: {}, effect: () => arrived.addItem("cobblestone", -4) };
  const after = await storeLet(arrived, lent);
  assert.deepEqual(lent.loansTo("Ayla").flatMap((loan) => [...loan.taken]), [["cobblestone", 4]]);
  assert.match(detailOf(after.result), /^put 4 cobblestone in "Theo"'s chest/u);
});

test("store_items puts into the owner's nearest chests first, into none past the fetch range, and reaches six at most", async () => {
  const runtime = homeRuntime([COBBLE(64)]);
  granted(runtime, { cobblestone: 64 });
  // No chest is reached: each attempt is one `use_container`.
  failInTurn(runtime, "use_container", Array.from({ length: 6 }, () => "[CONTAINER_UNREACHABLE] no way"));
  const places = [5000, 70, 10, 20, 30, 40, 50, 60].map((x) => ({ ...THEIRS, x }));
  await storeLet(runtime, letIn([{ item: "cobblestone", count: 64 }], places));
  assert.deepEqual(calls(runtime, "use_container").map((call) => call.x), [10, 20, 30, 40, 50, 60, -1]);
  const far = homeRuntime([COBBLE(64)]);
  granted(far, { cobblestone: 64 });
  const only = await storeLet(far, letIn([{ item: "cobblestone", count: 64 }], [{ ...THEIRS, x: 5000 }]));
  assert.deepEqual(calls(far, "use_container").map((call) => call.x), [-1]);
  assert.match(detailOf(only.result), /; "Theo"'s chest at x=5000 y=64 z=10 is more than 1024 blocks off: not put there/u);
});

test("an abort or a reflex during the put in the owner's chest ends the step: nothing more is sent", async () => {
  const controller = new AbortController();
  const stopped = homeRuntime([COBBLE(8)]);
  granted(stopped, { cobblestone: 3 });
  stopped.succeedNext.use_container = { result: {}, effect: () => controller.abort() };
  const cut = await storeLet(stopped, letIn([{ item: "cobblestone", count: 3 }]), { signal: controller.signal });
  assert.equal(cut.result.status, "stopped");
  assert.deepEqual(tools(stopped), ["use_container"]);
  const later = new AbortController();
  const mid = homeRuntime([COBBLE(8)]);
  granted(mid, { cobblestone: 3 });
  mid.succeedEffects.use_container = (input) => { if (input.operation === "deposit") later.abort(); };
  assert.equal((await storeLet(mid, letIn([{ item: "cobblestone", count: 3 }]), { signal: later.signal })).result.status, "stopped");
  assert.deepEqual(tools(mid), ["use_container", "use_container"]);
  const reflex = homeRuntime([COBBLE(8)]);
  granted(reflex, { cobblestone: 3 });
  reflex.failNext.use_container = { error: "[ACTION_CANCELLED] the reflex", status: "cancelled" };
  const taken = await storeLet(reflex, letIn([{ item: "cobblestone", count: 3 }]));
  assert.equal(taken.result.status, "failed");
  assert.match(detailOf(taken.result), /send store_items again/u);
  assert.deepEqual(tools(reflex), ["use_container"]);
});

test("goods an open trade owes are not put into another's chest, and are kept at home as before", async () => {
  const runtime = homeRuntime([{ name: "oak_log", count: 8 }]);
  granted(runtime, { oak_log: 8 });
  await storeLet(runtime, letIn([{ item: "oak_log", count: 8 }]), { owed: () => [owing("oak_log", 5)] }, [{ item: "oak_log" }]);
  assert.deepEqual(deposits(runtime), [[10, 10, [3]], [-1, -1, [5]]]);
});

test("foundRoom says false when things are left for lack of room, true when all went in, and nothing when the walk failed", async () => {
  const full = homeRuntime([COBBLE(64)], [chestAt(-1, -1, { slotCount: 27, usedSlots: 27 })]);
  assert.deepEqual((await storeLet(full, letIn([], []))).room, [false], "no chest with room and none carried");
  const noCell = homeRuntime([COBBLE(64), CHEST_STACK], []);
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) noCell.world.set(`${x},64,${z}`, "white_bed");
  assert.deepEqual((await storeLet(noCell, letIn([], []))).room, [false], "no free cell for a chest");
  const fine = homeRuntime([COBBLE(64)]);
  assert.deepEqual((await storeLet(fine, letIn([], []))).room, [true]);
  const walk = homeRuntime([COBBLE(64)]);
  walk.failNext.navigate = { error: "[NAVIGATION_STOPPED] no path" };
  assert.deepEqual((await storeLet(walk, letIn([], []))).room, []);
  const unreached = homeRuntime([COBBLE(64)]);
  unreached.failNext.use_container = { error: "[CONTAINER_UNREACHABLE] no way" };
  assert.deepEqual((await storeLet(unreached, letIn([], []))).room, [], "a chest with room is still listed");
});

async function storeShared(bot: ReturnType<typeof shared>, items: unknown[], extra: Partial<SkillContext> = {}): Promise<SkillResult> {
  const step = stepSchema.parse({ skill: "store_items", items, to: "warehouse" });
  const { ayla, runtime } = bot;
  return runStep(step, contextFor(runtime, { self: "Ayla", areas: ayla.memory.areas, villageMove: ayla.controller, home: () => ayla.memory.home, ...extra }));
}

const storedIn = (bot: ReturnType<typeof shared>) => bot.ayla.built.filter((event) => event.event === "stored_warehouse");

// The next action from "the warehouse holds no chest yet" (village run J1): the step the bot is told, run as quoted.
test("the step told for a warehouse with no chest places the carried one there with the item named, and nothing is told after", async () => {
  const bot = shared([COBBLE(64), CHEST_STACK], []);
  const read = () => readUsableNoChest(bot.runtime, bot.ayla.controller.warehouse, { areas: bot.ayla.memory.areas, dimension: "overworld", inventory: bot.runtime.snapshot.inventory, chestItem: "chest", owed: [] });
  const quoted = /\{.*"to":"warehouse"\}/u.exec((await read())?.step ?? "")?.[0] ?? "no step quoted";
  const step = JSON.parse(quoted.replace("<item id>", "cobblestone")) as { items: unknown[] };
  const result = await storeShared(bot, step.items);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(tools(bot.runtime), ["navigate", "place_block", "use_container"]);
  assert.match(detailOf(result), /^stored 64 cobblestone in the shared warehouse chest at .*; placed it there/u);
  assert.equal(await read(), null);
});

test("a store to the warehouse puts what a yes allows in the owner's chest first, the rest there, with no home too", async () => {
  const bot = shared([COBBLE(64)]);
  granted(bot.runtime, { cobblestone: 3 });
  const result = await storeShared(bot, [{ item: "cobblestone" }], { chestBoard: letIn([{ item: "cobblestone", count: 3 }]), home: () => null });
  assert.deepEqual(deposits(bot.runtime), [[10, 10, [3]], [1, 14, [61]]]);
  assert.match(detailOf(result), /^put 3 cobblestone in "Theo"'s chest at x=10 y=64 z=10; stored 61 cobblestone in the shared warehouse chest at x=1 y=64 z=14/u);
});

// A chat heard on the walk runs a status, which may note another member's older warehouse in place of the one walked to.
test("the stock of a warehouse stored in is not written on the note of another, told while it walked there", async () => {
  const bot = shared([COBBLE(64)]);
  const theirs = { ...bot.ayla.memory.villagePlaces!, builder: "Theo", door: { x: 40, y: 64, z: 17 }, source: "told" as const };
  bot.runtime.succeedEffects.navigate = () => { bot.ayla.memory.villagePlaces = theirs; };
  bot.runtime.queryBotData = async (sql) => (sql.includes("GROUP BY item_name") ? [["bread", 9]] : []);
  const result = await storeShared(bot, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(deposits(bot.runtime), [[1, 14, [64]]], "the scene: it went into the warehouse walked to");
  assert.deepEqual(bot.ayla.memory.villagePlaces, theirs, "Theo's note keeps its own stock");
  assert.deepEqual(storedIn(bot).map((event) => event.event), ["stored_warehouse"], "the journal still says what it stored");
});

test("to \"home\" sends what a step with no \"to\" sends", async () => {
  const plain = homeRuntime([COBBLE(64)]);
  const named = homeRuntime([COBBLE(64)]);
  const asked = await store(plain, [{ item: "cobblestone" }]);
  const home = await runStep(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }], to: "home" }), contextFor(named, { self: "Ayla", home: () => HOME }));
  assert.deepEqual(home, asked);
  assert.deepEqual(named.submitted, plain.submitted);
});

test("to \"warehouse\" with none ready in this dimension, or by a mover, is refused before any action", async () => {
  const none = shared([COBBLE(64)]);
  none.ayla.memory.villagePlaces = null;
  const unready = shared([COBBLE(64)], undefined, { ready: false });
  const elsewhere = shared([COBBLE(64)], undefined, { dimension: "minecraft:the_nether" });
  const mover = shared([COBBLE(64)]);
  mover.ayla.controller.load({ pending: { partner: "Theo", role: "mover", door: null, at: "2026-12-24T12:00:00.000Z" }, refusedBy: null });
  for (const bot of [none, unready, elsewhere, mover]) {
    assert.deepEqual(await storeShared(bot, [{ item: "cobblestone" }]), { status: "failed", detail: "you know no shared warehouse: leave \"to\" out to store at home" });
    assert.deepEqual(bot.runtime.submitted, [], "no walk, no deposit");
  }
});

test("to \"warehouse\" walks to its door and deposits into the chest standing there though no chest row is known; the members are told what it stored", async () => {
  const bot = shared([COBBLE(64)]);
  const result = await storeShared(bot, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(tools(bot.runtime), ["navigate", "use_container"]);
  assert.deepEqual(calls(bot.runtime, "navigate"), [{ x: 0, y: 64, z: 17, range: 1 }]);
  assert.deepEqual(calls(bot.runtime, "use_container"), [{ ...DEPOSIT, x: 1, y: 64, z: 14, items: [{ item_name: "cobblestone", count: 64 }] }]);
  assert.match(detailOf(result), /^stored 64 cobblestone in the shared warehouse chest at x=1 y=64 z=14/u);
  assert.deepEqual(bot.world.board.cardOf("Theo", "Ayla")?.stored, [{ item: "cobblestone", count: 64 }]);
  assert.equal(storedIn(bot).length, 1);
});

test("a full warehouse chest is followed by the carried chest placed at a template spot, then by the deposit there", async () => {
  const bot = shared([COBBLE(64), CHEST_STACK]);
  failInTurn(bot.runtime, "use_container", ["[CONTAINER_BATCH_INCOMPLETE] the chest is full"]);
  const result = await storeShared(bot, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(tools(bot.runtime), ["navigate", "use_container", "place_block", "use_container"]);
  const placed = calls(bot.runtime, "place_block")[0]!;
  assert.ok(Math.abs(Number(placed.x)) <= 1 && Number(placed.z) >= 14 && Number(placed.z) <= 16, `inside the house: ${JSON.stringify(placed)}`);
  assert.match(detailOf(result), /; placed it there/u);
});

// What the code does now, no spec decides it: `placeShared` takes the first cell that keeps the way open, with no look at the room's last bed pair or at the hour.
for (const [when, clock] of [["by day", undefined], ["at night", NIGHT]] as const) {
  test(`${when}, a chest for the warehouse whose room has one bed pair left goes on that pair, though a cell beside the door would spare it (the join of main's last bed pair and night rules and the collaboration track's warehouse chest)`, async () => {
    const bot = shared([COBBLE(64), CHEST_STACK], []);
    if (clock !== undefined) bot.runtime.snapshot = { ...bot.runtime.snapshot, clock };
    // The warehouse is the small house at door (0, 64, 17): the stone leaves the one bed pair (0, 14)-(0, 15) and the row inside the door.
    for (const cell of ["-1,64,14", "1,64,14", "-1,64,15", "1,64,15"]) bot.runtime.world.set(cell, "stone");
    const result = await storeShared(bot, [{ item: "cobblestone" }]);
    assert.equal(result.status, "done", detailOf(result));
    assert.deepEqual(calls(bot.runtime, "place_block"), [{ block_name: "chest", x: 0, y: 64, z: 14 }]);
  });
}

test("a chest for the warehouse whose back row is cut off from the door goes on the first cell the door reaches", async () => {
  const bot = shared([COBBLE(64), CHEST_STACK], []);
  for (const x of [-1, 0, 1]) bot.runtime.world.set(`${x},64,15`, "stone");
  const result = await storeShared(bot, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(calls(bot.runtime, "place_block"), [{ block_name: "chest", x: -1, y: 64, z: 16 }]);
});

/** A warehouse with a full chest at (1, 64, 14) and stone on `stones`: the only way to the chest's one free side, (0, 14), is over (-1, 14), the first template spot. */
async function storeByAClosedCorner(stones: readonly string[]) {
  const bot = shared([COBBLE(64), CHEST_STACK]);
  for (const cell of stones) bot.runtime.world.set(cell, "stone");
  failInTurn(bot.runtime, "use_container", ["[CONTAINER_BATCH_INCOMPLETE] the chest is full"]);
  const result = await storeShared(bot, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done", detailOf(result));
  return calls(bot.runtime, "place_block");
}

test("a warehouse chest never goes where it closes a chest in: it takes another cell of the room, else one beside the house", async () => {
  assert.deepEqual(await storeByAClosedCorner(["0,64,15", "1,64,15"]), [{ block_name: "chest", x: 1, y: 64, z: 16 }]);
  const beside = (await storeByAClosedCorner(["0,64,15", "1,64,15", "1,64,16"]))[0]!;
  assert.ok(Math.abs(Number(beside.x)) > 1 || Number(beside.z) < 14, `outside the room: ${JSON.stringify(beside)}`);
});

test("full chests with no chest carried, and no chest at all, say what to get; a refusal is reported", async () => {
  const full = shared([COBBLE(64)]);
  failInTurn(full.runtime, "use_container", ["[CONTAINER_BATCH_INCOMPLETE] the chest is full"]);
  const refused = await storeShared(full, [{ item: "cobblestone" }]);
  assert.equal(refused.status, "failed");
  assert.match(detailOf(refused), /^no chest in the shared warehouse took them and you carry none to spare \(\[CONTAINER_BATCH_INCOMPLETE\] the chest is full\): craft_item makes one chest from what you carry, get_items fetches what is short/u);
  assert.equal("noFreeCell" in refused, false);
  assert.equal(storedIn(full).length, 0);
  const empty = await storeShared(shared([COBBLE(64)], []), [{ item: "cobblestone" }]);
  assert.match(detailOf(empty), /^no chest in the shared warehouse took them and you carry none to spare \(no chest stands there\): craft_item makes one chest from what you carry, get_items fetches what is short/u);
});

test("a store to the warehouse tells whether it found room: not when no chest took the things and none is carried", async () => {
  const room: boolean[] = [];
  const foundRoom = (found: boolean): void => void room.push(found);
  const full = shared([COBBLE(64)]);
  failInTurn(full.runtime, "use_container", ["[CONTAINER_BATCH_INCOMPLETE] the chest is full"]);
  await storeShared(full, [{ item: "cobblestone" }], { foundRoom });
  await storeShared(shared([COBBLE(64)]), [{ item: "cobblestone" }], { foundRoom });
  assert.deepEqual(room, [false, true]);
  const away = shared([COBBLE(64)]);
  away.runtime.failNext.navigate = { error: "[NAVIGATION_STOPPED] no path" };
  await storeShared(away, [{ item: "cobblestone" }], { foundRoom });
  assert.deepEqual(room, [false, true], "a walk that failed knows nothing of the room");
});

test("a chest gone from the warehouse is reported and the next one takes the items", async () => {
  const bot = shared([COBBLE(64)], [{ x: -1, y: 64, z: 14 }, { x: 1, y: 64, z: 14 }]);
  failInTurn(bot.runtime, "use_container", ["[CONTAINER_NOT_PRESENT] no container at that cell"]);
  const result = await storeShared(bot, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(calls(bot.runtime, "use_container").map((call) => call.x), [-1, 1]);
});

test("with no spot left in the warehouse the refusal says so and never keeps noFreeCell for the home", async () => {
  const bot = shared([COBBLE(64), CHEST_STACK], []);
  for (let x = -6; x <= 6; x += 1) for (let z = 11; z <= 23; z += 1) bot.runtime.world.set(`${x},64,${z}`, "white_bed");
  const room: boolean[] = [];
  const result = await storeShared(bot, [{ item: "cobblestone" }], { foundRoom: (found) => void room.push(found) });
  assert.equal(result.status, "failed");
  assert.deepEqual(room, [false], "no free cell is no room");
  assert.match(detailOf(result), /^no free cell in the shared warehouse to put the chest on: clear a floor cell there, or store at home \(send "to":"home"\)/u);
  assert.equal("noFreeCell" in result, false);
  assert.deepEqual(tools(bot.runtime), ["navigate"]);
});

test("a stop on the walk to the warehouse or during a deposit ends the step with nothing more sent", async () => {
  const cases: { tool: ForegroundTool; sent: ForegroundTool[] }[] = [{ tool: "navigate", sent: ["navigate"] }, { tool: "use_container", sent: ["navigate", "use_container"] }];
  for (const { tool, sent } of cases) {
    const bot = shared([COBBLE(64)], [{ x: -1, y: 64, z: 14 }, { x: 1, y: 64, z: 14 }]);
    const result = await storeShared(bot, [{ item: "cobblestone" }], { signal: abortAt(bot.runtime, tool, "success") });
    assert.deepEqual(result, { status: "stopped" }, tool);
    assert.deepEqual(tools(bot.runtime), sent, tool);
    // What the stopped deposit had moved is in the chest: journalled and told like any store.
    assert.equal(storedIn(bot).length, tool === "use_container" ? 1 : 0, tool);
  }
});

test("a chest placed in the warehouse and left empty by a stop is the next store's chest", async () => {
  const bot = shared([COBBLE(64), CHEST_STACK], []);
  assert.deepEqual(await storeShared(bot, [{ item: "cobblestone" }], { signal: abortAt(bot.runtime, "place_block", "success") }), { status: "stopped" });
  const placed = calls(bot.runtime, "place_block")[0]!;
  bot.runtime.world.set(`${placed.x},${placed.y},${placed.z}`, "chest");
  const before = bot.runtime.submitted.length;
  const again = await storeShared(bot, [{ item: "cobblestone" }]);
  assert.equal(again.status, "done", detailOf(again));
  assert.deepEqual(bot.runtime.submitted.slice(before).map((call) => [call.tool, call.input.x]), [["navigate", 0], ["use_container", placed.x]]);
});

test("a bot with a warehouse and no home is never told to store at home", async () => {
  const homeless = (bot: ReturnType<typeof shared>) => { bot.ayla.memory.home = null; return bot; };
  const unnamed = homeless(shared([COBBLE(64)]));
  const atHome = await runStep(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }] }), contextFor(unnamed.runtime, { self: "Ayla", areas: unnamed.ayla.memory.areas, villageMove: unnamed.ayla.controller, home: () => null }));
  assert.match(detailOf(atHome), /^you have no home: add "to":"warehouse" to store in your village's shared warehouse/u);
  const none = homeless(shared([COBBLE(64)]));
  none.ayla.memory.villagePlaces = null;
  assert.equal(detailOf(await storeShared(none, [{ item: "cobblestone" }])), "you know no shared warehouse, and you have no home: build your own house or set_home first");
  const crowded = homeless(shared([COBBLE(64), CHEST_STACK], []));
  for (let x = -6; x <= 6; x += 1) for (let z = 11; z <= 23; z += 1) crowded.runtime.world.set(`${x},64,${z}`, "white_bed");
  assert.match(detailOf(await storeShared(crowded, [{ item: "cobblestone" }])), /^no free cell in the shared warehouse to put the chest on: clear a floor cell there(;|$)/u);
});

test("the shared warehouse's full text offers to take from its chests only when one stands there", async () => {
  const bot = shared([COBBLE(64), CHEST_STACK], [{ x: 1, y: 64, z: 14 }]);
  for (let x = -6; x <= 6; x += 1) for (let z = 11; z <= 23; z += 1) if (x !== 1 || z !== 14) bot.runtime.world.set(`${x},64,${z}`, "white_bed");
  failInTurn(bot.runtime, "use_container", ["[CONTAINER_BATCH_INCOMPLETE] the chest is full"]);
  assert.match(detailOf(await storeShared(bot, [{ item: "cobblestone" }])), /^no free cell in the shared warehouse to put the chest on: take something out of its chests, or store at home \(send "to":"home"\)/u);
});

// Goods an open trade owes stay out of the warehouse (plan 2026-12-26-collab-share-and-lend Task 3c): the warehouse keeps
// only the spare, and the store's own line says what was kept.

test("owed 5 of 8 carried: with no count 3 are stored and the kept line says 5 are owed; with a count of 2, 2 are stored and no kept line", async () => {
  const noCount = shared([{ name: "oak_log", count: 8 }]);
  const whole = await storeShared(noCount, [{ item: "oak_log" }], { owed: () => [owing("oak_log", 5)] });
  assert.equal(whole.status, "done", detailOf(whole));
  assert.deepEqual(calls(noCount.runtime, "use_container")[0]?.items, [{ item_name: "oak_log", count: 3 }]);
  assert.match(detailOf(whole), /; kept 5 oak_log: you owe 5 oak_log to Ayla \(trade\): you can store 3$/u);
  const counted = shared([{ name: "oak_log", count: 8 }]);
  const two = await storeShared(counted, [{ item: "oak_log", count: 2 }], { owed: () => [owing("oak_log", 5)] });
  assert.equal(two.status, "done", detailOf(two));
  assert.deepEqual(calls(counted.runtime, "use_container")[0]?.items, [{ item_name: "oak_log", count: 2 }]);
  assert.equal(detailOf(two).includes("kept"), false, detailOf(two));
});

test("an owed item not carried is named as not carried, not as kept: nothing stored, no walk", async () => {
  const bot = shared([{ name: "dirt", count: 4 }]);
  const result = await storeShared(bot, [{ item: "oak_log" }], { owed: () => [owing("oak_log", 5)] });
  assert.deepEqual(result, { status: "failed", detail: "nothing stored; you carry no oak_log" });
  assert.deepEqual(bot.runtime.submitted, [], "no walk, no deposit");
});

test("an owed chest is not placed in the warehouse: the chest carried for an open trade stays in the bag", async () => {
  const bot = shared([{ name: "chest", count: 1, families: vanillaItemFamilies("chest") }, COBBLE(64)], []);
  const result = await storeShared(bot, [{ item: "cobblestone" }], { owed: () => [owing("chest", 1)] });
  assert.equal(result.status, "failed", detailOf(result));
  assert.deepEqual(calls(bot.runtime, "place_block"), []);
  assert.match(detailOf(result), /^no chest in the shared warehouse took them and you carry none to spare \(no chest stands there\)/u);
});

test("two chests carried in one stack, one owed: the spare one is placed", async () => {
  const bot = shared([{ name: "chest", count: 2, families: vanillaItemFamilies("chest") }, COBBLE(64)], []);
  await storeShared(bot, [{ item: "cobblestone" }], { owed: () => [owing("chest", 1)] });
  assert.deepEqual(calls(bot.runtime, "place_block").map((call) => call.block_name), ["chest"]);
});

test("owed all 8 carried: nothing stored, no walk, the kept line says store 0; the next store runs", async () => {
  const bot = shared([{ name: "oak_log", count: 8 }, { name: "dirt", count: 4 }]);
  const refused = await storeShared(bot, [{ item: "oak_log" }], { owed: () => [owing("oak_log", 8)] });
  assert.deepEqual(refused, { status: "failed", detail: "nothing stored; kept 8 oak_log: you owe 8 oak_log to Ayla (trade): you can store 0" });
  assert.deepEqual(bot.runtime.submitted, [], "no walk, no deposit");
  const next = await storeShared(bot, [{ item: "dirt" }], { owed: () => [owing("oak_log", 8)] });
  assert.equal(next.status, "done", detailOf(next));
  assert.deepEqual(calls(bot.runtime, "use_container")[0]?.items, [{ item_name: "dirt", count: 4 }]);
});

test("two entries of one kind are judged together: owed 5 of 8 carried, entries 2 and 3: 3 stored in all, not 5", async () => {
  const bot = shared([{ name: "oak_log", count: 8 }]);
  const result = await storeShared(bot, [{ item: "oak_log", count: 2 }, { item: "oak_log", count: 3 }], { owed: () => [owing("oak_log", 5)] });
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(calls(bot.runtime, "use_container")[0]?.items, [{ item_name: "oak_log", count: 3 }]);
  assert.match(detailOf(result), /; kept 5 oak_log: you owe 5 oak_log to Ayla \(trade\): you can store 3$/u);
});

test("the owed count holds back a warehouse store with a requester (an order) as it does on the bot's own goal", async () => {
  const own = await storeShared(shared([{ name: "oak_log", count: 8 }]), [{ item: "oak_log" }], { owed: () => [owing("oak_log", 5)] });
  const order = shared([{ name: "oak_log", count: 8 }]);
  const ordered = await storeShared(order, [{ item: "oak_log" }], { owed: () => [owing("oak_log", 5)], requester: "Finn" });
  assert.equal(ordered.status, "done", detailOf(ordered));
  assert.equal(detailOf(ordered), detailOf(own));
  assert.deepEqual(calls(order.runtime, "use_container")[0]?.items, [{ item_name: "oak_log", count: 3 }]);
});

test("the same owed goods stored in the home go in whole: the home branch keeps its own chest as before", async () => {
  const runtime = homeRuntime([{ name: "oak_log", count: 8 }]);
  const result = await runStep(stepSchema.parse({ skill: "store_items", items: [{ item: "oak_log" }] }), contextFor(runtime, { self: "Ayla", home: () => HOME, owed: () => [owing("oak_log", 5)] }));
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(calls(runtime, "use_container")[0]?.items, [{ item_name: "oak_log", count: 8 }]);
  assert.equal(detailOf(result).includes("kept"), false, detailOf(result));
});

test("T1 the room a store leaves counts carried slots only: 33 carried rows (one cobblestone row of 2, not emptied) and 5 worn pieces give 3 of 36 free", async () => {
  const worn = ["head", "torso", "legs", "feet", "off-hand"].map((location): CarriedStack => ({ name: `iron_${location}`, count: 1, location }));
  const bag: CarriedStack[] = [...Array.from({ length: 32 }, (_, i): CarriedStack => ({ name: `ore_${i}`, count: 1, location: "main" })), { name: "cobblestone", count: 2, location: "main" }, ...worn];
  const runtime = homeRuntime(bag, [chestAt(1, -2)]);
  // A deposit takes its count out of the row it is in, a row left with items stays (no merge of rows; unverified: the fake's rule).
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.snapshot = { ...runtime.snapshot, inventory: runtime.snapshot.inventory.map((stack) => (stack.name === item ? { ...stack, count: stack.count - count } : stack)) };
  };
  const result = await store(runtime, [{ item: "cobblestone", count: 1 }]);
  assert.equal(result.status, "done");
  assert.match(detailOf(result), /the inventory has room again: 3 of 36 slots free/u);
});

// Plan 2026-12-28-fix-missing-words Task 2 (spec design 1): the only bed asked and kept is stood at home by `standBedAtHome`
// after the chests part. The bed's walk and sleep are the fake's: a `sleep` that succeeds takes the bed out of the bag.
const BED: CarriedStack = { name: "white_bed", count: 1, families: vanillaItemFamilies("white_bed") };
const BED_OUT = "your bed is out of your bag, at your home";
const BED_STILL = "your bed is still in your bag";
const KEPT_BED = "kept 1 white_bed: your only bed";
const BED_WAY_OUT = 'store_items with "to":"home" stands your bed in your home';
const BED_NO_SAFE = "[BED_NO_SAFE_ZONE] A carried bed is placed only inside a safe zone.";

const BED_DAY_SET = sleepOutcomes.daytimeRespawnSet(1_000);

/** A `sleep` at the home by day: it answers as the runtime does and takes the bed out of the bag, or it fails with `error`. */
function sleepStandsBed(runtime: FakeRuntime, error?: string): void {
  if (error !== undefined) runtime.failNext.sleep = { error };
  else runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence({ morning: false, timeOfDay: 1_000, observation: BED_DAY_SET }) }, effect: () => runtime.addItem("white_bed", -1) };
}

test("the only bed asked is stood at home after a walk and one sleep: done with the bed out of the bag (mutant: no sleep for a bed)", async () => {
  const runtime = homeRuntime([BED]);
  sleepStandsBed(runtime);
  assert.deepEqual(await store(runtime, [{ item: "white_bed" }]), { status: "done", detail: `reached x=0 y=64 z=0; ${BED_DAY_SET}; ${BED_OUT}` });
  assert.deepEqual(tools(runtime), ["navigate", "sleep"]);
});

test("a bed with cobblestone and a chest with room: both parts done, the bed's note left out", async () => {
  const runtime = homeRuntime([BED, COBBLE(3)]);
  sleepStandsBed(runtime);
  const result = await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }]);
  assert.equal(result.status, "done");
  assert.match(detailOf(result), /^stored 3 cobblestone in your home chest at x=-1 y=64 z=-1; the inventory has room again: .*; reached x=0 y=64 z=0; .*; your bed is out of your bag, at your home$/u);
  assert.ok(detailOf(result).includes(`; ${BED_DAY_SET}; `), "the sleep's own words");
  assert.doesNotMatch(detailOf(result), /your only bed/u, "the kept note leaves the detail when the bed is tried");
  assert.deepEqual(tools(runtime), ["navigate", "use_container", "navigate", "sleep"]);
});

test("a bed with cobblestone and no chest: the chest part fails, the bed is still stood, done partly with both texts", async () => {
  const runtime = homeRuntime([BED, COBBLE(3)], [], null);
  sleepStandsBed(runtime);
  assert.deepEqual(await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }]), { status: "done", partly: true, detail: `no chest in your home has room and you carry none; reached x=0 y=64 z=0; ${BED_DAY_SET}; ${BED_OUT}` });
  assert.deepEqual(tools(runtime), ["navigate", "sleep"]);
});

/** Two beds in the bag: what is asked, and the one bed that goes into the chest; the kept one is not the only bed. */
const TWO_BEDS: readonly { readonly name: string; readonly second: CarriedStack; readonly asked: readonly string[]; readonly stored: string }[] = [
  { name: "of one colour", second: BED, asked: ["white_bed"], stored: "white_bed" },
  { name: "of two colours", second: { name: "red_bed", count: 1, families: vanillaItemFamilies("red_bed") }, asked: ["white_bed", "red_bed"], stored: "red_bed" },
];
for (const c of TWO_BEDS) test(`two beds ${c.name}: one is kept, the other goes into the chest, and no bed is stood at home`, async () => {
  const runtime = homeRuntime([BED, { ...c.second }]);
  sleepStandsBed(runtime);
  assert.equal((await store(runtime, c.asked.map((item) => ({ item })))).status, "done");
  assert.deepEqual(tools(runtime), ["navigate", "use_container"]);
  assert.deepEqual(calls(runtime, "use_container")[0]?.items, [{ item_name: c.stored, count: 1 }]);
});

/** What the bag shows when the bed's `sleep` is stopped with no answer, and whether the words may then say the bed is carried. */
const STOPPED_SLEEP: readonly { readonly name: string; readonly meanwhile: (runtime: FakeRuntime) => void; readonly carried: boolean }[] = [
  { name: "the bed still carried: says so", meanwhile: () => undefined, carried: true },
  // The runtime's `sleep` puts the bed down before it waits for the server's answer, so a stop there leaves it standing.
  { name: "the bed already out of the bag: says nothing of it", meanwhile: (runtime) => runtime.addItem("white_bed", -1), carried: false },
  { name: "a bag that cannot be read: says nothing of the bed", meanwhile: (runtime) => { runtime.status = async () => { throw new Error("transport closed"); }; }, carried: false },
];
for (const c of STOPPED_SLEEP) test(`a stop in the bed's sleep after the chest part stored the cobblestone, done partly, with ${c.name}`, async () => {
  const runtime = homeRuntime([BED, COBBLE(3)]);
  const controller = new AbortController();
  runtime.failNext.sleep = { error: "cancelled", status: "cancelled", effect: () => { c.meanwhile(runtime); controller.abort(); } };
  const result = await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }], { signal: controller.signal });
  assert.equal(result.status, "done");
  assert.equal((result as { partly?: true }).partly, true);
  assert.match(detailOf(result), /^stored 3 cobblestone in your home chest /u);
  assert.equal(detailOf(result).endsWith(`; ${BED_STILL}`), c.carried, detailOf(result));
});

test("a stop on the bed walk after the chest was put down keeps the put-down: done partly", async () => {
  const runtime = homeRuntime([CHEST_STACK, BED], []);
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  let walks = 0;
  runtime.submit = async (tool, input) => { const state = await submit(tool, input); if (tool === "navigate" && ++walks === 2) controller.abort(); return state; };
  const result = await store(runtime, [{ item: "chest" }, { item: "white_bed" }], { signal: controller.signal });
  assert.equal(result.status, "done");
  assert.equal((result as { partly?: true }).partly, true);
  assert.match(detailOf(result), /^put your chest down at your home .*; your bed is still in your bag$/u);
});

test("a stop on the bed walk after a free-cell refusal with something stored keeps the field of the no-free-cell mark", async () => {
  const runtime = homeRuntime([BED, COBBLE(3), CHEST_STACK]);
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) runtime.world.set(`${x},64,${z}`, "white_bed");
  // The one chest takes one cobblestone only, so the rest wants the carried chest, which finds no free cell.
  runtime.succeedEffects.use_container = () => runtime.addItem("cobblestone", -1);
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  let walks = 0;
  runtime.submit = async (tool, input) => { const state = await submit(tool, input); if (tool === "navigate" && ++walks === 2) controller.abort(); return state; };
  const result = await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }], { signal: controller.signal });
  assert.equal(result.status, "done");
  assert.equal((result as { noFreeCell?: true }).noFreeCell, true);
  assert.match(detailOf(result), /^no free cell in your home to put the chest on: /u);
});

test("a stop on the bed walk after a chest part that did nothing is stopped", async () => {
  const runtime = homeRuntime([BED, COBBLE(3)], [], null);
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => { const state = await submit(tool, input); if (tool === "navigate") controller.abort(); return state; };
  assert.deepEqual(await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }], { signal: controller.signal }), { status: "stopped" });
  assert.deepEqual(tools(runtime), ["navigate"]);
});

test("no chest and a bed the sleep leaves in the bag: both parts failed, with both texts", async () => {
  const runtime = homeRuntime([BED, COBBLE(3)], [], null);
  sleepStandsBed(runtime, BED_NO_SAFE);
  assert.deepEqual(await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }]), { status: "failed", detail: `no chest in your home has room and you carry none; reached x=0 y=64 z=0; ${BED_NO_SAFE}; ${BED_STILL}` });
});

test("a sleep that answered before the stop is the step's answer: done with the bed out of the bag", async () => {
  const runtime = homeRuntime([BED]);
  const controller = new AbortController();
  runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence({ morning: false, timeOfDay: 1_000, observation: BED_DAY_SET }) }, effect: () => { runtime.addItem("white_bed", -1); controller.abort(); } };
  assert.deepEqual(await store(runtime, [{ item: "white_bed" }], { signal: controller.signal }), { status: "done", detail: `reached x=0 y=64 z=0; ${BED_DAY_SET}; ${BED_OUT}` });
});

test("an abort during the bed's sleep is stopped, not failed: nothing more sent", async () => {
  const runtime = homeRuntime([BED]);
  sleepStandsBed(runtime);
  const signal = abortAt(runtime, "sleep", "failure");
  assert.deepEqual(await store(runtime, [{ item: "white_bed" }], { signal }), { status: "stopped" });
  assert.deepEqual(tools(runtime), ["navigate", "sleep"]);
});

test("an abort on the walk to the bed, after the chest part stored the cobblestone: done partly, the bed still in the bag", async () => {
  const runtime = homeRuntime([BED, COBBLE(3)]);
  sleepStandsBed(runtime);
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  let walks = 0;
  runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (tool === "navigate" && ++walks === 2) controller.abort();
    return state;
  };
  const result = await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }], { signal: controller.signal });
  assert.equal(result.status, "done");
  assert.equal((result as { partly?: true }).partly, true);
  assert.match(detailOf(result), /^stored 3 cobblestone in your home chest at x=-1 y=64 z=-1; .*; your bed is still in your bag$/u);
  assert.deepEqual(tools(runtime), ["navigate", "use_container", "navigate"], "no sleep after the stop");
});

test("an abort during the second chest's deposit, after the first chest took some: done partly with what went in, the bed still in the bag", async () => {
  const runtime = homeRuntime([BED, COBBLE(3)], [chestAt(-1, -1), chestAt(1, -1)]);
  sleepStandsBed(runtime);
  // The first deposit takes one cobblestone only, so the second chest has the rest to take.
  let deposits = 0;
  runtime.succeedEffects.use_container = (input) => {
    deposits += 1;
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, deposits === 1 ? -1 : -count);
  };
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (tool === "use_container" && deposits === 2) controller.abort();
    return state;
  };
  const result = await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }], { signal: controller.signal });
  assert.equal(result.status, "done");
  assert.equal((result as { partly?: true }).partly, true);
  assert.match(detailOf(result), /^stored 3 cobblestone in your home chests at x=-1 y=64 z=-1, x=1 y=64 z=-1; your bed is still in your bag$/u, "what the second deposit moved before the stop is counted too");
  assert.deepEqual(tools(runtime), ["navigate", "use_container", "use_container"], "no sleep after the stop");
});

test("an owed bed stays in the bag: no walk, no sleep, its note and what is owed say so", async () => {
  const runtime = homeRuntime([BED]);
  sleepStandsBed(runtime);
  const owed = [{ item: "white_bed", count: 1, partner: "Bo", tradeId: "trade-1" }];
  const result = await runStep(stepSchema.parse({ skill: "store_items", items: [{ item: "white_bed" }] }), contextFor(runtime, { self: "Ayla", home: () => HOME, owed: () => owed }));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), new RegExp(`^nothing stored; ${KEPT_BED}; .+`, "u"));
  assert.deepEqual(tools(runtime), []);
});

/** A chest part cut short with no abort of ours: the bed is not tried, and its note says it stays. */
const CHEST_PART_CUT: readonly { readonly name: string; readonly arrange: (runtime: FakeRuntime) => void; readonly cause: string; readonly sent: readonly ForegroundTool[] }[] = [
  { name: "a deposit a reflex cancels", arrange: (runtime) => { runtime.failNext.use_container = { error: "a reflex took the body", status: "cancelled" }; }, cause: "a reflex took the body", sent: ["navigate", "use_container"] },
  { name: "a walk to the home that fails", arrange: (runtime) => { runtime.failures.navigate = "[NAVIGATION_FAILED] no path"; }, cause: "\\[NAVIGATION_FAILED\\] no path", sent: ["navigate"] },
];
for (const c of CHEST_PART_CUT) test(`${c.name}: the bed is not tried, its note says it stays`, async () => {
  const runtime = homeRuntime([BED, COBBLE(3)]);
  sleepStandsBed(runtime);
  c.arrange(runtime);
  const result = await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }]);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), new RegExp(`${c.cause}.*; ${KEPT_BED}$`, "u"));
  assert.deepEqual(tools(runtime), c.sent, "no second walk and no sleep");
});

test("a free-cell refusal with the bed stood: done partly, and the field that keeps the no-free-cell mark stays", async () => {
  const runtime = homeRuntime([BED, COBBLE(64), CHEST_STACK], []);
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) runtime.world.set(`${x},64,${z}`, "white_bed");
  sleepStandsBed(runtime);
  const result = await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }]);
  assert.equal(result.status, "done");
  assert.equal((result as { partly?: true }).partly, true);
  assert.equal((result as { noFreeCell?: true }).noFreeCell, true);
  assert.match(detailOf(result), /^no free cell in your home to put the chest on: .*; reached x=0 y=64 z=0; .*; your bed is out of your bag, at your home$/u);
});

test("a clock read that fails after the chest part stored the cobblestone: done partly, what was stored and why the bed stays", async () => {
  const runtime = homeRuntime([BED, COBBLE(3)]);
  sleepStandsBed(runtime);
  const submit = runtime.submit.bind(runtime);
  const read = runtime.status.bind(runtime);
  let walks = 0;
  runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    // The first status read after the walk to the bed is the clock's: this home has no room to check.
    if (tool === "navigate" && ++walks === 2) runtime.status = async () => { runtime.status = read; throw new Error("transport closed"); };
    return state;
  };
  const result = await store(runtime, [{ item: "cobblestone" }, { item: "white_bed" }]);
  assert.equal(result.status, "done");
  assert.equal((result as { partly?: true }).partly, true);
  assert.match(detailOf(result), /^stored 3 cobblestone in your home chest at x=-1 y=64 z=-1; .*; reached x=0 y=64 z=0; could not read the time of day: send it again; your bed is still in your bag$/u);
  assert.deepEqual(tools(runtime), ["navigate", "use_container", "navigate"]);
});

// The bed of a step whose items a leave takes to another's chest first (the join of main's bed at home and the collaboration track's put leave).
for (const c of [
  { name: "a leave that takes all the cobblestone", allowed: 3, bag: 3, sent: ["use_container", "use_container", "navigate", "sleep"] },
  { name: "a leave that takes a part of it, the rest stored at home", allowed: 3, bag: 8, sent: ["use_container", "use_container", "navigate", "use_container", "navigate", "sleep"] },
]) {
  test(`the only bed asked with ${c.name}: the bed is stood at home after it`, async () => {
    const runtime = homeRuntime([BED, COBBLE(c.bag)]);
    granted(runtime, { cobblestone: c.allowed });
    sleepStandsBed(runtime);
    const { result } = await storeLet(runtime, letIn([{ item: "cobblestone", count: c.allowed }]), {}, [{ item: "cobblestone" }, { item: "white_bed" }]);
    assert.equal(result.status, "done", detailOf(result));
    assert.deepEqual(tools(runtime), c.sent);
    assert.match(detailOf(result), /^put 3 cobblestone in "Theo"'s chest at x=10 y=64 z=10; /u);
    assert.ok(detailOf(result).endsWith(BED_OUT), detailOf(result));
    assert.ok(!detailOf(result).includes(KEPT_BED), detailOf(result));
  });
}

test("the only bed asked of the shared warehouse stays in the bag with its note: it is never stood at home from there", async () => {
  const bot = shared([BED, COBBLE(3)]);
  const result = await storeShared(bot, [{ item: "cobblestone" }, { item: "white_bed" }], { home: () => HOME });
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(detailOf(result).includes(`${KEPT_BED}; ${BED_WAY_OUT}`), detailOf(result));
  assert.equal(calls(bot.runtime, "sleep").length, 0);
});

test("the only bed alone asked of the shared warehouse is refused with where it can be stood", async () => {
  const result = await storeShared(shared([BED]), [{ item: "white_bed" }], { home: () => HOME });
  assert.equal(result.status, "failed");
  assert.equal(detailOf(result), `nothing stored; ${KEPT_BED}; ${BED_WAY_OUT}`);
});

test("a bed kept from the shared warehouse names no home without one, nor when it is owed", async () => {
  const homeless = await storeShared(shared([BED]), [{ item: "white_bed" }], { home: () => null });
  assert.equal(detailOf(homeless), `nothing stored; ${KEPT_BED}`);
  const owed = await storeShared(shared([BED]), [{ item: "white_bed" }], { home: () => HOME, owed: () => [owing("white_bed", 1)] });
  assert.equal(owed.status, "failed");
  assert.doesNotMatch(detailOf(owed), /stands your bed/u);
});
