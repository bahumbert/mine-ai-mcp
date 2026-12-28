// Main's small home (a 9 x 9 plot round its door) in the village: contact between homes is judged on the full 21 x 21 box
// round each door, so both bots answer alike whatever size each holds of the other; the card says which home is small.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox, plotHalfOf } from "../../../src/world/plots.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { protectPlot } from "../land/reserve.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { createVillage } from "./controller.ts";
import { landBoxes, onVillageLand, villageMembers, writeMemberHouses } from "./land.ts";
import { VillageRows } from "./rows.ts";
import { agreed, AYLA_DOOR, claimAt, DIM, DIRK_DOOR, friends, homeAt, World, type Villager } from "./village-fixtures.test.ts";
import { wallSite } from "./wall-site.ts";

/** Where the mover builds: south of the host's home, its normal home's plot touching the host's normal one. */
const BESIDE: Position = { x: 0, y: 64, z: 21 };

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

/** A house write as the agent makes it: the homes that belong with the bot's come from its village part. */
const writer = (bot: Villager) => ({ runtime: bot.runtime, areas: bot.memory.areas, self: bot.name, dimension: DIM, kin: bot.controller.kinHomes(), log: (line: string) => { bot.logs.push(line); } });
const rowsOf = (bot: Villager, owner: string, kind: "home" | "farm"): ProtectedArea[] => bot.memory.areas.filter((area) => area.owner === owner && area.plot?.kind === kind);
const boxesSorted = (bot: Villager, door: Position) => landBoxes(bot.memory.areas, bot.name, DIM, door).map((box) => `${box.min.x},${box.min.z}..${box.max.x},${box.max.z}`).sort();
const reserved = (world: World, bot: Villager, from: Position) => new VillageRows({ self: bot.name, board: world.board, runtime: bot.runtime, memory: bot.memory, otherAgents: () => [], journal: () => {}, log: () => {} }).homePlotReserved(DIM, from);

/** Ayla hosts and Dirk moves beside: agreed, Dirk has Ayla's card, reserves its plot, builds and signs; each sees the other's sign. */
async function movedBeside(hostSmall: boolean, moverSmall: boolean, beside = BESIDE) {
  const { world, ayla, dirk } = friends();
  if (hostSmall) makeSmall(ayla, AYLA_DOOR);
  await agreed(world, ayla, dirk);
  await dirk.controller.atStatus(dirk.snapshot());
  const plot = await protectPlot({ runtime: dirk.runtime, areas: dirk.memory.areas }, "home", beside, "house", "Keep my home plot.", "Dirk", { small: moverSmall ? true : undefined });
  assert.ok(!("refused" in plot), "the mover's plot is reserved");
  dirk.memory.home = { ...home(beside, moverSmall), moved: true };
  const claims = [claimAt("Ayla", AYLA_DOOR), claimAt("Dirk", beside)];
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

// A small mover may build nearer than a full plot (x y z): the host then reads its sign before the card and holds the
// claim's box, which the card's word of a small home must replace too.
test("a small home built nearer than a full plot is held small by the host, so both see one land and the farm against it", async () => {
  for (const [hostSmall, off] of [[true, 10], [true, 14], [false, 15], [false, 20]] as const) {
    const at = { x: off, y: 64, z: 0 };
    const { ayla, dirk } = await movedBeside(hostSmall, true, at);
    const name = `a ${hostSmall ? "small" : "normal"} host, the mover ${off} blocks off`;
    const farm = await protectPlot({ runtime: dirk.runtime, areas: dirk.memory.areas }, "farm", { x: off + 11, y: 64, z: 0 }, "farm", "Keep my farm.", "Dirk");
    assert.ok(!("refused" in farm), name);
    for (let status = 0; status < 3; status += 1) {
      dirk.controller.told(["Ayla"]);
      for (const bot of [ayla, dirk]) await writeMemberHouses(writer(bot), bot.memory.claims, bot.memory.home, []);
      await ayla.controller.atStatus(ayla.snapshot());
      await dirk.controller.atStatus(dirk.snapshot());
    }
    assert.deepEqual(rowsOf(ayla, "Dirk", "home").map(plotHalfOf), [4], name);
    assert.deepEqual(boxesSorted(ayla, AYLA_DOOR), boxesSorted(dirk, at), name);
    assert.equal(rowsOf(ayla, "Dirk", "farm").length, 1, `${name}: ${ayla.logs.join(" / ")}`);
  }
});

// Releasing a box whose small plot would not fit either would leave no row, and every later status would write it again.
test("a claim's box stays when its small home would overlap another plot, and is not released", async () => {
  const { ayla, dirk } = await movedBeside(false, false);
  // Off the host's plot (x from -10), so its box is written (cut to x -11); its home plot still overlaps that plot.
  const tom = { x: -12, y: 64, z: 0 };
  const claim = claimAt("Tom", tom);
  ayla.memory.claims.push(claim);
  await writeMemberHouses(writer(ayla), [claim], ayla.memory.home, []);
  const boxes = () => ayla.memory.areas.filter((area) => area.owner === "Tom");
  assert.deepEqual(boxes().map((area) => area.plot), [undefined], "held as the claim's box");
  dirk.memory.areas.push({ regionId: 900, label: "home", owner: "Tom", ...plotBox("home", tom, true), plot: { kind: "home", centre: tom }, landId: 1, dimension: "overworld", village: true });
  dirk.controller.told(["Ayla"]);
  const releases = () => ayla.runtime.submitted.filter((call) => call.tool === "unprotect_region").length;
  const before = releases();
  await ayla.controller.atStatus(ayla.snapshot());
  await ayla.controller.atStatus(ayla.snapshot());
  assert.deepEqual([boxes().length, releases() - before], [1, 0]);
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

// The full box is for homes that belong together already: a stranger's sign joins no farther than on the stored plots
// (spec S1: a signed house that touches the land is a member).
test("a stranger's sign joins a small home's land only where it touches the stored plot: 15 blocks off, not 16, and the hint stays", async () => {
  for (const [off, members] of [[15, ["Zed"]], [16, []], [18, []], [21, []]] as const) {
    const { ayla } = friends();
    makeSmall(ayla, AYLA_DOOR);
    await writeMemberHouses(writer(ayla), [claimAt("Zed", { x: off, y: 64, z: 0 })], ayla.memory.home, []);
    assert.deepEqual(villageMembers(ayla.memory.areas, "Ayla"), members, `${off} blocks off`);
    // A member never moves: only a bot with no village is hinted to live with its best friend.
    if (members.length === 0) assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { offered: { partner: "Dirk" } }, `${off} blocks off`);
  }
});

test("two villages of small homes are not joined by the full box: 6 free blocks between their plots join, 7 and 12 do not", async () => {
  for (const [gap, joined] of [[6, true], [7, false], [12, false]] as const) {
    const { ayla } = friends();
    makeSmall(ayla, AYLA_DOOR);
    const dirk = { x: -15, y: 64, z: 0 };
    ayla.memory.areas.push({ regionId: 70, label: "Dirk's home", owner: "Dirk", ...plotBox("home", dirk, true), plot: { kind: "home", centre: dirk }, landId: 1, dimension: "overworld", village: true });
    const zed = 9 + gap;
    const claims = [claimAt("Dirk", dirk), claimAt("Zed", { x: zed, y: 64, z: 0 })];
    ayla.memory.claims.push(...claims);
    for (let status = 0; status < 3; status += 1) {
      await writeMemberHouses(writer(ayla), claims, ayla.memory.home, []);
      await ayla.controller.atStatus(ayla.snapshot());
    }
    assert.equal(villageMembers(ayla.memory.areas, "Ayla").includes("Zed"), joined, `${gap} free blocks`);
  }
});

// The wiring the agent runs: its memory asks its village part which homes belong with its own, at each read of the signs.
test("the agent's read of the signs writes the pending mover's home 21 blocks off its small home, and no stranger's", async () => {
  const runtime = new FakeRuntime();
  const persona = testPersona();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const village = createVillage(
    { villageBoard: new World([persona.username, "Dirk"]).board, persona, runtime, otherAgents: { names: () => ["Dirk"] }, log: () => {} },
    memory,
    { rating: () => 70, recordOwnWhisper: () => {}, helped: async () => {}, gifted: async () => {}, paid: async () => {} },
  )!;
  runtime.seedLand({ home: AYLA_DOOR, owner: persona.username });
  runtime.areas[0] = { ...runtime.areas[0]!, ...plotBox("home", AYLA_DOOR, true) };
  memory.areas.push(...runtime.areas);
  memory.setHome(home(AYLA_DOOR, true));
  village.load({ pending: { partner: "Dirk", role: "host", door: AYLA_DOOR, at: new Date().toISOString() }, refusedBy: null });
  runtime.claims = [claimAt("Dirk", BESIDE), claimAt("Zed", { x: 0, y: 64, z: -21 })];
  await memory.refreshClaims(runtime.snapshot);
  assert.deepEqual(villageMembers(memory.areas, persona.username), ["Dirk"]);
});

test("a third member known by its sign is a member of a small home's land once a member's card lists its home", async () => {
  const { ayla, dirk } = await movedBeside(true, false);
  const tom = { x: 21, y: 64, z: 0 };
  const claims = [claimAt("Tom", tom)];
  await writeMemberHouses(writer(ayla), claims, ayla.memory.home, []);
  assert.deepEqual(rowsOf(ayla, "Tom", "home"), [], "a sign alone, 21 blocks off a 9 x 9 plot");
  dirk.memory.areas.push({ regionId: 900, label: "home", owner: "Tom", ...plotBox("home", tom), plot: { kind: "home", centre: tom }, landId: 1, dimension: "overworld", village: true });
  dirk.controller.told(["Ayla"]);
  await writeMemberHouses(writer(ayla), claims, ayla.memory.home, []);
  assert.deepEqual(rowsOf(ayla, "Tom", "home").map(plotHalfOf), [10], "a sign does not say a home is small");
});

test("a third member's house held as its claim's box is written again when its claim changes", async () => {
  const { ayla } = await movedBeside(true, false);
  const tom = { x: 21, y: 64, z: 0 };
  const claim = claimAt("Tom", tom);
  ayla.memory.areas.push({ regionId: 900, label: "house of Tom", owner: "Tom", min: claim.min, max: { ...claim.max, z: claim.max.z + 2 }, landId: null, dimension: "overworld", village: true } as ProtectedArea);
  ayla.runtime.areas.push(ayla.memory.areas.at(-1)!);
  await writeMemberHouses(writer(ayla), [claim], ayla.memory.home, []);
  assert.deepEqual(rowsOf(ayla, "Tom", "home").map(plotHalfOf), [10]);
  assert.equal(ayla.memory.areas.some((area) => area.regionId === 900), false, "the old box is gone");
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
