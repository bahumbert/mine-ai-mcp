// A claimed free house is handed over (collaboration S3 D6): its builder, and a member that holds its row, let the
// builder's rows go, write the claimer's village home and stop telling the house as free.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { temporaryBotData } from "../../../src/test-support/bot-data.js";
import { LEVELING_LABEL } from "../../../src/world/plots.js";
import { protectedRegionAt, type ProtectedRegion } from "../../../src/world/protected-regions.js";
import { houseBox } from "../building/house-site.ts";
import { planTemplate } from "../building/plan.ts";
import { classicTemplate } from "../building/templates.ts";
import { claimOn, runtimeOver } from "../chest-claims-testing.ts";
import { FREE_PLOT_LABEL, sameCentre } from "../land/plots.ts";
import { memoryNote, recall } from "../memory.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { LandCard } from "./card.ts";
import type { FreeHouseNote } from "./places-note.ts";
import { cardOf, DIM, plotRow, villager, World, type Villager } from "./village-fixtures.test.ts";

const at = (x: number, z: number): Position => ({ x, y: 64, z });
/** Dirk's home; home plots are 21 wide, so a door 21 blocks south or east stands beside it. */
const HOST_DOOR = at(100, 0);
/** The free house Dirk built, beside its home. */
const FREE_DOOR = at(100, 21);
/** Mia's home, beside Dirk's. */
const MIA_DOOR = at(121, 0);
const TEMPLATE = classicTemplate("medieval", "small")!;
const HOUSE = houseBox(planTemplate(TEMPLATE, { door: FREE_DOOR, facing: "south" }).batches.flat());
const RECALL_LIMITS = { places: 8, lately: 8, farms: 8, times: 8, animalUses: 8, herds: 8 };

const house = (): FreeHouseNote => ({ builder: "Dirk", door: FREE_DOOR, facing: "south", ...HOUSE, template: TEMPLATE.id, materials: {}, dimension: DIM });
/** The card Dirk tells while the house is free. */
const freeCard = (): LandCard => cardOf("Dirk", { door: HOST_DOOR, houses: [{ owner: "Dirk", door: FREE_DOOR }], free: [house()] });
/** The card of the bot that claimed the house: it is its home now. */
const claimerCard = (): LandCard => cardOf("Ayla", { door: FREE_DOOR, claimed: { door: FREE_DOOR }, freeEnded: [{ ended: FREE_DOOR, builder: "Dirk" }] });

function hold(bot: Villager, ...rows: readonly ProtectedArea[]): void {
  bot.memory.areas.push(...rows);
  bot.runtime.areas.push(...rows);
}

/** The claims `query_bot_data` answers from, on a real store: one of `owner` on the free house's box at `door`. */
function claimRead(t: TestContext, bot: Villager, owner: string, door: Position = FREE_DOOR): void {
  const data = temporaryBotData({ botId: bot.name, closeAfter: t });
  claimOn(data, owner, HOUSE, door);
  const stored = runtimeOver(data, bot.name);
  bot.runtime.queryBotData = (sql) => stored.queryBotData(sql);
}

/** Dirk with its free house: the plot it reserved for it and the box of the house, both its own rows. */
function builder() {
  const world = new World(["Dirk", "Ayla", "Mia"]);
  const dirk = villager(world, "Dirk", { door: HOST_DOOR });
  const plot = { ...plotRow(52, "home", FREE_DOOR, "Dirk"), label: FREE_PLOT_LABEL };
  hold(dirk, plot, { regionId: 53, label: "house", owner: "Dirk", ...HOUSE, landId: 1, dimension: "overworld" });
  dirk.memory.villageFree = { houses: [house()], ended: [] };
  return { world, dirk };
}

/** Mia, a member beside Dirk, holding the free house's row from Dirk's card. */
async function member() {
  const world = new World(["Mia", "Dirk", "Ayla"]);
  const mia = villager(world, "Mia", { door: MIA_DOOR });
  hold(mia, { ...plotRow(50, "home", HOST_DOOR, "Dirk", { village: true }), landId: 1 });
  world.board.tell("Dirk", "Mia", freeCard());
  await mia.controller.atStatus(mia.snapshot());
  assert.deepEqual(plotsAt(mia), [["Dirk", true]], "the scene: it holds the builder's row");
  return { world, mia };
}

/** The plot rows centred on the free house's door: owner and village flag. */
const plotsAt = (bot: Villager) => bot.runtime.areas.filter((area) => area.plot !== undefined && sameCentre(area.plot.centre, FREE_DOOR)).map((area) => [area.owner, area.village === true]);
const boxRows = (bot: Villager) => bot.runtime.areas.filter((area) => area.plot === undefined).map((area) => area.owner);
const requests = (bot: Villager) => bot.runtime.submitted.map((call) => call.tool).filter((tool) => tool === "protect_region" || tool === "unprotect_region");
/** The bot's notes of `kind`, in the order it saved them. */
const notesOf = <K extends Villager["notes"][number]["kind"]>(bot: Villager, kind: K) =>
  bot.notes.filter((note): note is Extract<Villager["notes"][number], { kind: K }> => note.kind === kind);

/** The house is the claimer's: its village home holds the door, the builder's rows are gone, the house is free no more. */
function assertHandedOver(bot: Villager, claimer: string): void {
  assert.deepEqual(plotsAt(bot), [[claimer, true]]);
  assert.deepEqual(boxRows(bot), [], "no box of the builder's is left");
  assert.deepEqual(bot.memory.villageFree, { houses: [], ended: [{ ended: FREE_DOOR, builder: "Dirk", claimedBy: claimer }] });
}

/** Nothing was asked of the store, and the house is still free. */
function assertKeptFree(bot: Villager, why: string, asked = 0): void {
  assert.deepEqual(requests(bot).slice(asked), [], why);
  assert.equal(bot.memory.villageFree.houses.length, 1, why);
}

/** Each way a claim reaches the builder: the claimer's card, or a claim read at the door with no card. */
const WORDS = [
  { word: "the claimer's card", claimer: "Ayla", hear: (_t: TestContext, { world }: ReturnType<typeof builder>) => world.board.tell("Ayla", "Dirk", claimerCard()) },
  { word: "a bot's claim read at the door", claimer: "Ayla", hear: (t: TestContext, { dirk }: ReturnType<typeof builder>) => claimRead(t, dirk, "Ayla") },
  { word: "a player's claim read at the door", claimer: "Steve", hear: (t: TestContext, { dirk }: ReturnType<typeof builder>) => claimRead(t, dirk, "Steve") },
] as const;

for (const { word, claimer, hear } of WORDS) {
  test(`a builder that hears ${word} releases its plot and box, writes the claimer's village home and tells the end`, async (t) => {
    const scene = builder();
    const { world, dirk } = scene;
    hear(t, scene);
    await dirk.controller.atStatus(dirk.snapshot());
    assertHandedOver(dirk, claimer);
    // A player is told no card: a claiming bot, now a member, is told the end.
    if (claimer === "Ayla") {
      const told = world.board.cardOf("Ayla", "Dirk");
      assert.deepEqual([told?.freeEnded, told?.free], [[{ ended: FREE_DOOR, builder: "Dirk", claimedBy: claimer }], undefined]);
    }
    // The next status does nothing more.
    const asked = requests(dirk).length;
    await dirk.controller.atStatus(dirk.snapshot());
    assert.equal(requests(dirk).length, asked);
  });
}

/**
 * A second box of Dirk's own (a plan that changed), the house's rows and columns but for `minX`..`maxX` on x. Its row id
 * is 2, after the fake's home plot, so it is older than the claimer's home written later.
 */
async function secondBox(dirk: Villager, minX: number, maxX: number): Promise<void> {
  const stored = await dirk.runtime.protectRegion({ min: { ...HOUSE.min, x: minX }, max: { ...HOUSE.max, x: maxX }, owner: "Dirk", label: "house", reason: "test" });
  assert.ok(stored.status === "succeeded");
  dirk.memory.areas.push(stored.area);
}

/** The east edge of the home plot on the free house's door: a home plot reaches 10 each way. */
const PLOT_EAST = FREE_DOOR.x + 10;

/** The row ids the bot asked the store to release, in order. */
const released = (bot: Villager) => bot.runtime.submitted.filter((call) => call.tool === "unprotect_region").map((call) => call.input.region_id);

test("the builder releases a second box of its own on the house, which would open the house to the builder", async () => {
  const { world, dirk } = builder();
  // It shares the house's last column only, and ends on the plot's edge.
  await secondBox(dirk, HOUSE.max.x, PLOT_EAST);
  world.board.tell("Ayla", "Dirk", claimerCard());
  await dirk.controller.atStatus(dirk.snapshot());
  const onTheHouse = protectedRegionAt(dirk.runtime.areas as readonly ProtectedRegion[], "overworld", HOUSE.max.x, FREE_DOOR.y, HOUSE.min.z, "Dirk");
  assert.equal(onTheHouse?.owner, "Ayla", "the claimer's home refuses the builder on the house");
  assert.deepEqual(released(dirk), [53, 2, 52]);
  assertHandedOver(dirk, "Ayla");
});

/** Each row of the builder's name that the hand-over leaves: releasing it would open ground the claimer's home does not keep. */
const LEFT = [
  { row: "a box beside the house, sharing no block", put: ({ dirk }: ReturnType<typeof builder>) => secondBox(dirk, HOUSE.max.x + 1, PLOT_EAST) },
  { row: "a box on the house reaching one block past the home plot", put: ({ dirk }: ReturnType<typeof builder>) => secondBox(dirk, HOUSE.max.x, PLOT_EAST + 1) },
  { row: "a leveling margin", put: async ({ dirk }: ReturnType<typeof builder>) => hold(dirk, { regionId: 90, label: `${LEVELING_LABEL}9x9`, owner: "Dirk", ...HOUSE, dimension: "overworld" }) },
  { row: "a row another bot holds", put: async ({ dirk }: ReturnType<typeof builder>) => hold(dirk, { regionId: -1, holder: "Nia", label: "house", owner: "Dirk", ...HOUSE, dimension: "overworld" }) },
] as const;

for (const { row, put } of LEFT) {
  test(`a hand-over leaves ${row}`, async () => {
    const scene = builder();
    const { world, dirk } = scene;
    await put(scene);
    world.board.tell("Ayla", "Dirk", claimerCard());
    await dirk.controller.atStatus(dirk.snapshot());
    assert.deepEqual([released(dirk), plotsAt(dirk), boxRows(dirk)], [[53, 52], [["Ayla", true]], ["Dirk"]], dirk.logs.join("\n"));
  });
}

/** Each word that is no claim of this house by another. */
const NO_CLAIM: readonly { readonly why: string; readonly hear: (t: TestContext, scene: ReturnType<typeof builder>) => void }[] = [
  { why: "a claim read of the builder's own name", hear: (t, { dirk }) => claimRead(t, dirk, "dirk") },
  { why: "a claim read at another door", hear: (t, { dirk }) => claimRead(t, dirk, "Ayla", at(100, 42)) },
  { why: "a claim read while in another dimension", hear: (t, { dirk }) => { claimRead(t, dirk, "Ayla"); dirk.runtime.snapshot = { ...dirk.runtime.snapshot, dimension: "minecraft:the_nether" }; } },
  { why: "a claimer's card of another door", hear: (_t, { world }) => world.board.tell("Ayla", "Dirk", { ...claimerCard(), claimed: { door: at(100, 42) }, freeEnded: [] }) },
  { why: "a claimer's card of another dimension", hear: (_t, { world }) => world.board.tell("Ayla", "Dirk", { ...claimerCard(), dimension: "minecraft:the_nether" }) },
];

test("a word that is no claim of the house by another hands nothing over", async (t) => {
  for (const { why, hear } of NO_CLAIM) {
    const scene = builder();
    hear(t, scene);
    await scene.dirk.controller.atStatus(scene.dirk.snapshot());
    assertKeptFree(scene.dirk, why);
  }
});

test("a claim read that fails releases nothing, and the next one that answers hands the house over", async (t) => {
  const { dirk } = builder();
  claimRead(t, dirk, "Ayla");
  const answering = dirk.runtime.queryBotData;
  dirk.runtime.queryBotData = async () => { throw new Error("[BOT_DATA_UNAVAILABLE] no answer"); };
  await dirk.controller.atStatus(dirk.snapshot());
  await dirk.controller.atStatus(dirk.snapshot());
  assertKeptFree(dirk, "no claim was read");
  assert.equal(dirk.logs.filter((line) => line.includes("BOT_DATA_UNAVAILABLE")).length, 1, "said once");
  dirk.runtime.queryBotData = answering;
  await dirk.controller.atStatus(dirk.snapshot());
  assertHandedOver(dirk, "Ayla");
});

/** Each write of the store that can be refused; `refuse` returns what answers again. */
const REFUSALS = [
  { write: "release of the builder's row", refuse: (bot: Villager) => {
    const release = bot.runtime.unprotectRegion.bind(bot.runtime);
    bot.runtime.unprotectRegion = async () => ({ status: "failed", error: "[BOT_DATA_UNAVAILABLE] busy" });
    return () => { bot.runtime.unprotectRegion = release; };
  } },
  { write: "write of the claimer's home", refuse: (bot: Villager) => {
    const protect = bot.runtime.protectPlot.bind(bot.runtime);
    bot.runtime.protectPlot = async () => ({ status: "failed", error: "[BOT_DATA_UNAVAILABLE] busy" });
    return () => { bot.runtime.protectPlot = protect; };
  } },
] as const;

for (const { write, refuse } of REFUSALS) {
  test(`a refused ${write} keeps the house in the note and is tried again at the next status`, async () => {
    const { world, dirk } = builder();
    world.board.tell("Ayla", "Dirk", claimerCard());
    const answerAgain = refuse(dirk);
    await dirk.controller.atStatus(dirk.snapshot());
    assert.equal(dirk.memory.villageFree.houses.length, 1);
    assert.ok(dirk.logs.some((line) => line.includes("busy")), dirk.logs.join("\n"));
    answerAgain();
    await dirk.controller.atStatus(dirk.snapshot());
    assertHandedOver(dirk, "Ayla");
  });
}

test("a claimer's home that cannot be written at all is logged and leaves the other cards written", async (t) => {
  const { world, dirk } = builder();
  claimRead(t, dirk, "Steve");
  hold(dirk, plotRow(60, "home", at(79, 0), "Mia", { village: true }));
  world.board.tell("Mia", "Dirk", cardOf("Mia", { plots: [{ kind: "farm", centre: at(79, -17), owner: "Mia" }] }));
  const protect = dirk.runtime.protectPlot.bind(dirk.runtime);
  dirk.runtime.protectPlot = async (request) => {
    if (request.owner === "Steve") throw new Error("[INVALID_ARGUMENT] owner too long");
    return protect(request);
  };
  await dirk.controller.atStatus(dirk.snapshot());
  assert.ok(dirk.runtime.areas.some((area) => area.plot?.kind === "farm" && area.owner === "Mia"), dirk.logs.join("\n"));
  assert.ok(dirk.logs.some((line) => line.includes("owner too long")), dirk.logs.join("\n"));
  assert.equal(dirk.memory.villageFree.houses.length, 1);
});

test("a third member replaces the builder's row by the claimer's once, whether it hears the claimer's card or reads the claim", async (t) => {
  for (const word of ["card", "claim read"] as const) {
    const { world, mia } = await member();
    const before = requests(mia).length;
    if (word === "card") world.board.tell("Ayla", "Mia", claimerCard());
    else claimRead(t, mia, "Ayla");
    for (const _round of [1, 2, 3]) await mia.controller.atStatus(mia.snapshot());
    assertHandedOver(mia, "Ayla");
    assert.deepEqual(requests(mia).slice(before), ["unprotect_region", "protect_region"], word);
  }
});

test("a third member that reads the builder's own name at the door keeps the house free", async (t) => {
  const { mia } = await member();
  const before = requests(mia).length;
  claimRead(t, mia, "dirk");
  await mia.controller.atStatus(mia.snapshot());
  assertKeptFree(mia, "the builder's own name", before);
});

test("the builder's card told before the claim writes no row back and lists the house no more", async () => {
  const { world, mia } = await member();
  world.board.tell("Ayla", "Mia", claimerCard());
  await mia.controller.atStatus(mia.snapshot());
  const before = requests(mia).length;
  // Told again with something new, so it is applied anew.
  world.board.tell("Dirk", "Mia", { ...freeCard(), tastes: { loves: ["building"], likes: [], dislikes: [], hates: [] } });
  await mia.controller.atStatus(mia.snapshot());
  await mia.controller.atStatus(mia.snapshot());
  assert.deepEqual(requests(mia).slice(before), []);
  assertHandedOver(mia, "Ayla");
});

test("the builder's remembered free house says who claimed it, in what it keeps and saves", async () => {
  const { world, dirk } = builder();
  dirk.memory.places.push({ name: `the ${TEMPLATE.kind} you built, free for a newcomer`, detail: "a house", house: { ...house(), owner: "Dirk", dimension: DIM, as: "free" } });
  world.board.tell("Ayla", "Dirk", claimerCard());
  await dirk.controller.atStatus(dirk.snapshot());
  const renamed = `the ${TEMPLATE.kind} you built, claimed by "Ayla"`;
  assert.deepEqual(dirk.memory.places.map((place) => place.name), [renamed]);
  assert.deepEqual(notesOf(dirk, "place").map((note) => note.place.name), [renamed]);
});

test("who claimed a house, and that its builder told it, are kept in the note across a restart", async () => {
  const { world, dirk } = builder();
  world.board.tell("Ayla", "Dirk", claimerCard());
  await dirk.controller.atStatus(dirk.snapshot());
  const recalled = (bot: Villager) => recall([memoryNote(notesOf(bot, "village_places").at(-1)!).context], RECALL_LIMITS).villageFree;
  assert.deepEqual(recalled(dirk).ended, [{ ended: FREE_DOOR, builder: "Dirk", claimedBy: "Ayla" }]);
  const { mia } = await member();
  assert.deepEqual(recalled(mia).houses.map((kept) => kept.toldByBuilder), [true]);
});
