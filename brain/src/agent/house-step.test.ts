// Tests of the house step words a homeless bot's work question shows (spec 2026-12-27-fix-first-house, Tasks 1 and 7).
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { BodyDown } from "../body-down.ts";
import { snapshotWith, workWorst } from "../prompt-fixtures.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { AgentMemory } from "./agent-memory.ts";
import { GameFacts } from "./game-facts.ts";
import type { OpportunitySource } from "./house-opportunities.ts";
import { HOSTILE_NEAR_BLOCKS, houseStepWords, workHouseWords } from "./house-step.ts";
import type { StarterFacts } from "../caring-finders.ts";
import type { HomeSite } from "../building/site-survey.ts";
import type { Work } from "./work.ts";

const SMALL_TEMPLATE = "small-home-europe";
/** The full blocks the starter takes where the fake reads the ground under the door (26 cells, plus the ground, which is not kept). */
const FULL = 27;
const STEP = (at?: Position) => JSON.stringify({ skill: "build", template: SMALL_TEMPLATE, own: true, ...at });
const COVERED = `you carry the ${FULL} full blocks a small home takes (${FULL} usable, any kind): `;
const HERE: Position = { x: 0, y: 70, z: 0 };
const GROUND = "flat within 1, dry";
const starter = (carried: number, dig?: StarterFacts["dig"]): StarterFacts =>
  ({ template: SMALL_TEMPLATE, blocks: FULL, carried, at: null, ...(dig === undefined ? {} : { dig }) });
const dig = (blocks: number, liquid = false) => ({ blocks, layers: 1, liquid });
/** A surveyed site at `door`: flat within 1, dry, 4 of 100 columns under trees, room on 5 of 8 sides, 2 unexplored. */
const SITE = (door: Position, extra: Partial<HomeSite> = {}): HomeSite => ({ door, spread: 1, wet: 0, trees: 4, room: 5, known: 6, ...extra });

test("houseStepWords: short gives no words, with a site or without", () => {
  assert.equal(houseStepWords(starter(FULL - 1), HERE, null), undefined);
  assert.equal(houseStepWords(starter(FULL - 1), HERE, SITE({ x: 63, y: 70, z: 0 })), undefined);
});

test("houseStepWords: no dig at its own ground and no site gives no words", () => {
  assert.equal(houseStepWords(starter(FULL, null), HERE, null), undefined);
});

test("houseStepWords: no dig at its own ground: a site 63 blocks away is named with its coordinates and ground, not where the bot stands", () => {
  const at = { x: 63, y: 70, z: 0 };
  assert.equal(houseStepWords(starter(FULL, null), HERE, SITE(at)), `${COVERED}${STEP(at)} builds it at the best known spot, 63 blocks away, ${GROUND}`);
});

test("houseStepWords: a site 63 blocks away with a dig of 18 names both steps, the bot's own ground first", () => {
  const at = { x: 63, y: 70, z: 0 };
  assert.equal(houseStepWords(starter(FULL, dig(18)), HERE, SITE(at)),
    `${COVERED}${STEP()} builds it where you stand, 18 blocks to dig first, or ${STEP(at)} builds it at the best known spot, 63 blocks away, ${GROUND}`);
});

test("houseStepWords: a site 1 block away is singular; a dig of 0 adds no dig words; a wet site names its water", () => {
  const near = { x: 1, y: 70, z: 0 };
  assert.equal(houseStepWords(starter(FULL, dig(0)), HERE, SITE(near)),
    `${COVERED}${STEP()} builds it where you stand, or ${STEP(near)} builds it at the best known spot, 1 block away, ${GROUND}`);
  const wet = { x: 63, y: 70, z: 0 };
  assert.equal(houseStepWords(starter(FULL), HERE, SITE(wet, { wet: 4 })),
    `${COVERED}${STEP()} builds it where you stand, or ${STEP(wet)} builds it at the best known spot, 63 blocks away, flat within 1, water in 4 of 100 columns`);
});

test("houseStepWords: a site at the bot's own cell is built without a walk, with or without a dig", () => {
  const at = { x: 5, y: 70, z: 5 };
  assert.equal(houseStepWords(starter(FULL, dig(18)), { x: 5, y: 70, z: 5 }, SITE(at)), `${COVERED}${STEP(at)} builds it`);
  assert.equal(houseStepWords(starter(FULL, null), { x: 5, y: 70, z: 5 }, SITE(at)), `${COVERED}${STEP(at)} builds it`);
});

test("houseStepWords: the dig words of the bot's own ground: none when unknown or 0, 1 block at 1, 18 blocks at 18, liquid after", () => {
  assert.equal(houseStepWords(starter(FULL), HERE, null), `${COVERED}${STEP()} builds it where you stand`);
  assert.equal(houseStepWords(starter(FULL, dig(0)), HERE, null), `${COVERED}${STEP()} builds it where you stand`);
  assert.equal(houseStepWords(starter(FULL, dig(1)), HERE, null), `${COVERED}${STEP()} builds it where you stand, 1 block to dig first`);
  assert.equal(houseStepWords(starter(FULL, dig(18)), HERE, null), `${COVERED}${STEP()} builds it where you stand, 18 blocks to dig first`);
  assert.equal(houseStepWords(starter(FULL, dig(18, true)), HERE, null), `${COVERED}${STEP()} builds it where you stand, 18 blocks to dig first and liquid there to fill`);
});

test("houseStepWords: the distance to the site is horizontal, rounded (a height difference is not counted)", () => {
  const from = { x: 0, y: 64, z: 0 };
  assert.equal(houseStepWords(starter(FULL), from, SITE({ x: 2, y: 70, z: 1 })),
    `${COVERED}${STEP()} builds it where you stand, or ${STEP({ x: 2, y: 70, z: 1 })} builds it at the best known spot, 2 blocks away, ${GROUND}`);
  assert.equal(houseStepWords(starter(FULL), from, SITE({ x: 2, y: 70, z: 2 })),
    `${COVERED}${STEP()} builds it where you stand, or ${STEP({ x: 2, y: 70, z: 2 })} builds it at the best known spot, 3 blocks away, ${GROUND}`);
});

/** A bot's source for the step: its memory, the game facts, the fake runtime; the survey reads answer `sites` rows or none. */
function sourceFor(runtime: FakeRuntime, log: (line: string) => void = () => undefined, owed: OpportunitySource["owed"] = undefined): OpportunitySource {
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  return { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log, owed, self: "self" };
}

/** Counts every call a house step makes of the runtime: each method of the fake, bot data, blocks, ground and items alike. */
function countReads(runtime: FakeRuntime): () => number {
  let reads = 0;
  for (const key of Object.getOwnPropertyNames(FakeRuntime.prototype)) {
    const method: unknown = Reflect.get(runtime, key);
    if (key === "constructor" || typeof method !== "function") continue;
    Reflect.set(runtime, key, (...args: unknown[]) => {
      reads += 1;
      return Reflect.apply(method, runtime, args);
    });
  }
  return () => reads;
}

/** A snapshot of `inventory` in the overworld by day, standing at (0, 70, 0) unless `position` says. */
function snapshotOf(inventory: BotSnapshot["inventory"], extra: Partial<BotSnapshot> = {}): BotSnapshot {
  return { ...snapshotWith(inventory), position: { x: 0, y: 70, z: 0 }, dimension: "minecraft:overworld", clock: { phase: "day", minutesUntilChange: null }, ...extra } as BotSnapshot;
}

/** The work of a step of its own (no requester, no situation), with the given skills in the bot's reach. */
function ownWork(requester: string | null = null): Pick<Work, "objective" | "situation"> {
  // Only `requester` and `text` are read here: the rest of an objective is not needed by the words.
  return { objective: { text: "build a house", requester, purpose: null } as Work["objective"], situation: null };
}

const BUILD = ["build"];
const FULL_DIRT = [{ name: "dirt", count: FULL }];

test("workHouseWords: covered with a surveyed site names both steps, the site's coordinates and ground", async () => {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async (sql) => (sql.includes("ORDER BY") ? [[3, 2, 70, 1, 0, 4, 5, 6]] : [[2, 5]]);
  const words = await workHouseWords(sourceFor(runtime), snapshotOf(FULL_DIRT, { position: { x: 56, y: 70, z: 17 } }), ownWork(), BUILD);
  assert.equal(words, `${COVERED}${STEP()} builds it where you stand, or ${STEP({ x: 56, y: 70, z: 37 })} builds it at the best known spot, 20 blocks away, ${GROUND}`);
});

test("workHouseWords: 8 dirt is short: no words and no runtime read; a covered bag does read (the count is not blind)", async () => {
  const runtime = new FakeRuntime();
  const reads = countReads(runtime);
  assert.equal(await workHouseWords(sourceFor(runtime), snapshotOf([{ name: "dirt", count: 8 }]), ownWork(), BUILD), undefined);
  assert.equal(reads(), 0);
  const covered = new FakeRuntime();
  const coveredReads = countReads(covered);
  await workHouseWords(sourceFor(covered), snapshotOf(FULL_DIRT), ownWork(), BUILD);
  assert.ok(coveredReads() > 0, "control: a covered bag reads the runtime");
});

test("workHouseWords: a trade owing 20 of 30 dirt leaves 10 carried, short; owing 3 leaves 27, covered", async () => {
  const owing = (count: number) => () => [{ item: "dirt", count, partner: "Ayla", tradeId: "t1" }];
  const bag = snapshotOf([{ name: "dirt", count: 30 }]);
  assert.equal(await workHouseWords(sourceFor(new FakeRuntime(), () => undefined, owing(20)), bag, ownWork(), BUILD), undefined);
  assert.equal(await workHouseWords(sourceFor(new FakeRuntime(), () => undefined, owing(3)), bag, ownWork(), BUILD), `${COVERED}${STEP()} builds it where you stand`);
});

test("workHouseWords: a survey read that throws gives the words with no site", async () => {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async (sql) => {
    if (sql.includes("ORDER BY")) throw new Error("survey");
    return [];
  };
  const words = await workHouseWords(sourceFor(runtime), snapshotOf(FULL_DIRT), ownWork(), BUILD);
  assert.equal(words, `${COVERED}${STEP()} builds it where you stand`);
});

test("workHouseWords: a blockKinds that throws gives undefined and one log line", async () => {
  const runtime = new FakeRuntime();
  runtime.blockKinds = async () => {
    throw new Error("kinds");
  };
  const lines: string[] = [];
  const words = await workHouseWords(sourceFor(runtime, (line) => lines.push(line)), snapshotOf(FULL_DIRT), ownWork(), BUILD);
  assert.equal(words, undefined);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.ok(lines[0]?.startsWith("could not work out the house step: "), lines[0]);
});

test("workHouseWords: a hostile 17 blocks away or a passive mob 3 blocks away does not hold the words", async () => {
  const far = { name: "zombie", hostile: true, count: 1, distance: HOSTILE_NEAR_BLOCKS + 1 };
  const passive = { name: "cow", hostile: false, count: 1, distance: 3 };
  const expected = `${COVERED}${STEP()} builds it where you stand`;
  assert.equal(await workHouseWords(sourceFor(new FakeRuntime()), snapshotOf(FULL_DIRT, { mobs: [far] }), ownWork(), BUILD), expected, "hostile far");
  assert.equal(await workHouseWords(sourceFor(new FakeRuntime()), snapshotOf(FULL_DIRT, { mobs: [passive] }), ownWork(), BUILD), expected, "passive near");
});

test("workHouseWords: a blockKinds that throws BodyDown rethrows it and logs nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.blockKinds = async () => {
    throw new BodyDown(null, new Error("down"));
  };
  const lines: string[] = [];
  await assert.rejects(workHouseWords(sourceFor(runtime, (line) => lines.push(line)), snapshotOf(FULL_DIRT), ownWork(), BUILD), BodyDown);
  assert.equal(lines.length, 0, lines.join("\n"));
});

test("workHouseWords: undefined for a situation, a requester, no build skill, an own place, an unfinished starter, the Nether, night, a hostile at 16; the same bag gives words otherwise", async () => {
  const run = async (work: Pick<Work, "objective" | "situation">, skills: readonly string[], memory?: (source: OpportunitySource) => void, snapshot = snapshotOf(FULL_DIRT)) => {
    const source = sourceFor(new FakeRuntime());
    memory?.(source);
    return workHouseWords(source, snapshot, work, skills);
  };
  // A situation the work has on its stack: any value, as the guard reads only whether there is one.
  const situation = workWorst().situation as unknown as Work["situation"];
  assert.notEqual(await run(ownWork(), BUILD), undefined, "control: the same bag, goal, skills and snapshot give words");
  assert.equal(await run({ ...ownWork(), situation }, BUILD), undefined, "situation");
  assert.equal(await run(ownWork("Alex"), BUILD), undefined, "requester");
  assert.equal(await run(ownWork(), ["explore"]), undefined, "no build skill");
  assert.equal(await run(ownWork(), BUILD, (source) => source.memory.learnPlace({ name: "the small house you built", detail: "door 0 64 2 facing north", own: true })), undefined, "own place");
  assert.equal(await run(ownWork(), BUILD, (source) => { source.memory.building.unfinished = { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 0 }, facing: "north" }, part: 1 }; }), undefined, "unfinished starter");
  assert.equal(await run(ownWork(), BUILD, undefined, snapshotOf(FULL_DIRT, { dimension: "minecraft:the_nether" })), undefined, "the Nether");
  assert.equal(await run(ownWork(), BUILD, undefined, snapshotOf(FULL_DIRT, { clock: { phase: "night", minutesUntilChange: null } })), undefined, "night");
  const hostile = { name: "zombie", hostile: true, count: 1, distance: HOSTILE_NEAR_BLOCKS };
  assert.equal(await run(ownWork(), BUILD, undefined, snapshotOf(FULL_DIRT, { mobs: [hostile] })), undefined, "hostile at 16");
});

test("workHouseWords: an errand for a member of the village is not the bot's own time: no words", async () => {
  const own = ownWork();
  const errand = { ...own, objective: { ...own.objective, needErrand: { needId: "n1", poster: "Ayla", items: [{ item: "bread", count: 3 }] } } };
  assert.equal(await workHouseWords(sourceFor(new FakeRuntime()), snapshotOf(FULL_DIRT), errand, BUILD), undefined);
});

test("workHouseWords: an agreed move keeps every other site untold while the partner is here, and only then", async () => {
  const moving = (partnerOnline: boolean): OpportunitySource => ({
    ...sourceFor(new FakeRuntime()),
    village: { opportunityFacts: () => undefined, coveredWork: () => new Set(), agreedWork: () => null, pendingMove: () => ({ partner: "Ayla", door: { x: 500, y: 70, z: 0 }, partnerOnline }) },
  });
  assert.equal(await workHouseWords(moving(true), snapshotOf(FULL_DIRT), ownWork(), BUILD), undefined, "partner online");
  assert.equal(await workHouseWords(moving(false), snapshotOf(FULL_DIRT), ownWork(), BUILD), `${COVERED}${STEP()} builds it where you stand`, "partner away");
});

test("workHouseWords: where the bot stands too close to another's home, its own ground is not named; the known site still is", async () => {
  const near = (runtime: FakeRuntime): OpportunitySource => {
    const source = sourceFor(runtime);
    const centre = { x: 12, y: 70, z: 0 };
    source.memory.areas.push({ regionId: 1, label: "Ayla's home", owner: "Ayla", dimension: "overworld", plot: { kind: "home", centre }, ...plotBox("home", centre) });
    return source;
  };
  assert.equal(await workHouseWords(near(new FakeRuntime()), snapshotOf(FULL_DIRT), ownWork(), BUILD), undefined, "no known site: no words");
  const runtime = new FakeRuntime();
  runtime.queryBotData = async (sql) => (sql.includes("ORDER BY") ? [[40, 2, 70, 1, 0, 4, 5, 6]] : [[2, 5]]);
  const words = await workHouseWords(near(runtime), snapshotOf(FULL_DIRT), ownWork(), BUILD);
  assert.match(words ?? "", /builds it at the best known spot/u);
  assert.doesNotMatch(words ?? "", /where you stand/u);
});
