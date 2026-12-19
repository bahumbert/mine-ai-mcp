// The pen exit (plan 2026-12-14-animal-farm-capture-a2, task b1e): a way out of a pen that leaves two cows inside, and a way to bring two cows in.
// Q1, Q2 and Q9 are asserted (b5 and b7 rest on them); J is a discovery arm (the probe: 0 of 20 came in); D3 is b1c's arm D, the control.
// Each row says what the server had at each stop, so the master reads counts from the rows and not from a pass or a fail.
// The walks and waits of a trial live in `animal-pen-walks.ts` (task c1a).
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
import { countArms, plannedHolds as gateArmHolds, shutTrial } from "./animal-gate-arms.ts";
import { gatePlaneCrossing, penRing, type Point } from "./animal-pen-geometry.ts";
import { RESTS_ON, summarizeArms } from "./animal-pen-summary.ts";
import {
  COME_TICKS, DOOR_TICKS, DOOR_WAIT, DOORWAY, EXIT_CELL, EXIT_TICKS, FOOD_HOLD, IN_TICKS, LANE_TICKS, LANE_WAIT, LURE_TICKS, LURE_WAIT, SHUT_SETTLE,
  SHUT_WAIT, WAIT_IN, type Stops, type Trial, feetOf, gateWorld, insideTrial, leaveAndShut, lureAndShut, enterPen, penPoints, penSideOf, round,
  localOf,
} from "./animal-pen-walks.ts";

/** Eye height of a standing player, 1.62 blocks above the feet **(unverified: not measured on the real server)**; the reach to a block's centre is `src/actions/use-gate/contract.ts:12`, whose server limit is unverified (`knowledge/facts/animal-farm.md`). */
export const EYE_HEIGHT = 1.62;
export const GATE_REACH = 4.5;
/** A gate use is in reach at or under `GATE_REACH`; the boundary is tested on each side (T10). */
export const inReach = (reach: number): boolean => reach <= GATE_REACH;

export interface PenExitArm {
  readonly name: "Q1" | "Q2" | "Q9" | "J";
  /** The pen's half width: 2 is the 5x5 pen, 4 the 9x9. */
  readonly half: 2 | 4;
  readonly gates: 1 | 2;
  readonly cows: 1 | 2;
  /** Only an asserted arm turns its row's problems into the check's failures. */
  readonly asserted: boolean;
  /** A discovery arm without an exit walks in and stops: J. */
  readonly exit: boolean;
}

export const PEN_EXIT_ARMS: Readonly<Record<PenExitArm["name"], PenExitArm>> = {
  Q1: { name: "Q1", half: 2, gates: 1, cows: 1, asserted: true, exit: true },
  Q2: { name: "Q2", half: 2, gates: 2, cows: 2, asserted: true, exit: true },
  Q9: { name: "Q9", half: 4, gates: 2, cows: 2, asserted: true, exit: true },
  J: { name: "J", half: 2, gates: 1, cows: 2, asserted: false, exit: false },
};

export type PenExitArmName = PenExitArm["name"] | "D3";

/** Run order: each arm three times (Q1, Q2), two times (Q9, J, D3) per run, as the plan asks. No two trials in a row start in one block. */
export const PEN_EXIT_ORDER: readonly PenExitArmName[] = ["Q1", "Q2", "Q9", "J", "D3", "Q1", "Q2", "Q9", "J", "D3", "Q1", "Q2"];

/** The trials in order, each with its own name (`Q1#1`, `Q1#2`, ...). */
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
const copy = ({ x, y, z }: Point): Point => ({ x, y, z });

/** The eye-to-gate-centre distance of a gate use: the eye at `EYE_HEIGHT` above the feet, the gate's block centre. */
export function reachToGate(point: Point, gate: Point): number {
  return Math.hypot(point.x - (gate.x + 0.5), point.y + EYE_HEIGHT - (gate.y + 0.5), point.z - (gate.z + 0.5));
}

export interface Hold { readonly trial: string; readonly block: string; readonly ticks: number }

/** The holds of one Q or J trial: the bot stands in each block for the waits and walks of its phase (the walk's budget counts in the block it ends in). */
function penHolds(name: string, arm: PenExitArm): Hold[] {
  const { far, corner, lane } = penPoints(arm);
  const cleanup = CLEANUP_TICKS * arm.cows;
  const hold = (label: string, at: LocalPoint, ticks: number, extra = 0): Hold => ({ trial: `${name} ${label}`, block: botBlock(at), ticks: observed(ticks) + extra });
  if (!arm.exit) {
    return [hold("start", BOT_START, COME_TICKS + FOOD_HOLD), hold("in", far, IN_TICKS + WAIT_IN + SETTLE_TICKS, cleanup)];
  }
  return [
    hold("start", BOT_START, COME_TICKS + FOOD_HOLD),
    hold("in", far, IN_TICKS + WAIT_IN + SETTLE_TICKS),
    hold("corner", corner, LURE_TICKS + LURE_WAIT),
    hold("lane", lane, LANE_TICKS + LANE_WAIT + SHUT_SETTLE * arm.gates),
    hold("door", DOORWAY, DOOR_TICKS + DOOR_WAIT + FOOD_HOLD),
    hold("exit", EXIT_CELL, EXIT_TICKS + SHUT_WAIT, cleanup),
  ];
}

/** Every planned hold, in the order the trials run. D3's holds are b1c's arm D (from `plannedHolds`), taken as they are. */
export function penExitHolds(): Hold[] {
  return penExitSchedule().flatMap(({ name, arm }) => {
    if (arm === "D3") return gateArmHolds().filter(({ trial }) => trial.startsWith("arm D")).map(({ trial, block, ticks }) => ({ trial: `${name} ${trial}`, block, ticks }));
    return penHolds(name, PEN_EXIT_ARMS[arm]);
  });
}

/** Server ticks the whole assay takes at worst: every planned hold in order. The scene's `goal.timeout` (game seconds) and the wall backstop `timeout + 120 s` at 10 tps must hold it. */
export function worstCaseTicks(): number {
  return penExitHolds().reduce((sum, { ticks }) => sum + ticks, 0);
}

/** Tracks the cows during a trial. */
export type Tracker = ReturnType<typeof trackPen>;

const insideCount = (trial: Trial, readings: ServerReading[]) => readings.filter(({ mob }) => insideTrial(trial, mob)).length;

function where(trial: Trial, readings: ServerReading[]) {
  return readings.map((reading) => {
    const local = localOf(gateWorld(trial), reading.mob);
    return { side: penSideOf(trial.arm.half, local), gap: round(distance(reading.bot, reading.mob)), local: [round(local.x), round(local.z)] };
  });
}

/** The discovery arm J's row: the cows that came in and how many are inside before the food. */
function discoveryRow(trial: Trial, entered: Entered, foodTick: number, stops: Stops) {
  const inside = insideCount(trial, entered.afterIn);
  return {
    arm: trial.arm.name, restsOn: RESTS_ON[trial.arm.name], outcome: `inside ${inside}`, came: entered.came, walkedIn: entered.walkedIn, cowsIn: entered.cowsIn, allInTicks: entered.allInTicks,
    insideBeforeFood: inside, feet: stops, reach: trial.reach, afterIn: where(trial, entered.afterIn), crossings: trial.tracker.crossings, minGap: trial.tracker.minGap,
    ticks: entered.afterIn[0]!.tick - foodTick, problems: [] as string[],
  };
}

type Entered = Awaited<ReturnType<typeof enterPen>>;
type Lure = Awaited<ReturnType<typeof lureAndShut>>;
type Leave = Awaited<ReturnType<typeof leaveAndShut>>;

/** The Q arm's row: the outcome (kept, cow outside, gate open), each stop, and the asserted problems. */
function exitRow(trial: Trial, entered: Entered, foodTick: number, parts: Lure & Leave & { stops: Stops }) {
  const { arm, tracker } = trial;
  const inside = insideCount(trial, parts.end);
  const problems = arm.asserted ? [
    ...(parts.gateShut ? [] : ["gate open at the end"]),
    ...(inside === arm.cows ? [] : ["cow outside at the end"]),
    ...(trial.reach.every(inReach) ? [] : ["gate use out of reach"]),
  ] : [];
  return {
    arm: arm.name, restsOn: RESTS_ON[arm.name], outcome: !parts.gateShut ? "gate open" : inside === arm.cows ? "kept" : "cow outside", came: entered.came, walkedIn: entered.walkedIn, cowsIn: entered.cowsIn, allInTicks: entered.allInTicks,
    lured: parts.lured, shutInside: parts.shutInside, reach: trial.reach, gateShut: parts.gateShut, insideAfterIn: insideCount(trial, entered.afterIn), insideBeforeFood: insideCount(trial, parts.beforeFood), insideAtEnd: inside,
    feet: parts.stops, distancePastGateFace: round(-localOf(gateWorld(trial), parts.atShut[0]!.bot).z),
    afterIn: where(trial, entered.afterIn), end: where(trial, parts.end), crossings: tracker.crossings, minGap: tracker.minGap, ticks: parts.end[0]!.tick - foodTick, problems,
  };
}

/** One trial's phases from the cows' arrival to the row: J stops once the cows are in, Q runs the whole sequence. */
async function runTrial(trial: Trial) {
  const { subject, probes } = trial.rig;
  const food = await intervene(subject, probes, trial.mobs[0]!, "wheat");
  const entered = await enterPen(trial);
  const stops: Stops = { far: feetOf(gateWorld(trial), entered.afterIn[0]!) };
  if (!trial.arm.exit) return discoveryRow(trial, entered, food.reading.tick, stops);
  const lure = await lureAndShut(trial, stops);
  const leave = await leaveAndShut(trial, stops);
  return exitRow(trial, entered, food.reading.tick, { ...lure, ...leave, stops });
}

/** One trial's row: a Q row carries `reach`, a J row does not. */
export type PenRow = Awaited<ReturnType<typeof runTrial>>;

/** The Q sequence (the probe's `doorQuick`, G17): the cows come to the bot outside, it walks in, waits for both inside, lures them to the corner and down the lane, shuts the gates from inside, walks to the doorway, puts the food away, opens the first gate, walks out and shuts it. */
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
  const matrix = penExitSchedule().map(({ name, arm }) => ({
    name,
    run: () => arm === "D3" ? shutTrial(rig) : penExitTrial(rig, PEN_EXIT_ARMS[arm]),
  }));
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
