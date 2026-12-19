// The pen exit (plan 2026-12-14-animal-farm-capture-a2, task b1e; paced walks and exit A by plan 2026-12-14-animal-farm-capture-a3, task c1b): a way out of a pen that leaves
// one or two cows inside (exit A: the food is swapped for dirt at the lane cell, the cows are read, and the bot walks out through the first gate).
// Arms P1 (5x5, two gates, one cow), P1o (5x5, one gate, one cow), P2 (5x5, two gates, two cows) and P9 (9x9, two gates, two cows).
// Each row says what the server had at each stop, so the master reads counts from the rows and not from a pass or a fail: a cow outside at the end is an outcome, never a failure.
// The walks and waits of a trial live in `animal-pen-walks.ts`.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import type { FakeCell } from "../../../../src/test-support/fake-bot/index.ts";
import type { ContractCheck } from "../checks.ts";
import { AGE_STALE, distance } from "./animal-follow-analysis.ts";
import {
  CLEANUP_TICKS, FLOOR, SETTLE_TICKS, botBlock, fakeProbes, intervene, runMatrix, serverProbes, serverTick, stand, withBlocks, withMob,
  type Probes, type Rig, type ServerReading,
} from "./animal-follow-scene.ts";
import type { ContractSubject, LocalPoint } from "../subject.ts";
import { countArms } from "./animal-gate-arms.ts";
import { gatePlaneCrossing, penRing, type Point } from "./animal-pen-geometry.ts";
import { RESTS_ON, summarizeArms } from "./animal-pen-summary.ts";
import {
  COME_TICKS, DOOR_WAIT, DOORWAY, EXIT_CELL, FOOD_HOLD, LANE_WAIT, LEAVE_SETTLE, LEG_TICKS, LEG_WAIT, LURE_WAIT, SHUT_SETTLE, SHUT_WAIT, WAIT_IN,
  type Stops, type Trial, feetOf, gateWorld, insideTrial, leaveAlone, legTargets, localOf, lureAndShut, enterPen, penPoints, penSideOf, round,
} from "./animal-pen-walks.ts";

/** Eye height of a standing player, 1.62 blocks above the feet **(unverified: not measured on the real server)**; the reach to a block's centre is `src/actions/use-gate/contract.ts:12`, whose server limit is unverified (`knowledge/facts/animal-farm.md`). */
export const EYE_HEIGHT = 1.62;
export const GATE_REACH = 4.5;
/** A gate use is in reach at or under `GATE_REACH`; the boundary is tested on each side (T10). */
export const inReach = (reach: number): boolean => reach <= GATE_REACH;

export interface PenExitArm {
  readonly name: "P1" | "P1o" | "P2" | "P9";
  /** The pen's half width: 2 is the 5x5 pen, 4 the 9x9. */
  readonly half: 2 | 4;
  /** The pen's gates: 1 for an old pen note with no second gate (P1o), 2 otherwise. */
  readonly gates: 1 | 2;
  readonly cows: 1 | 2;
}

export const PEN_EXIT_ARMS: Readonly<Record<PenExitArm["name"], PenExitArm>> = {
  P1: { name: "P1", half: 2, gates: 2, cows: 1 },
  P1o: { name: "P1o", half: 2, gates: 1, cows: 1 },
  P2: { name: "P2", half: 2, gates: 2, cows: 2 },
  P9: { name: "P9", half: 4, gates: 2, cows: 2 },
};

export type PenExitArmName = PenExitArm["name"];

/** Run order (plan c1b): P2 four times, P9 and P1 twice, P1o once, per run; no two trials in a row start in one block. */
export const PEN_EXIT_ORDER: readonly PenExitArmName[] = ["P2", "P9", "P1", "P2", "P1o", "P9", "P2", "P1", "P2"];

/** The trials in order, each with its own name (`P2#1`, `P2#2`, ...). */
export function penExitSchedule(): { name: string; arm: PenExitArmName }[] {
  const seen: Partial<Record<PenExitArmName, number>> = {};
  return PEN_EXIT_ORDER.map((arm) => {
    seen[arm] = (seen[arm] ?? 0) + 1;
    return { name: `${arm}#${seen[arm]}`, arm };
  });
}

/** Every cell of the arms is the gate cell's frame: the gate at local (0, FLOOR, 0). The bot starts outside on the doorway axis, as b1c arm D. */
const BOT_START: LocalPoint = [0.5, FLOOR, -2.5];
const COW_AT: readonly LocalPoint[] = [[0.5, FLOOR, -5.5], [2.0, FLOOR, -5.5]];
const OPEN_GATE: FakeCell = { name: "oak_fence_gate", properties: { facing: "north", open: true } };

const observed = (ticks: number) => ticks + AGE_STALE;
/** The ticks of a stay: each proven wait of it is observed with its own `AGE_STALE`. */
const stay = (...proven: number[]) => proven.reduce((sum, ticks) => sum + observed(ticks), 0);
const copy = ({ x, y, z }: Point): Point => ({ x, y, z });

/** The eye-to-gate-centre distance of a gate use: the eye at `EYE_HEIGHT` above the feet, the gate's block centre. */
export function reachToGate(point: Point, gate: Point): number {
  return Math.hypot(point.x - (gate.x + 0.5), point.y + EYE_HEIGHT - (gate.y + 0.5), point.z - (gate.z + 0.5));
}

export interface Hold { readonly trial: string; readonly block: string; readonly ticks: number }

/**
 * The holds of one walk: each leg stands in the block it ends in, for its walk and, but the last leg, its wait; the last leg's block also keeps `after`
 * (the waits that follow the walk, each a proven wait) and `extra` raw ticks (the cleanup after the trial).
 */
function walkHolds(name: string, label: string, from: LocalPoint, to: LocalPoint, axis: "x" | "z", after: number[], extra = 0): Hold[] {
  const legs = legTargets(from, to, axis);
  return legs.map((leg, index) => {
    const last = index === legs.length - 1;
    const waits = last ? [LEG_TICKS, ...after] : [LEG_TICKS, LEG_WAIT];
    return { trial: `${name} ${label} leg ${index + 1}`, block: botBlock(leg.to), ticks: stay(...waits) + (last ? extra : 0) };
  });
}

/** The holds of one trial: the start, then each walk (its legs) with the waits it stands for, in the order the trial runs them. */
function penHolds(name: string, arm: PenExitArm): Hold[] {
  const { far, corner, lane } = penPoints(arm);
  const cleanup = CLEANUP_TICKS * arm.cows;
  return [
    { trial: `${name} start`, block: botBlock(BOT_START), ticks: stay(COME_TICKS + FOOD_HOLD) },
    ...walkHolds(name, "in", BOT_START, far, "z", [WAIT_IN, SETTLE_TICKS]),
    ...walkHolds(name, "corner", far, corner, "x", [LURE_WAIT]),
    ...walkHolds(name, "lane", corner, lane, "z", [LANE_WAIT, ...Array.from({ length: arm.gates }, () => SHUT_SETTLE), LEAVE_SETTLE]),
    ...walkHolds(name, "door", lane, DOORWAY, "x", [DOOR_WAIT]),
    ...walkHolds(name, "exit", DOORWAY, EXIT_CELL, "z", [SHUT_WAIT], cleanup),
  ];
}

/** Every planned hold, in the order the trials run. */
export function penExitHolds(): Hold[] {
  return penExitSchedule().flatMap(({ name, arm }) => penHolds(name, PEN_EXIT_ARMS[arm]));
}

/** Server ticks the whole assay takes at worst: every planned hold in order. The scene's `goal.timeout` (game seconds) and the wall backstop `timeout + 120 s` at 10 tps must hold it. */
export function worstCaseTicks(): number {
  return penExitHolds().reduce((sum, { ticks }) => sum + ticks, 0);
}

/** Tracks the cows during a trial. */
export type Tracker = ReturnType<typeof trackPen>;

const insideCount = (trial: Trial, readings: ServerReading[]) => readings.filter(({ mob }) => insideTrial(trial, mob)).length;
const gapsOf = (readings: ServerReading[]) => readings.map(({ bot, mob }) => round(distance(bot, mob)));

function where(trial: Trial, readings: ServerReading[]) {
  return readings.map((reading) => {
    const local = localOf(gateWorld(trial), reading.mob);
    return { side: penSideOf(trial.arm.half, local), gap: round(distance(reading.bot, reading.mob)), local: [round(local.x), round(local.z)] };
  });
}

/** The stops a row must carry: a row without one of them is a defect of the check. */
const REQUIRED_STOPS = ["far", "corner", "lane", "door", "shut"] as const;

/**
 * The defects a row is failed on (and only these): a gate use past `GATE_REACH`, an inside shut that does not read shut, and a missing stop.
 * A cow outside at the end and a gate left open are outcomes of the row, counted in the summary, never problems.
 */
export function problemsOf(row: { readonly outcome: string; readonly reach: readonly number[]; readonly shutInside: boolean; readonly feet: Partial<Record<string, unknown>> }): string[] {
  // The outcome is read by the summary, never here: a "kept", "cow outside" or "gate open" row has the same problems.
  return [
    ...(row.reach.every(inReach) ? [] : ["gate use out of reach"]),
    ...(row.shutInside ? [] : ["inside shut not read shut"]),
    ...REQUIRED_STOPS.filter((stop) => row.feet[stop] === undefined).map((stop) => `missing stop ${stop}`),
  ];
}

/** One trial's row: each stop's feet, the legs of each walk, the three settle reads, the gaps at the open, and the defects it is failed on. */
function exitRow(trial: Trial, entered: Entered, foodTick: number, parts: Lure & Leave & { stops: Stops }) {
  const { arm, tracker } = trial;
  const inside = insideCount(trial, parts.end);
  const feet = parts.stops;
  const outcome = !parts.gateShut ? "gate open" : inside === arm.cows ? "kept" : "cow outside";
  return {
    arm: arm.name, restsOn: RESTS_ON[arm.name], outcome,
    came: entered.came, walkedIn: entered.walkedIn, cowsIn: entered.cowsIn, allInTicks: entered.allInTicks,
    legs: { in: entered.walkedIn, lure: parts.lured, lane: parts.lanes },
    lured: parts.lured, shutInside: parts.shutInside, reach: trial.reach, gateShut: parts.gateShut,
    insideAfterIn: insideCount(trial, entered.afterIn), insideBeforeFood: insideCount(trial, parts.atDoor), insideAtEnd: inside,
    settle: [gapsOf(parts.swap), gapsOf(parts.twenty), gapsOf(parts.forty)], openGaps: parts.openGaps,
    feet, distancePastGateFace: round(-localOf(gateWorld(trial), parts.atShut[0]!.bot).z),
    afterIn: where(trial, entered.afterIn), end: where(trial, parts.end), crossings: tracker.crossings, minGap: tracker.minGap,
    ticks: parts.end[0]!.tick - foodTick, problems: problemsOf({ outcome, reach: trial.reach, shutInside: parts.shutInside, feet }),
  };
}

type Entered = Awaited<ReturnType<typeof enterPen>>;
type Lure = Awaited<ReturnType<typeof lureAndShut>>;
type Leave = Awaited<ReturnType<typeof leaveAlone>>;

/** One trial's phases from the cows' arrival to the row: the paced walk in, the lure, the inside shut, then exit A. */
async function runTrial(trial: Trial) {
  const { subject, probes } = trial.rig;
  const food = await intervene(subject, probes, trial.mobs[0]!, "wheat");
  const entered = await enterPen(trial);
  const stops: Stops = { far: feetOf(gateWorld(trial), entered.afterIn[0]!) };
  const lure = await lureAndShut(trial, stops);
  const leave = await leaveAlone(trial, stops);
  return exitRow(trial, entered, food.reading.tick, { ...lure, ...leave, stops });
}

/** One trial's row. */
export type PenRow = Awaited<ReturnType<typeof runTrial>>;

/** One trial (plan c1b): the gates and cells of the arm are laid out, the bot stands outside, and the cows are spawned, whatever happens after. */
export async function penExitTrial(rig: Rig, arm: PenExitArm): Promise<PenRow> {
  const { subject } = rig;
  const gates = [subject.world([0, FLOOR, 0]), subject.world([1, FLOOR, 0])].slice(0, arm.gates);
  const edits = penRing(arm.half, arm.gates).map(({ x, z, gate }) => ({ cell: subject.world([x, FLOOR, z]), block: gate ? OPEN_GATE : "oak_fence" }));
  return withBlocks(subject, edits, async () => {
    for (const cell of gates) assert.equal(await subject.blockIs(cell, "oak_fence_gate", { open: true }), true, "a gate is not open on the server");
    await stand(subject, BOT_START);
    return withCows(subject, arm.cows, async (mobs) => {
      const trial: Trial = { rig, arm, gates, mobs, tracker: trackPen(subject, mobs, gates), reach: [] };
      try {
        return await runTrial(trial);
      } finally {
        trial.tracker.stop();
      }
    });
  });
}

/** Two cows (or one), each spawned at its place outside the pen and removed after the trial, whatever happens. */
function withCows<T>(subject: ContractSubject, count: number, run: (mobs: Entity[]) => Promise<T>, mobs: Entity[] = []): Promise<T> {
  if (mobs.length === count) return run(mobs);
  return withMob(subject, { name: "cow", at: COW_AT[mobs.length]!, baby: false }, (mob) => withCows(subject, count, run, [...mobs, mob]));
}

/** Follows the cows while a trial runs: each gate-plane crossing with its phase, and the closest bot-to-cow gap per phase. */
function trackPen(subject: ContractSubject, mobs: Entity[], gates: readonly Vec3[]) {
  const crossings: { cow: number; dir: "in" | "out"; phase: string }[] = [];
  const minGap: Record<string, number> = {};
  const last = mobs.map((mob) => copy(mob.position));
  let phase = "come";
  const onMoved = (entity: Entity) => {
    const index = mobs.indexOf(entity);
    if (index < 0) return;
    const now = copy(entity.position);
    for (const gate of gates) {
      const dir = gatePlaneCrossing(gate, last[index]!, now);
      if (dir !== null) {
        crossings.push({ cow: index, dir, phase });
        break;
      }
    }
    last[index] = now;
  };
  const onTick = () => {
    const bot = subject.bot.entity.position;
    for (const mob of mobs) {
      const gap = round(Math.hypot(mob.position.x - bot.x, mob.position.z - bot.z));
      minGap[phase] = Math.min(minGap[phase] ?? 99, gap);
    }
  };
  subject.bot.on("entityMoved", onMoved);
  subject.bot.on("physicsTick", onTick);
  return {
    crossings,
    minGap,
    setPhase(next: string) { phase = next; },
    stop() {
      subject.bot.off("entityMoved", onMoved);
      subject.bot.off("physicsTick", onTick);
    },
  };
}

/** The whole pen exit on a subject whose server readings come from `probes`. */
export async function runPenExit(subject: ContractSubject, probes: Probes): Promise<string> {
  const rig = { subject, probes };
  const startedMs = subject.now();
  const startedTick = await serverTick(subject);
  const matrix = penExitSchedule().map(({ name, arm }) => ({ name, run: () => penExitTrial(rig, PEN_EXIT_ARMS[arm]) }));
  const { results, failures } = await runMatrix(matrix);
  const endedTick = await serverTick(subject);
  const wallSeconds = (subject.now() - startedMs) / 1000;
  const report = JSON.stringify({
    serverSpeed: { ticks: endedTick - startedTick, wallSeconds, ticksPerSecond: (endedTick - startedTick) / wallSeconds },
    resolution: `client ages come one packet per 20 ticks: every window is {min,max} of that (${AGE_STALE} each way); server ticks are exact to the reading (about 2)`,
    arms: countArms(results), summary: summarizeArms(results), results, failures,
  });
  assert.deepEqual(failures, [], report);
  return report;
}

export const animalPenExit: ContractCheck = {
  name: "animal-pen-exit",
  withoutRuntime: true,
  fakePhysics: true,
  fakeTickRates: [20, 10],
  waitsForFake: "b1d",
  fixture: { cells: {}, carried: { dirt: 1, wheat: 1 }, position: [0.5, FLOOR, 0.5] },
  run: (subject) => runPenExit(subject, subject.chunkPackets === "server" ? serverProbes(subject) : fakeProbes(subject)),
};
