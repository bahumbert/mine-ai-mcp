// Tests of the house step words a homeless bot's work question shows (spec 2026-12-27-fix-first-house, Task 1).
import assert from "node:assert/strict";
import test from "node:test";
import type { BotSnapshot } from "../runtime-client.ts";
import { BodyDown } from "../body-down.ts";
import { snapshotWith, workWorst } from "../prompt-fixtures.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { AgentMemory } from "./agent-memory.ts";
import { GameFacts } from "./game-facts.ts";
import type { OpportunitySource } from "./house-opportunities.ts";
import { HOSTILE_NEAR_BLOCKS, houseStepWords, workHouseWords } from "./house-step.ts";
import type { StarterFacts } from "../caring-finders.ts";
import type { Work } from "./work.ts";

const SMALL_TEMPLATE = "small-home-europe";
/** The full blocks the starter takes where the fake reads the ground under the door (25 cells, plus the ground, which is not kept). */
const FULL = 26;
const STEP = (at?: { readonly x: number; readonly y: number; readonly z: number }) => JSON.stringify({ skill: "build", template: SMALL_TEMPLATE, own: true, ...at });
const COVERED = `you carry the ${FULL} full blocks a small home takes (${FULL} usable, any kind): `;
const starter = (carried: number, at: { readonly x: number; readonly y: number; readonly z: number } | null = null, dig?: StarterFacts["dig"]): StarterFacts =>
  ({ template: SMALL_TEMPLATE, blocks: FULL, carried, at, ...(dig === undefined ? {} : { dig }) });

test("houseStepWords: covered with no site says where the bot stands", () => {
  assert.equal(houseStepWords(starter(FULL), { x: 0, y: 70, z: 0 }), `${COVERED}${STEP()} builds it where you stand`);
});

test("houseStepWords: short says the count and no step", () => {
  assert.equal(houseStepWords(starter(FULL - 1), { x: 0, y: 70, z: 0 }), `a small home takes ${FULL} full blocks of any kind, you carry ${FULL - 1}`);
});

test("houseStepWords: a known site 63 blocks away is walked to, with its coordinates", () => {
  const at = { x: 63, y: 70, z: 0 };
  assert.equal(houseStepWords(starter(FULL, at), { x: 0, y: 70, z: 0 }), `${COVERED}${STEP(at)} walks the 63 blocks there and builds it`);
});

test("houseStepWords: a site at the bot's own cell is built without a walk", () => {
  const at = { x: 5, y: 70, z: 5 };
  assert.equal(houseStepWords(starter(FULL, at), { x: 5, y: 70, z: 5 }), `${COVERED}${STEP(at)} builds it`);
});

test("houseStepWords: the dig is said only with no site: none at 0, 1 block at 1, 18 blocks at 18, liquid after", () => {
  const dig = (blocks: number, liquid = false) => ({ blocks, layers: 1, liquid });
  const here = { x: 0, y: 70, z: 0 };
  assert.equal(houseStepWords(starter(FULL, null, dig(0)), here), `${COVERED}${STEP()} builds it where you stand`);
  assert.equal(houseStepWords(starter(FULL, null, dig(1)), here), `${COVERED}${STEP()} builds it where you stand, 1 block to dig first`);
  assert.equal(houseStepWords(starter(FULL, null, dig(18)), here), `${COVERED}${STEP()} builds it where you stand, 18 blocks to dig first`);
  assert.equal(houseStepWords(starter(FULL, null, dig(18, true)), here), `${COVERED}${STEP()} builds it where you stand, 18 blocks to dig first and liquid there to fill`);
});

test("houseStepWords: the walk is the horizontal distance, rounded (a height difference is not counted)", () => {
  const from = { x: 0, y: 64, z: 0 };
  assert.equal(houseStepWords(starter(FULL, { x: 2, y: 70, z: 1 }), from), `${COVERED}${STEP({ x: 2, y: 70, z: 1 })} walks the 2 blocks there and builds it`);
  assert.equal(houseStepWords(starter(FULL, { x: 2, y: 70, z: 2 }), from), `${COVERED}${STEP({ x: 2, y: 70, z: 2 })} walks the 3 blocks there and builds it`);
});

test("houseStepWords: a site with a dig says no dig words", () => {
  const at = { x: 3, y: 70, z: 4 };
  assert.equal(houseStepWords(starter(FULL, at, { blocks: 18, layers: 2, liquid: true }), { x: 0, y: 70, z: 0 }), `${COVERED}${STEP(at)} walks the 5 blocks there and builds it`);
});

/** A bot's source for the step: its memory, the game facts, the fake runtime; the survey reads answer `sites` rows or none. */
function sourceFor(runtime: FakeRuntime, log: (line: string) => void = () => undefined, owed: OpportunitySource["owed"] = undefined): OpportunitySource {
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  return { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log, owed, self: "self" };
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
const DIRT = [{ name: "dirt", count: FULL - 1 }];

test("workHouseWords: covered with a surveyed site says its coordinates", async () => {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async (sql) => (sql.includes("ORDER BY") ? [[3, 2, 70, 1, 0, 4, 5, 6]] : [[2, 5]]);
  const words = await workHouseWords(sourceFor(runtime), snapshotOf([{ name: "dirt", count: FULL }], { position: { x: 56, y: 70, z: 17 } }), ownWork(), BUILD);
  assert.equal(words, `${COVERED}${STEP({ x: 56, y: 70, z: 37 })} walks the 20 blocks there and builds it`);
});

test("workHouseWords: covered with no site says where the bot stands", async () => {
  const words = await workHouseWords(sourceFor(new FakeRuntime()), snapshotOf([{ name: "dirt", count: FULL }]), ownWork(), BUILD);
  assert.equal(words, `${COVERED}${STEP()} builds it where you stand`);
});

test("workHouseWords: 8 dirt is short", async () => {
  const words = await workHouseWords(sourceFor(new FakeRuntime()), snapshotOf([{ name: "dirt", count: 8 }]), ownWork(), BUILD);
  assert.equal(words, `a small home takes ${FULL} full blocks of any kind, you carry 8`);
});

test("workHouseWords: 30 dirt with 20 owed to a trade carries 10", async () => {
  const owed = () => [{ item: "dirt", count: 20, partner: "Ayla", tradeId: "t1" }];
  const words = await workHouseWords(sourceFor(new FakeRuntime(), () => undefined, owed), snapshotOf([{ name: "dirt", count: 30 }]), ownWork(), BUILD);
  assert.equal(words, `a small home takes ${FULL} full blocks of any kind, you carry 10`);
});

test("workHouseWords: a survey read that throws gives the words with no site", async () => {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async (sql) => {
    if (sql.includes("ORDER BY")) throw new Error("survey");
    return [];
  };
  const words = await workHouseWords(sourceFor(runtime), snapshotOf([{ name: "dirt", count: FULL }]), ownWork(), BUILD);
  assert.equal(words, `${COVERED}${STEP()} builds it where you stand`);
});

test("workHouseWords: a blockKinds that throws gives undefined and one log line", async () => {
  const runtime = new FakeRuntime();
  runtime.blockKinds = async () => {
    throw new Error("kinds");
  };
  const lines: string[] = [];
  const words = await workHouseWords(sourceFor(runtime, (line) => lines.push(line)), snapshotOf([{ name: "dirt", count: FULL }]), ownWork(), BUILD);
  assert.equal(words, undefined);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.ok(lines[0]?.startsWith("could not work out the house step: "), lines[0]);
});

test("workHouseWords: a hostile 17 blocks away or a passive mob 3 blocks away does not hold the words", async () => {
  const far = { name: "zombie", hostile: true, count: 1, distance: HOSTILE_NEAR_BLOCKS + 1 };
  const passive = { name: "cow", hostile: false, count: 1, distance: 3 };
  const expected = `${COVERED}${STEP()} builds it where you stand`;
  assert.equal(await workHouseWords(sourceFor(new FakeRuntime()), snapshotOf([{ name: "dirt", count: FULL }], { mobs: [far] }), ownWork(), BUILD), expected, "hostile far");
  assert.equal(await workHouseWords(sourceFor(new FakeRuntime()), snapshotOf([{ name: "dirt", count: FULL }], { mobs: [passive] }), ownWork(), BUILD), expected, "passive near");
});

test("workHouseWords: a blockKinds that throws BodyDown rethrows it and logs nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.blockKinds = async () => {
    throw new BodyDown(null, new Error("down"));
  };
  const lines: string[] = [];
  await assert.rejects(workHouseWords(sourceFor(runtime, (line) => lines.push(line)), snapshotOf([{ name: "dirt", count: FULL }]), ownWork(), BUILD), BodyDown);
  assert.equal(lines.length, 0, lines.join("\n"));
});

test("workHouseWords: undefined for a situation, a requester, no build skill, an own place, an unfinished starter, the Nether, night, a hostile at 16", async () => {
  const run = async (work: Pick<Work, "objective" | "situation">, skills: readonly string[], memory?: (source: OpportunitySource) => void, snapshot = snapshotOf(DIRT)) => {
    const source = sourceFor(new FakeRuntime());
    memory?.(source);
    return workHouseWords(source, snapshot, work, skills);
  };
  // A situation the work has on its stack: any value, as the guard reads only whether there is one.
  const situation = workWorst().situation as unknown as Work["situation"];
  assert.equal(await run({ ...ownWork(), situation }, BUILD), undefined, "situation");
  assert.equal(await run(ownWork("Alex"), BUILD), undefined, "requester");
  assert.equal(await run(ownWork(), ["explore"]), undefined, "no build skill");
  assert.equal(await run(ownWork(), BUILD, (source) => source.memory.learnPlace({ name: "the small house you built", detail: "door 0 64 2 facing north", own: true })), undefined, "own place");
  assert.equal(await run(ownWork(), BUILD, (source) => { source.memory.building.unfinished = { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 0 }, facing: "north" }, part: 1 }; }), undefined, "unfinished starter");
  assert.equal(await run(ownWork(), BUILD, undefined, snapshotOf(DIRT, { dimension: "minecraft:the_nether" })), undefined, "the Nether");
  assert.equal(await run(ownWork(), BUILD, undefined, snapshotOf(DIRT, { clock: { phase: "night", minutesUntilChange: null } })), undefined, "night");
  const hostile = { name: "zombie", hostile: true, count: 1, distance: HOSTILE_NEAR_BLOCKS };
  assert.equal(await run(ownWork(), BUILD, undefined, snapshotOf(DIRT, { mobs: [hostile] })), undefined, "hostile at 16");
});
