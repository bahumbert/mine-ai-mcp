import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { isSecondWarehouse, writeCard, type HouseTold, type WarehouseTold } from "./card.ts";
import { writeMemberHouses, type LandWriter } from "./land.ts";
import { cardOf, homeAt, plotRow } from "./village-fixtures.test.ts";
import { ClaimVoting } from "./claim-vote.ts";
import { VillageBoard } from "./board.ts";
import type { VillageDeps } from "./controller.ts";
import { VillageKnowledge } from "./knowledge.ts";

const DIM = "minecraft:overworld";
const DOOR: Position = { x: 21, y: 64, z: 0 };

/** The knowledge of a bot named Bo over `areas`: its card's plots are the farms and pens its members hold in them. */
function knowsOver(areas: ProtectedArea[], claims: SignClaimFact[] = [], board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => 0, log: () => {} })): VillageKnowledge {
  const memory = {
    areas, claims, home: null, places: [], villagePlaces: null, villageWarehouseEnded: [],
    villageFree: { houses: [], ended: [] }, villageClaim: null, memorize: async () => true, rememberOwnOutcome: () => {},
  };
  const deps: VillageDeps = {
    self: "Bo", settings: testPersona().settings.relations, board,
    runtime: new FakeRuntime(), memory, rating: () => 0, otherAgents: () => ["Ayla"], journal: () => {}, log: () => {},
  };
  const claimVotes = new ClaimVoting(deps);
  return new VillageKnowledge(deps, () => ({ online: new Set(), listed: [], dimension: DIM, note: { pending: null, refusedBy: null }, needs: [], claimVotes }));
}

test("a member's card tells its told farm and omits its seen farm, which another bot's sight is not to relay", () => {
  const home = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ayla", { village: true });
  const told = plotRow(2, "farm", { x: 60, y: 64, z: 0 }, "Ayla", { village: true });
  const seen: ProtectedArea = { ...plotRow(3, "farm", { x: 40, y: 64, z: 0 }, "Ayla", { village: true }), seen: true };
  assert.deepEqual(knowsOver([home, told, seen]).card().plots, [{ kind: "farm", centre: { x: 60, y: 64, z: 0 }, owner: "Ayla" }]);
});

// A member that moved has two signed houses: the old one stands, and claims come nearest to the reader first.
const OLD_DOOR: Position = { x: -60, y: 64, z: 0 };
const bothSigns = [claimAt("Ayla", OLD_DOOR), claimAt("Ayla", DOOR)];
/** A plain village row of Ayla's (no plot), far from both doors. */
const AWAY_BOX: ProtectedArea = { regionId: 9, label: "house of Ayla", owner: "Ayla", min: { x: 200, y: 64, z: 200 }, max: { x: 205, y: 68, z: 205 }, landId: null, dimension: "overworld", village: true };
for (const [order, claims] of [["the old door's sign first", bothSigns], ["the new door's sign first", [...bothSigns].reverse()]] as const) {
  test(`a member that moved is listed and told at the door its village row holds, ${order}`, () => {
    const knows = knowsOver([plotRow(1, "home", DOOR, "Ayla", { village: true })], [...claims]);
    assert.deepEqual(knows.card().houses, [{ owner: "Ayla", door: DOOR }]);
    assert.deepEqual(knows.homeOf("Ayla"), DOOR);
  });

  test(`with no row on either house, the door the member's own card tells is taken, ${order}`, () => {
    // Ayla is a member by a plain village box that holds neither door: no home row says which house is on the land.
    const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => 0, log: () => {} });
    board.tell("Ayla", "Bo", cardOf("Ayla", { door: DOOR }));
    assert.deepEqual(knowsOver([AWAY_BOX], [...claims], board).card().houses, [{ owner: "Ayla", door: DOOR }]);
  });

  test(`a plain village box around the new door names that house too, ${order}`, () => {
    const box = { ...AWAY_BOX, min: { x: DOOR.x - 2, y: 64, z: -1 }, max: { x: DOOR.x + 2, y: 67, z: 3 } };
    assert.deepEqual(knowsOver([box], [...claims]).card().houses, [{ owner: "Ayla", door: DOOR }]);
  });
}

test("a held row's door wins over an older card, and a temporary home a card tells is not listed", () => {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => 0, log: () => {} });
  board.tell("Ayla", "Bo", cardOf("Ayla", { door: OLD_DOOR }));
  assert.deepEqual(knowsOver([plotRow(1, "home", DOOR, "Ayla", { village: true })], [], board).card().houses, [{ owner: "Ayla", door: DOOR }]);
  board.tell("Ayla", "Bo", cardOf("Ayla", { door: OLD_DOOR, temporary: true }));
  assert.deepEqual(knowsOver([AWAY_BOX], [], board).card().houses, []);
});

/** A warehouse of `builder` at `door`, as its card tells it (ready, nothing stored yet). */
function warehouseOf(builder: string, door: Position = DOOR): WarehouseTold {
  const box = plotBox("warehouse", door);
  return { builder, door, facing: "south", min: box.min, max: box.max, ready: true, stock: [] };
}

/** A claim of `owner` whose house has `door`, as the sign of the house gives it. */
function claimAt(owner: string, door: Position): SignClaimFact {
  return { owner, kind: "structure", pending: false, dimension: DIM, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 }, sign: { x: 20, y: 65, z: 0 }, lines: [], door };
}

/** A writer over `runtime` with its rows as they stand, the bot named `self`, and the claims it reads. */
function writerOver(runtime: FakeRuntime, areas: ProtectedArea[], claims: SignClaimFact[] = [], notes: string[] = []): LandWriter {
  return { runtime, areas, self: "self", dimension: DIM, log: (line) => notes.push(line), claims };
}

/** The region ids of the village rows of `owner`, warehouses and homes alike. */
function villageRows(areas: readonly ProtectedArea[], owner: string): number[] {
  return areas.filter((area) => area.village === true && area.owner === owner).map((area) => area.regionId);
}

/** A village home of `owner` 17 blocks north of `door`: its plot touches a warehouse at `door` by PLOT_CONTACT blocks of side. Both in the store and the bot's rows. */
function touchingHome(runtime: FakeRuntime, areas: ProtectedArea[], owner: string): void {
  const home = plotRow(50, "home", { x: DOOR.x, y: DOOR.y, z: DOOR.z - 17 }, owner, { village: true });
  runtime.areas.push(home);
  areas.push(home);
}

/** The number of requests the store got to protect or unprotect a region. */
function plotRequests(runtime: FakeRuntime): number {
  return runtime.submitted.filter((entry) => entry.tool === "protect_region" || entry.tool === "unprotect_region").length;
}

// With no row on the land, a told warehouse is held back only by the one noted, when that one is in the card's dimension
// or in none; the builder's word told by another is a relayed one.
for (const { when, noted, teller, told, second } of [
  { when: "another's unfinished one while the noted one is ready", noted: {}, teller: "Ayla", told: { ...warehouseOf("Ayla", { x: 60, y: 64, z: 0 }), ready: false }, second: true },
  { when: "a relayed word of the noted builder's other door over its own", noted: {}, teller: "Ayla", told: warehouseOf("Tom", { x: 60, y: 64, z: 0 }), second: true },
  { when: "a relayed word with the noted one in the nether", noted: { dimension: "the_nether" }, teller: "Ayla", told: warehouseOf("Tom", { x: 60, y: 64, z: 0 }), second: false },
]) {
  test(`isSecondWarehouse: ${when}: ${second ? "held back" : "not held back"}`, () => {
    const note = { ...warehouseOf("Tom"), source: "told" as const, ...noted };
    assert.equal(isSecondWarehouse({ areas: [], dimension: DIM, noted: note }, teller, told), second);
  });
}

test("writeCard: a told warehouse writes a village warehouse row of its builder, centred on the door", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  touchingHome(runtime, areas, "Dirk");
  const writer = writerOver(runtime, areas);
  assert.equal(await writeCard(writer, cardOf("Dirk", { warehouse: warehouseOf("Dirk") })), "written");
  const rows = areas.filter((area) => area.plot?.kind === "warehouse");
  assert.equal(rows.length, 1, "one warehouse row is written");
  assert.equal(rows[0]?.owner, "Dirk");
  assert.equal(rows[0]?.village, true, "the row is a village row");
  assert.deepEqual(rows[0]?.plot?.centre, DOOR);
});

test("writeCard: a village home row at the warehouse's door is released before the warehouse is written", async () => {
  const runtime = new FakeRuntime();
  const home = plotRow(2, "home", DOOR, "Dirk", { village: true });
  runtime.areas.push(home);
  const areas: ProtectedArea[] = [home];
  touchingHome(runtime, areas, "Dirk");
  await writeCard(writerOver(runtime, areas), cardOf("Dirk", { warehouse: warehouseOf("Dirk") }));
  assert.equal(areas.some((area) => area.plot?.kind === "home" && area.regionId === 2), false, "the home row at the door is gone");
  assert.equal(areas.filter((area) => area.plot?.kind === "warehouse").length, 1, "the warehouse row is written");
});

test("writeCard: a plain village row (a claim box) holding the door is released before the warehouse is written", async () => {
  const runtime = new FakeRuntime();
  const box = plotBox("home", DOOR);
  const plain: ProtectedArea = { regionId: 3, label: "house", owner: "Dirk", min: box.min, max: box.max, village: true, dimension: "overworld" };
  runtime.areas.push(plain);
  const areas: ProtectedArea[] = [plain];
  touchingHome(runtime, areas, "Dirk");
  assert.equal(await writeCard(writerOver(runtime, areas), cardOf("Dirk", { warehouse: warehouseOf("Dirk") })), "written");
  assert.equal(areas.some((area) => area.regionId === 3), false, "the plain row holding the door is gone");
  assert.equal(areas.filter((area) => area.plot?.kind === "warehouse").length, 1, "the warehouse row is written");
});

test("writeCard: a card that says nothing of a warehouse removes none; {ended} releases the one at its door and the farm stays", async () => {
  const runtime = new FakeRuntime();
  const warehouse = plotRow(1, "warehouse", DOOR, "Dirk", { village: true });
  const farm = plotRow(2, "farm", { x: 0, y: 64, z: 40 }, "Dirk", { village: true });
  runtime.areas.push(warehouse, farm);
  const areas: ProtectedArea[] = [warehouse, farm];
  const writer = writerOver(runtime, areas);
  await writeCard(writer, cardOf("Dirk"));
  assert.deepEqual(areas.map((area) => area.regionId), [1, 2], "no field, no release");
  assert.equal(runtime.submitted.some((entry) => entry.tool === "unprotect_region"), false);
  await writeCard(writer, cardOf("Dirk", { warehouseEnded: [{ ended: DOOR, builder: "Dirk" }] }));
  assert.deepEqual(areas.map((area) => area.regionId), [2], "the warehouse (1) is released, the farm (2) stays");
});

test("writeCard: {ended} at another door keeps the warehouse at this one", async () => {
  const runtime = new FakeRuntime();
  const warehouse = plotRow(1, "warehouse", DOOR, "Dirk", { village: true });
  runtime.areas.push(warehouse);
  const areas: ProtectedArea[] = [warehouse];
  await writeCard(writerOver(runtime, areas), cardOf("Dirk", { warehouseEnded: [{ ended: { x: 60, y: 64, z: 0 }, builder: "Dirk" }] }));
  assert.deepEqual(areas.map((area) => area.regionId), [1], "the warehouse at the door stays");
});

test("writeCard: the same warehouse told again makes no store request", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  touchingHome(runtime, areas, "Dirk");
  const writer = writerOver(runtime, areas);
  await writeCard(writer, cardOf("Dirk", { warehouse: warehouseOf("Dirk") }));
  const before = plotRequests(runtime);
  assert.equal(await writeCard(writer, cardOf("Dirk", { warehouse: warehouseOf("Dirk") })), "written");
  assert.equal(plotRequests(runtime), before, "nothing is released or written again");
  assert.equal(areas.filter((area) => area.plot?.kind === "warehouse").length, 1);
});

test("writeCard: a warehouse that touches only a farm of its own card is written, the farm first", async () => {
  // A chain of touching sides (PLOT_SIDE: home 21, farm 13, warehouse 13): the home (z -17, box -27..-7), the farm beside it
  // (z -34, box -40..-28), the warehouse beyond the farm (z -47, box -53..-41). The warehouse touches no home.
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  touchingHome(runtime, areas, "Dirk");
  const card = cardOf("Dirk", { plots: [{ kind: "farm", centre: { x: 21, y: 64, z: -34 }, owner: "Dirk" }], warehouse: warehouseOf("Dirk", { x: 21, y: 64, z: -47 }) });
  const notes: string[] = [];
  assert.equal(await writeCard(writerOver(runtime, areas, [], notes), card), "written", notes.join("\n"));
  assert.equal(areas.filter((area) => area.plot?.kind === "farm").length, 1, "the farm is written");
  assert.equal(areas.filter((area) => area.plot?.kind === "warehouse").length, 1, "the warehouse touching the farm is written");
});

test("writeCard: a row written from a claim at the door is never replaced by a told warehouse (claim row first)", async () => {
  const runtime = new FakeRuntime();
  const claimRow = plotRow(1, "home", DOOR, "Dirk", { village: true });
  runtime.areas.push(claimRow);
  const areas: ProtectedArea[] = [claimRow];
  const notes: string[] = [];
  await writeCard(writerOver(runtime, areas, [claimAt("Dirk", DOOR)], notes), cardOf("Ayla", { warehouse: warehouseOf("Ayla") }));
  assert.deepEqual(areas.map((area) => area.regionId), [1], "the claim row stays and no warehouse row is written");
  assert.equal(areas.some((area) => area.plot?.kind === "warehouse"), false);
  assert.ok(notes.some((line) => line.includes("Dirk") && line.includes("claim")), notes.join("\n"));
});

test("warehouse first: the warehouse is written, then the member houses of the land write no row at its door", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  touchingHome(runtime, areas, "Ayla");
  const self = plotRow(9, "home", { x: 38, y: 64, z: 0 }, "self");
  runtime.areas.push(self);
  areas.push(self);
  const writer = writerOver(runtime, areas, [claimAt("Dirk", DOOR)]);
  await writeCard(writer, cardOf("Ayla", { warehouse: warehouseOf("Ayla") }));
  assert.equal(areas.filter((area) => area.plot?.kind === "warehouse").length, 1, "the warehouse row is written first");
  await writeMemberHouses(writer, writer.claims ?? [], homeAt({ x: 38, y: 64, z: 0 }), []);
  assert.deepEqual(villageRows(areas, "Dirk"), [], "the claim's door is in the warehouse: no house of Dirk is written there");
});

test("writeCard: the bot's own warehouse is not written from a card, another builder's is", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  touchingHome(runtime, areas, "Dirk");
  const writer = writerOver(runtime, areas);
  await writeCard(writer, cardOf("Dirk", { warehouse: warehouseOf("self") }));
  assert.equal(plotRequests(runtime), 0, "no request for the bot's own warehouse");
  assert.deepEqual(areas.map((area) => area.regionId), [50]);
  await writeCard(writer, cardOf("Dirk", { warehouse: warehouseOf("Dirk") }));
  assert.equal(areas.filter((area) => area.plot?.kind === "warehouse" && area.owner === "Dirk").length, 1, "Dirk's warehouse is written");
});

/** A free house of `builder` at `door`, as a card tells it. */
function freeOf(builder: string, door: Position = DOOR): HouseTold {
  return { builder, door, facing: "south", ...plotBox("home", door), template: "medieval-small", materials: {} };
}

test("writeCard: each free house is its builder's village home plot (no sign claims it), the bot's own not", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  const writer = writerOver(runtime, areas);
  assert.equal(await writeCard(writer, cardOf("Ayla", { houses: [{ owner: "Dirk", door: DOOR }], free: [freeOf("Dirk"), freeOf("self", { x: 60, y: 64, z: 0 })] })), "written");
  assert.deepEqual(areas.map((area) => [area.owner, area.plot?.kind, area.plot?.centre, area.village]), [["Dirk", "home", DOOR, true]]);
  assert.equal(areas[0]?.label, "free house", "named a free house, never Dirk's home, also when the card lists it in houses too");
});

test("writeCard: freeEnded releases that builder's village row at that door only", async () => {
  const runtime = new FakeRuntime();
  const theirs = plotRow(1, "home", DOOR, "Dirk", { village: true });
  const other = plotRow(2, "home", { x: 60, y: 64, z: 0 }, "Theo", { village: true });
  runtime.areas.push(theirs, other);
  const areas: ProtectedArea[] = [theirs, other];
  const writer = writerOver(runtime, areas);
  const claimed = { ...writer, claims: [{ owner: "Dirk", door: DOOR, dimension: "overworld", min: DOOR, max: DOOR, kind: "structure" as const, pending: false, sign: DOOR, lines: ["Dirk"] }] };
  await writeCard(claimed, cardOf("Ayla", { freeEnded: [{ ended: DOOR, builder: "Dirk" }] }));
  assert.deepEqual(areas.map((area) => area.regionId), [1, 2], "a row Dirk's own sign claims is not released by a told end");
  await writeCard(writer, cardOf("Dirk", { freeEnded: [{ ended: DOOR, builder: "Ayla" }, { ended: { x: 60, y: 64, z: 0 }, builder: "Dirk" }] }));
  assert.deepEqual(areas.map((area) => area.regionId), [1, 2], "another builder's end at those doors releases nothing");
  assert.equal(await writeCard(writer, cardOf("Ayla", { freeEnded: [{ ended: DOOR, builder: "Dirk" }] })), "written");
  assert.deepEqual(areas.map((area) => area.regionId), [2]);
});
