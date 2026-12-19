// Measures what tempts an animal and how it follows on the real server, before the fake answers it (plan 2026-12-14-animal-farm-capture, task b1).
// Every trial owns a fresh animal. Each stop, walk, corner and passage is witnessed by the server's own readings (tick, bot feet, animal position)
// and the client's position packets; a result the witnesses do not support is kept as invalid, never as a measurement.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS, afterServerTicks } from "../server-answer.ts";
import { type ContractSubject, type LocalPoint, settleWithin } from "../subject.ts";
import {
  AGE_STALE, NEAR, closingBy, cornerRoute, distance, gatePassage, leftFloor, legOutcome, rangeOutcome, sinceAge, stopAfterSwitch, summariseLegs, walkRoute,
  type Box, type LegResult,
} from "./animal-follow-analysis.ts";
import { FLOOR, intervene, serverProbes, stand, traceBot, traceMob, waitFor, withBlocks, withMob, type Probes } from "./animal-follow-scene.ts";
import { PEN_CENTRE, PEN_GATE, PEN_RING, insidePenCentreLine } from "./animal-pen-geometry.ts";

/** Plan task b1: a cow, chicken or catch-up must come within `LIMIT` ticks. */
const LIMIT = 400;
/** The follower is watched this long with no food in the hand, so a start that is no start (it walked to the bot by itself) is seen. */
const CONTROL_TICKS = 60;
const RANGE_WINDOW = 200;
const SWITCH_WINDOW = 100;
const CLOSING_WAIT = 200;
const SETTLE_TICKS = 20;
const LEG_LENGTH = 8;
/** Server ticks one cleanup takes at most: the kill's answer, the food put away and the server quiet. */
const CLEANUP_TICKS = 60;
/** The bot lifts the key this far before the end of a leg: it glides on. */
const STOP_SHORT = 0.2;
const RANGES = [{ distance: 6, z: -4.5 }, { distance: 9, z: 0.5 }, { distance: 12, z: 4.5 }] as const;
const RANGE_X = -5.5;
const LEGS = 10;
const LEG_START: LocalPoint = [-3.5, FLOOR, 0.5];
const LEG_END: LocalPoint = [4.5, FLOOR, 0.5];
const WALL_Z = [-3, -2, -1, 0, 1] as const;
const WALL_X = 0;
const BOT_BLOCK = (point: LocalPoint) => `${Math.floor(point[0])},${Math.floor(point[2])}`;
/** Stop trials: the bot at the west edge, the cow comes from 6 blocks east. */
const STOP_BOT_X = -5.5;
const STOPS = [{ mode: "dirt", z: -2.5 }, { mode: "wheat", z: 2.5 }] as const;
const CORNER_BOT: LocalPoint = [4.5, FLOOR, -0.5];
const CORNER_COW: LocalPoint = [-3.5, FLOOR, -0.5];
/** The pen of the pen checks, moved 2 blocks south so the cow 5 blocks north of its gate plane is still on the floor of the scene (cells -6..6). */
const PEN_SHIFT_Z = 2;
const shifted = ([x, y, z]: readonly [number, number, number]): LocalPoint => [x, y, z + PEN_SHIFT_Z];
/** The far inner cell of the pen, 3.0 blocks from the gate plane: a follower keeps 2.11 from the bot (facts), so a bot at the pen's centre cell, 2.0 from the plane, keeps it outside the doorway (real 0 of 6 with the bot there; plan b1c item 3 compares the variants). */
const GATE_BOT: LocalPoint = [0.5, FLOOR, 3.5];
const GATE_COW: LocalPoint = [0.5, FLOOR, -4.5];
const YOUNG_BOT: LocalPoint = [-5.5, FLOOR, 5.5];
/** The prepared floor of the scene, in the world's frame (the samples are world positions, the arena's cells are local): an animal that leaves it is not following (it may fall or wander off the course). */
function floorBox(subject: ContractSubject): Box {
  const low = subject.world([-6, FLOOR, -6]);
  const high = subject.world([7, FLOOR, 7]);
  return { minX: low.x, maxX: high.x, minZ: low.z, maxZ: high.z };
}

interface Rig { readonly subject: ContractSubject; readonly probes: Probes }
type Problems = { problems: string[] };

/** How long the bot is worst-case in one block in each trial (server ticks), in the order the trials run: the scene's stillness guard counts it (`goal.stillTicks` of the scene). */
export function plannedHolds(): { trial: string; block: string; ticks: number }[] {
  const observed = (ticks: number) => ticks + AGE_STALE;
  const holds: { trial: string; block: string; ticks: number }[] = [];
  for (const { z } of RANGES) holds.push({ trial: "range", block: BOT_BLOCK([RANGE_X, FLOOR, z]), ticks: observed(CONTROL_TICKS) + observed(RANGE_WINDOW) + CLEANUP_TICKS });
  for (const { z } of STOPS) holds.push({ trial: "stop", block: BOT_BLOCK([STOP_BOT_X, FLOOR, z]), ticks: observed(CLOSING_WAIT) + observed(SWITCH_WINDOW) + CLEANUP_TICKS });
  for (let leg = 0; leg < LEGS; leg += 1) {
    holds.push({ trial: "leg start", block: BOT_BLOCK(LEG_START), ticks: observed(SETTLE_TICKS) + CLEANUP_TICKS });
    holds.push({ trial: "leg end", block: BOT_BLOCK(LEG_END), ticks: observed(LIMIT) + observed(SETTLE_TICKS) + CLEANUP_TICKS });
  }
  holds.push({ trial: "corner", block: BOT_BLOCK(CORNER_BOT), ticks: observed(LIMIT) + CLEANUP_TICKS });
  holds.push({ trial: "gate", block: BOT_BLOCK(GATE_BOT), ticks: observed(LIMIT) + CLEANUP_TICKS });
  holds.push({ trial: "young", block: BOT_BLOCK(YOUNG_BOT), ticks: observed(CONTROL_TICKS) + observed(LIMIT) + CLEANUP_TICKS });
  return holds;
}

/** Server ticks the whole assay takes at worst: every planned hold, and each leg's walk as long as its own wait allows. The scene's `goal.timeout` (game seconds) and the wall backstop `timeout + 120 s` at 10 tps must hold it. */
export function worstCaseTicks(): number {
  return plannedHolds().reduce((sum, hold) => sum + hold.ticks, 0) + LEGS * (LIMIT + AGE_STALE);
}

const nearNow =(subject: ContractSubject, mob: Entity) => () => mob.position.distanceTo(subject.bot.entity.position) <= NEAR;

/** Food and distance: how a follower far from the bot reacts to the food in its hand, after a start that is read on the server and a control with none. Range and young trials. */
async function temptTrial(rig: Rig, spec: { name: string; baby: boolean; food: string; distance: number; bot: LocalPoint; window: number }) {
  const { subject, probes } = rig;
  await stand(subject, spec.bot);
  const [x, y, z] = spec.bot;
  return withMob(subject, { name: spec.name, at: [x + spec.distance, y, z], baby: spec.baby }, async (mob) => {
    const trace = traceMob(subject, mob);
    try {
      await afterServerTicks(subject, CONTROL_TICKS, `${spec.name} with no food`);
      const start = await probes.read(mob, "dirt");
      assert.equal(start.held, true, `the server does not see dirt in the main hand: the control would run with food`);
      const food = await intervene(subject, probes, mob, spec.food);
      await waitFor(subject, nearNow(subject, mob), spec.window, `${spec.name} with ${spec.food}`);
      const end = await probes.read(mob);
      const outcome = rangeOutcome({
        requested: spec.distance, startGap: distance(start.bot, start.mob), foodAge: food.age,
        control: trace.samples.filter((sample) => sample.age < food.age), trial: trace.samples.filter((sample) => sample.age >= food.age),
      });
      // an animal that strolled off the floor is noted on its row; only the rows the plan asserts turn it into a failure (9 and 12 are discovery rows)
      return { ...outcome, leftFloor: leftFloor(trace.samples, floorBox(subject)), serverGapAtEnd: distance(end.bot, end.mob), serverTicks: [start.tick, food.reading.tick, end.tick], lookOnly: trace.lookOnly(), problems: [] as string[] };
    } finally { trace.stop(); }
  });
}

/** One stop trial: the cow closes on the bot, then the food is switched for dirt (or, as the control, kept), and its distance is read for `SWITCH_WINDOW` ticks. */
async function stopTrial(rig: Rig, spec: { mode: "dirt" | "wheat"; z: number }) {
  const { subject, probes } = rig;
  await stand(subject, [STOP_BOT_X, FLOOR, spec.z]);
  return withMob(subject, { name: "cow", at: [STOP_BOT_X + 6, FLOOR, spec.z], baby: false }, async (mob) => {
    const trace = traceMob(subject, mob);
    try {
      await intervene(subject, probes, mob, "wheat");
      const closing = await waitFor(subject, () => closingBy(trace.samples, 1), CLOSING_WAIT, "cow closing on the food");
      if (!closing) return { mode: spec.mode, invalid: `the cow was not closing within ${CLOSING_WAIT} ticks`, problems: [`${spec.mode}: the cow did not close on the food`] };
      const switched = await intervene(subject, probes, mob, spec.mode);
      await afterServerTicks(subject, SWITCH_WINDOW, `cow after ${spec.mode}`);
      const end = await probes.read(mob);
      const stop = stopAfterSwitch(trace.samples, switched.age, SWITCH_WINDOW + AGE_STALE);
      const problems: string[] = [leftFloor(trace.samples, floorBox(subject))].filter((problem) => problem !== undefined);
      if (stop.invalid !== undefined) problems.push(`${spec.mode}: ${stop.invalid}`);
      else if (spec.mode === "dirt" && stop.shrink > 1) problems.push(`dirt: the cow came ${stop.shrink.toFixed(2)} blocks nearer after the food was gone`);
      return { mode: spec.mode, ...stop, serverTicks: [switched.reading.tick, end.tick], serverGapAtEnd: distance(end.bot, end.mob), lookOnly: trace.lookOnly(), problems };
    } finally { trace.stop(); }
  });
}

/** Walk the bot along x to the point, never sprinting; the key is lifted when a tick from the end, and always lifted on the way out. */
async function walkTo(subject: ContractSubject, target: LocalPoint): Promise<void> {
  const { bot } = subject;
  const destination = subject.world(target);
  const sign = Math.sign(destination.x - bot.entity.position.x);
  await bot.lookAt(destination, true);
  bot.setControlState("sprint", false);
  bot.setControlState("forward", true);
  try {
    assert.ok(await waitFor(subject, () => sign * (bot.entity.position.x - destination.x) >= -STOP_SHORT, LIMIT, "walking leg"), "the bot did not reach the end of the leg");
  } finally { bot.setControlState("forward", false); }
}

/** One 8-block leg: the follower starts beside the bot, the bot walks, and the server's readings say where each was at the start, the arrival and the moment the follower counted near. */
async function legTrial(rig: Rig) {
  const { subject, probes } = rig;
  await stand(subject, LEG_START);
  const [x, y, z] = LEG_START;
  return withMob(subject, { name: "cow", at: [x - 2, y, z], baby: false }, async (mob) => {
    const mobTrace = traceMob(subject, mob);
    const botTrace = traceBot(subject);
    try {
      await intervene(subject, probes, mob, "wheat");
      await afterServerTicks(subject, SETTLE_TICKS, "cow beside the bot");
      const start = await probes.read(mob);
      await walkTo(subject, LEG_END);
      botTrace.stop();
      const arrival = await probes.read(mob);
      const lagging = distance(arrival.bot, arrival.mob) > NEAR;
      const came = lagging && await waitFor(subject, nearNow(subject, mob), LIMIT, "cow catching up");
      const near = came ? await probes.read(mob) : null;
      const settled = lagging && !came ? null : await (async () => { await afterServerTicks(subject, SETTLE_TICKS, "cow at its stand-off"); return probes.read(mob); })();
      const route = walkRoute(botTrace.points, subject.world(LEG_START), subject.world(LEG_END));
      const leg = legOutcome({ start, arrival, near, settled, route, length: LEG_LENGTH });
      const problems: string[] = [];
      if (leg.invalid !== undefined) problems.push(leg.invalid);
      else if (leg.catchUp.kind === "censored") problems.push(`the cow was ${leg.lagAtArrival.toFixed(1)} blocks behind at the arrival and did not come within ${LIMIT} ticks`);
      else if ((leg.catchUp.ticks ?? 0) > LIMIT) problems.push(`the cow took ${leg.catchUp.ticks} ticks to come near`);
      return { ...leg, serverTicks: [start.tick, arrival.tick, near?.tick ?? null, settled?.tick ?? null], steps: { max: route.maxStep }, lookOnly: mobTrace.lookOnly(), problems };
    } finally { mobTrace.stop(); botTrace.stop(); }
  });
}

/** A fence wall stands between the cow and the bot: the cow has to go round one end of it. */
async function cornerTrial(rig: Rig) {
  const { subject, probes } = rig;
  const cells = WALL_Z.map((cellZ) => subject.world([WALL_X, FLOOR, cellZ]));
  const box: Box = { minX: cells[0]!.x, maxX: cells[0]!.x + 1, minZ: cells[0]!.z, maxZ: cells.at(-1)!.z + 1 };
  return withBlocks(subject, cells.map((cell) => ({ cell, block: "oak_fence" })), async () => {
    await stand(subject, CORNER_BOT);
    return withMob(subject, { name: "cow", at: CORNER_COW, baby: false }, async (mob) => {
      const trace = traceMob(subject, mob);
      try {
        const food = await intervene(subject, probes, mob, "wheat");
        const came = await waitFor(subject, nearNow(subject, mob), LIMIT, "cow round the wall");
        const end = await probes.read(mob);
        const route = cornerRoute(sinceAge(trace.samples, food.age), box);
        const off = leftFloor(trace.samples, floorBox(subject));
        const problems = off !== undefined ? [off] : route.invalid !== undefined ? [route.invalid] : came ? [] : [`the cow did not come within ${LIMIT} ticks round the wall`];
        return { ...route, came, foodAge: food.age, serverTicks: [food.reading.tick, end.tick], serverGapAtEnd: distance(end.bot, end.mob), lookOnly: trace.lookOnly(), problems };
      } finally { trace.stop(); }
    });
  });
}

/** The pen of the pen checks with its gate open: the cow comes from 5 blocks outside the gate plane to the bot inside. */
async function gateTrial(rig: Rig) {
  const { subject, probes } = rig;
  const gateCell = subject.world(shifted(PEN_GATE));
  const centre = subject.world(shifted(PEN_CENTRE));
  const edits = PEN_RING.map(([ringX, ringZ]) => ({
    cell: subject.world(shifted([ringX, FLOOR, ringZ])),
    block: ringX === PEN_GATE[0] && ringZ === PEN_GATE[2] ? { name: "oak_fence_gate", properties: { facing: "north", open: true } } : "oak_fence",
  }));
  return withBlocks(subject, edits, async () => {
    assert.equal(await subject.blockIs(gateCell, "oak_fence_gate", { open: true }), true, "the gate is not open on the server");
    await stand(subject, GATE_BOT);
    return withMob(subject, { name: "cow", at: GATE_COW, baby: false }, async (mob) => {
      const trace = traceMob(subject, mob);
      try {
        const food = await intervene(subject, probes, mob, "wheat");
        await waitFor(subject, () => insidePenCentreLine(centre, mob.position), LIMIT, "cow into the pen");
        const end = await probes.read(mob);
        const gate = gatePassage(trace.samples, { gate: gateCell, centre }, food.age);
        const off = leftFloor(trace.samples, floorBox(subject));
        const problems = off !== undefined ? [off] : gate.passed ? [] : [gate.invalid ?? `the cow did not enter by the doorway within ${LIMIT} ticks`];
        return { ...gate, insideOnServer: insidePenCentreLine(centre, end.mob), serverTicks: [food.reading.tick, end.tick], lookOnly: trace.lookOnly(), problems };
      } finally { trace.stop(); }
    });
  });
}

/** The trials one by one, for the tests of their cleanup. */
export const followTrials = { temptTrial, stopTrial, legTrial, cornerTrial, gateTrial };

type Matrix = { name: string; run: () => Promise<Problems> }[];

/** Run every trial even when one fails, so one run gives every row it can; three trials in a row that threw (a stopped server) end the run. */
async function runMatrix(matrix: Matrix) {
  const results: Record<string, unknown> = {};
  const failures: string[] = [];
  let thrown = 0;
  for (const { name, run } of matrix) {
    if (thrown >= 3) { failures.push(`${name}: not run after three trials threw`); continue; }
    try {
      const result = await run();
      thrown = 0;
      results[name] = result;
      failures.push(...result.problems.map((problem) => `${name}: ${problem}`));
    } catch (error) {
      thrown += 1;
      results[name] = { threw: String(error) };
      failures.push(`${name}: threw ${error instanceof AggregateError ? error.errors.map(String).join(" | ") : String(error)}`);
    }
  }
  return { results, failures };
}

/** The server's tick count: the answer comes with time passing (on the fake the answer runs on the clock, so a bare `await` of it never settles). */
async function serverTick(subject: ContractSubject): Promise<number> {
  const answer = await settleWithin(subject, subject.serverGameTime(), ANSWER_WALL_MS);
  assert.ok(answer?.value !== undefined, `the server's game time was not answered${answer?.error ? `: ${answer.error.message}` : ""}`);
  return answer.value;
}

/** The fake's readings: the same fields the real server's command batch gives, from the fake bot's own state (the fake has no server to ask; the bot and the follower are where the client has them, the held item is its main hand). */
function fakeProbes(subject: ContractSubject): Probes {
  const copy = ({ x, y, z }: { x: number; y: number; z: number }) => ({ x, y, z });
  return {
    async read(mob, held) {
      const tick = await serverTick(subject);
      return { tick, bot: copy(subject.bot.entity.position), mob: copy(mob.position), held: held === undefined ? null : subject.bot.heldItem?.name === held };
    },
  };
}

/** The whole assay on a subject whose server readings come from `probes`. */
export async function runFollow(subject: ContractSubject, probes: Probes): Promise<string> {
  const rig = { subject, probes };
  const startedMs = subject.now();
  const startedTick = await serverTick(subject);
  const matrix: Matrix = [
    ...RANGES.map(({ distance: blocks, z }) => ({ name: `range ${blocks}`, run: async () => {
      const trial = await temptTrial(rig, { name: "cow", baby: false, food: "wheat", distance: blocks, bot: [RANGE_X, FLOOR, z], window: RANGE_WINDOW });
      if (blocks === RANGES[0].distance && !trial.attributed) trial.problems.push(trial.invalid ?? trial.leftFloor ?? `the cow at ${blocks} blocks came no closer than ${trial.closest.toFixed(2)}`);
      return trial;
    } })),
    ...STOPS.map((spec) => ({ name: `stop ${spec.mode}`, run: () => stopTrial(rig, spec) })),
    ...Array.from({ length: LEGS }, (_, index) => ({ name: `leg ${index + 1}`, run: () => legTrial(rig) })),
    { name: "corner", run: () => cornerTrial(rig) },
    { name: "gate", run: () => gateTrial(rig) },
    { name: "young", run: async () => {
      const trial = await temptTrial(rig, { name: "chicken", baby: true, food: "wheat_seeds", distance: 6, bot: YOUNG_BOT, window: LIMIT });
      if (!trial.attributed) trial.problems.push(trial.invalid ?? trial.leftFloor ?? `the baby chicken came no closer than ${trial.closest.toFixed(2)} with seeds`);
      return trial;
    } },
  ];
  const { results, failures } = await runMatrix(matrix);
  const legs = Object.entries(results).filter(([name]) => name.startsWith("leg ")).map(([, leg]) => leg as LegResult);
  const endedTick = await serverTick(subject);
  const wallSeconds = (subject.now() - startedMs) / 1000;
  const report = JSON.stringify({
    serverSpeed: { ticks: endedTick - startedTick, wallSeconds, ticksPerSecond: (endedTick - startedTick) / wallSeconds },
    resolution: `client ages come one packet per 20 ticks: every window is {min,max} of that (${AGE_STALE} each way); server ticks are exact to the reading (about 2); a catch-up counts from the arrival reading to the reading taken after the client saw the animal near, so it carries that detection lag (a few ticks, unmeasured)`,
    summary: summariseLegs(legs),
    results, failures,
  });
  assert.deepEqual(failures, [], report);
  return report;
}

export const animalTemptFollow: ContractCheck = {
  name: "animal-tempt-follow",
  withoutRuntime: true,
  fakePhysics: true,
  fakeTickRates: [20, 10],
  fixture: { cells: {}, carried: { dirt: 1, wheat: 1, wheat_seeds: 1 }, position: [0.5, FLOOR, 0.5] },
  run: (subject) => runFollow(subject, subject.chunkPackets === "server" ? serverProbes(subject) : fakeProbes(subject)),
};
