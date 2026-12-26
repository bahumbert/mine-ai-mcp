import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, type FakeCell } from "../test-support/fake-bot/index.js";
import { closedHouse, fill, setDoor, smallHomeCells } from "../test-support/home-house.js";
import { bedSiteAllowed } from "../actions/sleep/bed-site.js";
import { placeCarriedBed } from "../actions/sleep/bed-placement.js";
import { keptRoomSpot } from "./bed-room.js";
import { homeGround, placeCarriedBlockNearby } from "./nearby-placement.js";
import { plotBox } from "./plots.js";
import { setProtectedRegionsProvider } from "./protected-regions.js";

type Cells = Record<string, FakeCell>;
type Spot = readonly [number, number, number];

/** The server's time of day and the mobs around, and where the bot stands, when a case needs them. */
interface SceneMore {
  readonly timeOfDay?: number;
  readonly entities?: Readonly<Record<number, { readonly name: string; readonly position: Vec3 }>>;
  readonly feet?: Vec3;
  readonly door?: "open";
  /** The home plot: the small one by default, the 21 x 21 one with stone ground all over it. */
  readonly bigPlot?: true;
}

/** Stone ground at y 61 over the 21 x 21 plot round the door (x and z -10..10). */
function openPlotCells(): Cells {
  const cells: Cells = {};
  fill(cells, "stone", [-10, 61, -10], [10, 61, 10]);
  return cells;
}

/**
 * Ayla in her home's plot (door centre (0, 62, 0)), by default in the small home's room (x -1..1, z 1..2) at (0, 62, 1), with
 * `extra` cells and what she carries. The walk goes where asked. Plan 2026-12-25-vg1-homes T12a.
 */
function scene(carried: Record<string, number>, extra: Cells, ticksPerSecond: number, more: SceneMore = {}, home?: Cells) {
  const clock = createFakeClock({ mode: "mocked" });
  const base = home ?? smallHomeCells(more.door ?? "shut");
  const harness = createFakeBot({
    cells: { ...(more.bigPlot === true ? openPlotCells() : {}), ...base, ...extra }, groundY: null,
    position: more.feet ?? new Vec3(0.5, 62, 1.5), carried,
    username: "Ayla", clock, server: { ticksPerSecond, timeOfDay: more.timeOfDay ?? 6_000 }, entities: more.entities,
  });
  const box = plotBox("home", new Vec3(0, 62, 0), more.bigPlot === true ? undefined : true);
  setProtectedRegionsProvider(harness.bot, () => [{
    regionId: 21, dimension: "overworld", owner: "Ayla", label: "Ayla's home", min: box.min, max: box.max,
    plot: { kind: "home", centre: { x: 0, y: 62, z: 0 } }, landId: null,
  }]);
  const walks: Vec3[] = [];
  const walk = async (spot: Vec3) => {
    walks.push(spot);
    if (!harness.bot.entity.position.floored().equals(spot)) harness.bot.entity.position = spot.offset(0.5, 0, 0.5);
  };
  return { clock, harness, walks, walk, box };
}

/** The small home's room cells: x -1..1, z 1..2, at the floor's level (y 62) or on top of it. */
const inRoom = (cell: Vec3) => (cell.y === 62 || cell.y === 63) && Math.abs(cell.x) <= 1 && cell.z >= 1 && cell.z <= 2;

/** The cells of the plot's floor and the storey above it (x and z -4..4) that hold a block of this name. */
function blocksNamed(bot: ReturnType<typeof createFakeBot>["bot"], name: string): Vec3[] {
  const cells: Vec3[] = [];
  for (let y = 62; y <= 63; y += 1) {
    for (let x = -4; x <= 4; x += 1) for (let z = -4; z <= 4; z += 1) if (bot.blockAt(new Vec3(x, y, z))?.name === name) cells.push(new Vec3(x, y, z));
  }
  return cells;
}

/** One placement and where it must go: a cell, somewhere in the small home's room, or outside it. */
interface Case {
  readonly title: string;
  readonly carried?: string;
  readonly extra?: Cells;
  readonly home?: () => Cells;
  readonly more?: SceneMore;
  readonly walk?: "none" | "throws";
  readonly to: Spot | "room" | "outside";
  /** The walks asked for, when the case is about them. */
  readonly walks?: number;
  readonly rates?: readonly number[];
}

const CHEST_IN_CORNER: Cells = { "-1,62,2": "chest" };
const TABLE_IN_CORNER: Cells = { "-1,62,2": "crafting_table" };
const BED = { name: "white_bed", properties: { facing: "north", occupied: "false", part: "foot" } };
const zombieAt = (blocksAway: number): SceneMore["entities"] => ({ 9: { name: "zombie", position: new Vec3(0.5 + blocksAway, 62, 1.5) } });
const NIGHT = { timeOfDay: 18_000 };
const BOTH_RATES = [20, 10];
/** H1: the home's doorway with no door hung. */
const EMPTY_DOORWAY: Cells = { "0,62,0": "air", "0,63,0": "air" };
/** A roof over two cells outside the east wall: eaves, roofed and open to the plot (rank 1). */
const EAVES: Cells = { "3,64,1": "oak_planks", "3,64,2": "oak_planks" };
/** The body over the room's two free cells (x 0 and 1 at z 2), with the chest in the corner. */
const ON_THE_PAIR = new Vec3(1, 62, 2.5);

/** `closedHouse` (room x -1..1, z 1..3; the door's 3 x 3 takes z 1) with a bed and one free pair left: (1, 2)-(1, 3). */
function closedHouseWithABedAndOnePair(): Cells {
  const cells = closedHouse();
  fill(cells, "stone", [0, 62, 2], [0, 63, 3]);
  cells["-1,62,2"] = BED;
  cells["-1,62,3"] = BED;
  return cells;
}

/** A walled and roofed storey over the small home's roof, with a bed in it. */
function bedUpstairs(): Cells {
  const cells = smallHomeCells("shut");
  fill(cells, "oak_planks", [-2, 65, 0], [2, 66, 3]);
  fill(cells, "air", [-1, 65, 1], [1, 66, 2]);
  fill(cells, "oak_planks", [-1, 67, 1], [1, 67, 2]);
  cells["0,65,2"] = BED;
  cells["1,65,2"] = BED;
  return cells;
}

/** A walled corner of the yard east of the house, with a block over its floor cell (3, 62, 1). */
function walledYard(): Cells {
  const cells: Cells = {};
  fill(cells, "stone", [3, 62, 0], [5, 63, 0]);
  fill(cells, "stone", [3, 62, 3], [5, 63, 3]);
  fill(cells, "stone", [5, 62, 1], [5, 63, 2]);
  cells["3,63,1"] = "oak_planks";
  return cells;
}

/**
 * A home of more than one row, on the big plot: a hall x -1..1 at z 1, a passage x 0 from z 2 to `end`, a flat roof at y
 * `roof`, the door shut. At its far end the bot sees no cell beside the hall (plan 2026-12-25-vg1-review-fixes RF2).
 */
function passageHome(end: number, roof: number): Cells {
  const cells: Cells = {};
  fill(cells, "stone", [-3, 62, 0], [3, roof, end + 1]);
  fill(cells, "air", [-1, 62, 1], [1, roof - 1, 1]);
  fill(cells, "air", [0, 62, 2], [0, roof - 1, end]);
  return setDoor(cells, "shut");
}

/** `passageHome` with one free cell beside the hall, at (1, 62, 2): walled in, and in no passage. */
const sideCellHome = () => ({ ...passageHome(7, 65), "1,62,2": "air", "1,63,2": "air", "1,64,2": "air" });
const AT_PASSAGE_END: SceneMore = { ...NIGHT, bigPlot: true, feet: new Vec3(0.5, 62, 6.5) };

/** An oak door standing open in the two cells at (x, z): a wall to the room's cells, a way in for the walk and the eye. */
function hangOpenDoor(cells: Cells, x: number, z: number): Cells {
  for (const [y, half] of [[62, "lower"], [63, "upper"]] as const) cells[`${x},${y},${z}`] = { name: "oak_door", properties: { half, open: true, facing: "south" } };
  return cells;
}

/**
 * A room with one free cell behind its open door, (0, 62, 2), that only the yard sees: the two cells inside the door are
 * open to the sky, so no spot of the roofed room sees it. The room's one free pair is (-2, 62, 1)-(-2, 62, 2).
 */
function cellSeenFromTheYard(): Cells {
  const cells: Cells = {};
  fill(cells, "stone", [-3, 62, 0], [1, 64, 3]);
  fill(cells, "air", [-2, 62, 1], [0, 63, 1]);
  fill(cells, "air", [-1, 64, 1], [0, 64, 1]);
  fill(cells, "air", [-2, 62, 2], [-2, 63, 2]);
  fill(cells, "air", [0, 62, 2], [0, 63, 2]);
  return hangOpenDoor(cells, 0, 0);
}

/**
 * The small home with a second walled room west of it, entered from the yard by its own open door: a torch at (-4, 62, 2),
 * where a spot sees the second room's one free cell (-5, 62, 2).
 */
function secondRoom(): Cells {
  const cells = smallHomeCells("shut");
  fill(cells, "stone", [-6, 62, 1], [-3, 64, 3]);
  fill(cells, "air", [-5, 62, 2], [-4, 63, 2]);
  cells["-4,62,2"] = "torch";
  return hangOpenDoor(cells, -4, 1);
}

// The walk out for the room's last pair (the master's decision, plan T12a, 2026-12-25): not at night, nor by day with a
// hostile creature within 8 blocks (`HOSTILE_CONTACT_RANGE`); the block is then placed in the room. Night is the bed-sleep
// range of `dayPhase` (from 12 542 ticks).
const AT_HOME_CASES: readonly Case[] = [
  { title: "one tick before bedtime: out", extra: CHEST_IN_CORNER, more: { timeOfDay: 12_541 }, to: "outside" },
  { title: "at 12 542 ticks, bedtime: the pair's cell", extra: CHEST_IN_CORNER, more: { timeOfDay: 12_542 }, to: [0, 62, 2], walks: 0 },
  { title: "at night the furnace takes the last bed pair rather than the yard", extra: CHEST_IN_CORNER, more: NIGHT, to: [0, 62, 2], walks: 0, rates: BOTH_RATES },
  { title: "by day, a zombie 8 blocks away: the pair's cell", extra: CHEST_IN_CORNER, more: { entities: zombieAt(8) }, to: [0, 62, 2], walks: 0 },
  { title: "by day, a zombie 9 blocks away: out", extra: CHEST_IN_CORNER, more: { entities: zombieAt(9) }, to: "outside" },
  { title: "the door open by day: the yard is in sight, no walk", more: { door: "open" }, extra: CHEST_IN_CORNER, to: "outside", walks: 0 },
  { title: "the door open at night: the room, not the yard in sight", more: { ...NIGHT, door: "open" }, extra: CHEST_IN_CORNER, to: [0, 62, 2], walks: 0 },
  { title: "eaves outside the wall by day: the furnace goes under them", extra: { ...CHEST_IN_CORNER, ...EAVES }, to: "outside", walks: 1 },
  { title: "eaves outside the wall at night: no walk to them", extra: { ...CHEST_IN_CORNER, ...EAVES }, more: NIGHT, to: [0, 62, 2], walks: 0 },
  // Mutant: no level condition on the upper room cell: the yard's floor cell under a block passes for one, and keeps the furnace out.
  { title: "at night in a walled corner of the yard: still into the room", extra: { ...CHEST_IN_CORNER, ...walledYard() }, more: { ...NIGHT, bigPlot: true, feet: new Vec3(4.5, 62, 2.5) }, to: [0, 62, 2], walks: 1 },
  // Mutant: the viewing spots compare the rank without `Math.floor`: no walled-in spot at night, and the walk goes to the eaves.
  { title: "at night from the yard, eaves outside: into the room, not under the eaves", extra: { ...CHEST_IN_CORNER, ...EAVES }, more: { ...NIGHT, feet: new Vec3(0.5, 62, -1.5) }, to: [0, 62, 2], walks: 1 },
  { title: "standing on the two free cells by day: off them and out", extra: CHEST_IN_CORNER, more: { feet: ON_THE_PAIR }, to: "outside", walks: 1 },
  { title: "standing on the two free cells at night: off them, in the room", extra: CHEST_IN_CORNER, more: { ...NIGHT, feet: ON_THE_PAIR }, to: "room", walks: 1 },
  { title: "at night a table in the corner: the furnace still goes on top of it", extra: TABLE_IN_CORNER, more: NIGHT, to: [-1, 63, 2], walks: 0 },
  { title: "at night a chest, a table in the corner: the room, not the yard", carried: "chest", extra: TABLE_IN_CORNER, more: NIGHT, to: "room" },
  { title: "the empty room: a back corner", to: [-1, 62, 2], walk: "none", rates: BOTH_RATES },
  // At night or beside a hostile, a walled-in cell that spares the pair comes first, by a walk inside the room (plan
  // 2026-12-25-vg1-review-fixes RF2).
  { title: "at night the walled-in cell out of sight, before the last bed pair", home: sideCellHome, more: AT_PASSAGE_END, to: [1, 62, 2], walks: 1, rates: BOTH_RATES },
  { title: "by day with a zombie near: the walled-in cell out of sight, before the pair", home: sideCellHome, more: { ...AT_PASSAGE_END, timeOfDay: 6_000, entities: { 9: { name: "zombie", position: new Vec3(0.5, 62, 0.5) } } }, to: [1, 62, 2], walks: 1, rates: BOTH_RATES },
  { title: "a walk inside the room that no route takes: the pair's cell, placed once", home: sideCellHome, more: AT_PASSAGE_END, walk: "throws", to: [0, 62, 7], walks: 1 },
  // Mutant: no early return for a cell of rank 0 in sight: a walk is asked for though there is nothing to walk for.
  { title: "at night the walled-in cell in sight: no walk", home: sideCellHome, more: { ...NIGHT, bigPlot: true }, to: [1, 62, 2], walks: 0 },
  // Mutant: the early return for rank 0.25 too: the cell on the table at the passage end takes the furnace.
  { title: "at night a head-height cell in sight: still on to the walled-in floor cell", home: () => ({ ...passageHome(7, 64), "1,62,2": "air", "1,63,2": "air", "0,62,7": "crafting_table" }), more: AT_PASSAGE_END, to: [1, 62, 2], walks: 1 },
  // Mutant: the room walk by day with no hostile too: one walk more when no route takes one.
  { title: "by day no walk inside the room is added: the walks that no route takes", home: sideCellHome, more: { bigPlot: true, feet: new Vec3(0.5, 62, 6.5) }, walk: "throws", to: [0, 62, 7], walks: 2 },
  // Mutant: no door cut in `upperRoomCell`: the furnace hangs at head height (0, 63, 2), between the bot and the door.
  { title: "at night the furnace does not close a passage at head height", home: () => passageHome(4, 64), more: { ...AT_PASSAGE_END, feet: new Vec3(0.5, 62, 4.5) }, to: [0, 62, 4] },
  // Mutant (both night rows): the walk for a sparing cell takes any spot of the plot: it goes out, and places on that cell.
  // The first: also red without the roof condition (the cells open to the sky see it); the second: without the joined cells.
  { title: "at night, the door open: a cell only the yard sees is not walked to", home: cellSeenFromTheYard, more: { ...NIGHT, bigPlot: true, feet: new Vec3(-1.5, 62, 1.5) }, to: [-2, 62, 2], walks: 0 },
  { title: "at night, a cell of a second room reached through the yard is not walked to", home: secondRoom, extra: CHEST_IN_CORNER, more: { ...NIGHT, bigPlot: true }, to: [0, 62, 2], walks: 0 },
  // Mutant: the walks by day keep to the room too.
  { title: "by day, the door open: the cell only the yard sees is walked to", home: cellSeenFromTheYard, more: { bigPlot: true, feet: new Vec3(-1.5, 62, 1.5) }, to: [0, 62, 2], walks: 1 },
  // Controls: today's cell, each with the mutant that must redden it.
  // Mutant: drop the bed clause (`bedInRoom`): the one pair is kept, and the walk goes out.
  // (1, 62, 2) would cut the column behind it off from the door, so today's cell is the one behind, (1, 62, 3).
  { title: "a bed in the room, one pair left: today's cell", home: closedHouseWithABedAndOnePair, more: { feet: new Vec3(1.5, 62, 1.5) }, to: [1, 62, 3], walks: 0 },
  // Mutant: beds searched on the door's level only: the pair is kept, and the walk goes out.
  { title: "a bed upstairs: today's cell", home: bedUpstairs, extra: CHEST_IN_CORNER, to: [0, 62, 2], walks: 0 },
  // Mutant: `takes` when any pair holds the cell (`some`): every cell of the room is kept, and the walk goes out.
  { title: "rows to spare: today's cell", home: closedHouse, to: [0, 62, 2], walks: 0 },
  // Mutant: a pair of rank 1 counts: the gap in the wall makes the room rank 1, and the furnace leaves it.
  { title: "a gap in the wall: today's cell", extra: { ...CHEST_IN_CORNER, "2,62,2": "air", "2,63,2": "air" }, to: [0, 62, 2], walks: 0 },
  // Mutant: the room rank for every block: the cobblestone leaves the cell it takes today.
  { title: "a cobblestone: the room rule is for furniture only", carried: "cobblestone", to: [-1, 62, 1] },
  // Mutant (both rows): `takes` refuses the cell (null) instead of ranking it.
  { title: "no walk offered: the pair's cell, never refused", extra: CHEST_IN_CORNER, walk: "none", to: [0, 62, 2] },
  { title: "a walk that throws: the pair's cell, never refused", extra: CHEST_IN_CORNER, walk: "throws", to: [0, 62, 2], walks: 1 },
  // H1: in the room at night with its doorway empty, as with the door open: no walk to the yard it sees through it.
  { title: "an empty doorway at night: the room, not the yard in sight", more: NIGHT, extra: { ...CHEST_IN_CORNER, ...EMPTY_DOORWAY }, to: [0, 62, 2], walks: 0, rates: BOTH_RATES },
  // The doorway counts as wall, so the room's back row is its bed pair: the table leaves a pair of it free.
  { title: "an empty doorway by day: a table goes into the room and leaves a bed pair", carried: "crafting_table", extra: EMPTY_DOORWAY, to: [-1, 62, 2], rates: BOTH_RATES },
];

for (const row of AT_HOME_CASES) {
  for (const rate of row.rates ?? [20]) {
    test(`${row.title}, ${rate} tps`, async () => {
      const carried = row.carried ?? "furnace";
      const { clock, harness, walks, walk } = scene({ [carried]: 1 }, row.extra ?? {}, rate, row.more, row.home?.());
      const throwing = async (spot: Vec3) => {
        walks.push(spot);
        throw new Error("no path");
      };
      using _timers = clock.install();
      let sent = 0;
      const placed = await clock.settle(
        placeCarriedBlockNearby(harness.bot, carried, {
          walk: row.walk === "none" ? undefined : row.walk === "throws" ? throwing : walk,
          onPlacementSent: () => void (sent += 1),
        }),
        20_000,
      );
      const told = `${JSON.stringify(placed)}; walks ${walks}`;
      assert.equal(placed.kind, "placed", told);
      assert.equal(sent, 1, told);
      if (placed.kind !== "placed") return;
      const { position } = placed;
      if (typeof row.to === "string") assert.equal(inRoom(position), row.to === "room", told);
      else assert.deepEqual([position.x, position.y, position.z], row.to, told);
      if (row.walks !== undefined) assert.equal(walks.length, row.walks, told);
    });
  }
}

// H1: the door's cell counts as wall for the room behind it, not for a bot standing in it: that bot is in no room, as
// before. Its next placement still ends, in the room.
for (const rate of BOTH_RATES) {
  test(`at night from the empty doorway: no kept room, and the furnace goes into the room, ${rate} tps`, async () => {
    const { clock, harness, walks, walk } = scene({ furnace: 1 }, { ...CHEST_IN_CORNER, ...EMPTY_DOORWAY }, rate, { ...NIGHT, feet: new Vec3(0.5, 62, 0.5) });
    const ground = homeGround(harness.bot, new Vec3(0, 62, 0))!;
    assert.equal(ground.enclosed(new Vec3(0, 62, 0)), false);
    const mayStand = keptRoomSpot(harness.bot, ground)!;
    assert.equal(mayStand(new Vec3(0, 62, 2)), false, "a bot in the doorway keeps to no room");
    using _timers = clock.install();
    const placed = await clock.settle(placeCarriedBlockNearby(harness.bot, "furnace", { walk }), 20_000);
    const told = `${JSON.stringify(placed)}; walks ${walks}`;
    assert.equal(placed.kind, "placed", told);
    if (placed.kind === "placed") assert.ok(inRoom(placed.position), told);
  });
}

// H1: the bed reads the same rank: the room behind an empty doorway comes before the eaves the bot stands beside.
for (const rate of BOTH_RATES) {
  test(`a bed from beside the eaves goes into the room behind the empty doorway, ${rate} tps`, async () => {
    const { clock, harness, walks, walk } = scene({ white_bed: 1 }, { ...EAVES, ...EMPTY_DOORWAY }, rate, { feet: new Vec3(4.5, 62, 1.5) });
    using _timers = clock.install();
    const bed = await clock.settle(placeCarriedBed(harness.bot, undefined, undefined, (foot, head) => bedSiteAllowed(harness.bot, foot, head) !== null, walk), 20_000);
    const cells = blocksNamed(harness.bot, "white_bed");
    const told = `${JSON.stringify(bed)}; walks ${walks}; bed ${cells}`;
    assert.equal(bed.kind, "placed", told);
    assert.equal(cells.length, 2, told);
    assert.ok(cells.every(inRoom), told);
  });
}

/** A second placement in the same home: the bed, which takes the back row with no furnace over it. */
for (const rate of BOTH_RATES) {
  // With the chest, the furnace leaves the pair by one walk out; with the table it goes on top of it.
  for (const { first, furnaceAt } of [{ first: CHEST_IN_CORNER, furnaceAt: "outside" }, { first: TABLE_IN_CORNER, furnaceAt: [-1, 63, 2] }] as const) {
    test(`a furnace after ${Object.values(first)[0]} in the corner, then the bed takes the back row, ${rate} tps`, async () => {
      const { clock, harness, walks, walk, box } = scene({ furnace: 1, white_bed: 1 }, first, rate);
      using _timers = clock.install();
      const placed = await clock.settle(placeCarriedBlockNearby(harness.bot, "furnace", { walk }), 20_000);
      const told = `${JSON.stringify(placed)}; walks ${walks}`;
      assert.equal(placed.kind, "placed", told);
      if (placed.kind !== "placed") return;
      const { position } = placed;
      if (furnaceAt === "outside") assert.deepEqual([inRoom(position), walks.length], [false, 1], told);
      else assert.deepEqual([position.x, position.y, position.z], furnaceAt, told);
      assert.ok(position.x >= box.min.x && position.x <= box.max.x && position.z >= box.min.z && position.z <= box.max.z, `${told}: ${position} is outside the plot`);

      const bed = await clock.settle(placeCarriedBed(harness.bot, undefined, undefined, (foot, head) => bedSiteAllowed(harness.bot, foot, head) !== null, walk), 20_000);
      const cells = blocksNamed(harness.bot, "white_bed");
      const bedTold = `${JSON.stringify(bed)}; walks ${walks}; bed ${cells}`;
      assert.equal(bed.kind, "placed", bedTold);
      assert.equal(cells.length, 2, bedTold);
      for (const cell of cells) {
        assert.equal(cell.z, 2, bedTold);
        assert.ok(Math.abs(cell.x) <= 1, bedTold);
        assert.notEqual(harness.bot.blockAt(cell.offset(0, 1, 0))?.name, "furnace", `${bedTold}: a furnace over the bed`);
      }
    });
  }

  test(`with a table in the back corner a chest goes out, close to the house, ${rate} tps`, async () => {
    const { clock, harness, walks, walk, box } = scene({ chest: 1 }, TABLE_IN_CORNER, rate);
    using _timers = clock.install();
    const placed = await clock.settle(placeCarriedBlockNearby(harness.bot, "chest", { walk }), 20_000);
    const told = `${JSON.stringify(placed)}; walks ${walks}`;
    assert.equal(placed.kind, "placed", told);
    if (placed.kind !== "placed") return;
    const { position } = placed;
    assert.equal(inRoom(position), false, `${told}: the chest at ${position} is in the room`);
    assert.ok(position.x >= -3 && position.x <= 3 && position.z >= 0 && position.z <= 4, `${told}: ${position} is not close to the house`);
    assert.ok(position.x >= box.min.x && position.x <= box.max.x, told);
  });
}

test("the room changes during the walk: the cell is chosen from the room as it is then, not as it was read", async () => {
  // Mutant: one plot read kept over the walk. The partner moves the chest of the west corner and fills the east one with
  // stone while the bot walks: the last pair is then (-1, 2)-(0, 2), and the furnace belongs on the stone.
  const { clock, harness, walks } = scene({ furnace: 1, white_bed: 1 }, CHEST_IN_CORNER, 20);
  const changing = async (spot: Vec3) => {
    walks.push(spot);
    harness.world.setCell(new Vec3(-1, 62, 2), "air");
    harness.world.setCell(new Vec3(1, 62, 2), "stone");
  };
  using _timers = clock.install();
  const placed = await clock.settle(placeCarriedBlockNearby(harness.bot, "furnace", { walk: changing }), 20_000);
  const told = `${JSON.stringify(placed)}; walks ${walks}`;
  assert.equal(walks.length, 1, told);
  assert.deepEqual(placed.kind === "placed" ? [placed.position.x, placed.position.y, placed.position.z] : placed, [1, 63, 2], told);
});

test("a placement with a walk in a 21 x 21 home plot reads the plot once before the walk and once after it", async () => {
  // Mutant: a plot read per look (each viewing spot and the cell choice read the plot and the bed again): 5 reads or more.
  // The plot's top far corner is read at most twice by one plot read: by its column's roof rule and by the bed search.
  const { clock, harness, walks, walk, box } = scene({ furnace: 1, white_bed: 1 }, CHEST_IN_CORNER, 20, { bigPlot: true });
  const bot = harness.bot;
  const corner = new Vec3(box.max.x, box.max.y, box.max.z);
  const read = bot.blockAt.bind(bot);
  let cornerReads = 0;
  bot.blockAt = (point, extraInfos) => {
    if (point.equals(corner)) cornerReads += 1;
    return read(point, extraInfos);
  };
  using _timers = clock.install();
  const placed = await clock.settle(placeCarriedBlockNearby(bot, "furnace", { walk }), 20_000);
  assert.equal(placed.kind, "placed", JSON.stringify(placed));
  assert.equal(walks.length, 1, `walks ${walks}`);
  assert.ok(cornerReads >= 2 && cornerReads <= 4, `the corner was read ${cornerReads} times`);
});

test("an abort during the walk out ends the placement: nothing sent, the furnace still carried", async () => {
  // Mutant (both at once; either alone stays green, the other check catches the abort): `walkToView` does not rethrow the
  // abort after the walk, and the placement gets no signal (`signal: undefined`): the furnace is then placed after the cut walk.
  // Measured: red with both removed; green with the walk's rethrow removed alone (the placement's check then catches it).
  const { clock, harness } = scene({ furnace: 1, white_bed: 1 }, CHEST_IN_CORNER, 20);
  const controller = new AbortController();
  const aborting = async () => {
    controller.abort();
  };
  using _timers = clock.install();
  const result = await clock.settle(placeCarriedBlockNearby(harness.bot, "furnace", { walk: aborting, signal: controller.signal }), 20_000).then(
    () => "placed",
    (error: unknown) => (error as Error).name,
  );
  assert.equal(result, "AbortError");
  assert.equal(harness.bot.inventory.items().find((item) => item.name === "furnace")?.count, 1);
  assert.equal(blocksNamed(harness.bot, "furnace").length, 0);
});
