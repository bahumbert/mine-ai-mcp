// Tests of an agreed village move (collaboration S1, spec D3-D4): the cancel, the notes, and the cards one bot tells and
// another writes.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { memoryNote, recall } from "../memory.ts";
import type { KnownPlace } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import { agreed, AYLA_DOOR, DIM, DIRK_DOOR, friends, homeAt, journaled, plotRow, talk, villager, World, type Villager } from "./village-fixtures.test.ts";

const BESIDE_AYLA: Position = { x: 0, y: 64, z: 21 };
const BESIDE_DIRK: Position = { x: 121, y: 64, z: 0 };

for (const who of ["mover", "host"] as const) {
  test(`a cancel by the ${who} before the home plot clears both notes and the mover's rows`, async () => {
    const { world, ayla, dirk } = friends();
    await agreed(world, ayla, dirk);
    assert.equal(dirk.villageRows().length, 1);
    const [from, to] = who === "mover" ? [dirk, ayla] : [ayla, dirk];
    from.controller.speaking(talk({ action: "cancel" }), to.name, undefined, from.snapshot());
    await dirk.controller.atStatus(dirk.snapshot());
    assert.equal(ayla.note().pending, null);
    assert.equal(dirk.note().pending, null);
    assert.deepEqual(dirk.villageRows(), []);
    assert.deepEqual(dirk.runtime.areas.filter((area) => area.village === true), [], "released in the store too");
    assert.equal(dirk.controller.pendingMove(), null);
    assert.equal(journaled(from).at(-1), "cancelled");
    assert.equal(journaled(to).at(-1), "cancelled");
  });
}

test("a dropped mover keeps no word of the host's warehouse: after a recall and a new start nothing is passed on, no warehouse row is written, and its own warehouse stays", async () => {
  const { world, ayla, dirk } = friends();
  const door = { x: 0, y: 64, z: -17 };
  ayla.memory.villagePlaces = { builder: "Ayla", door, ...plotBox("warehouse", door), facing: "south", ready: true, source: "built" };
  const own = plotRow(200, "warehouse", { x: 100, y: 64, z: 17 }, "Dirk");
  dirk.memory.areas.push(own);
  dirk.runtime.areas.push(own);
  await agreed(world, ayla, dirk);
  await dirk.controller.atStatus(dirk.snapshot());
  assert.equal(dirk.memory.villagePlaces?.builder, "Ayla", "the mover was told the host's warehouse");
  assert.ok(dirk.villageRows().some((area) => area.plot?.kind === "warehouse"), "and wrote its row");
  dirk.controller.speaking(talk({ action: "cancel" }), "Ayla", undefined, dirk.snapshot());
  dirk.controller.told(["Ayla"]); // the cancel line is said at once, with the card
  assert.equal(world.board.cardOf("Ayla", "Dirk")?.warehouse, undefined, "the card of the cancel line passes no warehouse on");
  await dirk.controller.atStatus(dirk.snapshot());
  const saved = dirk.notes.map((memory) => memoryNote(memory).context).reverse(); // newest first, as the query reads them
  const recalled = recall(saved, { places: 8, lately: 5, farms: 4, times: 3 });
  const after = new World(["Ayla", "Dirk"]);
  const restarted = villager(after, "Dirk", { door: DIRK_DOOR, rates: { Ayla: 70 } });
  restarted.memory.areas.splice(0, restarted.memory.areas.length, ...dirk.memory.areas);
  restarted.memory.villagePlaces = recalled.villagePlaces;
  restarted.controller.load(recalled.village);
  villager(after, "Ayla", { door: AYLA_DOOR });
  await restarted.controller.startRun(restarted.snapshot());
  assert.equal(after.board.cardOf("Ayla", "Dirk")?.warehouse, undefined, "nothing of the host's warehouse is passed on");
  assert.equal(restarted.memory.villagePlaces, null, "the note is cleared");
  assert.deepEqual(restarted.memory.areas.filter((area) => area.plot?.kind === "warehouse").map((area) => area.regionId), [200], "no warehouse row is written again, and its own stays");
});

test("a cancel keeps a row a claim keeps: a house touching the mover's own land", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  const row = plotRow(901, "home", BESIDE_DIRK, "Tom", { village: true });
  dirk.memory.areas.push(row);
  dirk.memory.claims.push({ owner: "Tom", kind: "structure", pending: false, dimension: DIM, min: row.min, max: row.max, sign: BESIDE_DIRK, lines: [], door: BESIDE_DIRK });
  dirk.controller.speaking(talk({ action: "cancel" }), "Ayla", undefined, dirk.snapshot());
  await dirk.controller.atStatus(dirk.snapshot());
  assert.deepEqual(dirk.villageRows().map((area) => area.owner), ["Tom"]);
});

test("a cancel after the home plot is reserved clears the note and keeps the rows: the house is finished as an ordinary one", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  dirk.memory.areas.push(plotRow(902, "home", BESIDE_AYLA, "Dirk"));
  dirk.controller.speaking(talk({ action: "cancel" }), "Ayla", undefined, dirk.snapshot());
  await dirk.controller.atStatus(dirk.snapshot());
  assert.equal(dirk.note().pending, null);
  assert.deepEqual(dirk.villageRows().map((area) => area.owner), ["Ayla"]);
  assert.match(dirk.events.at(-1)!.detail!, /finished as an ordinary house/u);
});

for (const [rating, stays] of [[59.6, true], [59.4, false]] as const) {
  test(`the mover's feeling for the host at ${rating} before the home plot ${stays ? "keeps" : "ends"} the move`, async () => {
    const rates: Record<string, number> = { Ayla: 70 };
    const { world, ayla, dirk } = friends({ dirk: { door: DIRK_DOOR, rates } });
    await agreed(world, ayla, dirk);
    rates.Ayla = rating;
    await dirk.controller.atStatus(dirk.snapshot());
    assert.equal(dirk.note().pending !== null, stays);
    assert.equal(ayla.note().pending !== null, stays, "the host is told");
    assert.equal(dirk.villageRows().length, stays ? 1 : 0);
  });
}

test("the mover's feeling ends nothing once its home plot is reserved", async () => {
  const rates: Record<string, number> = { Ayla: 70 };
  const { world, ayla, dirk } = friends({ dirk: { door: DIRK_DOOR, rates } });
  await agreed(world, ayla, dirk);
  dirk.memory.areas.push(plotRow(902, "home", BESIDE_AYLA, "Dirk"));
  rates.Ayla = 0;
  await dirk.controller.atStatus(dirk.snapshot());
  assert.notEqual(dirk.note().pending, null);
});

test("the host's note ends once the mover's home row is there, from the sign", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  ayla.memory.areas.push(plotRow(903, "home", { x: 21, y: 64, z: 0 }, "dirk", { village: true }));
  await ayla.controller.atStatus(ayla.snapshot());
  assert.equal(ayla.note().pending, null);
});

test("a new board keeps the note a restarted brain recalls", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  const restarted = villager(new World(["Ayla", "Dirk"]), "Dirk", { door: DIRK_DOOR, rates: { Ayla: 70 } });
  restarted.controller.load(dirk.note());
  assert.equal(restarted.note().pending?.partner, "Ayla");
  assert.equal(restarted.controller.pendingMove()?.door?.x, 0);
  restarted.controller.load(null);
  assert.equal(restarted.note().pending, null);
});

test("pendingMove answers for the mover's note only, the partner online or not", async () => {
  const { world, ayla, dirk } = friends();
  assert.equal(dirk.controller.pendingMove(), null, "no note");
  await agreed(world, ayla, dirk);
  await dirk.controller.atStatus(dirk.snapshot());
  assert.deepEqual(dirk.controller.pendingMove(), { partner: "Ayla", door: AYLA_DOOR, dimension: DIM, partnerOnline: true });
  dirk.runtime.snapshot = { ...dirk.runtime.snapshot, players: [] };
  await dirk.controller.atStatus(dirk.snapshot());
  assert.deepEqual(dirk.controller.pendingMove(), { partner: "Ayla", door: AYLA_DOOR, dimension: DIM, partnerOnline: false });
  assert.equal(ayla.controller.pendingMove(), null, "the host");
});

test("pendingMove gives the dimension of the host's door, not the mover's: from its card, after a restart from the held house row, else none", async () => {
  const nether = "minecraft:the_nether";
  const { world, ayla, dirk } = friends({ ayla: { home: { ...homeAt(AYLA_DOOR), dimension: nether } } });
  await agreed(world, ayla, dirk);
  assert.equal(dirk.controller.pendingMove()?.dimension, nether);
  const restarted = villager(new World(["Ayla", "Dirk"]), "Dirk", { door: DIRK_DOOR, rates: { Ayla: 70 } });
  restarted.controller.load(dirk.note());
  assert.deepEqual(restarted.controller.pendingMove(), { partner: "Ayla", door: AYLA_DOOR, partnerOnline: false }, "no card, claim or row: no dimension");
  restarted.memory.areas.push(plotRow(910, "home", AYLA_DOOR, "Ayla", { village: true }));
  assert.equal(restarted.controller.pendingMove()?.dimension, DIM);
});

test("moveDone ends the mover's note and journals the move once", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  dirk.controller.moveDone(BESIDE_AYLA);
  dirk.controller.moveDone(BESIDE_AYLA);
  assert.equal(dirk.note().pending, null);
  assert.equal(dirk.controller.pendingMove(), null);
  assert.deepEqual(journaled(dirk), ["accepted", "moved"]);
  ayla.controller.moveDone(BESIDE_AYLA);
  assert.equal(ayla.note().pending?.role, "host", "moveDone is the mover's alone");
});

/** An own house at `door`; `forMove` marks the one built for the move. */
function ownHouse(door: Position, mark: { readonly forMove?: true } = {}, dimension = DIM): KnownPlace {
  return { name: "house", detail: "built", own: true, house: { size: "small", style: "medieval", door, facing: "south", materials: {}, dimension, ...mark } };
}

const MARK = { forMove: true } as const;

/** Where Dirk's houses are after the agreement, and the dimension it stands in. */
const STANDING: readonly { readonly when: string; readonly arrange: (dirk: Villager) => void }[] = [
  { when: "the home", arrange: (dirk) => { dirk.memory.home = { ...homeAt(BESIDE_AYLA), house: ownHouse(BESIDE_AYLA, MARK).house! }; } },
  { when: "another place, the home kept elsewhere", arrange: (dirk) => { dirk.memory.places.push(ownHouse(BESIDE_AYLA, MARK)); } },
  {
    when: "a place, seen from the Nether",
    arrange: (dirk) => {
      dirk.memory.places.push(ownHouse(BESIDE_AYLA, MARK));
      dirk.runtime.snapshot = { ...dirk.runtime.snapshot, dimension: "minecraft:the_nether" };
    },
  },
];

for (const { when, arrange } of STANDING) {
  test(`the goal tier hears the move's house stands, as ${when}; once claimed it hears no move`, async () => {
    const { world, ayla, dirk } = friends();
    await agreed(world, ayla, dirk);
    assert.deepEqual(dirk.controller.opportunityFacts(dirk.snapshot()), { pending: { partner: "Ayla", role: "mover" } }, "no house yet");
    arrange(dirk);
    assert.deepEqual(dirk.controller.opportunityFacts(dirk.snapshot()), { pending: { partner: "Ayla", role: "mover", built: true } });
    dirk.controller.moveDone(BESIDE_AYLA);
    assert.equal(dirk.controller.opportunityFacts(dirk.snapshot()), undefined);
  });
}

test("a moved home whose house was not built for the move does not stand for it", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  dirk.memory.home = { ...homeAt(BESIDE_AYLA), moved: true };
  dirk.memory.places.push(ownHouse(BESIDE_AYLA));
  assert.deepEqual(dirk.controller.opportunityFacts(dirk.snapshot()), { pending: { partner: "Ayla", role: "mover" } });
});

for (const end of ["band drop", "cancel"] as const) {
  test(`a ${end} after the new house became home keeps the rows, the claim not yet written`, async () => {
    const rates: Record<string, number> = { Ayla: 70 };
    const { world, ayla, dirk } = friends({ dirk: { door: DIRK_DOOR, rates } });
    await agreed(world, ayla, dirk);
    dirk.memory.areas.push(plotRow(902, "home", BESIDE_AYLA, "Dirk"));
    dirk.memory.home = homeAt(BESIDE_AYLA);
    if (end === "cancel") dirk.controller.speaking(talk({ action: "cancel" }), "Ayla", undefined, dirk.snapshot());
    else rates.Ayla = 0;
    await dirk.controller.atStatus(dirk.snapshot());
    assert.deepEqual(dirk.villageRows().map((area) => area.owner), ["Ayla"]);
    if (end === "cancel") assert.match(dirk.events.at(-1)!.detail!, /finished as an ordinary house/u);
    else assert.notEqual(dirk.note().pending, null, "a reserved plot: the feeling ends nothing");
  });
}

test("a mover beside a village of two takes the member's house and both owners' farms from the host's card", async () => {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 }, plots: [{ kind: "farm", centre: { x: 0, y: 64, z: 17 } }] });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR, rates: { Ayla: 70 } });
  const tomFarm = { x: 21, y: 64, z: 17 };
  ayla.memory.areas.push(plotRow(911, "home", { x: 21, y: 64, z: 0 }, "Tom", { village: true }), plotRow(912, "farm", tomFarm, "Tom", { village: true }));
  // A host with a member offers nothing itself: the newcomer proposes, and the host accepts.
  dirk.controller.speaking(talk({ action: "propose", mover: "me" }), "Ayla", undefined, dirk.snapshot());
  dirk.controller.told(["Ayla"]);
  const seen = ayla.controller.chatInput("Dirk", ayla.snapshot());
  await ayla.controller.answer(talk({ action: "accept" }), "Dirk", seen?.seenOfferId, ayla.snapshot());
  await dirk.controller.atStatus(dirk.snapshot());
  assert.deepEqual(dirk.villageRows().map((area) => [area.owner, area.plot?.kind]).sort(), [["Ayla", "farm"], ["Ayla", "home"], ["Tom", "farm"], ["Tom", "home"]]);
});

test("a card tells the home, the member houses and each owner's farms and pens of the home's land", () => {
  const farm = { x: 100, y: 64, z: 17 };
  const tomFarm = { x: 121, y: 64, z: 17 };
  const { world, dirk } = friends({ dirk: { door: DIRK_DOOR, plots: [{ kind: "farm", centre: farm }] } });
  dirk.memory.areas.push(plotRow(904, "home", BESIDE_DIRK, "Tom", { village: true }), plotRow(908, "farm", tomFarm, "Tom", { village: true }));
  dirk.controller.told(["Ayla", "Dirk", "Steve"]);
  assert.deepEqual(world.board.cardOf("Ayla", "Dirk"), {
    owner: "Dirk", dimension: DIM, door: DIRK_DOOR, temporary: false,
    houses: [{ owner: "Tom", door: BESIDE_DIRK }], plots: [{ kind: "farm", centre: farm, owner: "Dirk" }, { kind: "farm", centre: tomFarm, owner: "Tom" }],
  });
  assert.equal(world.board.cardOf("Dirk", "Dirk"), null, "not told to itself");
  assert.equal(world.board.cardOf("Steve", "Dirk"), null, "not told to a player");
});

/** A host named "self" (the fake's plot rule takes its own rows by that name, so a village farm may touch its home) with Dirk a member. */
function hostOfDirk() {
  const world = new World(["self", "Dirk"]);
  const host = villager(world, "self", { door: AYLA_DOOR, rates: { Dirk: 70 } });
  const row = plotRow(905, "home", { x: 21, y: 64, z: 0 }, "Dirk", { village: true });
  host.memory.areas.push(row);
  host.runtime.areas.push(row);
  return { world, host };
}

const farmCard = (plots: readonly { kind: "farm"; centre: Position; owner: string }[]) => ({ owner: "Dirk", dimension: DIM, door: null, temporary: false, houses: [], plots });
const FARM = { kind: "farm" as const, centre: { x: 0, y: 64, z: 17 }, owner: "Dirk" };

test("a member's new farm appears once on the other side, told twice no change, a released one is removed", async () => {
  const { world, host } = hostOfDirk();
  const farms = () => host.villageRows().filter((area) => area.plot?.kind === "farm");
  world.board.tell("Dirk", "self", farmCard([FARM]));
  await host.controller.atStatus(host.snapshot());
  assert.equal(farms().length, 1);
  const writes = host.runtime.plotRequests.length;
  world.board.tell("Dirk", "self", farmCard([FARM]));
  await host.controller.atStatus(host.snapshot());
  assert.equal(host.runtime.plotRequests.length, writes, "the same card again writes nothing");
  world.board.tell("Dirk", "self", farmCard([]));
  await host.controller.atStatus(host.snapshot());
  assert.deepEqual(farms(), []);
  assert.deepEqual(host.runtime.areas.filter((area) => area.plot?.kind === "farm"), []);
});

test("a card in another dimension is written at the first status back there", async () => {
  const { world, host } = hostOfDirk();
  world.board.tell("Dirk", "self", farmCard([FARM]));
  await host.controller.atStatus({ ...host.snapshot(), dimension: "minecraft:the_nether" });
  assert.equal(host.runtime.plotRequests.length, 0);
  await host.controller.atStatus(host.snapshot());
  assert.equal(host.runtime.plotRequests.length, 1);
});

test("a card from a bot that is neither a member nor the pending partner writes nothing", async () => {
  const world = new World(["self", "Dirk"]);
  const host = villager(world, "self", { door: AYLA_DOOR });
  world.board.tell("Dirk", "self", { ...farmCard([FARM]), door: { x: 21, y: 64, z: 0 } });
  await host.controller.atStatus(host.snapshot());
  assert.equal(host.runtime.plotRequests.length, 0);
});

test("the members are told at the start and again only when a farm or pen was added or released", async () => {
  const { world, dirk } = friends();
  dirk.memory.areas.push(plotRow(906, "home", { x: 100, y: 64, z: 21 }, "Ayla", { village: true }));
  await dirk.controller.startRun(dirk.snapshot());
  const first = world.board.cardOf("Ayla", "Dirk");
  assert.notEqual(first, null, "told at the start");
  dirk.controller.tellIfPlotsChanged();
  assert.equal(world.board.cardOf("Ayla", "Dirk"), first, "no new plot: not told again");
  const farm = { x: 100, y: 64, z: 17 };
  dirk.memory.areas.push(plotRow(907, "farm", farm, "Dirk"));
  dirk.controller.tellIfPlotsChanged();
  assert.deepEqual(world.board.cardOf("Ayla", "Dirk")?.plots, [{ kind: "farm", centre: farm, owner: "Dirk" }]);
});
