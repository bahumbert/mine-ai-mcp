// Main's small home (a 9 x 9 plot round its door) in the village: contact between homes is judged on the full 21 x 21 box
// round each door, so both bots answer alike whatever size each holds of the other; the card says which home is small.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox, plotHalfOf } from "../../../src/world/plots.ts";
import { protectPlot } from "../land/reserve.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { SignClaimFact } from "../runtime-signs.ts";
import { landBoxes, onVillageLand, villageMembers, writeMemberHouses } from "./land.ts";
import { VillageRows } from "./rows.ts";
import { agreed, AYLA_DOOR, DIM, DIRK_DOOR, friends, homeAt, type Villager, type World } from "./village-fixtures.test.ts";
import { wallSite } from "./wall-read.ts";

/** Where the mover builds: south of the host's home, its normal home's plot touching the host's normal one. */
const BESIDE: Position = { x: 0, y: 64, z: 21 };

/** The claim of `owner`'s house with its door at `door`: a box of the house as built, as its sign gives it. */
function claimAt(owner: string, door: Position): SignClaimFact {
  return { owner, kind: "structure", pending: false, dimension: DIM, min: { x: door.x - 2, y: door.y, z: door.z - 1 }, max: { x: door.x + 2, y: door.y + 3, z: door.z + 3 }, sign: door, lines: [], door };
}

/** The bot's signed home on `door`: a small home (main's starter house) or a normal one. */
function home(door: Position, small: boolean) {
  const signed = homeAt(door);
  return { ...signed, house: { ...signed.house, ...(small && { starter: true }) } };
}

/** The bot's own seeded home becomes a small one: its record says so and its row is the 9 x 9 plot. */
function makeSmall(bot: Villager, door: Position): void {
  bot.memory.home = home(door, true);
  for (const rows of [bot.memory.areas, bot.runtime.areas]) {
    const at = rows.findIndex((row) => row.owner === bot.name && row.plot?.kind === "home");
    rows[at] = { ...rows[at]!, ...plotBox("home", door, true) };
  }
}

const writer = (bot: Villager) => ({ runtime: bot.runtime, areas: bot.memory.areas, self: bot.name, dimension: DIM, log: (line: string) => { bot.logs.push(line); } });
const rowsOf = (bot: Villager, owner: string, kind: "home" | "farm"): ProtectedArea[] => bot.memory.areas.filter((area) => area.owner === owner && area.plot?.kind === kind);
const boxesSorted = (bot: Villager, door: Position) => landBoxes(bot.memory.areas, bot.name, DIM, door).map((box) => `${box.min.x},${box.min.z}..${box.max.x},${box.max.z}`).sort();
const reserved = (world: World, bot: Villager, from: Position) => new VillageRows({ self: bot.name, board: world.board, runtime: bot.runtime, memory: bot.memory, log: () => {} }).homePlotReserved(DIM, from);

/** Ayla hosts and Dirk moves beside: agreed, Dirk has Ayla's card, reserves its plot, builds and signs; each sees the other's sign. */
async function movedBeside(hostSmall: boolean, moverSmall: boolean) {
  const { world, ayla, dirk } = friends();
  if (hostSmall) makeSmall(ayla, AYLA_DOOR);
  await agreed(world, ayla, dirk);
  await dirk.controller.atStatus(dirk.snapshot());
  const plot = await protectPlot({ runtime: dirk.runtime, areas: dirk.memory.areas }, "home", BESIDE, "house", "Keep my home plot.", "Dirk", { small: moverSmall ? true : undefined });
  assert.ok(!("refused" in plot), "the mover's plot is reserved");
  dirk.memory.home = { ...home(BESIDE, moverSmall), moved: true };
  const claims = [claimAt("Ayla", AYLA_DOOR), claimAt("Dirk", BESIDE)];
  ayla.memory.claims.push(...claims);
  dirk.memory.claims.push(...claims);
  await writeMemberHouses(writer(ayla), claims, ayla.memory.home, []);
  await ayla.controller.atStatus(ayla.snapshot());
  await dirk.controller.atStatus(dirk.snapshot());
  return { world, ayla, dirk };
}

for (const hostSmall of [false, true]) {
  for (const moverSmall of [false, true]) {
    const sizes = `a ${hostSmall ? "small" : "normal"} host and a ${moverSmall ? "small" : "normal"} mover`;
    test(`${sizes}: the host's move ends, each counts the other a member, both see one land and the mover's plot as reserved`, async () => {
      const { world, ayla, dirk } = await movedBeside(hostSmall, moverSmall);
      assert.equal(ayla.note().pending, null, "the host's pending move ended");
      assert.deepEqual(villageMembers(ayla.memory.areas, "Ayla"), ["Dirk"]);
      assert.deepEqual(villageMembers(dirk.memory.areas, "Dirk"), ["Ayla"]);
      assert.equal(onVillageLand(ayla.memory.areas, "Ayla", DIM, AYLA_DOOR), true, "the host is on village land");
      assert.equal(onVillageLand(dirk.memory.areas, "Dirk", DIM, BESIDE), true, "the mover is on village land");
      assert.equal(boxesSorted(ayla, AYLA_DOOR).length, 2);
      assert.deepEqual(boxesSorted(ayla, AYLA_DOOR), boxesSorted(dirk, BESIDE));
      assert.equal(reserved(world, dirk, DIRK_DOOR), true);
      assert.deepEqual(rowsOf(dirk, "Ayla", "home").map(plotHalfOf), [hostSmall ? 4 : 10], "the mover holds the host's home at its true size");
    });
  }
}

test("a farm the host puts against its small home is written on the mover's side, against the home the card told as small", async () => {
  const { ayla, dirk } = await movedBeside(true, false);
  // East of the 9 x 9 plot, two blocks off it: beside only by the 21 x 21 box round the door.
  const centre = { x: 13, y: 64, z: 0 };
  const farm = await protectPlot({ runtime: ayla.runtime, areas: ayla.memory.areas }, "farm", centre, "farm", "Keep my farm.", "Ayla", { village: true });
  assert.ok(!("refused" in farm), "the host's store takes its farm");
  ayla.controller.told(["Dirk"]);
  await dirk.controller.atStatus(dirk.snapshot());
  assert.deepEqual(rowsOf(dirk, "Ayla", "farm").map((row) => row.plot?.centre), [centre]);
  assert.deepEqual(dirk.logs.filter((line) => line.includes("refused")), []);
});

test("a farm the mover puts against its small home is written on the host's side, which had read that home from its sign as 21 x 21", async () => {
  const { ayla, dirk } = await movedBeside(false, true);
  const centre = { x: 11, y: 64, z: 21 };
  const farm = await protectPlot({ runtime: dirk.runtime, areas: dirk.memory.areas }, "farm", centre, "farm", "Keep my farm.", "Dirk");
  assert.ok(!("refused" in farm), "the mover's store takes its farm");
  dirk.controller.told(["Ayla"]);
  await ayla.controller.atStatus(ayla.snapshot());
  assert.deepEqual(rowsOf(ayla, "Dirk", "home").map(plotHalfOf), [4]);
  assert.deepEqual(rowsOf(ayla, "Dirk", "farm").map((row) => row.plot?.centre), [centre]);
});

test("a third member's home a card calls small is held small once its sign is read, also when the card came first", async () => {
  const { ayla, dirk } = await movedBeside(false, false);
  const tom = { x: -21, y: 64, z: 0 };
  dirk.memory.areas.push({ regionId: 900, label: "home", owner: "Tom", ...plotBox("home", tom, true), plot: { kind: "home", centre: tom }, landId: 1, dimension: "overworld", village: true });
  dirk.controller.told(["Ayla"]);
  await ayla.controller.atStatus(ayla.snapshot());
  assert.deepEqual(rowsOf(ayla, "Tom", "home"), [], "a card makes no row for a bot that does not move");
  await writeMemberHouses(writer(ayla), [claimAt("Tom", tom)], ayla.memory.home, []);
  await ayla.controller.atStatus(ayla.snapshot());
  assert.deepEqual(rowsOf(ayla, "Tom", "home").map(plotHalfOf), [4]);
});

// A shrink releases the full row before it writes the small one: a refused write leaves no row, and later statuses mend it.
test("a small rewrite refused once: later statuses end with one small row for that home, and nothing more is released", async () => {
  const { ayla, dirk } = await movedBeside(false, false);
  const tom = { x: -21, y: 64, z: 0 };
  const claims = [claimAt("Tom", tom)];
  ayla.memory.claims.push(...claims);
  dirk.memory.areas.push({ regionId: 900, label: "home", owner: "Tom", ...plotBox("home", tom, true), plot: { kind: "home", centre: tom }, landId: 1, dimension: "overworld", village: true });
  dirk.controller.told(["Ayla"]);
  const releases = () => ayla.runtime.submitted.filter((call) => call.tool === "unprotect_region").length;
  const status = async () => {
    await writeMemberHouses(writer(ayla), claims, ayla.memory.home, []);
    await ayla.controller.atStatus(ayla.snapshot());
  };
  await writeMemberHouses(writer(ayla), claims, ayla.memory.home, []);
  const before = releases();
  ayla.runtime.refuseNextPlot("PLOT_NOT_TOUCHING");
  await ayla.controller.atStatus(ayla.snapshot());
  assert.deepEqual([rowsOf(ayla, "Tom", "home"), releases() - before], [[], 1], "released, its small rewrite refused");
  await status();
  assert.deepEqual(rowsOf(ayla, "Tom", "home").map(plotHalfOf), [4]);
  const mended = releases();
  await status();
  await status();
  assert.deepEqual([rowsOf(ayla, "Tom", "home").map(plotHalfOf), releases()], [[4], mended]);
});

test("a member's small home is the wall's own land, its claim no stranger's", async () => {
  const { dirk } = await movedBeside(true, false);
  const site = wallSite({ source: dirk.runtime, self: "Dirk", dimension: DIM, at: BESIDE, home: dirk.memory.home!, areas: dirk.memory.areas, claims: dirk.memory.claims, lightBlock: "torch" });
  assert.deepEqual(site?.foreign, []);
});

test("a third member known only by its sign, held as 21 x 21, is a member of a small home's land", async () => {
  const { ayla } = friends();
  makeSmall(ayla, AYLA_DOOR);
  const tom = { x: 21, y: 64, z: 0 };
  await writeMemberHouses(writer(ayla), [claimAt("Tom", tom)], ayla.memory.home, []);
  assert.deepEqual(villageMembers(ayla.memory.areas, "Ayla"), ["Tom"]);
  assert.equal(onVillageLand(ayla.memory.areas, "Ayla", DIM, AYLA_DOOR), true);
  assert.deepEqual(rowsOf(ayla, "Tom", "home").map(plotHalfOf), [10], "a sign does not say a home is small");
});

test("the card says which of the homes it tells are small: its own from the house record, a member's from the row held of it", async () => {
  const { world, ayla } = await movedBeside(true, true);
  const tom = { x: 15, y: 64, z: 0 };
  ayla.memory.areas.push({ regionId: 900, label: "home", owner: "Tom", ...plotBox("home", tom, true), plot: { kind: "home", centre: tom }, landId: 1, dimension: "overworld", village: true });
  ayla.controller.told(["Dirk"]);
  const card = world.board.cardOf("Dirk", "Ayla");
  assert.equal(card?.small, true, "its own home");
  assert.deepEqual(card?.houses, [{ owner: "Dirk", door: BESIDE }, { owner: "Tom", door: tom, small: true }], "a home written from its sign is told as a normal one, a home held small as small");
  const { world: other, ayla: host, dirk } = await movedBeside(false, true);
  dirk.controller.told(["Ayla"]);
  assert.equal(other.board.cardOf("Ayla", "Dirk")?.small, true);
  host.controller.told(["Dirk"]);
  assert.equal(other.board.cardOf("Dirk", "Ayla")?.small, undefined);
});

test("a home that grows from small to normal in the village, on a plot beside its small one, keeps both bots members of one land", async () => {
  const { ayla, dirk } = await movedBeside(true, false);
  const grown = { x: -15, y: 64, z: 0 };
  const plot = await protectPlot({ runtime: ayla.runtime, areas: ayla.memory.areas }, "home", grown, "house", "Keep my home plot.", "Ayla");
  assert.ok(!("refused" in plot), "the normal house's plot is reserved beside the small one");
  ayla.memory.home = { ...home(grown, false), moved: true };
  await writeMemberHouses(writer(dirk), [claimAt("Ayla", grown)], dirk.memory.home, []);
  ayla.controller.told(["Dirk"]);
  await dirk.controller.atStatus(dirk.snapshot());
  await ayla.controller.atStatus(ayla.snapshot());
  assert.equal(onVillageLand(ayla.memory.areas, "Ayla", DIM, grown), true);
  assert.deepEqual(villageMembers(dirk.memory.areas, "Dirk"), ["Ayla"]);
  assert.deepEqual(boxesSorted(ayla, grown), boxesSorted(dirk, BESIDE));
});
