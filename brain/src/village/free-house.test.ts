// Free houses (`free-house.ts`; collaboration S3 D4, plan 2026-12-23-collab-s3-warehouse Task 10): where one may stand, what
// its sign and card tell, a build cut or given up, and the end a released one passes on.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox, plotGap, sharedSide } from "../../../src/world/plots.ts";
import { signOwner } from "../../../src/world/sign-claim.ts";
import { stepSchema } from "../actions.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { planTemplate } from "../building/plan.ts";
import { templateFor, TEMPLATES } from "../building/templates.ts";
import { sideOf } from "../land/places.ts";
import { sameCentre } from "../land/plots.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import { refusedBuild } from "../skills/skill-fixtures.test.ts";
import { SMALL_MEDIEVAL_HOUSE } from "../testing.ts";
import { alone, buildCalls, builder, detail, holdsHome, homePlot, pair, recalledAfter, THEO_DOOR } from "./build-as-fixtures.test.ts";
import { freeUsage } from "./free-house.ts";
import { warehouseRoom } from "./village-site.ts";
import { AYLA_DOOR, plotRow, villager, World, type Villager } from "./village-fixtures.test.ts";

const AS_FREE = stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "free" });
const freeAt = (door: Position) => stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "free", ...door });
const signsSent = (bot: Villager): string[][] => bot.runtime.submitted.filter((call) => call.tool === "place_sign").map((call) => call.input.lines as string[]);
/** Ayla's home plots away from her own home: her free houses'. */
const freePlotsOf = (bot: Villager): ProtectedArea[] => bot.runtime.areas.filter((area) => area.plot?.kind === "home" && area.owner === bot.name && !sameCentre(area.plot.centre, AYLA_DOOR));
const cardTo = (world: World, reader: string, owner = "Ayla") => world.board.cardOf(reader, owner);
/** A builder whose sign writer gives the free lines. */
function freeBuilder(bot: Villager, extra: Partial<SkillContext> = {}) {
  return builder(bot, { templates: TEMPLATES, signLines: async () => ["Free house", "take it"], ...extra });
}

test("the free house usage is a step the schema takes; not offered, it is nothing", () => {
  const usage = freeUsage({ room: null });
  assert.equal(freeUsage(undefined), "");
  assert.equal(stepSchema.safeParse(JSON.parse(usage.slice(1, usage.indexOf("  builds")))).success, true);
});

test("a free house is beside the village land where only a small member home's 21 x 21 reaches its plot", async () => {
  const { ayla } = pair();
  for (const rows of [ayla.memory.areas, ayla.runtime.areas]) {
    const at = rows.findIndex((row) => row.owner === "Theo" && row.plot?.kind === "home");
    rows[at] = { ...rows[at]!, ...plotBox("home", THEO_DOOR, true) };
  }
  // Its plot (x 13..33, z 7..27) stops two blocks short of Theo's 9 x 9 (z -4..4) and touches no side of Ayla's plot.
  const result = await runStep(freeAt({ x: 23, y: 64, z: 17 }), freeBuilder(ayla).context);
  assert.equal(result.status, "done", detail(result));
});

// A free house is a new start's: no start check reads a move agreed after it was begun.
test("a free house begun before a move was agreed and finished beside the partner is not the house of the move", async () => {
  const { ayla } = pair();
  const done: Position[] = [];
  let agreed = false;
  const villageMove = Object.assign(Object.create(ayla.controller) as typeof ayla.controller, {
    pendingMove: () => (agreed ? { partner: "Theo", door: null, partnerOnline: true } : null),
    moveDone: (door: Position) => void done.push(door),
  });
  const { context, places } = freeBuilder(ayla, { villageMove });
  ayla.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  // South of Theo's home, so it shares a side with the partner's land.
  const beside = freeAt({ x: THEO_DOOR.x, y: 64, z: 21 });
  assert.equal((await runStep(beside, context)).status, "failed", "cut");
  agreed = true;
  const finished = await runStep(beside, context);
  assert.equal(finished.status, "done", detail(finished));
  assert.deepEqual([places.map((place) => place.house?.forMove).filter(Boolean), done], [[], []]);
});

test("a free house that stands complete says so when its build is sent again, and nothing is built", async () => {
  const { ayla } = pair();
  const { context, places } = freeBuilder(ayla);
  ayla.runtime.placesBuiltBlocks();
  const wired = { ...context, places: () => places };
  const first = await runStep(AS_FREE, wired);
  assert.equal(first.status, "done", detail(first));
  const door = places[0]!.house!.door;
  const sent = buildCalls(ayla);
  // The same step with no `as` means the same house: it must not be sent to another site either.
  for (const step of [freeAt(door), stepSchema.parse({ skill: "build", structure: "house", size: "small", ...door })]) {
    const again = await runStep(step, wired);
    assert.deepEqual([again.status, detail(again)], ["done", `the small medieval house you built at x=${door.x} y=${door.y} z=${door.z} is already finished: nothing was built`], JSON.stringify(step));
  }
  assert.equal(buildCalls(ayla), sent);
});

test("a free house under an order: its builder's own home plot beside the land, its sign's first line empty, told once built, no home", async () => {
  const { world, ayla, theo } = pair();
  const asked: unknown[] = [];
  const { context, places, homes, building } = freeBuilder(ayla, {
    requester: "Theo",
    signLines: async (input) => { asked.push([input.occasion, cardTo(world, "Theo")?.free]); return ["Free house", "take it"]; },
  });
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, position: { x: 80.5, y: 64, z: 80.5 } }; // asked from far off: the land still takes it
  const result = await runStep(AS_FREE, context);
  assert.equal(result.status, "done", detail(result));
  assert.match(detail(result), /free for a newcomer.*first line names nobody/u);
  const [plot, ...more] = freePlotsOf(ayla);
  assert.ok(plot !== undefined && more.length === 0, "one home plot more than its own");
  assert.notEqual(plotGap(plot, plotBox("home", AYLA_DOOR)), -1, "not over its own home plot");
  assert.ok([AYLA_DOOR, THEO_DOOR].some((door) => sharedSide(plot, plotBox("home", door)) >= 4), `touches the land: ${JSON.stringify(plot.min)}`);
  const door = plot.plot!.centre;
  assert.deepEqual(signsSent(ayla), [["", "Free house", "take it"]]);
  assert.equal(signOwner(signsSent(ayla)[0]!), null, "no sign claim names an owner");
  assert.deepEqual(asked, [["free", undefined]], "the free occasion, and not told before it is built");
  const card = cardTo(world, "Theo")!;
  assert.deepEqual(card.free?.map((house) => [house.builder, house.door, house.template, house.size, house.style]), [["Ayla", door, "medieval-small", "small", "medieval"]]);
  assert.ok(card.free![0]!.min.x <= door.x && card.free![0]!.max.x >= door.x, "the box of the house");
  assert.ok(card.houses.some((house) => house.owner === "Ayla" && sameCentre(house.door, door)), "listed in houses");
  assert.equal(homes.length, 0, "never a home");
  assert.deepEqual(places.map((place) => [place.name, place.own, place.house?.as, place.house?.owner]), [["the small medieval house you built, free for a newcomer", undefined, "free", "Ayla"]]);
  assert.deepEqual(ownHousesOf(places, ayla.memory.home).map((place) => place.house?.door), [AYLA_DOOR], "set_home does not see it");
  assert.equal(building.unfinished, null);
  assert.deepEqual(ayla.built.map((event) => event.event), ["free_built"]);
  // The member keeps its plot from a card alone (no sign claims it) and tells it on; it is nobody's home door.
  await theo.controller.atStatus(theo.snapshot());
  const row = theo.memory.areas.find((area) => area.plot?.kind === "home" && area.owner === "Ayla" && sameCentre(area.plot.centre, door));
  assert.equal(row?.village, true, "the member holds the free house's plot");
  assert.deepEqual(theo.memory.villageFree.houses.map((house) => house.door), [door]);
  // The free house's row first: the card must still name Ayla's own door as Ayla's home.
  theo.memory.areas.splice(0, theo.memory.areas.length, row!, ...theo.memory.areas.filter((area) => area !== row));
  await theo.controller.startRun(theo.snapshot());
  const relayed = cardTo(world, "Ayla", "Theo")!;
  assert.deepEqual(relayed.free?.map((house) => house.door), [door], "a member passes it on");
  assert.deepEqual(relayed.houses.filter((house) => house.owner === "Ayla").map((house) => house.door), [AYLA_DOOR, door], "the free house is not told as Ayla's home");
});

test("a second free house takes another plot and both are told; no improve_house target; a restart tells both again", async () => {
  const { world, ayla } = pair();
  // Built of another wood, so a house of its own would be temporary and offered for improvement.
  const oak = [...SMALL_MEDIEVAL_HOUSE.filter((stack) => !["spruce_stairs", "spruce_slab"].includes(stack.name)), { name: "oak_stairs", count: 42 }, { name: "oak_slab", count: 7 }, { name: "oak_sign", count: 1 }];
  const { context, places } = freeBuilder(ayla, { home: () => null });
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, inventory: oak };
  const step = stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "free", materials: { roof: "oak_planks" } });
  for (const round of [1, 2]) assert.equal((await runStep(step, context)).status, "done", `build ${round}`);
  assert.equal(freePlotsOf(ayla).length, 2);
  assert.deepEqual(cardTo(world, "Theo")!.free?.map((house) => house.materials), [{ roof: "oak_planks" }, { roof: "oak_planks" }]);
  const memory = new AgentMemory({ persona: { username: "Ayla" }, log: () => {} } as never, {} as never);
  memory.places.push(...places);
  assert.equal(memory.hasOwnHome(), false);
  assert.equal(memory.houseToImprove(), null);
  const recalled = recalledAfter(ayla, null);
  const restarted = villager(world, "Ayla", { door: AYLA_DOOR });
  holdsHome(restarted, 50, "Theo", THEO_DOOR);
  restarted.memory.villageFree = recalled.villageFree;
  await restarted.controller.startRun(restarted.snapshot());
  assert.equal(cardTo(world, "Theo")!.free?.length, 2);
});

for (const row of [
  { name: "partly over the builder's own home plot", door: { x: 0, y: 64, z: 5 }, words: /overlaps your own home plot/u },
  { name: "on the builder's own home door", door: AYLA_DOOR, words: /overlaps your own home plot/u },
  { name: "away from the village land", door: { x: 0, y: 64, z: 60 }, words: /not beside your village land/u },
] as const) {
  test(`a free house named ${row.name} is refused before anything is reserved or dug`, async () => {
    const { ayla } = pair();
    const rows = ayla.runtime.areas.length;
    const result = await runStep(freeAt(row.door), freeBuilder(ayla).context);
    assert.equal(result.status, "failed", detail(result));
    assert.match(detail(result), row.words);
    assert.equal(ayla.runtime.areas.length, rows);
    assert.equal(buildCalls(ayla), 0);
  });
}

test("a free house named at x y z beside the land is built there", async () => {
  const { ayla } = pair();
  const door = { x: 0, y: 64, z: 21 };
  const result = await runStep(freeAt(door), freeBuilder(ayla).context);
  assert.equal(result.status, "done", detail(result));
  assert.deepEqual(freePlotsOf(ayla).map((plot) => plot.plot!.centre), [door]);
});

for (const row of [{ x: -18, built: false }, { x: -17, built: true }] as const) {
  test(`a free house whose plot shares ${row.built ? 4 : 3} blocks of a side with the village land ${row.built ? "is built" : "is refused"}`, async () => {
    const { ayla } = pair();
    const result = await runStep(freeAt({ x: row.x, y: 64, z: 21 }), freeBuilder(ayla).context);
    assert.equal(result.status, row.built ? "done" : "failed", detail(result));
    if (!row.built) assert.match(detail(result), /not beside your village land/u);
  });
}

test("a free house's plot is named a free house, never the builder's home, in the room line and in the refusals over it", async () => {
  const { ayla } = pair();
  const door = { x: 0, y: 64, z: 21 };
  assert.equal((await runStep(freeAt(door), freeBuilder(ayla).context)).status, "done");
  const room = warehouseRoom({ areas: ayla.runtime.areas, self: "Ayla", dimension: "minecraft:overworld", position: { x: 0.5, y: 64, z: 0.5 }, home: ayla.memory.home })!;
  assert.match(room, /of your free house\b/u);
  assert.doesNotMatch(room, /home [0-9]/u);
  const second = await runStep(freeAt(door), freeBuilder(ayla).context);
  assert.match(detail(second), /overlaps your own free house plot #/u);
  const own = await runStep(stepSchema.parse({ skill: "build", structure: "house", size: "small", own: true, x: 15, y: 64, z: 21 }), freeBuilder(ayla).context);
  assert.match(detail(own), /home plot would overlap your free house #\d+: build at least 21 blocks from its door/u);
  assert.doesNotMatch(detail(own), /improve that house/u);
});

test("a free house \"beside\": \"north\" alone takes the room's north place, as a warehouse does", async () => {
  const { ayla } = alone();
  const result = await runStep(stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "free", beside: "north" }), freeBuilder(ayla).context);
  assert.equal(result.status, "done", detail(result));
  assert.equal(sideOf(homePlot(AYLA_DOOR), freePlotsOf(ayla)[0]!.plot!.centre), "north");
});

for (const row of [
  { name: "a bot in no village", arrange: (ayla: Villager) => { const kept = ayla.memory.areas.filter((area) => area.village !== true); ayla.memory.areas.splice(0, ayla.memory.areas.length, ...kept); }, words: /in no village.*free house/u },
  { name: "a bot with its move still to make", arrange: (ayla: Villager) => ayla.controller.load({ pending: { partner: "Theo", role: "mover", door: THEO_DOOR, at: "2026-12-24T12:00:00.000Z" }, refusedBy: null }), words: /your move beside Theo is not done: a free house/u },
  { name: "a free house left unfinished elsewhere", unfinished: "minecraft:overworld", arrange: () => {}, words: /your free house is unfinished.*"as":"free"\} finishes it/u },
  { name: "a free house left unfinished in another dimension", unfinished: "minecraft:the_nether", arrange: () => {}, words: /^your free house is unfinished in the_nether: finish it there, or abandon_house gives it up$/u },
] as const) {
  test(`${row.name} is refused a new free house`, async () => {
    const { ayla } = pair();
    row.arrange(ayla);
    const { context, building } = freeBuilder(ayla);
    if ("unfinished" in row) building.unfinished = { kind: "medium medieval house", template: "medieval-medium", as: "free", site: { door: { x: 0, y: 64, z: 80 }, facing: "north" }, part: 1, owner: "Ayla", dimension: row.unfinished };
    const rows = ayla.runtime.areas.length;
    const result = await runStep(AS_FREE, context);
    assert.equal(result.status, "failed", detail(result));
    assert.match(detail(result), row.words);
    assert.equal(ayla.runtime.areas.length, rows);
    assert.equal(buildCalls(ayla), 0);
  });
}

test("a free house cut mid-build keeps its plot and is told to nobody; after a restart a build from afar finishes the same site", async () => {
  const { world, ayla } = pair();
  const stop = new AbortController();
  ayla.runtime.failNext.build_structure = { error: "cancelled", effect: () => stop.abort() };
  const first = freeBuilder(ayla, { signal: stop.signal });
  assert.notEqual((await runStep(AS_FREE, first.context)).status, "done");
  assert.equal(first.building.unfinished?.as, "free");
  const [plot] = freePlotsOf(ayla);
  assert.ok(plot !== undefined, "its plot stays");
  assert.equal(cardTo(world, "Theo")?.free, undefined);
  const again = freeBuilder(ayla);
  again.building.unfinished = recalledAfter(ayla, first.building.unfinished!).unfinished;
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, position: { x: 80.5, y: 64, z: 80.5 } };
  const done = await runStep(AS_FREE, again.context);
  assert.equal(done.status, "done", detail(done));
  assert.match(detail(done), /resumed your unfinished/u);
  assert.deepEqual(freePlotsOf(ayla).map((area) => area.regionId), [plot.regionId], "no second plot");
  assert.equal(cardTo(world, "Theo")!.free?.length, 1);
  assert.deepEqual(ayla.built.map((event) => event.event), ["free_built"]);
});

test("a free house given up with nothing standing releases its plot and tells no free house", async () => {
  const { world, ayla } = pair();
  const door = { x: 0, y: 64, z: 21 };
  const cell = planTemplate(templateFor("medieval-small")!, { door, facing: "south" }).batches[0]![0]!;
  const step = stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "free", ...door, facing: "south" });
  const { context, building } = freeBuilder(ayla);
  for (const _round of [1, 2]) {
    ayla.runtime.failNext.build_structure = refusedBuild([{ x: cell.x, y: cell.y, z: cell.z, detail: "a protected block" }]);
    await runStep(step, context);
  }
  assert.equal(building.unfinished, null);
  assert.equal(freePlotsOf(ayla).length, 0, "the plot is released");
  assert.equal(cardTo(world, "Theo")?.free, undefined);
});

/** A member that holds the free house's plot hears its end. */
async function endHeard(theo: Villager, door: Position): Promise<void> {
  await theo.controller.atStatus(theo.snapshot());
  assert.equal(theo.memory.areas.some((area) => area.plot !== undefined && sameCentre(area.plot.centre, door)), false, "the member released its row");
  assert.deepEqual(theo.memory.villageFree.houses, []);
  assert.deepEqual(theo.memory.villageFree.ended, [{ ended: door, builder: "Ayla" }]);
}

/** Ayla's finished free house, which Theo holds. */
async function freeHeldByTheo() {
  const { world, ayla, theo } = pair();
  const { context } = freeBuilder(ayla);
  await runStep(AS_FREE, context);
  const [plot] = freePlotsOf(ayla);
  await theo.controller.atStatus(theo.snapshot());
  return { world, ayla, theo, context, plot: plot!, door: plot!.plot!.centre };
}

test("a free house's plot released once the house is gone tells its end to the members; a release refused tells nothing", async () => {
  const { world, ayla, theo, context, plot, door } = await freeHeldByTheo();
  const release = stepSchema.parse({ skill: "release_area", area: plot.regionId });
  ayla.runtime.world.set(`${door.x},${door.y},${door.z}`, "oak_door");
  assert.equal((await runStep(release, context)).status, "failed");
  assert.equal(cardTo(world, "Theo")!.free?.length, 1);
  ayla.runtime.world.delete(`${door.x},${door.y},${door.z}`);
  const released = await runStep(release, context);
  assert.equal(released.status, "done", detail(released));
  assert.deepEqual(cardTo(world, "Theo")!.freeEnded, [{ ended: door, builder: "Ayla" }]);
  assert.equal(cardTo(world, "Theo")!.free, undefined);
  await endHeard(theo, door);
});

test("releasing a home plot that is no free house tells no end", async () => {
  const { world, ayla } = pair();
  const row = plotRow(70, "home", { x: 0, y: 64, z: 60 }, "Ayla");
  ayla.memory.areas.push(row);
  ayla.runtime.areas.push(row);
  const released = await runStep({ skill: "release_area", area: 70 }, freeBuilder(ayla).context);
  assert.equal(released.status, "done", detail(released));
  assert.equal(cardTo(world, "Theo")?.freeEnded, undefined);
});

test("an abandoned free house, told built while its sign was still to write, tells its end", async () => {
  const { world, ayla, theo } = pair();
  const stop = new AbortController();
  let writes = 0;
  // The sign is tried before the first stage and after each one until it stands (main's staged claim, `claimAsBuilt`),
  // then once more at the end: it fails at every stage here, and the stop comes at the end's try, with every part standing.
  const lastTry = planTemplate(templateFor("medieval-small")!, { door: AYLA_DOOR, facing: "south" }).stages.length + 2;
  const { context, building } = freeBuilder(ayla, { signal: stop.signal, signLines: async () => { writes += 1; if (writes === lastTry) stop.abort(); return ["Free house"]; } });
  ayla.runtime.failures.place_sign = "[PLACE_SIGN_FAILED] no";
  assert.equal((await runStep(AS_FREE, context)).status, "stopped");
  assert.equal(writes, lastTry, "one try before the first stage, one after each stage, one at the end");
  delete ayla.runtime.failures.place_sign;
  const door = building.unfinished!.site.door;
  assert.equal(cardTo(world, "Theo")!.free?.length, 1, "every part stands");
  await theo.controller.atStatus(theo.snapshot());
  const again = freeBuilder(ayla);
  again.building.unfinished = building.unfinished;
  const given = await runStep({ skill: "abandon_house" }, again.context);
  assert.equal(given.status, "done", detail(given));
  assert.equal(freePlotsOf(ayla).length, 0);
  await endHeard(theo, door);
});
