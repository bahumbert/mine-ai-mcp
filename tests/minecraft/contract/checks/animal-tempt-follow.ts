// Measures what tempts an animal and how it follows on the real server, before the fake answers it (plan 2026-12-14-animal-farm-capture, tasks b1 and b1c).
// Every trial owns a fresh animal. Each stop, walk, corner and passage is witnessed by the server's own readings (tick, bot feet, animal position)
// and the client's position packets; a result the witnesses do not support is kept as invalid, never as a measurement.
// The gate arms that look for why a cow stays outside an open gate are their own check (`animal-gate-arms.ts`); this check keeps one gate trial (arm A).
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import type { ContractCheck } from "../checks.ts";
import { afterServerTicks } from "../server-answer.ts";
import type { ContractSubject, LocalPoint } from "../subject.ts";
import {
  AGE_STALE, NEAR, STAND_OFF, STAND_OFF_BAND, afterFoodReading, closingBy, controlStroll, cornerRoute, distance, gap, leftFloor, legOutcome, rangeOutcome, sinceAge, startGapOk,
  stopAfterSwitch, stopProblems, summariseLegs, walkRoute, type Box, type LegResult,
} from "./animal-follow-analysis.ts";
import {
  CLEANUP_TICKS, FLOOR, LIMIT, SETTLE_TICKS, botBlock, fakeProbes, floorBox, intervene, runMatrix, serverProbes, serverTick, stand, traceBot, traceMob, waitFor, walkAlong, withBlocks, withMob,
  type Problems, type Rig,
} from "./animal-follow-scene.ts";
import { ARMS, armTrial } from "./animal-gate-arms.ts";

/** The follower is watched this long with no food in the hand, so a start that is no start (it walked to the bot by itself) is seen. */
const CONTROL_TICKS = 60;
const RANGE_WINDOW = 200;
const SWITCH_WINDOW = 100;
const CLOSING_WAIT = 200;
/** The cow of the stroll control is watched about as long as a dirt stop's cow after its food: about 40 ticks to close and `SWITCH_WINDOW` after the switch. */
const STROLL_TICKS = 140;
const LEG_LENGTH = 8;
/** The 6-block row is asserted; the others are discovery rows (plan b1c item 4 adds 10 and 11 blocks). z differs from row to row: the bot never starts two trials in one block. */
const RANGES = [{ distance: 6, z: -4.5 }, { distance: 9, z: 0.5 }, { distance: 10, z: -2.5 }, { distance: 11, z: 2.5 }, { distance: 12, z: 4.5 }] as const;
const RANGE_X = -5.5;
const LEGS = 10;
const LEG_START: LocalPoint = [-3.5, FLOOR, 0.5];
const LEG_END: LocalPoint = [4.5, FLOOR, 0.5];
const WALL_Z = [-3, -2, -1, 0, 1] as const;
const WALL_X = 0;
/** Stop trials: the bot at the west edge, the cow comes from 6 blocks east. */
const STOP_BOT_X = -5.5;
type StopMode = "dirt" | "wheat" | "settled" | "control";
const STOPS: readonly { mode: StopMode; z: number }[] = [{ mode: "dirt", z: -2.5 }, { mode: "wheat", z: 2.5 }, { mode: "settled", z: -0.5 }, { mode: "control", z: 4.5 }];
const CORNER_BOT: LocalPoint = [4.5, FLOOR, -0.5];
const CORNER_COW: LocalPoint = [-3.5, FLOOR, -0.5];
const YOUNG_BOT: LocalPoint = [-5.5, FLOOR, 5.5];
/** Server ticks one put-back of a range row's cow takes at most: the `tp` and the reading that follows it. */
const PUT_BACK_TICKS = 20;
/** A start gap off by more than 0.6 is retaken at most this many times (plan b1c item 4). */
const RANGE_RETAKES = 2;
/** The parts of a range hold, for the test that pins them. */
export const holdParts = { CONTROL_TICKS, RANGE_WINDOW, CLEANUP_TICKS, PUT_BACK_TICKS, RANGE_RETAKES };

/** How long the bot is worst-case in one block in each trial (server ticks), in the order the trials run: the scene's stillness guard counts it (`goal.stillTicks` of the scene). */
export function plannedHolds(): { trial: string; block: string; ticks: number }[] {
  const observed = (ticks: number) => ticks + AGE_STALE;
  const holds: { trial: string; block: string; ticks: number }[] = [];
  for (const { z } of RANGES) {
    holds.push({ trial: "range", block: botBlock([RANGE_X, FLOOR, z]), ticks: observed(CONTROL_TICKS) + (RANGE_RETAKES + 1) * PUT_BACK_TICKS + observed(RANGE_WINDOW) + CLEANUP_TICKS });
  }
  for (const { mode, z } of STOPS) {
    const watch = mode === "control" ? observed(STROLL_TICKS) : observed(CLOSING_WAIT) + (mode === "settled" ? observed(CLOSING_WAIT) + observed(SETTLE_TICKS) : 0) + observed(SWITCH_WINDOW);
    holds.push({ trial: `stop ${mode}`, block: botBlock([STOP_BOT_X, FLOOR, z]), ticks: watch + CLEANUP_TICKS });
  }
  for (let leg = 0; leg < LEGS; leg += 1) {
    holds.push({ trial: "leg start", block: botBlock(LEG_START), ticks: observed(SETTLE_TICKS) + CLEANUP_TICKS });
    holds.push({ trial: "leg end", block: botBlock(LEG_END), ticks: observed(LIMIT) + observed(SETTLE_TICKS) + CLEANUP_TICKS });
  }
  holds.push({ trial: "corner", block: botBlock(CORNER_BOT), ticks: observed(LIMIT) + CLEANUP_TICKS });
  holds.push({ trial: "gate", block: botBlock(ARMS.A.bot), ticks: observed(LIMIT) + observed(SETTLE_TICKS) + CLEANUP_TICKS });
  holds.push({ trial: "young", block: botBlock(YOUNG_BOT), ticks: observed(CONTROL_TICKS) + (RANGE_RETAKES + 1) * PUT_BACK_TICKS + observed(LIMIT) + CLEANUP_TICKS });
  return holds;
}

/** Server ticks the whole assay takes at worst: every planned hold, and each leg's walk as long as its own wait allows. The scene's `goal.timeout` (game seconds) and the wall backstop `timeout + 120 s` at 10 tps must hold it. */
export function worstCaseTicks(): number {
  return plannedHolds().reduce((sum, hold) => sum + hold.ticks, 0) + LEGS * (LIMIT + AGE_STALE);
}

const nearNow = (subject: ContractSubject, mob: Entity) => () => mob.position.distanceTo(subject.bot.entity.position) <= NEAR;

/** Put the follower back at the asked start with a `tp` and read the gap: off by more than 0.6 it is put back again, at most `RANGE_RETAKES` more times. The last reading is the trial's start. */
async function putBack(rig: Rig, mob: Entity, at: Vec3, requested: number) {
  let retakes = 0;
  for (;;) {
    rig.probes.place(mob, at);
    const start = await rig.probes.read(mob, "dirt");
    assert.equal(start.held, true, `the server does not see dirt in the main hand: the control would run with food`);
    if (startGapOk(distance(start.bot, start.mob), requested) || retakes >= RANGE_RETAKES) return { start, retakes };
    retakes += 1;
  }
}

/**
 * Food and distance: how a follower far from the bot reacts to the food in its hand, after a control with none and a start put back and read on the server.
 * The cow strolls in the control (3 of 6 and 4 of 6 trials of the first runs lost their start gap), so it is put back at the asked start right before the food.
 */
async function temptTrial(rig: Rig, spec: { name: string; baby: boolean; food: string; distance: number; bot: LocalPoint; window: number }) {
  const { subject, probes } = rig;
  await stand(subject, spec.bot);
  const [x, y, z] = spec.bot;
  return withMob(subject, { name: spec.name, at: [x + spec.distance, y, z], baby: spec.baby }, async (mob) => {
    const trace = traceMob(subject, mob);
    try {
      await afterServerTicks(subject, CONTROL_TICKS, `${spec.name} with no food`);
      const putBackAge = subject.bot.time.age;
      const { start, retakes } = await putBack(rig, mob, subject.world([x + spec.distance, y, z]), spec.distance);
      const control = trace.samples.filter((sample) => sample.age < putBackAge);
      const startGap = distance(start.bot, start.mob);
      const off = leftFloor(trace.samples, floorBox(subject));
      if (!startGapOk(startGap, spec.distance)) {
        const outcome = rangeOutcome({ requested: spec.distance, startGap, foodAge: putBackAge, control, trial: [] });
        return { ...outcome, retakes, leftFloor: off, serverGapAtEnd: startGap, serverTicks: [start.tick], lookOnly: trace.lookOnly(), problems: [] as string[] };
      }
      const food = await intervene(subject, probes, mob, spec.food);
      await waitFor(subject, nearNow(subject, mob), spec.window, `${spec.name} with ${spec.food}`);
      const end = await probes.read(mob);
      const outcome = rangeOutcome({ requested: spec.distance, startGap, foodAge: food.age, control, trial: trace.samples.filter((sample) => sample.age >= food.age) });
      // an animal that strolled off the floor is noted on its row; only the rows the plan asserts turn it into a failure (the discovery rows are not asserted)
      return { ...outcome, retakes, leftFloor: leftFloor(trace.samples, floorBox(subject)), serverGapAtEnd: distance(end.bot, end.mob), serverTicks: [start.tick, food.reading.tick, end.tick], lookOnly: trace.lookOnly(), problems: [] as string[] };
    } finally { trace.stop(); }
  });
}

/** A stop row: the stop's own fields (`StopOutcome`) with the mode, or only what the trial could say; `problems` are never about how near the cow came (`stopProblems`). */
interface StopRow extends Problems { mode: StopMode; invalid?: string; standOffBeforeSwitch?: number; nearerBy?: number; [field: string]: unknown }

/** The cow that never saw food, at the stop trials' own spot: how much nearer than its start it strolls (the control of plan b1c item 5). Recorded, never asserted. */
async function strollTrial(rig: Rig, z: number): Promise<StopRow> {
  const { subject, probes } = rig;
  await stand(subject, [STOP_BOT_X, FLOOR, z]);
  return withMob(subject, { name: "cow", at: [STOP_BOT_X + 6, FLOOR, z], baby: false }, async (mob) => {
    const trace = traceMob(subject, mob);
    try {
      await intervene(subject, probes, mob, "dirt");
      await afterServerTicks(subject, STROLL_TICKS, "cow that never saw food");
      const end = await probes.read(mob);
      return { mode: "control", ...controlStroll(trace.samples), leftFloor: leftFloor(trace.samples, floorBox(subject)), serverGapAtEnd: distance(end.bot, end.mob), serverTicks: [end.tick], lookOnly: trace.lookOnly(), problems: [] };
    } finally { trace.stop(); }
  });
}

/** One stop trial: the cow closes on the bot, then the food is switched for dirt (or, as the control, kept), and its distance is read for `SWITCH_WINDOW` ticks. `settled`: the cow first stands 20 ticks at its stand-off, then the food goes. */
async function stopTrial(rig: Rig, spec: { mode: StopMode; z: number }): Promise<StopRow> {
  if (spec.mode === "control") return strollTrial(rig, spec.z);
  const { subject, probes } = rig;
  await stand(subject, [STOP_BOT_X, FLOOR, spec.z]);
  return withMob(subject, { name: "cow", at: [STOP_BOT_X + 6, FLOOR, spec.z], baby: false }, async (mob) => {
    const trace = traceMob(subject, mob);
    try {
      await intervene(subject, probes, mob, "wheat");
      const closing = await waitFor(subject, () => closingBy(trace.samples, 1), CLOSING_WAIT, "cow closing on the food");
      if (!closing) return { mode: spec.mode, invalid: `the cow was not closing within ${CLOSING_WAIT} ticks`, problems: [`${spec.mode}: the cow did not close on the food`] };
      let standOffBeforeSwitch: number | undefined;
      if (spec.mode === "settled") {
        await waitFor(subject, () => Math.abs(gap({ age: 0, mob: mob.position, bot: subject.bot.entity.position }) - STAND_OFF) <= STAND_OFF_BAND, CLOSING_WAIT, "cow at its stand-off");
        await afterServerTicks(subject, SETTLE_TICKS, "cow settled at its stand-off");
        const settled = await probes.read(mob, "wheat");
        standOffBeforeSwitch = distance(settled.bot, settled.mob);
        if (Math.abs(standOffBeforeSwitch - STAND_OFF) > STAND_OFF_BAND) return { mode: spec.mode, standOffBeforeSwitch, invalid: `the cow was ${standOffBeforeSwitch.toFixed(2)} from the bot, not at its stand-off`, problems: [`settled: the cow was not at its stand-off before the switch`] };
      }
      const switched = await intervene(subject, probes, mob, spec.mode === "settled" ? "dirt" : spec.mode);
      await afterServerTicks(subject, SWITCH_WINDOW, `cow after ${spec.mode}`);
      const end = await probes.read(mob);
      const stop = stopAfterSwitch(trace.samples, switched.age, SWITCH_WINDOW + AGE_STALE, { closingRequired: spec.mode !== "settled" });
      const off = leftFloor(trace.samples, floorBox(subject));
      return {
        mode: spec.mode, ...stop, ...afterFoodReading(stop), ...(standOffBeforeSwitch !== undefined && { standOffBeforeSwitch }), serverTicks: [switched.reading.tick, end.tick], serverGapAtEnd: distance(end.bot, end.mob),
        leftFloor: off, lookOnly: trace.lookOnly(), problems: stopProblems(spec.mode, stop, off, spec.mode === "wheat"),
      };
    } finally { trace.stop(); }
  });
}

/** Walk the bot along x to the end of a leg, never sprinting. */
async function walkLeg(subject: ContractSubject): Promise<void> {
  assert.ok(await walkAlong(subject, LEG_END, "x", LIMIT), "the bot did not reach the end of the leg");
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
      await walkLeg(subject);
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

/** The pen of the pen checks with its gate open: the cow comes from 5 blocks outside the gate plane to the bot inside (arm A of the gate arms: the only gate trial this check keeps). */
const gateTrial = (rig: Rig) => armTrial(rig, ARMS.A);

/** The trials one by one, for the tests of their cleanup. */
export const followTrials = { temptTrial, stopTrial, legTrial, cornerTrial, gateTrial };

/** The whole assay on a subject whose server readings come from `probes`. */
export async function runFollow(subject: ContractSubject, probes: Rig["probes"]): Promise<string> {
  const rig = { subject, probes };
  const startedMs = subject.now();
  const startedTick = await serverTick(subject);
  const matrix = [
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
