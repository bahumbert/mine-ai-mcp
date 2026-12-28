import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMemory } from "../agent/agent-memory.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { VillageBoard } from "./board.ts";
import { plotBox } from "../../../src/world/plots.ts";
import type { WarehouseTold } from "./card.ts";
import type { WarehouseNote } from "./places-note.ts";
import { AYLA_DOOR, cardOf, DIM, plotRow, type Villager } from "./village-fixtures.test.ts";
import { holdsHome, noted, pair, THEO_DOOR, village } from "./build-as-fixtures.test.ts";
import { VillageRows } from "./rows.ts";

type RowsMemory = Pick<AgentMemory, "areas" | "claims" | "home" | "places" | "villagePlaces" | "villageWarehouseEnded" | "villageFree" | "villageClaim" | "memorize" | "rememberOwnOutcome">;

// The memory the rows read is its land rows, claims and places note; the stores the rows do not read are stubs.
function memoryOver(areas: ProtectedArea[], villagePlaces: WarehouseNote | null = null): RowsMemory {
  return { areas, claims: [], home: null, places: [], villagePlaces, villageWarehouseEnded: [], villageFree: { houses: [], ended: [] }, villageClaim: null, memorize: async () => true, rememberOwnOutcome: () => undefined };
}

function rowsOver(areas: ProtectedArea[], runtime: FakeRuntime, board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined }), memory = memoryOver(areas)): VillageRows {
  return new VillageRows({ self: "Dirk", board, runtime, memory, otherAgents: () => [], journal: () => undefined, log: () => undefined });
}

/** A warehouse of `builder` at `door`, as a card tells it. */
function toldOf(builder: string, door: { x: number; y: number; z: number }): WarehouseTold {
  return { builder, door, facing: "south", ...plotBox("warehouse", door), ready: true, stock: [] };
}

test("a dropped move releases a told village farm of Ayla and keeps a seen village farm of hers", async () => {
  const runtime = new FakeRuntime();
  const told = plotRow(1, "farm", { x: 20, y: 64, z: 0 }, "Ayla", { village: true });
  const seen: ProtectedArea = { ...plotRow(2, "farm", { x: 40, y: 64, z: 0 }, "Ayla", { village: true }), seen: true };
  const areas = [told, seen];
  runtime.areas.push(...areas);
  const rows = rowsOver(areas, runtime);
  rows.releaseMove(DIM);
  await rows.writeCards(DIM, () => ({ owners: [], moveTo: null }));
  assert.deepEqual(areas.map((area) => area.regionId), [2], "the told farm is released, the seen farm stays");
});

test("a dropped move keeps a house's row with no plot whose columns hold its door, whatever the height, and releases the one beside the door", async () => {
  const runtime = new FakeRuntime();
  const door = { x: 21, y: 64, z: 0 };
  const boxRow = (regionId: number, minX: number, maxX: number): ProtectedArea => ({ regionId, label: "house of Tom", owner: "Tom", min: { x: minX, y: 65, z: -2 }, max: { x: maxX, y: 70, z: 2 }, landId: null, dimension: DIM, village: true });
  const over = boxRow(2, 19, 23); // its rows start above the door
  const areas = [plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Dirk"), over, boxRow(3, 25, 29)];
  runtime.areas.push(...areas);
  const memory: RowsMemory = { ...memoryOver(areas), claims: [{ owner: "Tom", kind: "structure", pending: false, dimension: DIM, min: over.min, max: over.max, sign: door, lines: [], door }] };
  const rows = rowsOver(areas, runtime, undefined, memory);
  rows.releaseMove(DIM);
  await rows.writeCards(DIM, () => ({ owners: [], moveTo: null }));
  assert.deepEqual(areas.map((area) => area.regionId), [1, 2]);
});

test("a dropped move releases the told farm and the told village warehouse of Ayla, and keeps the bot's own warehouse and the note of one it built", async () => {
  const runtime = new FakeRuntime();
  const farm = plotRow(1, "farm", { x: 20, y: 64, z: 0 }, "Ayla", { village: true });
  const warehouse = plotRow(2, "warehouse", { x: 40, y: 64, z: 0 }, "Ayla", { village: true });
  const own = plotRow(3, "warehouse", { x: 60, y: 64, z: 0 }, "Dirk");
  const areas = [farm, warehouse, own];
  runtime.areas.push(...areas);
  const built: WarehouseNote = { ...toldOf("Dirk", own.plot!.centre), source: "built" };
  const memory = memoryOver(areas, built);
  const rows = rowsOver(areas, runtime, undefined, memory);
  rows.releaseMove(DIM);
  await rows.writeCards(DIM, () => ({ owners: [], moveTo: null }));
  assert.deepEqual(runtime.submitted.filter((entry) => entry.tool === "unprotect_region").map((entry) => entry.input), [{ region_id: 1 }, { region_id: 2 }], "the told farm and the village warehouse, the rows the move wrote, are released");
  assert.deepEqual(areas.map((area) => area.regionId), [3], "the bot's own warehouse (3) stays");
  assert.equal(memory.villagePlaces, built, "the note of the warehouse it built stays");
});

test("a dropped move forgets the told free houses and keeps those the bot built", async () => {
  const runtime = new FakeRuntime();
  const memory = memoryOver([]);
  const freeOf = (builder: string, x: number) => ({ builder, door: { x, y: 64, z: 0 }, facing: "south" as const, ...plotBox("home", { x, y: 64, z: 0 }), template: "medieval-small", materials: {} });
  memory.villageFree = { houses: [freeOf("Ayla", 20), freeOf("Dirk", 60)], ended: [] };
  const rows = rowsOver([], runtime, undefined, memory);
  rows.releaseMove(DIM);
  await rows.writeCards(DIM, () => ({ owners: [], moveTo: null }));
  assert.deepEqual(memory.villageFree.houses.map((house) => house.builder), ["Dirk"]);
});

test("a relayed second warehouse is neither written nor noted while the older stands, and is once the older has ended", async () => {
  const runtime = new FakeRuntime();
  const older = { x: 20, y: 64, z: 0 };
  const second = { x: 60, y: 64, z: 0 };
  const warehouse = plotRow(101, "warehouse", older, "Ayla", { village: true });
  const house = plotRow(102, "home", { x: 60, y: 64, z: -17 }, "Tom", { village: true });
  const areas = [warehouse, house];
  runtime.areas.push(...areas);
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  board.join("Bo", {}); // a card comes from a bot on the board
  board.tell("Bo", "Dirk", cardOf("Bo", { warehouse: toldOf("Tom", second) })); // Bo passes on Tom's
  const memory = memoryOver(areas, { ...toldOf("Ayla", older), source: "told" });
  const rows = rowsOver(areas, runtime, board, memory);
  const doors = () => areas.filter((area) => area.plot?.kind === "warehouse").map((area) => area.plot?.centre);
  await rows.writeCards(DIM, () => ({ owners: ["Bo"], moveTo: null }));
  assert.deepEqual(doors(), [older], "the older warehouse row stays alone");
  assert.deepEqual(memory.villagePlaces?.door, older, "the note keeps the older warehouse");
  board.tell("Ayla", "Dirk", cardOf("Ayla", { warehouseEnded: [{ ended: older, builder: "Ayla" }] }));
  await rows.writeCards(DIM, () => ({ owners: ["Ayla"], moveTo: null }));
  await rows.writeCards(DIM, () => ({ owners: ["Bo"], moveTo: null })); // Bo's card is unchanged, told again at a later status
  assert.deepEqual(doors(), [second], "the second warehouse is written once the older one has ended");
  assert.deepEqual(memory.villagePlaces?.door, second, "and noted");
});

test("a warehouse ended on its builder's card stays released while a member's card still tells it", async () => {
  const runtime = new FakeRuntime();
  const door = { x: 20, y: 64, z: 0 };
  const areas = [plotRow(101, "warehouse", door, "Ayla", { village: true }), plotRow(102, "home", { x: 20, y: 64, z: -17 }, "Ayla", { village: true })];
  runtime.areas.push(...areas);
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  for (const teller of ["Ayla", "Bo"]) board.tell(teller, "Dirk", cardOf(teller, { warehouse: toldOf("Ayla", door) }));
  const memory = memoryOver(areas, { ...toldOf("Ayla", door), source: "told" });
  const rows = rowsOver(areas, runtime, board, memory);
  const status = () => rows.writeCards(DIM, () => ({ owners: ["Ayla", "Bo"], moveTo: null }));
  await status();
  board.tell("Ayla", "Dirk", cardOf("Ayla", { warehouseEnded: [{ ended: door, builder: "Ayla" }] }));
  await status();
  await status();
  assert.deepEqual(areas.map((area) => area.regionId), [102], "the warehouse stays released");
  assert.equal(memory.villagePlaces, null, "and out of the note");
});

// One warehouse is told while a village warehouse row already stands: who tells it, and where the standing row is.
const HERE = { x: 20, y: 64, z: 0 };
const THERE = { x: 60, y: 64, z: 0 };
const SECOND: readonly { readonly when: string; readonly standing: { readonly owner: string; readonly dimension: string }; readonly teller: string; readonly told: WarehouseTold; readonly doors: readonly { x: number }[]; readonly noted: { x: number }; readonly ready: boolean }[] = [
  { when: "another builder tells its own unfinished one while Ayla's stands: the older stays", standing: { owner: "Ayla", dimension: "overworld" }, teller: "Tom", told: { ...toldOf("Tom", THERE), ready: false }, doors: [HERE], noted: HERE, ready: false },
  { when: "another builder tells its own ready one while Ayla's unfinished one stands: the ready one is taken", standing: { owner: "Ayla", dimension: "overworld" }, teller: "Tom", told: toldOf("Tom", THERE), doors: [THERE], noted: THERE, ready: true },
  { when: "the builder of the standing one tells its own at another door: it is taken", standing: { owner: "Tom", dimension: "overworld" }, teller: "Tom", told: toldOf("Tom", THERE), doors: [HERE, THERE], noted: THERE, ready: true },
  { when: "a member tells the standing one again, now ready: the note follows", standing: { owner: "Tom", dimension: "overworld" }, teller: "Bo", told: toldOf("Tom", HERE), doors: [HERE], noted: HERE, ready: true },
  { when: "the standing row is in the nether: it holds back no overworld word", standing: { owner: "Ayla", dimension: "the_nether" }, teller: "Bo", told: toldOf("Tom", THERE), doors: [HERE, THERE], noted: THERE, ready: true },
];

for (const row of SECOND) {
  test(row.when, async () => {
    const runtime = new FakeRuntime();
    const standing: ProtectedArea = { ...plotRow(101, "warehouse", HERE, row.standing.owner, { village: true }), dimension: row.standing.dimension };
    const house = plotRow(102, "home", { x: 60, y: 64, z: -17 }, "Tom", { village: true }); // the land a warehouse at THERE touches
    const areas = [standing, house];
    runtime.areas.push(...areas);
    const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
    board.join(row.teller, {}); // a card comes from a bot on the board
    board.tell(row.teller, "Dirk", cardOf(row.teller, { warehouse: row.told }));
    const memory = memoryOver(areas, { ...toldOf(row.standing.owner, HERE), ready: false, source: "relayed" });
    await rowsOver(areas, runtime, board, memory).writeCards(DIM, () => ({ owners: [row.teller], moveTo: null }));
    assert.deepEqual(areas.filter((area) => area.plot?.kind === "warehouse").map((area) => area.plot?.centre), row.doors, "the warehouse rows");
    assert.deepEqual(memory.villagePlaces?.door, row.noted, "the noted door");
    assert.equal(memory.villagePlaces?.ready, row.ready, "the noted state");
  });
}

/** What a builder tells of its warehouse in the tables below: ready or not, and when its plot was first reserved. */
type Word = Pick<WarehouseTold, "ready" | "begun">;

/** A member's home beside each of HERE and THERE: the land a warehouse there touches. */
const landBeside = (): ProtectedArea[] => [HERE, THERE].map((door, index) => plotRow(201 + index, "home", { ...door, z: -17 }, "Mo", { village: true }));
const warehouseRows = (areas: readonly ProtectedArea[]): ProtectedArea[] => areas.filter((area) => area.plot?.kind === "warehouse");

// Two warehouses of two builders, Ann's at HERE and Tom's at THERE: whoever reads them, in whatever order, the same one stands.
const PAIRS: readonly { readonly when: string; readonly ann: Word; readonly tom: Word; readonly stands: "Ann" | "Tom" }[] = [
  { when: "a ready one and an unfinished one begun later: the ready one", ann: { ready: true, begun: 1 }, tom: { ready: false, begun: 2 }, stands: "Ann" },
  { when: "two unfinished ones: the one begun later, so a builder that comes back gives way", ann: { ready: false, begun: 1 }, tom: { ready: false, begun: 2 }, stands: "Tom" },
  { when: "two ready ones, two villages that meet: the older", ann: { ready: true, begun: 1 }, tom: { ready: true, begun: 2 }, stands: "Ann" },
  { when: "an unfinished one kept before the time was noted is the older one", ann: { ready: false }, tom: { ready: false, begun: 2 }, stands: "Tom" },
  { when: "a ready one kept before the time was noted is the older one", ann: { ready: true }, tom: { ready: true, begun: 2 }, stands: "Ann" },
];

const BUILDERS = { Ann: HERE, Tom: THERE } as const;

/** Who reads the two words: a third member in either order, or a builder with its own noted that reads the other's. */
const READERS = [
  { reader: "a third member, Ann's first", self: "Dirk", owners: ["Ann", "Tom"] },
  { reader: "a third member, Tom's first", self: "Dirk", owners: ["Tom", "Ann"] },
  { reader: "Ann", self: "Ann", owners: ["Tom"] },
  { reader: "Tom", self: "Tom", owners: ["Ann"] },
] as const;

for (const row of PAIRS) {
  for (const { reader, self, owners } of READERS) {
    test(`${row.when} (read by ${reader})`, async () => {
      const told = (name: "Ann" | "Tom"): WarehouseTold => ({ ...toldOf(name, BUILDERS[name]), ...(name === "Ann" ? row.ann : row.tom) });
      const runtime = new FakeRuntime();
      const areas = landBeside();
      runtime.areas.push(...areas);
      const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
      for (const owner of owners) {
        board.join(owner, {});
        board.tell(owner, self, cardOf(owner, { warehouse: told(owner) }));
      }
      const memory = memoryOver(areas, self === "Dirk" ? null : { ...told(self), source: "built" });
      const rows = new VillageRows({ self, board, runtime, memory, otherAgents: () => [...owners], journal: () => undefined, log: () => undefined });
      for (let status = 0; status < 2; status++) await rows.writeCards(DIM, () => ({ owners: [...owners], moveTo: null }));
      assert.equal(memory.villagePlaces?.builder, row.stands);
      // An unfinished one left behind has no row: it would be noted again, and for good, once the standing one ended. A
      // ready one stands and keeps its row: members keep goods in it.
      const rowsOf = Object.keys(BUILDERS).filter((name) => name !== self && (name === row.stands || row[name === "Ann" ? "ann" : "tom"].ready));
      assert.deepEqual(warehouseRows(areas).map((area) => area.owner).sort(), rowsOf, "the village rows, on every bot but the builder's own");
    });
  }
}

for (const { when, refused } of [{ when: "once the standing one ends, none is noted", refused: false }, { when: "a refused release of its row keeps the note, and the next status asks again", refused: true }]) {
  test(`a warehouse the standing one superseded leaves no row behind: ${when}`, async () => {
    const runtime = new FakeRuntime();
    const areas = landBeside();
    runtime.areas.push(...areas);
    const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
    const memory = memoryOver(areas);
    const rows = rowsOver(areas, runtime, board, memory);
    const status = async (owner: string, word: WarehouseTold | { ended: Position; builder: string }) => {
      board.join(owner, {});
      board.tell(owner, "Dirk", cardOf(owner, "ended" in word ? { warehouseEnded: [word] } : { warehouse: word }));
      await rows.writeCards(DIM, () => ({ owners: [owner], moveTo: null }));
    };
    await status("Ann", { ...toldOf("Ann", HERE), ready: false, begun: 1 });
    const later = { ...toldOf("Tom", THERE), ready: false, begun: 2 };
    if (refused) {
      const release = runtime.unprotectRegion.bind(runtime);
      runtime.unprotectRegion = async () => { runtime.unprotectRegion = release; return { status: "failed", error: "store busy" }; };
      await status("Tom", later);
      assert.equal(memory.villagePlaces?.builder, "Ann", "the note stays while the row does");
    }
    await status("Tom", later);
    assert.deepEqual(warehouseRows(areas).map((row) => row.owner), ["Tom"]);
    assert.equal(memory.villagePlaces?.builder, "Tom");
    await status("Tom", { ended: THERE, builder: "Tom" });
    assert.deepEqual(warehouseRows(areas), []);
    assert.equal(memory.villagePlaces, null);
  });
}

// A builder's word on its own warehouse, read by a member: it counts while the builder is on the board, or when noted already.
for (const row of [
  { when: "on the board and not noted: taken", isHere: true, noted: false, counts: true },
  { when: "on the board and noted: taken", isHere: true, noted: true, counts: true },
  { when: "gone and noted already: taken", isHere: false, noted: true, counts: true },
  { when: "gone and not noted: neither noted nor written", isHere: false, noted: false, counts: false },
] as const) {
  test(`a builder's word on its own warehouse, the builder ${row.when}`, async () => {
    const runtime = new FakeRuntime();
    const areas = landBeside();
    runtime.areas.push(...areas);
    const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
    if (row.isHere) board.join("Tom", {});
    board.tell("Tom", "Dirk", cardOf("Tom", { warehouse: toldOf("Tom", HERE) }));
    const memory = memoryOver(areas, row.noted ? { ...toldOf("Tom", HERE), ready: false, source: "told" } : null);
    await rowsOver(areas, runtime, board, memory).writeCards(DIM, () => ({ owners: ["Tom"], moveTo: null }));
    assert.equal(memory.villagePlaces?.ready, row.counts ? true : undefined);
    assert.equal(warehouseRows(areas).length, row.counts ? 1 : 0);
  });
}

test("an untold farm and pen of Ayla are released; her told farm, seen farm, home plot and non-village farm, Tom's farm and a farm of another dimension stay", async () => {
  const runtime = new FakeRuntime();
  const told = plotRow(1, "farm", { x: 20, y: 64, z: 0 }, "Ayla", { village: true });
  const untoldFarm = plotRow(2, "farm", { x: 40, y: 64, z: 0 }, "Ayla", { village: true });
  const untoldPen = plotRow(3, "pen", { x: 60, y: 64, z: 0 }, "Ayla", { village: true });
  const seen: ProtectedArea = { ...plotRow(4, "farm", { x: 80, y: 64, z: 0 }, "Ayla", { village: true }), seen: true };
  const home = plotRow(5, "home", { x: 100, y: 64, z: 0 }, "Ayla", { village: true });
  const toms = plotRow(6, "farm", { x: 120, y: 64, z: 0 }, "Tom", { village: true });
  const nether = { ...plotRow(7, "farm", { x: 140, y: 64, z: 0 }, "Ayla", { village: true }), dimension: "nether" };
  const notVillage = plotRow(8, "farm", { x: 160, y: 64, z: 0 }, "Ayla");
  const areas = [told, untoldFarm, untoldPen, seen, home, toms, nether, notVillage];
  runtime.areas.push(...areas);
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  board.tell("Ayla", "Dirk", { owner: "Ayla", dimension: DIM, door: null, temporary: false, houses: [], plots: [{ kind: "farm", centre: told.plot!.centre, owner: "Ayla" }] });
  const rows = rowsOver(areas, runtime, board);
  await rows.writeCards(DIM, () => ({ owners: ["Ayla"], moveTo: null }));
  assert.deepEqual(areas.map((area) => area.regionId), [1, 4, 5, 6, 7, 8], "the untold farm (2) and pen (3) are released, the rest stay");
});

test("a village warehouse of Ayla stays when a card that lists no plot is told: a card carries farms and pens only", async () => {
  const runtime = new FakeRuntime();
  const warehouse = plotRow(1, "warehouse", { x: 20, y: 64, z: 0 }, "Ayla", { village: true });
  const areas = [warehouse];
  runtime.areas.push(...areas);
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  board.tell("Ayla", "Dirk", { owner: "Ayla", dimension: DIM, door: null, temporary: false, houses: [], plots: [] });
  const rows = rowsOver(areas, runtime, board);
  await rows.writeCards(DIM, () => ({ owners: ["Ayla"], moveTo: null }));
  assert.deepEqual(areas.map((area) => area.regionId), [1], "the warehouse (1) is not a farm or pen the card left out, so it stays");
});

/** A free house of `builder` at `door`, as a card tells it. */
function freeOf(builder: string, door: { x: number; y: number; z: number }) {
  return { builder, door, facing: "south" as const, ...plotBox("home", door), materials: {} };
}

test("a relayed end does not drop a free house its builder told, and ends one only a member told", async () => {
  const runtime = new FakeRuntime();
  const rebuilt = { x: 20, y: 64, z: 0 };
  const passedOn = { x: 41, y: 64, z: 0 };
  const areas = [plotRow(101, "home", rebuilt, "Tom", { village: true }), plotRow(102, "home", passedOn, "Tom", { village: true })];
  runtime.areas.push(...areas);
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const memory = memoryOver(areas);
  const rows = rowsOver(areas, runtime, board, memory);
  board.tell("Tom", "Dirk", cardOf("Tom", { free: [freeOf("Tom", rebuilt)] }));
  board.tell("Bo", "Dirk", cardOf("Bo", { free: [freeOf("Tom", passedOn)] }));
  await rows.writeCards(DIM, () => ({ owners: ["Tom", "Bo"], moveTo: null }));
  assert.equal(memory.villageFree.houses.length, 2, "the scene: one told by its builder, one passed on");
  // Bo passes on the ends of the houses that stood at those doors before.
  board.tell("Bo", "Dirk", cardOf("Bo", { freeEnded: [{ ended: rebuilt, builder: "Tom" }, { ended: passedOn, builder: "Tom" }] }));
  await rows.writeCards(DIM, () => ({ owners: ["Bo"], moveTo: null }));
  assert.deepEqual(memory.villageFree.houses.map((house) => house.door), [rebuilt]);
  assert.deepEqual(areas.map((area) => area.regionId), [101], "the rebuilt house keeps its row");
  // The builder's own end still ends it.
  board.tell("Tom", "Dirk", cardOf("Tom", { freeEnded: [{ ended: rebuilt, builder: "Tom" }] }));
  await rows.writeCards(DIM, () => ({ owners: ["Tom"], moveTo: null }));
  assert.deepEqual(memory.villageFree.houses, []);
  assert.deepEqual(areas, []);
});

test("an end of an earlier warehouse releases nothing of the one noted at that door", async () => {
  const runtime = new FakeRuntime();
  const door = { x: 20, y: 64, z: 0 };
  const areas = [plotRow(101, "warehouse", door, "Tom", { village: true })];
  runtime.areas.push(...areas);
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const memory = memoryOver(areas, { ...toldOf("Tom", door), begun: 2, source: "told" });
  board.tell("Bo", "Dirk", cardOf("Bo", { warehouseEnded: [{ ended: door, builder: "Tom", begun: 1 }] }));
  await rowsOver(areas, runtime, board, memory).writeCards(DIM, () => ({ owners: ["Bo"], moveTo: null }));
  assert.deepEqual(areas.map((area) => area.regionId), [101]);
  assert.deepEqual(memory.villagePlaces?.door, door);
  assert.deepEqual(memory.villageWarehouseEnded, []);
});

test("a drop asked of a warehouse no longer noted releases nothing and keeps the note", async () => {
  const runtime = new FakeRuntime();
  const door = { x: 60, y: 64, z: 0 };
  const areas = [plotRow(1, "warehouse", door, "Theo", { village: true })];
  runtime.areas.push(...areas);
  const other: WarehouseNote = { ...toldOf("Mo", { x: 90, y: 64, z: 0 }), source: "told", dimension: DIM };
  const memory = memoryOver(areas, other);
  const rows = rowsOver(areas, runtime, undefined, memory);
  rows.dropWarehouse({ ended: door, builder: "Theo" });
  await rows.writeCards(DIM, () => ({ owners: [], moveTo: null }));
  assert.deepEqual(areas.map((area) => area.regionId), [1]);
  assert.equal(memory.villagePlaces, other);
});

test("three bots: a warehouse that ends is passed on to the member that knew it only by relay, which then takes the next one", async () => {
  const doors = { Ayla: AYLA_DOOR, Theo: THEO_DOOR, Mo: { x: 42, y: 64, z: 0 } };
  const { bots } = village(["Ayla", "Theo", "Mo"], doors);
  const { Ayla: ayla, Theo: theo, Mo: mo } = bots as Record<string, Villager>;
  holdsHome(ayla!, 50, "Theo", THEO_DOOR);
  holdsHome(theo!, 50, "Ayla", AYLA_DOOR);
  holdsHome(theo!, 51, "Mo", doors.Mo);
  holdsHome(mo!, 50, "Theo", THEO_DOOR);
  // Beside Theo's home, which Mo's land holds: a warehouse row must touch the land of the bot that writes it.
  const door = { x: 21, y: 64, z: -17 };
  const told = { builder: "Ayla", door, facing: "south" as const, ...plotBox("warehouse", door), ready: true, stock: [] };
  const warehouseRows =() => mo!.memory.areas.filter((area) => area.plot?.kind === "warehouse").map((area) => area.owner);
  const passOn = async () => {
    await theo!.controller.atStatus(theo!.snapshot());
    await mo!.controller.atStatus(mo!.snapshot());
  };
  ayla!.controller.warehouse.reserved(told);
  await passOn();
  assert.deepEqual(warehouseRows(), ["Ayla"], "Mo knows it only from Theo");
  assert.equal(mo!.memory.villagePlaces?.source, "relayed");
  ayla!.controller.warehouse.released(door);
  await passOn();
  assert.deepEqual(warehouseRows(), [], "Theo passed the end on");
  assert.equal(mo!.memory.villagePlaces, null);
  // Theo's card still carries the end; the new builder's word is not held back by the old row.
  const next = { x: 21, y: 64, z: 17 };
  theo!.controller.warehouse.reserved({ ...told, builder: "Theo", door: next, ...plotBox("warehouse", next) });
  await mo!.controller.atStatus(mo!.snapshot());
  assert.deepEqual(warehouseRows(), ["Theo"]);
  assert.equal(noted(mo!)?.builder, "Theo");
});

test("a relayed word of a warehouse that ended is not written again; the builder's own, built at the same door, is", async () => {
  const doors = { Ayla: AYLA_DOOR, Theo: THEO_DOOR, Mo: { x: 42, y: 64, z: 0 } };
  const { world, bots } = village(["Ayla", "Theo", "Mo"], doors);
  const mo = bots.Mo!;
  holdsHome(mo, 50, "Theo", THEO_DOOR);
  holdsHome(mo, 51, "Ayla", AYLA_DOOR);
  assert.equal(mo.memory.villagePlaces, null);
  const door = { x: 0, y: 64, z: -17 };
  const told = { builder: "Ayla", door, facing: "south" as const, ...plotBox("warehouse", door), ready: true, stock: [] };
  mo.memory.villageWarehouseEnded = [{ ended: door, builder: "Ayla" }];
  const stale = { owner: "Theo", dimension: "minecraft:overworld", door: null, temporary: false, houses: [], plots: [], warehouse: told };
  world.board.tell("Theo", "Mo", stale);
  await mo.controller.atStatus(mo.snapshot());
  assert.equal(mo.memory.villagePlaces, null, "stale relay");
  assert.equal(mo.memory.areas.some((area) => area.plot?.kind === "warehouse"), false);
  world.board.tell("Ayla", "Mo", { ...stale, owner: "Ayla" });
  await mo.controller.atStatus(mo.snapshot());
  assert.equal(noted(mo)?.source, "told");
  assert.deepEqual(mo.memory.villageWarehouseEnded, []);
});

test("a warehouse row still held after its end was told is not noted again", async () => {
  const { ayla } = pair();
  const door = { x: 0, y: 64, z: -17 };
  ayla.memory.areas.push(plotRow(70, "warehouse", door, "Theo", { village: true }));
  ayla.memory.villageWarehouseEnded = [{ ended: door, builder: "Theo" }];
  await ayla.controller.atStatus(ayla.snapshot());
  assert.equal(ayla.memory.villagePlaces, null);
});

test("the builder never drops its own warehouse on another's word that it ended", async () => {
  const { world, ayla } = pair();
  const door = { x: 0, y: 64, z: -17 };
  const own = { builder: "Ayla", door, ...plotBox("warehouse", door), facing: "south" as const, ready: true, source: "built" as const };
  ayla.memory.villagePlaces = own;
  const row = plotRow(70, "warehouse", door, "Ayla");
  ayla.memory.areas.push(row);
  ayla.runtime.areas.push(row);
  world.board.tell("Theo", "Ayla", { owner: "Theo", dimension: "minecraft:overworld", door: null, temporary: false, houses: [], plots: [], warehouseEnded: [{ ended: door, builder: "Ayla" }] });
  await ayla.controller.atStatus(ayla.snapshot());
  assert.ok(ayla.memory.areas.some((area) => area.regionId === row.regionId), "nor releases its plot");
  assert.deepEqual(ayla.memory.villagePlaces, own);
  assert.deepEqual(ayla.memory.villageWarehouseEnded, []);
});

/** The warehouse both members of {@link sameDoorRebuilt} build, one after the other, beside Theo's home. */
const REBUILT_DOOR: Position = { x: 21, y: 64, z: -17 };
const REBUILT = { builder: "Ayla", door: REBUILT_DOOR, facing: "south" as const, ...plotBox("warehouse", REBUILT_DOOR), ready: true, stock: [] };

/** Mo, a member of Ayla's and Theo's houses: the warehouse Ayla built has ended, and Theo's new one is on the same spot. */
async function sameDoorRebuilt() {
  const doors = { Ayla: AYLA_DOOR, Theo: THEO_DOOR, Mo: { x: 42, y: 64, z: 0 } };
  const { world, bots } = village(["Ayla", "Theo", "Mo"], doors);
  const { Ayla: ayla, Theo: theo, Mo: mo } = bots as Record<string, Villager>;
  holdsHome(ayla!, 50, "Theo", THEO_DOOR);
  holdsHome(ayla!, 51, "Mo", doors.Mo);
  holdsHome(theo!, 50, "Ayla", AYLA_DOOR);
  holdsHome(theo!, 51, "Mo", doors.Mo);
  holdsHome(mo!, 50, "Theo", THEO_DOOR);
  holdsHome(mo!, 51, "Ayla", AYLA_DOOR);
  ayla!.controller.warehouse.reserved(REBUILT);
  await mo!.controller.atStatus(mo!.snapshot());
  ayla!.controller.warehouse.released(REBUILT_DOOR);
  await mo!.controller.atStatus(mo!.snapshot());
  theo!.controller.warehouse.reserved({ ...REBUILT, builder: "Theo" });
  await mo!.controller.atStatus(mo!.snapshot());
  const warehouseRows = () => mo!.memory.areas.filter((area) => area.plot?.kind === "warehouse").map((area) => area.owner);
  return { world, mo: mo!, warehouseRows };
}

test("a stale end of a warehouse releases nothing of the one another member built at the same door", async () => {
  const { world, mo, warehouseRows } = await sameDoorRebuilt();
  assert.deepEqual(warehouseRows(), ["Theo"]);
  // Ayla has not heard of Theo's yet and tells her card again with the end of her own.
  world.board.tell("Ayla", "Mo", { ...world.board.cardOf("Mo", "Ayla")!, temporary: true });
  await mo.controller.atStatus(mo.snapshot());
  assert.deepEqual(warehouseRows(), ["Theo"]);
  assert.equal(noted(mo)?.builder, "Theo");
});

test("a member that heard a warehouse ended takes another builder's at the same door from a relay", async () => {
  const doors = { Ayla: AYLA_DOOR, Theo: THEO_DOOR, Mo: { x: 42, y: 64, z: 0 } };
  const { world, bots } = village(["Ayla", "Theo", "Mo"], doors);
  const { Ayla: ayla, Mo: mo } = bots as Record<string, Villager>;
  holdsHome(ayla!, 50, "Theo", THEO_DOOR);
  holdsHome(ayla!, 51, "Mo", doors.Mo);
  holdsHome(mo!, 50, "Theo", THEO_DOOR);
  holdsHome(mo!, 51, "Ayla", AYLA_DOOR);
  ayla!.controller.warehouse.reserved(REBUILT);
  await mo!.controller.atStatus(mo!.snapshot());
  ayla!.controller.warehouse.released(REBUILT_DOOR);
  await mo!.controller.atStatus(mo!.snapshot());
  // Theo's new one, told by Ayla only: a relayed word.
  world.board.tell("Ayla", "Mo", { ...world.board.cardOf("Mo", "Ayla")!, warehouse: { ...REBUILT, builder: "Theo" } });
  await mo!.controller.atStatus(mo!.snapshot());
  assert.equal(noted(mo!)?.builder, "Theo");
  assert.equal(noted(mo!)?.source, "relayed");
});

test("a warehouse row of another owner at the door of an ended one is noted from the land", async () => {
  const { ayla } = pair();
  const door = { x: 0, y: 64, z: -17 };
  ayla.controller.warehouse.released(door); // its own ends: the door is kept to be passed on
  ayla.memory.areas.push(plotRow(70, "warehouse", door, "Theo", { village: true }));
  await ayla.controller.atStatus(ayla.snapshot());
  assert.equal(noted(ayla)?.builder, "Theo");
});
