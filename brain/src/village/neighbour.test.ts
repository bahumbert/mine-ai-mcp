// Tests of a neighbour: a player with a signed house on the land and no yes. Its rows are marked where they enter the
// brain, give no member and no land, and stay; who is a player is read from what was seen in the game.
import assert from "node:assert/strict";
import test from "node:test";
import { liesBeside, plotBox, plotGap, type PlotKind } from "../../../src/world/plots.ts";
import type { Step } from "../actions.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { planTemplate, type Site } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import { knownBases } from "../land/plots.ts";
import { McpBotRuntime, type Position, type ProtectedArea } from "../runtime-client.ts";
import { releaseAreaStep } from "../skills/protect-area.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { isVillagePlot, landBoxes, villageLand, villageMembers } from "./land.ts";
import { markNeighbours } from "./neighbour-mark.ts";
import type { PlayerWord } from "./player-words.ts";
import { VillageRows } from "./rows.ts";
import { agreed, cardOf, friends, homeAt, villager, World, type Villager } from "./village-fixtures.test.ts";
import { freeHouseSite, warehouseSite } from "./village-site.ts";
import { wallLine } from "./wall-line.ts";

const DIM = "minecraft:overworld";
const HOST_DOOR: Position = { x: 0, y: 64, z: 0 };
const EAST: Position = { x: 21, y: 64, z: 0 };
const WEST: Position = { x: -21, y: 64, z: 0 };
const FAR: Position = { x: 200, y: 64, z: 0 };

/** A stored row for a plot of `kind` at `centre` (box from the rule), owned by `owner`. */
function plotRow(regionId: number, kind: PlotKind, centre: Position, owner: string, extra: { readonly village?: true; readonly neighbour?: true } = {}): ProtectedArea {
  const box = plotBox(kind, centre);
  return { regionId, label: kind, owner, min: box.min, max: box.max, plot: { kind, centre }, landId: regionId, dimension: DIM, ...extra };
}

/** Self's home, Bo's and Tester's village homes on its two sides, and a village farm of Bo that touches Tester's home only. */
function neighbourRows(): { readonly areas: ProtectedArea[]; readonly tester: ProtectedArea } {
  const tester = plotRow(3, "home", WEST, "Tester", { village: true });
  const areas = [
    plotRow(1, "home", HOST_DOOR, "self"), plotRow(2, "home", EAST, "Bo", { village: true }),
    tester, plotRow(4, "farm", { x: -36, y: 64, z: 0 }, "Bo", { village: true }),
  ];
  return { areas, tester };
}

const isTester = (owner: string): boolean => owner === "Tester";
const landIds = (areas: readonly ProtectedArea[]): number[] => villageLand(areas, "self", DIM, HOST_DOOR).map((plot) => plot.regionId);

test("markNeighbours: a neighbour's village home gives no member, no plot of the land, no wall box and no way to a plot beyond it", () => {
  const { areas } = neighbourRows();
  assert.deepEqual(villageMembers(areas, "self"), ["Bo", "Tester"]);
  assert.deepEqual(landIds(areas), [1, 2, 3, 4]);
  const testerPlot = villageLand(areas, "self", DIM, HOST_DOOR).find((plot) => plot.regionId === 3)!;
  const marked = markNeighbours(areas, isTester);
  assert.deepEqual(villageMembers(marked, "self"), ["Bo"]);
  assert.deepEqual(landIds(marked), [1, 2], "the farm touches the neighbour only");
  assert.deepEqual(landBoxes(marked, "self", DIM, HOST_DOOR).map((box) => box.min.x), [-10, 11]);
  assert.equal(isVillagePlot(marked, testerPlot), false);
});

test("markNeighbours: a neighbour's seen row and its plain house box are skipped too", () => {
  const home = plotRow(1, "home", HOST_DOOR, "self");
  const seen: ProtectedArea = { ...plotRow(2, "home", EAST, "Tester", { village: true }), seen: true };
  const box: ProtectedArea = { regionId: 3, label: "house of Tester", owner: "Tester", min: { x: -14, y: 64, z: -2 }, max: { x: -10, y: 70, z: 2 }, dimension: DIM, village: true };
  assert.deepEqual(villageMembers([home, seen, box], "self"), ["Tester"]);
  const marked = markNeighbours([home, seen, box], isTester);
  assert.deepEqual(villageMembers(marked, "self"), []);
  assert.deepEqual(landBoxes(marked, "self", DIM, HOST_DOOR).map((one) => one.house), [false]);
});

test("markNeighbours: only a row whose mark changes is a new object, and a name no longer a neighbour loses it", () => {
  const { areas, tester } = neighbourRows();
  const marked = markNeighbours(areas, isTester);
  assert.deepEqual(marked.map((area) => area.neighbour), [undefined, undefined, true, undefined]);
  assert.equal(marked[1], areas[1]);
  assert.equal(markNeighbours(marked, isTester)[2], marked[2], "marked already");
  assert.deepEqual(markNeighbours(marked, () => false), areas);
  assert.equal(tester.neighbour, undefined, "the row given is not written on");
});

test("McpBotRuntime marks a neighbour's row in the rows it reads and in the answers of protect_region", async () => {
  const stored = [7, "home", "Tester", -10, 64, -10, 10, 90, 10, DIM, "home", 0, 64, 0, 7, 1, 0];
  const runtime = McpBotRuntime.over({
    close: async () => {},
    callTool: async ({ name }) => {
      const result = name === "query_bot_data" ? { status: "succeeded", query: { rows: [stored] } }
        : { status: "succeeded", created: true, region: { regionId: 7, label: "home", owner: "Tester", min: { x: -10, y: 64, z: -10 }, max: { x: 10, y: 90, z: 10 }, village: true } };
      return { structuredContent: { response: { format: "json", data: { result } } } };
    },
  }, "self");
  const mark = async (): Promise<readonly (boolean | undefined)[]> => {
    const box = await runtime.protectRegion({ min: HOST_DOOR, max: HOST_DOOR, owner: "Tester", label: "home", reason: "test", village: true });
    const plot = await runtime.protectPlot({ kind: "home", centre: HOST_DOOR, owner: "Tester", label: "home", reason: "test", village: true });
    assert.equal(box.status, "succeeded");
    assert.equal(plot.status, "succeeded");
    const read = await runtime.protectedRegions();
    return [read[0]!.neighbour, box.status === "succeeded" ? box.area.neighbour : undefined, plot.status === "succeeded" ? plot.area.neighbour : undefined];
  };
  assert.deepEqual(await mark(), [undefined, undefined, undefined], "no rule, no mark");
  runtime.setNeighbourRule?.(isTester);
  assert.deepEqual(await mark(), [true, true, true]);
});

/** The bot "self" east of Tester's village home, its own home at the origin and Bo's village home west of it. */
function besideNeighbour(): { readonly runtime: FakeRuntime; readonly context: SkillContext } {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.dropSources = { wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }], wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }] };
  const inventory = [{ name: "stone_hoe", count: 1 }, { name: "wooden_shovel", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }, { name: "dirt", count: 32 }];
  runtime.snapshot = { ...runtime.snapshot, position: { x: 40.5, y: 64, z: 0.5 }, inventory };
  runtime.seedLand({ home: HOST_DOOR });
  runtime.areas.push(plotRow(101, "home", WEST, "Bo", { village: true }), plotRow(102, "home", EAST, "Tester", { village: true }));
  runtime.setNeighbourRule?.(isTester);
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: new AbortController().signal, self: "self", farms: [], rememberFarm: () => undefined, home: () => homeAt(HOST_DOOR) };
  return { runtime, context };
}

/** The rows of the land that are no neighbour's: the bot's home and Bo's. */
const membersLand = (runtime: FakeRuntime): ProtectedArea[] => runtime.areas.filter((area) => area.plot?.kind === "home" && area.owner !== "Tester");

test("a farm step beside a neighbour finishes, clear of the neighbour's plot", async () => {
  const { runtime, context } = besideNeighbour();
  const result = await runStep({ skill: "farm", crop: "wheat_seeds" }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  const farm = runtime.areas.find((area) => area.owner === "self" && area.plot?.kind === "farm");
  assert.ok(farm, "a farm plot is reserved");
  assert.notEqual(plotGap(farm, runtime.areas.find((area) => area.owner === "Tester")!), -1);
});

test("release_area on a neighbour's house says whose it is, not that it is on the shared land, and keeps it", async () => {
  const { runtime, context } = besideNeighbour();
  assert.deepEqual(await releaseAreaStep(context, 102), { status: "failed", detail: `that is a house of "Tester", who is no member of your village: it stays protected` });
  assert.ok(runtime.areas.some((area) => area.regionId === 102));
});

for (const [kind, plot, site, as] of [["warehouse", "warehouse", warehouseSite, "warehouse"], ["free house", "home", freeHouseSite, "free"]] as const) {
  test(`a ${kind} beside a neighbour is sited against the members' land, not against the neighbour's plot`, async () => {
    const { runtime, context } = besideNeighbour();
    const planAt = (where: Site) => planTemplate(templateFor("medieval-small")!, where);
    const found = await site(context, { skill: "build", as } as Extract<Step, { skill: "build" }>, planAt, null);
    assert.ok(found !== null && "door" in found, JSON.stringify(found));
    const box = plotBox(plot, found.door);
    assert.ok(membersLand(runtime).some((row) => liesBeside(row, box)), `the ${kind} at ${JSON.stringify(found.door)} lies beside a member's home`);
  });
}

/** A world of the bots Ayla (at the origin), Bo and Cy, the last two with no home. */
function aylaWorld(): { readonly world: World; readonly ayla: Villager } {
  const world = new World(["Ayla", "Bo", "Cy"]);
  return { world, ayla: villager(world, "Ayla", { door: HOST_DOOR }) };
}

/** `names` are listed in the game at `bot`'s next status. */
function lists(bot: Villager, ...names: readonly string[]): void {
  bot.runtime.snapshot = { ...bot.runtime.snapshot, players: names.map((username) => ({ username, position: { x: 3, y: 64, z: 3 } })) };
}

/** `bot` holds `row` from now on, in its memory and in its store. */
function holdsRow(bot: Villager, row: ProtectedArea): void {
  bot.runtime.areas.push(row);
  bot.memory.areas.push(row);
}

const status = (bot: Villager): Promise<void> => bot.controller.atStatus(bot.snapshot());
const members = (bot: Villager): string[] => villageMembers(bot.memory.areas, bot.name);
const testerHome = (extra: { readonly seen?: true } = {}): ProtectedArea => ({ ...plotRow(60, "home", EAST, "tester", { village: true }), ...extra });

test("a player listed in the game who then signs a house is no member, its row is still held, and the runtime answers it marked", async () => {
  const { ayla } = aylaWorld();
  ayla.controller.load(null);
  lists(ayla, "Bo", "Tester");
  await status(ayla);
  holdsRow(ayla, testerHome());
  await status(ayla);
  assert.deepEqual(members(ayla), []);
  assert.equal(ayla.memory.areas.find((row) => row.owner === "tester")?.neighbour, true, "the row stays, marked, its name in another case");
  assert.equal((await ayla.runtime.protectedRegions()).find((row) => row.owner === "tester")?.neighbour, true);
  assert.deepEqual(ayla.note().seenPlayers, ["Tester"]);
});

test("a name no bot has seen listed as a player keeps its membership", async () => {
  const { ayla } = aylaWorld();
  ayla.controller.load(null);
  await status(ayla);
  holdsRow(ayla, testerHome());
  await status(ayla);
  assert.deepEqual(members(ayla), ["tester"]);
});

test("a bot added to the roster after the first status keeps its house's membership, and so does a removed one", async () => {
  const { world, ayla } = aylaWorld();
  world.removed.add("Cy");
  ayla.controller.load(null);
  lists(ayla, "Bo", "Cy");
  await status(ayla);
  holdsRow(ayla, plotRow(60, "home", EAST, "Bo", { village: true }));
  holdsRow(ayla, plotRow(61, "home", WEST, "Cy", { village: true }));
  world.removed.delete("Cy");
  await status(ayla);
  assert.deepEqual(members(ayla), ["Bo", "Cy"]);
  world.remove("Bo");
  world.remove("Cy");
  await status(ayla);
  assert.deepEqual(members(ayla), ["Bo", "Cy"], "both were agents once");
});

test("a note from before players were kept: the sign-only player stays a member and its wall line is unchanged, also after a restart", async () => {
  const { world, ayla } = aylaWorld();
  holdsRow(ayla, testerHome());
  const before = wallLine(landBoxes(ayla.memory.areas, "Ayla", DIM, HOST_DOOR));
  ayla.controller.load(null);
  lists(ayla, "Bo", "Tester");
  await status(ayla);
  assert.deepEqual(members(ayla), ["tester"]);
  assert.deepEqual(wallLine(landBoxes(ayla.memory.areas, "Ayla", DIM, HOST_DOOR)), before);
  assert.deepEqual(ayla.note().players, [{ name: "tester", answer: "yes", at: new Date(world.wall).toISOString(), built: true }]);
});

test("a note that keeps players gives no older member: a neighbour's row read at a restart stays a neighbour's", async () => {
  const { ayla } = aylaWorld();
  holdsRow(ayla, testerHome());
  ayla.controller.load({ pending: null, refusedBy: null, players: [], seenPlayers: ["Tester"] });
  lists(ayla, "Bo");
  await status(ayla);
  assert.deepEqual(members(ayla), []);
});

test("an older note's seen row alone gives no word: it was never told", async () => {
  const { ayla } = aylaWorld();
  holdsRow(ayla, testerHome({ seen: true }));
  ayla.controller.load(null);
  await status(ayla);
  assert.deepEqual(ayla.note().players, []);
});

test("until the note is recalled no player is recorded, so no row is marked and the stored note is not written over", async () => {
  const { ayla } = aylaWorld();
  holdsRow(ayla, testerHome());
  lists(ayla, "Bo", "Tester");
  await status(ayla);
  assert.deepEqual(members(ayla), ["tester"]);
  assert.deepEqual(ayla.notes, []);
});

test("a new neighbour in the middle of a row of homes: the far member stays listed, and the lands split", async () => {
  const { ayla } = aylaWorld();
  ayla.controller.load(null);
  await status(ayla);
  // Written by the store's own rule: each plot takes the land id of the one it touches.
  for (const [owner, x] of [["Tester", 21], ["Bo", 42]] as const) {
    await ayla.runtime.protectPlot({ kind: "home", centre: { x, y: 64, z: 0 }, owner, label: "home", reason: "test", village: true });
  }
  ayla.memory.areas.push(...ayla.runtime.areas.filter((row) => !ayla.memory.areas.some((held) => held.regionId === row.regionId)));
  const land = () => villageLand(ayla.memory.areas, "Ayla", DIM, HOST_DOOR).length;
  assert.equal(land(), 3);
  lists(ayla, "Bo", "Tester");
  await status(ayla);
  assert.deepEqual(members(ayla), ["Bo"]);
  assert.equal(land(), 1);
});

test("a yes with no house lapses after goneForGoodMinutes: a house signed up to then is a member's, later a neighbour's", async () => {
  const lapse = testPersona().settings.relations.goneForGoodMinutes * 60_000;
  for (const [after, expected] of [[lapse, ["tester"]], [lapse + 1, []]] as const) {
    const { world, ayla } = aylaWorld();
    ayla.controller.load({ pending: null, refusedBy: null, players: [{ name: "Tester", answer: "yes", at: new Date(world.wall).toISOString() }], seenPlayers: ["Tester"] });
    world.wall += after;
    holdsRow(ayla, testerHome());
    await status(ayla);
    assert.deepEqual(members(ayla), expected, `${after} ms after the yes`);
  }
});

test("a world of bots only marks nothing, and its note keeps the agents and an empty list of players", async () => {
  const { ayla } = aylaWorld();
  holdsRow(ayla, plotRow(60, "home", EAST, "Bo", { village: true }));
  const rows = [...ayla.memory.areas];
  ayla.controller.load(null);
  lists(ayla, "Bo", "Cy", "Ayla");
  await status(ayla);
  const saved = ayla.notes.length;
  await status(ayla);
  assert.equal(ayla.memory.areas.every((row, index) => row === rows[index]), true, "no row is replaced");
  assert.deepEqual(ayla.note(), { pending: null, refusedBy: null, players: [], knownAgents: ["Bo", "Cy"] });
  assert.equal(ayla.notes.length, saved, "saved on a change only");
});

/** A yes to Tester said at the world's wall time, unbuilt unless `built`. */
const yesTo = (world: World, built?: true): PlayerWord => ({ name: "Tester", answer: "yes", at: new Date(world.wall).toISOString(), ...(built && { built }) });

/** Bo tells Ayla a card with its home east of hers and `players`, when given. */
function boTells(world: World, players?: readonly PlayerWord[]): void {
  world.board.tell("Bo", "Ayla", cardOf("Bo", { dimension: DIM, door: EAST, ...(players !== undefined && { players }) }));
}

/** Ayla with its note recalled, holding Bo's village home: Bo is a member. */
function aylaWithBo(): { readonly world: World; readonly ayla: Villager } {
  const { world, ayla } = aylaWorld();
  ayla.controller.load(null);
  holdsRow(ayla, plotRow(60, "home", EAST, "Bo", { village: true }));
  return { world, ayla };
}

/** The card Ayla told Bo last. */
const toldBo = (world: World) => world.board.cardOf("Bo", "Ayla");

test("a member's card told again with only words of players is merged at the next status, and writes no row", async () => {
  const { world, ayla } = aylaWithBo();
  boTells(world);
  await status(ayla);
  const writes = ayla.runtime.submitted.length;
  boTells(world, [yesTo(world)]);
  await status(ayla);
  assert.deepEqual(ayla.note().players, [yesTo(world)]);
  assert.equal(ayla.runtime.submitted.length, writes);
  assert.deepEqual(toldBo(world)?.players, [yesTo(world)], "the members are told the words Ayla now keeps");
});

test("the members are told again only when the words kept changed", async () => {
  const { world, ayla } = aylaWithBo();
  await status(ayla);
  let tells = 0;
  const tell = world.board.tell.bind(world.board);
  world.board.tell = (from, to, card) => { if (from === "Ayla") tells += 1; tell(from, to, card); };
  boTells(world, [yesTo(world)]);
  await status(ayla);
  assert.equal(tells, 1);
  await status(ayla);
  boTells(world, [{ ...yesTo(world), name: "TESTER" }]);
  await status(ayla);
  assert.equal(tells, 1, "the same word again, its name in another case");
});

test("a card of a bot not of the land is not read", async () => {
  const { world, ayla } = aylaWithBo();
  await status(ayla);
  world.board.tell("Cy", "Ayla", cardOf("Cy", { dimension: DIM, players: [yesTo(world)] }));
  await status(ayla);
  assert.deepEqual(ayla.note().players, []);
});

test("a lapsed word still on a teller's card is not kept again, nor taken over a live one", async () => {
  const { world, ayla } = aylaWithBo();
  const lapsed = (minutes: number) => new Date(world.wall - minutes * 60_000).toISOString();
  ayla.controller.load({ pending: null, refusedBy: null, players: [{ name: "Tester", answer: "declined", at: lapsed(0) }] });
  boTells(world, [{ name: "Tester", answer: "yes", at: lapsed(1441) }, { name: "Nyx", answer: "no", at: lapsed(61) }]);
  await status(ayla);
  await status(ayla);
  assert.deepEqual(ayla.notes.filter((note) => note.kind === "village" && note.players?.some((word) => word.name === "Nyx" || word.answer === "yes")), []);
});

test("with the note never recalled, a card's words write no note", async () => {
  const { world, ayla } = aylaWorld();
  holdsRow(ayla, plotRow(60, "home", EAST, "Bo", { village: true }));
  boTells(world, [yesTo(world)]);
  await status(ayla);
  assert.deepEqual(ayla.notes, []);
});

test("an older world whose rows are not read whole yet marks none and takes no word, and keeps its player once they are", async () => {
  const { world, ayla } = aylaWorld();
  ayla.runtime.areas.push(plotRow(60, "home", EAST, "Bo", { village: true }), testerHome());
  ayla.memory.areas.push(plotRow(60, "home", EAST, "Bo", { village: true }));
  const whole = ayla.runtime.readProtectedRegions;
  ayla.runtime.readProtectedRegions = async () => ({ values: [], complete: false });
  ayla.controller.load(null);
  lists(ayla, "Tester");
  boTells(world, [yesTo(world)]);
  await status(ayla);
  ayla.memory.areas.push(testerHome());
  await status(ayla);
  assert.equal(ayla.note().players, undefined);
  assert.deepEqual(members(ayla), ["Bo", "tester"]);
  ayla.runtime.readProtectedRegions = whole;
  await status(ayla);
  await status(ayla);
  assert.deepEqual(members(ayla), ["Bo", "tester"]);
  assert.deepEqual(ayla.note().players?.map((word) => [word.name.toLowerCase(), word.answer, word.built]), [["tester", "yes", true]]);
});

test("a member whose plot took a neighbour's land id, not touching the land, is no part of it", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  for (const [owner, x] of [["Tester", 21], ["Bo", 42]] as const) {
    await runtime.protectPlot({ kind: "home", centre: { x, y: 64, z: 0 }, owner, label: "home", reason: "test", village: true });
  }
  const rows = markNeighbours(await runtime.protectedRegions(), isTester);
  assert.deepEqual(villageLand(rows, "self", DIM, HOST_DOOR).map((plot) => plot.centre.x), [0]);
  assert.deepEqual(villageLand(await runtime.protectedRegions(), "self", DIM, HOST_DOOR).map((plot) => plot.centre.x), [0, 21, 42]);
});

test("the card carries the words that still hold, and none when none does", async () => {
  const { world, ayla } = aylaWorld();
  const old: PlayerWord = { name: "Nyx", answer: "no", at: new Date(world.wall - 61 * 60_000).toISOString() };
  ayla.controller.load({ pending: null, refusedBy: null, players: [old] });
  holdsRow(ayla, plotRow(60, "home", EAST, "Bo", { village: true }));
  ayla.controller.tellMembers();
  assert.equal(toldBo(world) !== null && "players" in toldBo(world)!, false);
  ayla.controller.load({ pending: null, refusedBy: null, players: [old, yesTo(world)] });
  ayla.controller.tellMembers();
  assert.deepEqual(toldBo(world)?.players, [yesTo(world)]);
});

test("a neighbour is journaled once, however many statuses see its row", async () => {
  const { ayla } = aylaWorld();
  ayla.controller.load(null);
  lists(ayla, "Tester");
  await status(ayla);
  holdsRow(ayla, testerHome());
  await status(ayla);
  await status(ayla);
  assert.deepEqual(ayla.events.filter((event) => event.event === "neighbour"), [{ kind: "village", event: "neighbour", partner: "tester" }]);
});

test("a yes whose house stands on the land is built: journaled once, kept for good, and told", async () => {
  const { world, ayla } = aylaWithBo();
  await status(ayla);
  boTells(world, [yesTo(world)]);
  await status(ayla);
  holdsRow(ayla, plotRow(61, "home", WEST, "Tester", { village: true }));
  await status(ayla);
  await status(ayla);
  assert.deepEqual(ayla.events.filter((event) => event.event === "player_built"), [{ kind: "village", event: "player_built", partner: "Tester" }]);
  assert.deepEqual(ayla.note().players, [yesTo(world, true)]);
  assert.deepEqual(toldBo(world)?.players, [yesTo(world, true)]);
});

test("a mover drops its words, and takes none back from a member of the land it leaves", async () => {
  const { world, ayla, dirk } = friends();
  ayla.controller.load({ pending: null, refusedBy: null, players: [yesTo(world)] });
  await agreed(world, ayla, dirk, "me");
  assert.equal(ayla.note().pending?.role, "mover");
  assert.deepEqual(ayla.note().players, []);
  holdsRow(ayla, plotRow(60, "home", FAR, "Bo", { village: true }));
  boTells(world, [yesTo(world)]);
  await status(ayla);
  assert.deepEqual(ayla.note().players, []);
  world.board.tell("Dirk", "Ayla", cardOf("Dirk", { dimension: DIM, players: [yesTo(world)] }));
  await status(ayla);
  assert.deepEqual(ayla.note().players, [yesTo(world)], "its host's words are its new land's");
});

test("knownBases: a neighbour's house is another player's house, its plot or its box, and keeps no other base out", () => {
  const home = plotRow(1, "home", HOST_DOOR, "self");
  const neighbour = plotRow(2, "home", FAR, "Tester", { village: true, neighbour: true });
  const box: ProtectedArea = { regionId: 3, label: "house of Tester", owner: "Tester", min: { x: 300, y: 64, z: 0 }, max: { x: 304, y: 70, z: 4 }, dimension: DIM, village: true, neighbour: true };
  const seen: ProtectedArea = { ...plotRow(4, "home", { x: 221, y: 64, z: 0 }, "Nyx"), seen: true };
  assert.deepEqual(knownBases([home, neighbour, box, seen], "self").map((area) => area.regionId), [2, 3, 4]);
});

/** The rows part of `bot` alone, as the controller builds it. */
const rowsOf = (bot: Villager, world: World): VillageRows => new VillageRows({ self: bot.name, board: world.board, runtime: bot.runtime, memory: bot.memory, otherAgents: () => ["Bo"], journal: () => undefined, log: () => undefined });

test("a dropped move releases the members' rows written for it and keeps a neighbour's", async () => {
  const { world, ayla } = aylaWorld();
  holdsRow(ayla, plotRow(60, "home", FAR, "Tester", { village: true, neighbour: true }));
  holdsRow(ayla, plotRow(61, "home", { x: 400, y: 64, z: 0 }, "Bo", { village: true }));
  const rows = rowsOf(ayla, world);
  rows.releaseMove(DIM);
  await rows.writeCards(DIM, () => ({ owners: [], moveTo: null }));
  assert.deepEqual(ayla.memory.areas.map((row) => row.owner), ["Ayla", "Tester"]);
});

test("a mover's home plot touching a neighbour's row only is not reserved on the host's land", () => {
  const { world, ayla } = aylaWorld();
  holdsRow(ayla, plotRow(60, "home", EAST, "Tester", { village: true, neighbour: true }));
  const rows = rowsOf(ayla, world);
  assert.equal(rows.homePlotReserved(DIM, null), false);
  holdsRow(ayla, plotRow(61, "home", WEST, "Bo", { village: true }));
  assert.equal(rows.homePlotReserved(DIM, null), true);
});
