// The normal house offer and moving in (spec 2026-12-24-small-homes D4): which houses are offered, where, and the words.
import test from "node:test";
import assert from "node:assert/strict";
import { NORMAL_HOUSE_MAX, OFFER_KEPT_MS, moveInLine, moveInOf, noHouseLine, normalHouseOffer, oldBedOf, offerLine, pickOffers, type NormalHouseRead, type OfferCandidate, type OfferSource } from "./normal-house-offer.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { AgentMemory } from "./agent-memory.ts";
import { others } from "./agent-fixtures.test.ts";
import { pickOwnObjective } from "./own-objective.ts";
import { newWork } from "./work.ts";
import { plotBox, plotGap, sharedSide } from "../../../src/world/plots.ts";
import { Agent } from "../agent.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { billOfMaterials, DIG_ROLE } from "../building/blueprint.ts";
import { houseBox } from "../building/house-site.ts";
import { planTemplate, siteAt } from "../building/plan.ts";
import { stageCells } from "../building/stage-progress.ts";
import { FixedGameData } from "../gathering/fixed-game-data.ts";
import { housesOf, starterFor, templateFor, TEMPLATES } from "../building/templates.ts";
import { homeLand, ownPlots } from "../land/plots.ts";
import { sideOf } from "../land/places.ts";
import { LandSurvey } from "../land/survey.ts";
import { GameFacts } from "./game-facts.ts";
import { caringFor } from "./house-opportunities.ts";
import type { SkillContext } from "../skills.ts";
import type { GoalInput, HomeRecord } from "../mind.ts";
import type { BotSnapshot, Position, SignClaimFact } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { contextFor, refusedBuild, standsAsTemporary } from "../skills/skill-fixtures.test.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";

const cand = (id: string, family: string, missing: readonly string[] | null, short = missing?.length ?? 0): OfferCandidate => ({ id, family, missing, short });

test("at most two houses qualify (the style's family first, then fewest short, then id); none: the best one, the same order; a failed read is not named and not complete", () => {
  assert.equal(NORMAL_HOUSE_MAX, 2);
  const cases: [OfferCandidate[], readonly string[], string | null, boolean][] = [
    // The other family sorts first by id and the fuller house is short of more: neither is named.
    [[cand("adobe-pueblo", "north-america", [], 0), cand("medieval-large", "europe", [], 5), cand("medieval-medium", "europe", [], 0), cand("medieval-small", "europe", [], 0), cand("modern-small", "modern", [], 0)], ["medieval-medium", "medieval-small"], null, true],
    [[cand("adobe-pueblo", "north-america", ["sand"], 0), cand("medieval-alpha", "europe", ["sand"], 3), cand("medieval-zeta", "europe", ["glass_pane"], 1)], [], "medieval-zeta", true],
    [[cand("medieval-small", "europe", null)], [], null, false],
    [[cand("medieval-small", "europe", null), cand("medieval-medium", "europe", [], 0)], ["medieval-medium"], null, false],
    [[cand("medieval-small", "europe", null), cand("medieval-medium", "europe", ["sand"], 1)], [], "medieval-medium", false],
  ];
  for (const [candidates, qualifying, best, complete] of cases) {
    const picked = pickOffers(candidates, "europe");
    assert.deepEqual([picked.qualifying.map((offer) => offer.id), picked.best?.id ?? null, picked.complete], [qualifying, best, complete], candidates.map((candidate) => candidate.id).join());
  }
  assert.equal(noHouseLine(cand("medieval-zeta", "europe", ["glass_pane"], 1)), "no normal house can be had from what you know yet: medieval-zeta still lacks glass_pane, not seen near: explore");
});

test("the offer line names each house with what it needs and its step, says a new land works elsewhere, and without a spot says no 'beside your land'", () => {
  const one = { id: "medieval-small", materials: ["cobblestone", "oak_planks"], step: `{"skill":"build"}` };
  const small = `medieval-small (needs cobblestone, oak_planks: all can be got from what you carry, keep at home, know of or can make): {"skill":"build"}`;
  assert.equal(offerLine([one]), `you can build your normal house beside your land: ${small}; anywhere else clear also works and starts a new land`);
  assert.equal(offerLine([one, { ...one, id: "medieval-medium" }]), `you can build your normal house beside your land: ${small}, or ${small.replace("medieval-small", "medieval-medium")}; anywhere else clear also works and starts a new land`);
  assert.equal(offerLine([one], false), `you can build your normal house: ${small}; anywhere else clear also works and starts a new land`);
});

test("moving in names the finished house, its position and the set_home step", () => {
  assert.equal(moveInLine("medieval-small", { x: 4, y: 64, z: -9 }), `your medieval-small stands at 4 64 -9: {"skill":"set_home"} there makes it your home`);
});

const DOOR: Position = { x: 0, y: 64, z: 0 };

/** A memory whose home is a small home (the europe starter) with its door and sign, and no other house. */
function smallHomeMemory(runtime = new FakeRuntime()): AgentMemory {
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const starter = starterFor("europe")!;
  const home: HomeRecord = { name: "your home", door: DOOR, facing: "north", dimension: "overworld", min: { x: -1, y: 63, z: -1 }, max: { x: 1, y: 70, z: 1 }, house: { template: starter.id, family: starter.family, door: DOOR, facing: "north", materials: {}, starter: true, hung: true } };
  memory.home = home;
  return memory;
}

const normal = (id: string, door: Position, extra: Partial<NonNullable<HomeRecord["house"]>> = {}) => ({ name: `the ${id} house you built`, detail: "a house", own: true as const, house: { template: id, family: "europe", door, facing: "north" as const, materials: {}, ...extra } });

test("moving in names a finished normal house of hers, whatever its materials, by its template id; a starter is none, and a home that is no starter moves nowhere", () => {
  const starter = starterFor("europe")!;
  const at = { x: 20, y: 64, z: 20 };
  const medium = { kind: "medieval-medium", at };
  // A substituted window (`air`) makes the house temporary to the swap skills, but it is finished. A classic house is
  // remembered by its size and style only.
  const classic = { name: "the medium medieval house you built", detail: "a house", own: true as const, house: { size: "medium" as const, style: "medieval" as const, door: at, facing: "north" as const, materials: {} } };
  const cases: [string, Parameters<AgentMemory["learnPlace"]>[0], Partial<NonNullable<HomeRecord["house"]>>, typeof medium | null][] = [
    ["substituted", normal("medieval-medium", at, { materials: { window: "air" } }), {}, medium],
    ["classic", classic, {}, medium],
    ["starter", normal(starter.id, at, { starter: true }), {}, null],
    ["home no starter", normal("medieval-medium", at), { template: "medieval-medium", starter: false }, null],
  ];
  for (const [name, place, homeHouse, expected] of cases) {
    const memory = smallHomeMemory();
    memory.learnPlace(place);
    assert.deepEqual(moveInOf(memory, { ...memory.home!, house: { ...memory.home!.house, ...homeHouse } }), expected, name);
  }
});

/** A bot moved into a finished normal house 20 blocks from its small home, which still stands. */
function movedMemory(): { memory: AgentMemory; small: Position } {
  const memory = smallHomeMemory();
  const starter = starterFor("europe")!;
  const small = memory.home!.door;
  memory.learnPlace(normal(starter.id, small, { starter: true }));
  const door = { x: 20, y: 64, z: 20 };
  memory.learnPlace(normal("medieval-medium", door));
  memory.home = { ...memory.home!, door, house: { template: "medieval-medium", family: "europe", door, facing: "north", materials: {} } };
  return { memory, small };
}

/** A cell of the floor inside the small home built at `door` facing north. */
const inSmallHome = (door: Position): Position => ({ x: door.x, y: door.y, z: door.z + 1 });

test("the old bed: moved into the normal house with the respawn point still a bed in the small home; else nothing", () => {
  const { memory, small } = movedMemory();
  const bed = { kind: "bed" as const, position: inSmallHome(small), distance: 28 };
  const at = (respawn: BotSnapshot["respawn"], home = memory.home) => oldBedOf(memory, home, { respawn, bedItem: "white_bed", inventory: [] });
  assert.deepEqual(at(bed), { at: small, kind: "medieval-medium", item: "white_bed", carried: false });
  assert.deepEqual(oldBedOf(memory, memory.home, { respawn: bed, inventory: [{ name: "red_bed", count: 1, families: ["bed"] }] }), { at: small, kind: "medieval-medium", item: null, carried: true }, "no bed it could craft, one carried");
  for (const [name, respawn] of [
    ["in the new house", { ...bed, position: { x: 20, y: 64, z: 21 } }],
    ["world spawn", { ...bed, kind: "world_spawn" as const }],
    ["last wake", { ...bed, kind: "last_wake" as const }],
    ["a bed outside both houses", { ...bed, position: { x: 60, y: 64, z: 60 } }],
    ["none", null],
  ] as const) assert.equal(at(respawn), null, name);
  assert.equal(at(bed, smallHomeMemory().home), null, "the home is still the small one");
  assert.equal(at(bed, null), null, "no home");
});

/** The footprint the offered houses cover from their door, as a step with no facing builds them (north). */
const FOOTPRINT = (() => {
  const cells = housesOf(TEMPLATES).flatMap((template) => planTemplate(template, { door: { x: 0, y: 0, z: 0 }, facing: "north" }).batches.flat());
  return houseBox(cells);
})();

/** Every item any offered house is built of, plenty of each: all of them are supplied from what is carried. */
const EVERYTHING = [...new Set(housesOf(TEMPLATES).flatMap((template) => planTemplate(template, { door: DOOR, facing: "north" }).bill.map((line) => line.item)))].map((name) => ({ name, count: 5000 }));

interface SmallHomeBot {
  readonly runtime: FakeRuntime;
  readonly memory: AgentMemory;
  readonly source: OfferSource;
  offer(signed?: boolean): Promise<NormalHouseRead | null>;
}

/** A bot at its small home (door and sign hung, on its 9 x 9 plot) on flat ground, carrying `inventory`. */
async function atSmallHome(inventory: BotSnapshot["inventory"] = EVERYTHING): Promise<SmallHomeBot> {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -2.5 }, inventory };
  const reserved = await runtime.protectPlot({ kind: "home", centre: DOOR, label: "home", reason: "Keep my home.", small: true });
  assert.equal(reserved.status, "succeeded");
  const memory = smallHomeMemory(runtime);
  const source: OfferSource = { runtime, memory, self: "self", family: "europe", data: new FixedGameData(), landSurvey: new LandSurvey() };
  return { runtime, memory, source, offer: async (signed = true) => normalHouseOffer(source, await runtime.status(), memory.home!, signed) };
}

interface Step { readonly skill: string; readonly template: string; readonly own: boolean; readonly x?: number; readonly y?: number; readonly z?: number; readonly materials?: Record<string, string> }
const stepOf = (read: NormalHouseRead | null): Step => {
  assert.ok(read !== null && read.qualifying.length > 0, `a house is offered: ${JSON.stringify(read)}`);
  return JSON.parse(read.qualifying[0]!.step) as Step;
};
const spotOf = (read: NormalHouseRead | null): Position => {
  const { x, y, z } = stepOf(read);
  assert.ok(x !== undefined && y !== undefined && z !== undefined, `the step carries a place: ${JSON.stringify(read?.qualifying[0])}`);
  return { x, y, z };
};
/** The columns the offered houses would cover with their door at `spot`. */
const covers = (spot: Position, x: number, z: number): boolean => x >= spot.x + FOOTPRINT.min.x && x <= spot.x + FOOTPRINT.max.x && z >= spot.z + FOOTPRINT.min.z && z <= spot.z + FOOTPRINT.max.z;

test("the offered home plot touches the small home's and overlaps none, at the ground the survey judged", async () => {
  const bot = await atSmallHome();
  const read = await bot.offer();
  const spot = spotOf(read);
  assert.equal(read!.beside, true);
  const box = plotBox("home", spot);
  const small = plotBox("home", DOOR, true);
  assert.equal(plotGap(box, small), 0);
  assert.ok(sharedSide(box, small) >= 4, `shared side ${sharedSide(box, small)}`);
  assert.equal(spot.y, 64, "the feet cell over the flat ground");
});

test("water at the nearest spot and another's claim on the next: the third is named", async () => {
  const first = spotOf(await (await atSmallHome()).offer());
  // Water in the column at the far side of the first spot's footprint: the next spot's footprint is clear of it.
  const water = { x: first.x, z: first.z + FOOTPRINT.max.z };
  const wet = (runtime: FakeRuntime) => runtime.world.set(`${water.x},63,${water.z}`, "water");
  const second = await atSmallHome();
  wet(second.runtime);
  const next = spotOf(await second.offer());
  assert.notDeepEqual(next, first);
  assert.equal(covers(next, water.x, water.z), false, `${JSON.stringify(next)} still covers the water`);
  const third = await atSmallHome();
  wet(third.runtime);
  third.memory.claims.push({ owner: "Tom", kind: "structure", pending: false, dimension: "overworld", min: { x: next.x, y: 64, z: next.z }, max: { x: next.x, y: 66, z: next.z }, sign: { x: next.x, y: 65, z: next.z }, lines: ["Tom"] });
  const last = spotOf(await third.offer());
  assert.equal(covers(last, water.x, water.z), false);
  assert.equal(covers(last, next.x, next.z), false, `${JSON.stringify(last)} still covers the claim at ${JSON.stringify(next)}`);
});

test("no spot the survey keeps covers water or lava", async () => {
  const first = spotOf(await (await atSmallHome()).offer());
  for (const liquid of ["water", "lava"]) {
    const bot = await atSmallHome();
    const wet = { x: first.x, z: first.z + FOOTPRINT.max.z };
    bot.runtime.world.set(`${wet.x},63,${wet.z}`, liquid);
    await bot.offer();
    const landId = homeLand(ownPlots(await bot.runtime.protectedRegions(), "self", "overworld"), DOOR)[0]!.landId;
    const spots = bot.source.landSurvey!.spotsByWork("home", landId, DOOR);
    assert.ok(spots.length > 0, `${liquid}: the survey keeps spots`);
    assert.deepEqual(spots.filter((spot) => covers(spot, wet.x, wet.z)), [], liquid);
  }
});

/** The offered step run as a build, with the offer's own survey; `extra` is what the build meets that the offer did not. */
async function buildOffered(bot: SmallHomeBot, step: Step, extra: Partial<SkillContext> = {}) {
  return runStep({ ...step, structure: "house" } as never, { ...skillsFor(bot), landSurvey: bot.source.landSurvey, ...extra });
}

/** The bot's home plot, the plot every offered place lies beside. */
const homePlot = async (bot: SmallHomeBot) => homeLand(ownPlots(await bot.runtime.protectedRegions(), "self", "overworld"), DOOR)[0]!;

/** Whether the survey holds the place or places a door at `spot` lies in. */
const heldAt = async (bot: SmallHomeBot, spot: Position) => bot.source.landSurvey!.heldSpot("home", [await homePlot(bot)], spot);

test("a build refused for its place holds that place as a whole: the next offer is on another side of the home, even within the kept 60 s", async () => {
  const claimAt = (spot: Position): SignClaimFact => ({ owner: "Tom", kind: "structure", pending: false, dimension: "overworld", min: spot, max: { ...spot, y: spot.y + 2 }, sign: spot, lines: ["Tom"] });
  const cases: [string, (bot: SmallHomeBot, spot: Position) => Partial<SkillContext>, RegExp][] = [
    ["another's claim", (_bot, spot) => ({ claims: [claimAt(spot)] }), /claimed by a sign/u],
    ["the store's refusal of the home plot", (bot) => {
      bot.runtime.protectPlot = async () => ({ status: "failed", error: "that ground is another's" });
      return {};
    }, /could not reserve the home plot/u],
  ];
  for (const [name, meets, words] of cases) {
    const bot = await atSmallHome();
    const step = stepOf(await bot.offer());
    const first = spotOf(await bot.offer());
    const refused = await buildOffered(bot, step, meets(bot, first));
    assert.match(refused.status === "failed" ? refused.detail : refused.status, words, name);
    const home = await homePlot(bot);
    assert.notEqual(sideOf(home, spotOf(await bot.offer())), sideOf(home, first), name);
  }
});

test("a rustic-medium build refused on a standing home holds that spot: the next offer does not name it, even within the kept 60 s", async () => {
  const bot = await atSmallHome();
  const first = spotOf(await bot.offer());
  // The walls of a rustic-medium house stand at the offered spot (the walls at the door's two heights, as the build reads them).
  const medium = templateFor("rustic-medium")!;
  for (const cell of planTemplate(medium, siteAt(first, null, "north")).cells) {
    if ((cell.y === first.y || cell.y === first.y + 1) && cell.role !== DIG_ROLE) bot.runtime.world.set(`${cell.x},${cell.y},${cell.z}`, "cobblestone");
  }
  const offered = stepOf(await bot.offer());
  const refused = await buildOffered(bot, { ...offered, template: medium.id, x: first.x, y: first.y, z: first.z });
  assert.match(refused.status === "failed" ? refused.detail : refused.status, /a house already stands at/u);
  assert.notDeepEqual(spotOf(await bot.offer()), first);
});

test("a site that cannot be levelled without a platform in the air is held, whatever the y the step named", async () => {
  const bot = await atSmallHome();
  const step = stepOf(await bot.offer());
  const first = spotOf(await bot.offer());
  const refused = await buildOffered(bot, { ...step, y: first.y + 40 });
  assert.match(refused.status === "failed" ? refused.detail : refused.status, /platform in the air/u);
  assert.equal(await heldAt(bot, first), true);
});

/** The tools a levelling takes, beside every block of every house. */
const WITH_TOOLS = [...EVERYTHING, ...["stone_pickaxe", "stone_shovel", "stone_axe"].map((name) => ({ name, count: 1 }))];

/** A block standing in the site's box, so the site has a levelling batch to run. */
const rockAt = (bot: SmallHomeBot, spot: Position) => bot.runtime.world.set(`${spot.x},65,${spot.z}`, "stone");

test("ground claimed after the site's check is refused by the levelling, and held", async () => {
  const bot = await atSmallHome();
  const step = stepOf(await bot.offer());
  const first = spotOf(await bot.offer());
  const protect = bot.runtime.protectRegion.bind(bot.runtime);
  // Another's area appears once the house box is protected: between the site's check and its levelling.
  bot.runtime.protectRegion = async (request) => {
    const answer = await protect(request);
    await protect({ min: first, max: first, label: "theirs", reason: "theirs", owner: "Tom" });
    return answer;
  };
  const refused = await buildOffered(bot, step);
  assert.match(refused.status === "failed" ? refused.detail : refused.status, /overlaps protected area.*given up/u);
  assert.equal(await heldAt(bot, first), true);
});

test("a site given up for a cell refused twice is held: the next offer is on another side of the home", async () => {
  const bot = await atSmallHome();
  const step = stepOf(await bot.offer());
  const first = spotOf(await bot.offer());
  const refuseCell = () => { bot.runtime.failNext.build_structure = refusedBuild([{ ...first, y: first.y - 1, detail: "policy" }]); };
  refuseCell();
  await buildOffered(bot, step);
  assert.equal(await heldAt(bot, first), false, "one refusal keeps the house for a resume");
  refuseCell();
  const given = await buildOffered(bot, step);
  assert.match(given.status === "failed" ? given.detail : given.status, /refused at the same cell/u);
  const home = await homePlot(bot);
  assert.notEqual(sideOf(home, spotOf(await bot.offer())), sideOf(home, first));
});

test("a read that fails after a refusal keeps the refusal, and the house noted for a resume", async () => {
  const lost = async (): Promise<never> => { throw new Error("[MCP_CALL_FAILED] the body is gone"); };
  const bot = await atSmallHome(WITH_TOOLS);
  const step = stepOf(await bot.offer());
  const first = spotOf(await bot.offer());
  rockAt(bot, first);
  bot.runtime.failNext.build_structure = { error: "[NAVIGATION_NO_PATH] no path", effect: () => { bot.runtime.blocksIn = lost; } };
  const levelled = await buildOffered(bot, step);
  assert.match(levelled.status === "failed" ? levelled.detail : levelled.status, /could not prepare the site/u);
  assert.notEqual(bot.memory.building.unfinished, null);

  const other = await atSmallHome();
  const offered = stepOf(await other.offer());
  other.runtime.protectPlot = async () => {
    other.runtime.protectedRegions = lost;
    return { status: "failed", error: "that ground is another's" };
  };
  const reserved = await buildOffered(other, offered);
  assert.match(reserved.status === "failed" ? reserved.detail : reserved.status, /could not reserve the home plot/u);
});

test("a failed walk, missing blocks, a levelling that fails on good ground and a stop hold nothing: the place itself was not refused", async () => {
  const stopped = new AbortController();
  stopped.abort();
  const midway = new AbortController();
  const cases: [string, BotSnapshot["inventory"], (bot: SmallHomeBot, spot: Position) => Partial<SkillContext>, RegExp][] = [
    ["walk", EVERYTHING, (bot) => {
      bot.runtime.failNext.navigate = { error: "[NAVIGATION_NO_PATH] no path" };
      return {};
    }, /could not reach the site/u],
    ["missing blocks", EVERYTHING, (bot) => {
      bot.runtime.snapshot = { ...bot.runtime.snapshot, inventory: [] };
      return {};
    }, /missing/u],
    ["a levelling that fails on flat ground", WITH_TOOLS, (bot, spot) => {
      rockAt(bot, spot);
      bot.runtime.failNext.build_structure = { error: "[NAVIGATION_NO_PATH] no path" };
      return {};
    }, /could not prepare the site/u],
    ["stop before", EVERYTHING, () => ({ signal: stopped.signal }), /stopped/u],
    ["stop in the levelling", WITH_TOOLS, (bot, spot) => {
      rockAt(bot, spot);
      bot.runtime.failNext.build_structure = { error: "[ABORTED] stopped", effect: () => midway.abort() };
      return { signal: midway.signal };
    }, /stopped/u],
  ];
  for (const [name, inventory, meets, words] of cases) {
    const bot = await atSmallHome(inventory);
    const step = stepOf(await bot.offer());
    const first = spotOf(await bot.offer());
    const result = await buildOffered(bot, step, meets(bot, first));
    assert.match(result.status === "failed" ? result.detail : result.status, words, name);
    assert.equal(await heldAt(bot, first), false, name);
    assert.equal(bot.runtime.failNext.build_structure, undefined, `${name}: the scripted failure was met`);
  }
});

test("the second call within 60 s reads nothing, and at 60 s the offer is read again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const bot = await atSmallHome();
  const calls: string[] = [];
  const snapshot = await bot.runtime.status();
  const counted = new Proxy(bot.runtime, {
    get(target, key) {
      const member: unknown = Reflect.get(target, key, target);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => { calls.push(String(key)); return (member as (...inner: unknown[]) => unknown).apply(target, args); };
    },
  });
  const source = { ...bot.source, runtime: counted };
  const first = await normalHouseOffer(source, snapshot, bot.memory.home!, true);
  assert.ok(calls.includes("protectedRegions") && calls.includes("surfaceIn"), `the first call reads: ${calls.join()}`);
  await clock.advance(OFFER_KEPT_MS - 1);
  calls.length = 0;
  assert.deepEqual(await normalHouseOffer(source, snapshot, bot.memory.home!, true), first);
  assert.equal(calls.length, 0, calls.join());
  await clock.advance(1);
  await normalHouseOffer(source, snapshot, bot.memory.home!, true);
  assert.ok(calls.includes("protectedRegions"), "read again at 60 s");
});

test("far from home a place beside the land is still named from the judge made near, and no ground is read from there", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const bot = await atSmallHome();
  await bot.offer();
  // The ground changed since the judge: its counts are stale, as after a step that moves ground.
  bot.source.landSurvey!.invalidate();
  bot.runtime.snapshot = { ...bot.runtime.snapshot, position: { x: 400.5, y: 64, z: 400.5 } };
  const surfaceIn = bot.runtime.surfaceIn.bind(bot.runtime);
  let ground = 0;
  bot.runtime.surfaceIn = (min, max) => {
    ground += 1;
    return surfaceIn(min, max);
  };
  await clock.advance(OFFER_KEPT_MS);
  const far = spotOf(await bot.offer());
  assert.equal(plotGap(plotBox("home", far), plotBox("home", DOOR, true)), 0, JSON.stringify(far));
  assert.equal(ground, 0);
});

test("houses whose bill is in the home's chest are offered with nothing carried or seen", async () => {
  const bot = await atSmallHome([]);
  const items = EVERYTHING.map(({ name }) => ({ item: name, count: 5000 }));
  bot.runtime.containers = [{ x: 1, y: 64, z: 1, blockName: "chest", slotCount: 54, usedSlots: items.length, items }];
  bot.memory.setHome(bot.memory.home!);
  await bot.memory.refreshHome(bot.runtime, await bot.runtime.status(), monotonicNow());
  assert.ok(stepOf(await bot.offer()));
});

test("no offer without the door and sign or with a house unfinished, and nothing is read for it; none either when the supply read fails", async () => {
  const bot = await atSmallHome();
  bot.runtime.protectedRegions = async () => assert.fail("nothing is read");
  assert.equal(await bot.offer(false), null);
  bot.memory.building.unfinished = { kind: "small medieval house", template: "medieval-small", site: { door: { x: 40, y: 64, z: 0 }, facing: "north" }, part: 1, prepared: true };
  assert.equal(await bot.offer(), null);
  const unread = await atSmallHome([]);
  unread.runtime.seenMaterials = async () => null;
  assert.equal(await unread.offer(), null);
});

test("a window that cannot be supplied is left open in the step", async () => {
  const bot = await atSmallHome(EVERYTHING.filter(({ name }) => name !== "glass_pane"));
  const step = stepOf(await bot.offer());
  assert.equal(step.materials?.window, "air", JSON.stringify(step));
});

test("houses that all qualify are named with the one short of fewer blocks first, not in id order", async () => {
  const bot = await atSmallHome([]);
  bot.runtime.seen = Object.fromEntries(EVERYTHING.map(({ name }) => [name, { dimension: "overworld", x: 5, z: 5 }]));
  const read = await bot.offer();
  // In id order it would be medieval-medium, then medieval-small.
  assert.deepEqual(read!.qualifying.map((offer) => offer.id), ["medieval-small", "rustic-small"]);
});

/**
 * An agent at its small home with nothing carried and every bill item seen near; `goalLines` runs one goal call and returns
 * its opportunity lines. With `materials` the home is temporary in those roles and stands whole in the world.
 */
async function agentAtSmallHome(claims: readonly SignClaimFact[] = [], materials: NonNullable<HomeRecord["house"]>["materials"] = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -2.5 }, inventory: [] };
  runtime.seen = Object.fromEntries(EVERYTHING.map(({ name }) => [name, { dimension: "overworld", x: 5, z: 5 }]));
  runtime.claims = [...claims];
  runtime.blockTags = { ...runtime.blockTags, oak_sign: ["standing_signs"] };
  runtime.world.set("0,64,0", "oak_door");
  runtime.world.set("0,64,-1", "oak_sign");
  const persona = testPersona({ goal: "live well" });
  await runtime.protectPlot({ kind: "home", centre: DOOR, label: "home", reason: "Keep my home.", small: true, owner: persona.username });
  let input: GoalInput | undefined;
  const mind = scriptedMind().mind;
  mind.chooseObjective = async (value) => { input = value; return { text: "live well", purpose: null }; };
  const agent = new Agent({ persona, runtime, mind, otherAgents: others(), random: () => 0, log: () => {} });
  const home = smallHomeMemory().home!;
  agent["memory"].home = { ...home, house: { ...home.house, materials, claim: { position: { x: 0, y: 64, z: -1 }, facing: "north", attach: "ground", placed: true } } };
  if (Object.keys(materials).length > 0) standsAsTemporary(runtime, agent["memory"].home.house);
  const goalLines = async (): Promise<string> => {
    agent["stack"].length = 0;
    await pickOwnObjective(agent["ownObjective"]);
    return (input?.opportunities ?? []).map(({ text }) => text).join("\n");
  };
  return { runtime, agent, goalLines };
}

/** The first build step the lines name (its `materials` map is a nested object). */
const offeredStep = (lines: string): Step => {
  const found = /\{"skill":"build"(?:[^{}]|\{[^{}]*\})*\}/u.exec(lines);
  assert.ok(found, lines);
  return JSON.parse(found[0]) as Step;
};

/** The place the offer line's first step names. */
const linePlace = (lines: string): Position => {
  const found = /"x":(-?\d+),"y":(-?\d+),"z":(-?\d+)/u.exec(lines);
  assert.ok(found, lines);
  return { x: Number(found[1]), y: Number(found[2]), z: Number(found[3]) };
};

test("the goal prompt gets the offer at a spot the agent's own survey judged; a work call reads no supply for it", async () => {
  const { runtime, agent, goalLines } = await agentAtSmallHome();
  let supplyReads = 0;
  const seenMaterials = runtime.seenMaterials.bind(runtime);
  runtime.seenMaterials = (...args) => {
    supplyReads += 1;
    return seenMaterials(...args);
  };
  const lines = await goalLines();
  assert.match(lines, /you can build your normal house beside your land/u);
  assert.equal(linePlace(lines).y, 64);
  assert.ok(supplyReads > 0, "the goal call reads the supply");
  // A held place ends the kept offer: a work call that read the offer would read the supply again.
  agent["runner"].landSurvey.hold("home", [], { x: 99, y: 64, z: 99 });
  supplyReads = 0;
  await agent["workExtras"](newWork({ text: "gather wood", requester: null, purpose: null }), await runtime.status());
  assert.equal(supplyReads, 0);
});

test("the real house's supply does not count what is owed to a trade", async () => {
  const line = async (owed: boolean): Promise<string> => {
    const { runtime, agent, goalLines } = await agentAtSmallHome();
    // Nothing is near: every block the house takes must come from the bag.
    runtime.seen = {};
    runtime.snapshot = { ...runtime.snapshot, inventory: EVERYTHING };
    if (owed) agent["relations"]!.trades.owed = () => EVERYTHING.map(({ name, count }) => ({ item: name, count, partner: "Tom", tradeId: "t1" }));
    return (await goalLines()).split("\n").filter((text) => text.includes("normal house")).join("\n");
  };
  const offered = /"skill":"build"/u;
  assert.match(await line(false), offered);
  assert.doesNotMatch(await line(true), offered);
});

test("a house offered a moment ago is not offered again once its blocks are promised in a trade, and is once the promise is over", async () => {
  const { runtime, agent, goalLines } = await agentAtSmallHome();
  runtime.seen = {};
  runtime.snapshot = { ...runtime.snapshot, inventory: EVERYTHING };
  const house = async () => (await goalLines()).split("\n").filter((text) => text.includes("normal house")).join("\n");
  const offered = /"skill":"build"/u;
  assert.match(await house(), offered);
  agent["relations"]!.trades.owed = () => EVERYTHING.map(({ name, count }) => ({ item: name, count, partner: "Tom", tradeId: "t1" }));
  assert.doesNotMatch(await house(), offered, "all of it is owed now, within the 60 s the offer is kept");
  agent["relations"]!.trades.owed = () => [];
  assert.match(await house(), offered);
});

test("the offered house begun while a trade for its blocks is open: it stops short of the owed ones and says whom they are for", async () => {
  const bot = await atSmallHome();
  const step = stepOf(await bot.offer());
  const owed = () => EVERYTHING.filter(({ name }) => name === "oak_log").map(({ name, count }) => ({ item: name, count, partner: "Tom", tradeId: "t1" }));
  const built = await buildOffered(bot, step, { owed });
  // The stage that takes no log is built; the next one stops at the owed logs.
  assert.match("detail" in built ? built.detail : "", /the walls \(stage 2\) needs 28 oak_log \(28 oak_log you carry are owed: 5000 oak_log to Tom \(trade\)\)/u);
  const placed = bot.runtime.submitted.filter((call) => call.tool === "build_structure").map((call) => JSON.stringify(call.input));
  assert.equal(placed.some((input) => input.includes("oak_log")), false, "no owed log is placed");
});

test("the first goal call reads the sign claims before it names a place: another's claim over the nearest spot moves it", async () => {
  const nearest = linePlace(await (await agentAtSmallHome()).goalLines());
  const claim: SignClaimFact = { owner: "Tom", kind: "structure", pending: false, dimension: "overworld", min: { x: nearest.x, y: 64, z: nearest.z }, max: { x: nearest.x, y: 66, z: nearest.z }, sign: { x: nearest.x, y: 65, z: nearest.z }, lines: ["Tom"] };
  const next = linePlace(await (await agentAtSmallHome([claim])).goalLines());
  assert.equal(covers(next, nearest.x, nearest.z), false, `${JSON.stringify(next)} still covers the claim at ${JSON.stringify(nearest)}`);
});

test("the goal prompt of a bot with a finished normal house says to move in, and offers none", async () => {
  const { agent, goalLines } = await agentAtSmallHome();
  agent["memory"].learnPlace(normal("medieval-medium", { x: 20, y: 64, z: 20 }));
  const lines = await goalLines();
  assert.ok(lines.includes(moveInLine("medieval-medium", { x: 20, y: 64, z: 20 })), lines);
  assert.doesNotMatch(lines, /your normal house/u);
});

// Join review B4: while a move beside the partner is pending, or once it is made, the lines about the old land are not true.
test("a mover is offered no normal house on its old land while the partner is online, and is not told to move into a house there; the move's own house is told", async () => {
  const oldHouse = { x: 20, y: 64, z: 20 };
  const moving = (x: number, partnerOnline = true) => ({ partner: "Bruno", door: { x, y: 64, z: 20 }, partnerOnline, dimension: "overworld" });
  const cases = [
    { name: "no village", move: null, haul: undefined, forMove: false, grow: true, back: true },
    { name: "partner away", move: moving(200, false), haul: undefined, forMove: false, grow: true, back: true },
    { name: "moving", move: moving(200), haul: undefined, forMove: false, grow: false, back: false },
    // Its plot beside Bruno's, built for the move.
    { name: "moving, the house is the move's own", move: moving(41), haul: undefined, forMove: true, grow: false, back: true },
    { name: "moved, the old house a normal one", move: null, haul: oldHouse, forMove: false, grow: true, back: false },
  ] as const;
  for (const { name, move, haul, forMove, grow, back } of cases) {
    const read = async (withOldHouse: boolean) => {
      const { runtime, memory } = await atSmallHome();
      runtime.blockTags = { ...runtime.blockTags, oak_door: ["doors"] };
      runtime.world.set(`${DOOR.x},${DOOR.y},${DOOR.z}`, "oak_door");
      if (withOldHouse) memory.learnPlace(normal("medieval-medium", oldHouse, { dimension: "overworld", ...(forMove && { forMove: true as const }) }));
      const village = { opportunityFacts: () => undefined, coveredWork: () => new Set<never>(), agreedWork: () => null, pendingMove: () => move, haulNote: () => (haul === undefined ? null : { kind: "haul" as const, oldDoor: haul, carried: [], released: { doors: [], centres: [] } }) };
      const source = { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, self: "self", log: () => undefined, landSurvey: new LandSurvey(), village };
      return (await caringFor(source, await runtime.status(), 1)).needs.map((need) => need.kind);
    };
    assert.equal((await read(false)).includes("home_grow"), grow, `${name}: the normal house offer`);
    assert.equal((await read(true)).includes("home_move"), back, `${name}: the move-in line`);
  }
});

/** The skill context of a bot at its small home: what `build`, `improve_house` and `set_home` read and keep. */
function skillsFor({ runtime, memory }: Pick<SmallHomeBot, "runtime" | "memory">) {
  return contextFor(runtime, {
    self: "self", building: memory.building, remember: (place) => memory.learnPlace(place), home: () => memory.home,
    setHome: (home) => memory.setHome(home), ownHouses: () => ownHousesOf(memory.places, memory.home), ownHouse: () => memory.houseToImprove(),
  });
}

const TEMPORARY = { wall: "dirt", roof: "dirt" };
const SWAP_LINE = /your house at door 0 64 0 is temporary: wall dirt, roof dirt \(the house's own: oak_planks, oak_planks\)/u;

test("a small home waiting for its swap and offered a normal house: both lines are said, the weapon and armour needs still show, and each step runs", async () => {
  const { runtime, agent, goalLines } = await agentAtSmallHome([], TEMPORARY);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_chestplate", count: 1 }], armour: { worn: [{ slot: "torso", item: null }], carried: [{ item: "iron_chestplate", count: 1, slot: "torso" }] } };
  const lines = await goalLines();
  assert.match(lines, SWAP_LINE);
  assert.match(lines, /improving your house needs \d+ more oak_planks/u);
  assert.match(lines, /you can build your normal house beside your land/u);
  assert.match(lines, /no weapon: /u);
  assert.match(lines, /you carry iron_chestplate and wear nothing on torso/u);
  const step = offeredStep(lines);
  runtime.walkOnNavigate = true;
  runtime.placesBuiltBlocks();
  runtime.snapshot = { ...runtime.snapshot, inventory: EVERYTHING };
  const context = skillsFor({ runtime, memory: agent["memory"] });
  const built = await runStep({ ...step, structure: "house" } as never, context);
  assert.equal(built.status, "done", JSON.stringify(built));
  // The home stays the small one, and its swap is still the step's to do.
  assert.deepEqual(agent["memory"].home?.door, DOOR);
  const swapped = await runStep({ skill: "improve_house" }, context);
  assert.equal(swapped.status, "done", JSON.stringify(swapped));
  assert.deepEqual(agent["memory"].home?.house.materials, {});
});

/**
 * The offered house started from `bag`'s floor blocks and door only: it stops unfinished with its door hung, as door first
 * leaves it. Returns what the bot then has.
 */
async function begunBesideSmallHome() {
  const bot = await agentAtSmallHome([], TEMPORARY);
  const step = offeredStep(await bot.goalLines());
  const memory = bot.agent["memory"];
  bot.runtime.walkOnNavigate = true;
  bot.runtime.placesBuiltBlocks();
  const template = templateFor(step.template)!;
  const plan = planTemplate(template, { door: { x: step.x!, y: step.y!, z: step.z! }, facing: "north" });
  const floor = billOfMaterials(stageCells(plan, plan.stages[0]!));
  bot.runtime.snapshot = { ...bot.runtime.snapshot, inventory: [...floor.map(({ item, count }) => ({ name: item, count })), { name: "oak_sign", count: 1 }] };
  const context = skillsFor({ runtime: bot.runtime, memory });
  const started = await runStep({ ...step, structure: "house" } as never, context);
  assert.equal(started.status === "done" && started.goesOn, "stage 1", JSON.stringify(started));
  assert.ok(memory.building.unfinished, "the house is noted as unfinished");
  assert.equal(bot.runtime.world.get(`${step.x},${step.y},${step.z}`), template.palette.door, "its door hangs");
  return { ...bot, memory, context, template, step };
}

test("a normal house begun beside the small home, its door hung: the goal call names the unfinished house and neither offers another nor says to move in", async () => {
  const { memory, goalLines, template } = await begunBesideSmallHome();
  const lines = await goalLines();
  assert.match(lines, new RegExp(`your unfinished ${template.kind}`, "u"));
  assert.doesNotMatch(lines, /your normal house|no normal house|makes it your home|your small home has no/u);
  assert.equal(moveInOf(memory, memory.home), null);
  assert.deepEqual(memory.home?.door, DOOR, "the small home stays the home");
});

test("the small home is swapped while the normal house stands unfinished: the unfinished note, its blocks and the home are kept", async () => {
  const { runtime, memory, context, goalLines, step } = await begunBesideSmallHome();
  assert.match(await goalLines(), SWAP_LINE);
  const note = structuredClone(memory.building.unfinished);
  const beside = [...runtime.world].filter(([cell]) => Math.abs(Number(cell.split(",")[0]) - step.x!) <= 2 && Math.abs(Number(cell.split(",")[2]) - step.z!) <= 2);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 400 }] };
  const areas = runtime.areas.map((area) => area.regionId);
  const swapped = await runStep({ skill: "improve_house" }, context);
  assert.equal(swapped.status, "done", JSON.stringify(swapped));
  assert.deepEqual(areas.filter((id) => !runtime.areas.some((area) => area.regionId === id)), [], "no protected area is given up");
  assert.deepEqual(memory.building.unfinished, note);
  for (const [cell, block] of beside) assert.equal(runtime.world.get(cell), block, `the begun house's cell ${cell}`);
  assert.deepEqual(memory.home?.house.materials, {});
  assert.deepEqual(memory.home?.door, DOOR);
});

test("the offered step runs as the next build and starts the house there; set_home in it makes it the home, then neither line", async () => {
  const bot = await atSmallHome();
  bot.runtime.walkOnNavigate = true;
  const step = stepOf(await bot.offer());
  const built = await runStep({ ...step, structure: "house" } as never, skillsFor(bot));
  const door = { x: step.x, y: step.y, z: step.z };
  assert.equal(built.status, "done", JSON.stringify(built));
  assert.deepEqual(bot.memory.places.at(-1)?.house?.door, door);
  assert.equal(await bot.offer(), null, "built: no offer");
  const move = moveInOf(bot.memory, bot.memory.home);
  assert.deepEqual(move, { kind: step.template, at: door });
  bot.runtime.snapshot = { ...bot.runtime.snapshot, position: { x: step.x! + 0.5, y: step.y!, z: step.z! + 0.5 } };
  const moved = await runStep({ skill: "set_home" }, skillsFor(bot));
  assert.equal(moved.status, "done", JSON.stringify(moved));
  assert.deepEqual(bot.memory.home?.door, door);
  assert.equal(moveInOf(bot.memory, bot.memory.home), null);
  assert.equal(await bot.offer(), null, "the home is the normal house now");
});

test("with no dry spot beside the land the step carries no place; it runs as the next build where the bot stands and starts the house there", async () => {
  const bot = await atSmallHome();
  for (let x = -40; x <= 40; x += 2) for (let z = -40; z <= 40; z += 2) bot.runtime.world.set(`${x},64,${z}`, "water");
  const read = await bot.offer();
  assert.equal(read!.beside, false);
  const step = stepOf(read);
  assert.equal(step.x, undefined);
  // It has walked off to dry ground by the time it takes the step.
  bot.runtime.snapshot = { ...bot.runtime.snapshot, position: { x: 100.5, y: 64, z: 100.5 } };
  const built = await runStep({ ...step, structure: "house" } as never, skillsFor(bot));
  assert.equal(built.status, "done", JSON.stringify(built));
  const door = bot.memory.places.at(-1)!.house!.door;
  assert.ok(Math.hypot(door.x - 100, door.z - 100) <= 4, JSON.stringify(door));
});

test("a homeless bot's work question carries the house step words: 26 dirt gives them, 25 none, a requester none", async () => {
  const runtime = new FakeRuntime();
  const agent = new Agent({ persona: testPersona(), runtime, mind: scriptedMind().mind, otherAgents: others(), random: () => 0, log: () => {} });
  const workWith = async (count: number, requester: string | null = null) => {
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -2.5 }, inventory: [{ name: "dirt", count }] };
    return agent["workExtras"](newWork({ text: "build a house", requester, purpose: null }), await runtime.status());
  };
  assert.match(String((await workWith(26)).houseStep), /\{"skill":"build"/u);
  assert.equal((await workWith(25)).houseStep, undefined, "short: no words");
  assert.equal((await workWith(26, "Alex")).houseStep, undefined, "a requester: no words");
});
