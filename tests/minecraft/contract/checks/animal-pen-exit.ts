// The pen exit (plan 2026-12-14-animal-farm-capture-a2, task b1e; paced walks and exit A by plan 2026-12-14-animal-farm-capture-a3, task c1b; exit N, the control
// A2, the body-clear rule and the trace by plan 2026-12-14-animal-farm-capture-a4, task d1a): a way out of a pen that leaves one or two cows inside. Exit A
// (control): the food is swapped for dirt at the lane cell, the cows are read, the bot walks to the doorway and reads again, then walks out through the first
// gate. Exit N: the same up to the doorway, where the bot opens on arrival with no read between.
// Arms A2 (exit A, 5x5, two gates, two cows), N1 (5x5, two gates, one cow), N1o (5x5, one gate, one cow), N2 (5x5, two gates, two cows) and N9 (9x9, two gates,
// two cows).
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
import { FOLLOW_WAIT } from "../../../../src/actions/lead-animals/lead-constants.ts";
import { gatePlaneCrossing, penRing, type Point } from "./animal-pen-geometry.ts";
import { RESTS_ON, summarizeArms } from "./animal-pen-summary.ts";
import {
  COME_TICKS, DOOR_WAIT, DOORWAY, EXIT_CELL, FOOD_HOLD, LANE_WAIT, LEAVE_SETTLE, LEG_TICKS, LURE_WAIT, SHUT_SETTLE, SHUT_WAIT, WAIT_IN,
  type Stops, type Trial, feetOf, gateWorld, inGateCell, insideTrial, leaveAlone, leaveOnArrival, legTargets, localOf, lureAndShut, enterPen, penPoints,
  overGate, penSideOf, round, side,
} from "./animal-pen-walks.ts";

/** Eye height of a standing player, 1.62 blocks above the feet **(unverified: not measured on the real server)**; the reach to a block's centre is `src/actions/use-gate/contract.ts:12`, whose server limit is unverified (`knowledge/facts/animal-farm.md`). */
export const EYE_HEIGHT = 1.62;
export const GATE_REACH = 4.5;
/** A gate use is in reach at or under `GATE_REACH`; the boundary is tested on each side (T10). */
export const inReach = (reach: number): boolean => reach <= GATE_REACH;

export interface PenExitArm {
  readonly name: "A2" | "N1" | "N1o" | "N2" | "N9";
  /** The pen's half width: 2 is the 5x5 pen, 4 the 9x9. */
  readonly half: 2 | 4;
  /** The pen's gates: 1 for an old pen note with no second gate (N1o), 2 otherwise. */
  readonly gates: 1 | 2;
  readonly cows: 1 | 2;
  /** The exit: A (the control, reads at the doorway) or N (opens on arrival, no read between the arrival and the shut send). */
  readonly exit: "A" | "N";
}

export const PEN_EXIT_ARMS: Readonly<Record<PenExitArm["name"], PenExitArm>> = {
  A2: { name: "A2", half: 2, gates: 2, cows: 2, exit: "A" },
  N1: { name: "N1", half: 2, gates: 2, cows: 1, exit: "N" },
  N1o: { name: "N1o", half: 2, gates: 1, cows: 1, exit: "N" },
  N2: { name: "N2", half: 2, gates: 2, cows: 2, exit: "N" },
  N9: { name: "N9", half: 4, gates: 2, cows: 2, exit: "N" },
};

export type PenExitArmName = PenExitArm["name"];

/** Run order (plan a4 task d1a): N2 three times, A2 and N9 twice, N1 and N1o once, per run; no two trials in a row start in one block. */
export const PEN_EXIT_ORDER: readonly PenExitArmName[] = ["N2", "A2", "N9", "N1", "N2", "N1o", "N9", "A2", "N2"];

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
    const waits = last ? [LEG_TICKS, ...after] : [LEG_TICKS, FOLLOW_WAIT];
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
    ...walkHolds(name, "door", lane, DOORWAY, "x", arm.exit === "A" ? [DOOR_WAIT] : []),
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
    return {
      side: penSideOf(trial.arm.half, local), gap: round(distance(reading.bot, reading.mob)), local: [round(local.x), round(local.z)],
      inGate: inGateCell(gateWorld(trial), reading.mob),
    };
  });
}

/** The stops a row must carry: a row without one of them is a defect of the check. */
const REQUIRED_STOPS = ["far", "corner", "lane", "door", "shut"] as const;

/**
 * The defects a row is failed on (and only these): a gate use past `GATE_REACH`, an inside shut that does not read shut, a missing stop, and a shut sent or
 * left with the body in the gate cell (`bodyInGate`: the gate could not close on it). A cow outside at the end and a gate left open are outcomes of the row,
 * counted in the summary, never problems.
 */
export function problemsOf(row: {
  readonly outcome: string; readonly reach: readonly number[]; readonly shutInside: boolean; readonly feet: Partial<Record<string, unknown>>; readonly bodyInGate?: boolean;
}): string[] {
  // The outcome is read by the summary, never here: a "kept", "cow outside" or "gate open" row has the same problems.
  return [
    ...(row.reach.every(inReach) ? [] : ["gate use out of reach"]),
    ...(row.shutInside ? [] : ["inside shut not read shut"]),
    ...REQUIRED_STOPS.filter((stop) => row.feet[stop] === undefined).map((stop) => `missing stop ${stop}`),
    ...(row.bodyInGate ? ["shut with the body in the gate cell"] : []),
  ];
}

/** One trial's row: each stop's feet, the legs of each walk, the settle reads, the gaps at the open (and which source gave them), the trace, and the defects. */
function exitRow(trial: Trial, entered: Entered, foodTick: number, parts: Lure & Leave & { stops: Stops }) {
  const { arm, tracker, rig } = trial;
  const inside = insideCount(trial, parts.end);
  const feet = parts.stops;
  const outcome = !parts.gateShut ? "gate open" : inside === arm.cows ? "kept" : "cow outside";
  // Exit A's open reads come from the server (its door read), exit N's from the client's places at the walk's end.
  const atOpen = parts.openSource === "server" ? parts.atDoor : parts.atOpen;
  const bodyInGate = parts.shutSend.bodyInGate;
  const openClientTicks = tracker.open !== null && tracker.shut !== null ? tracker.shut.tick - tracker.open.tick : null;
  // Every server read of the exit, in order, with each cow's `held` answer (exit A's six reads, exit N's four): the proof that the food is gone.
  const serverReads = parts.openSource === "server"
    ? [parts.swap, parts.twenty, parts.forty, parts.atDoor, parts.atShut, parts.end]
    : [parts.swap, parts.twenty, parts.forty, parts.atShut];
  return {
    held: serverReads.map((reads) => reads.map(({ held }) => held)),
    arm: arm.name, restsOn: RESTS_ON[arm.name], exit: arm.exit, openSource: parts.openSource, outcome,
    came: entered.came, walkedIn: entered.walkedIn, cowsIn: entered.cowsIn, allInTicks: entered.allInTicks,
    legs: { in: entered.walkedIn, lure: parts.lured, lane: parts.lanes },
    lured: parts.lured, shutInside: parts.shutInside, reach: trial.reach, gateShut: parts.gateShut, bodyInGate,
    insideAfterIn: insideCount(trial, entered.afterIn), insideBeforeFood: insideCount(trial, atOpen), insideAtEnd: inside,
    settle: [gapsOf(parts.swap), gapsOf(parts.twenty), gapsOf(parts.forty)], openGaps: parts.openGaps,
    sideAt40: parts.forty.map(({ bot, mob }) => side(rig.subject.world(DOORWAY), bot, mob)),
    feet, distancePastGateFace: round(-localOf(gateWorld(trial), parts.atShut[0]!.bot).z),
    afterIn: where(trial, entered.afterIn), end: where(trial, parts.end), crossings: tracker.crossings, minGap: tracker.minGap,
    trace: tracker.samples, clientTicks: tracker.ticks, openClientTicks, shutSend: tracker.shut,
    ticks: parts.end[0]!.tick - foodTick,
    problems: problemsOf({ outcome, reach: trial.reach, shutInside: parts.shutInside, feet, bodyInGate }),
  };
}

type Entered = Awaited<ReturnType<typeof enterPen>>;
type Lure = Awaited<ReturnType<typeof lureAndShut>>;
/** Exit A's leave (the server's reads, `atDoor`) or exit N's (the client's places, `atOpen`): the row reads `openSource` to tell them apart. */
type Leave = Awaited<ReturnType<typeof leaveAlone>> | Awaited<ReturnType<typeof leaveOnArrival>>;

/** One trial's phases from the cows' arrival to the row: the paced walk in, the lure, the inside shut, then the exit of its arm (A or N). */
async function runTrial(trial: Trial) {
  const { subject, probes } = trial.rig;
  const food = await intervene(subject, probes, trial.mobs[0]!, "wheat");
  const entered = await enterPen(trial);
  const stops: Stops = { far: feetOf(gateWorld(trial), entered.afterIn[0]!) };
  const lure = await lureAndShut(trial, stops);
  const leave = trial.arm.exit === "A" ? await leaveAlone(trial, stops) : await leaveOnArrival(trial, stops);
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

/** One trace sample: the client tick (0 at the swap), the world age last seen, and the bot's and each cow's place in the gate cell's frame (2 decimals). */
export interface TraceSample { readonly tick: number; readonly age: number; readonly bot: readonly [number, number]; readonly cows: readonly (readonly [number, number])[] }
/** A cow at the shut send: its place, its centre's gap to the line z 0.5 (negative: before the gate plane), and whether its body overlaps the gate cell. */
export interface ShutCow { readonly at: readonly [number, number]; readonly gapToLine: number; readonly overGate: boolean }

/**
 * Follows the cows while a trial runs: each gate-plane crossing with its phase, its client tick, its place and whether the shut was sent yet; the closest
 * bot-to-cow gap per phase; the trace (every 5th client tick from the swap, `startTrace`); the client tick of the open send and of the shut send with the
 * cows' places at the shut send. Client ticks are the physics ticks (20 a second at either server rate).
 */
function trackPen(subject: ContractSubject, mobs: Entity[], gates: readonly Vec3[]) {
  const gate = gates[0]!;
  const crossings: { cow: number; dir: "in" | "out"; phase: string; tick: number; at: readonly [number, number]; beforeShut: boolean }[] = [];
  const minGap: Record<string, number> = {};
  const samples: TraceSample[] = [];
  const last = mobs.map((mob) => copy(mob.position));
  let phase = "come";
  let tracing = false;
  let ticks = 0;
  let open: { readonly tick: number } | null = null;
  let shut: { readonly tick: number; readonly bot: readonly [number, number]; readonly cows: readonly ShutCow[] } | null = null;
  const planeOf = (point: Point): [number, number] => {
    const local = localOf(gate, point);
    return [round(local.x), round(local.z)];
  };
  const sample = (): TraceSample => ({ tick: ticks, age: subject.bot.time.age, bot: planeOf(subject.bot.entity.position), cows: mobs.map((mob) => planeOf(mob.position)) });
  const onMoved = (entity: Entity) => {
    const index = mobs.indexOf(entity);
    if (index < 0) return;
    const now = copy(entity.position);
    for (const each of gates) {
      const dir = gatePlaneCrossing(each, last[index]!, now);
      if (dir !== null) {
        crossings.push({ cow: index, dir, phase, tick: ticks, at: planeOf(now), beforeShut: shut === null });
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
    if (!tracing) return;
    ticks += 1;
    if (ticks % 5 === 0) samples.push(sample());
  };
  subject.bot.on("entityMoved", onMoved);
  subject.bot.on("physicsTick", onTick);
  return {
    crossings,
    minGap,
    samples,
    /** The client ticks counted since the swap. */
    get ticks() { return ticks; },
    get open() { return open; },
    get shut() { return shut; },
    startTrace() {
      tracing = true;
      ticks = 0;
      samples.push(sample());
    },
    opened() { open = { tick: ticks }; },
    shutSent() {
      shut = {
        tick: ticks, bot: planeOf(subject.bot.entity.position),
        cows: mobs.map((mob) => ({ at: planeOf(mob.position), gapToLine: round(localOf(gate, mob.position).z - 0.5), overGate: overGate(gate, mob) })),
      };
    },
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
  fixture: { cells: {}, carried: { dirt: 1, wheat: 1 }, position: [0.5, FLOOR, 0.5] },
  run: (subject) => runPenExit(subject, subject.chunkPackets === "server" ? serverProbes(subject) : fakeProbes(subject)),
};
