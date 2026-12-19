// The pen exit (plan 2026-12-14-animal-farm-capture-a2, task b1e): a way out of a pen that leaves two cows inside, and a way to bring two cows in.
// Q1, Q2 and Q9 are asserted (b5 and b7 rest on them); J is a discovery arm (the probe: 0 of 20 came in); D3 is b1c's arm D, the control.
// Each row says what the server had at each stop, so the master reads counts from the rows and not from a pass or a fail.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import type { FakeCell } from "../../../../src/test-support/fake-bot/index.ts";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS, afterServerTicks } from "../server-answer.ts";
import { type ContractSubject, type LocalPoint, settleWithin } from "../subject.ts";
import { holdInHand } from "./combat-scene.ts";
import { AGE_STALE, distance } from "./animal-follow-analysis.ts";
import {
  CLEANUP_TICKS, FLOOR, SETTLE_TICKS, botBlock, fakeProbes, intervene, runMatrix, serverProbes, serverTick, stand, waitFor, walkAlong, withBlocks, withMob,
  type Probes, type Rig, type ServerReading,
} from "./animal-follow-scene.ts";
import { countArms, plannedHolds as gateArmHolds, shutTrial } from "./animal-gate-arms.ts";
import { gatePlaneCrossing, insidePen, penRing, type Point } from "./animal-pen-geometry.ts";
import { RESTS_ON, summarizeArms } from "./animal-pen-summary.ts";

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
const DOORWAY: LocalPoint = [0.5, FLOOR, 1.5];
const EXIT_CELL: LocalPoint = [0.5, FLOOR, -0.6];
const COW_AT: readonly LocalPoint[] = [[0.5, FLOOR, -5.5], [2.0, FLOOR, -5.5]];
const OPEN_GATE: FakeCell = { name: "oak_fence_gate", properties: { facing: "north", open: true } };

const COME_TICKS = 100;
const FOOD_HOLD = 5;
const IN_TICKS = 140;
const WAIT_IN = 200;
const LURE_TICKS = 60;
const LURE_WAIT = 40;
const LANE_TICKS = 100;
const LANE_WAIT = 20;
const DOOR_TICKS = 60;
const DOOR_WAIT = 20;
const EXIT_TICKS = 60;
const SHUT_WAIT = 35;
/** A gate use's own settle inside the shut-inside step. */
const SHUT_SETTLE = 5;

/** A cow within this many blocks of the bot is "at the bot" before it walks in (as the probe). */
const NEAR = 3.2;

const observed = (ticks: number) => ticks + AGE_STALE;
const round = (value: number) => Math.round(value * 100) / 100;
const copy = ({ x, y, z }: Point): Point => ({ x, y, z });
const localOf = (gate: Point, point: Point): Point => ({ x: point.x - gate.x, y: point.y - gate.y, z: point.z - gate.z });

/**
 * Which side of a pen a point stands on, in the gate cell's frame: the fence's centre line rule (`insidePen`) everywhere, the doorway cell too:
 * a cow there with its centre at z 0.5 or past it, behind a shut gate, is inside; one before that plane is outside (it followed the bot out).
 * One rule for the counts and the rows (a first version labelled that cell "gate" and counted a cow at z 0.82 as lost, b1e batch at 20 tps).
 */
export function penSideOf(half: number, point: Point): "inside" | "outside" {
  return insidePen(half, point) ? "inside" : "outside";
}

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

/** The pen's points in the gate cell's frame: the far row (where the bot walks in), the corner by the far wall, the lane's foot by the gate. */
function penPoints(arm: PenExitArm) {
  const far: LocalPoint = [0.5, FLOOR, 2 * arm.half + 1.5];
  const corner: LocalPoint = [arm.half + 0.5, FLOOR, far[2]];
  const lane: LocalPoint = [arm.half + 0.5, FLOOR, 1.5];
  return { far, corner, lane };
}

type Tracker = ReturnType<typeof trackPen>;
type Stops = Record<string, { x: number; z: number }>;

/** One trial's state: its rig and arm, the arm's gate cells, the cows, the tracker, and each gate use's eye-to-centre reach. */
interface Trial {
  readonly rig: Rig;
  readonly arm: PenExitArm;
  readonly gates: readonly Vec3[];
  readonly mobs: Entity[];
  readonly tracker: Tracker;
  readonly reach: number[];
}

const gateWorld = (trial: Trial): Vec3 => trial.gates[0]!;
const insideTrial = (trial: Trial, point: Point) => penSideOf(trial.arm.half, localOf(gateWorld(trial), point)) === "inside";
const insideCount = (trial: Trial, readings: ServerReading[]) => readings.filter(({ mob }) => insideTrial(trial, mob)).length;
const feetOf = (gate: Point, reading: ServerReading) => {
  const local = localOf(gate, reading.bot);
  return { x: round(local.x), z: round(local.z) };
};

function where(trial: Trial, readings: ServerReading[]) {
  return readings.map((reading) => {
    const local = localOf(gateWorld(trial), reading.mob);
    return { side: penSideOf(trial.arm.half, local), gap: round(distance(reading.bot, reading.mob)), local: [round(local.x), round(local.z)] };
  });
}

async function readAll(probes: Probes, mobs: Entity[]): Promise<ServerReading[]> {
  const out: ServerReading[] = [];
  for (const mob of mobs) out.push(await probes.read(mob));
  return out;
}

async function allClosed(subject: ContractSubject, cells: readonly Vec3[]): Promise<boolean> {
  for (const cell of cells) if (!(await subject.blockIs(cell, "oak_fence_gate", { open: false }))) return false;
  return true;
}

/** One gate use per cell of the first `count` gates: its reach is recorded, its answer must come without error. */
async function useGates(trial: Trial, count: number, label: string, settle: number) {
  const { subject } = trial.rig;
  for (const cell of trial.gates.slice(0, count)) {
    const block = subject.bot.blockAt(cell);
    assert.ok(block, "a gate block is not in the client's world");
    const eye = subject.bot.entity.position.offset(0, subject.bot.entity.height * 0.9, 0);
    trial.reach.push(round(eye.distanceTo(block.position.offset(0.5, 0.5, 0.5))));
    const answer = await settleWithin(subject, subject.bot.activateBlock(block), ANSWER_WALL_MS);
    assert.ok(answer !== null && !answer.error, `${label}: the gate use failed: ${answer?.error?.message ?? "not answered"}`);
    if (settle > 0) await afterServerTicks(subject, settle, label);
  }
}

/** The cows come to the bot outside, it walks in along the far row, and the cows are waited for inside. */
async function enterPen(trial: Trial) {
  const { subject } = trial.rig;
  const { arm, mobs, tracker } = trial;
  const came = await waitFor(subject, () => mobs.every((mob) => mob.position.distanceTo(subject.bot.entity.position) <= NEAR), COME_TICKS, `${arm.name}: cows at the bot outside`);
  tracker.setPhase("in");
  const walkedIn = await walkAlong(subject, penPoints(arm).far, "z", IN_TICKS);
  const arrived = subject.bot.time.age;
  const cowsIn = await waitFor(subject, () => mobs.every((mob) => insideTrial(trial, mob.position)), WAIT_IN, `${arm.name}: cows inside`);
  const allInTicks = subject.bot.time.age - arrived;
  await afterServerTicks(subject, SETTLE_TICKS, `${arm.name}: cows settle`);
  return { came, walkedIn, cowsIn, allInTicks, afterIn: await readAll(trial.rig.probes, mobs) };
}

/** The lure: the bot walks to the corner, then down the lane, with the cows following; the gates are shut from inside. */
async function lureAndShut(trial: Trial, stops: Stops) {
  const { subject, probes } = trial.rig;
  const { arm, mobs, tracker } = trial;
  const { corner, lane } = penPoints(arm);
  tracker.setPhase("lure");
  const lured = await walkAlong(subject, corner, "x", LURE_TICKS);
  await afterServerTicks(subject, LURE_WAIT, `${arm.name}: cows follow to the corner`);
  stops.corner = feetOf(gateWorld(trial), (await readAll(probes, mobs))[0]!);
  tracker.setPhase("lane");
  await walkAlong(subject, lane, "z", LANE_TICKS);
  await afterServerTicks(subject, LANE_WAIT, `${arm.name}: cows follow down the lane`);
  stops.lane = feetOf(gateWorld(trial), (await readAll(probes, mobs))[0]!);
  tracker.setPhase("shut inside");
  await useGates(trial, arm.gates, "shut from inside", SHUT_SETTLE);
  return { lured, shutInside: await allClosed(subject, trial.gates) };
}

/** The walk to the doorway, the food put away, the first gate opened, the bot out and the gate shut from outside. */
async function leaveAndShut(trial: Trial, stops: Stops) {
  const { subject, probes } = trial.rig;
  const { arm, mobs, tracker } = trial;
  tracker.setPhase("to door");
  await walkAlong(subject, DOORWAY, "x", DOOR_TICKS);
  await afterServerTicks(subject, DOOR_WAIT, `${arm.name}: cows behind the bot`);
  const beforeFood = await readAll(probes, mobs);
  stops.door = feetOf(gateWorld(trial), beforeFood[0]!);
  tracker.setPhase("food away");
  await holdInHand(subject, "dirt");
  await afterServerTicks(subject, FOOD_HOLD, `${arm.name}: dirt seen`);
  tracker.setPhase("open");
  await useGates(trial, 1, "open to leave", 0);
  tracker.setPhase("out");
  await walkAlong(subject, EXIT_CELL, "z", EXIT_TICKS);
  tracker.setPhase("shut");
  await useGates(trial, 1, "shut from outside", 0);
  const atShut = await readAll(probes, mobs);
  stops.shut = feetOf(gateWorld(trial), atShut[0]!);
  await afterServerTicks(subject, SHUT_WAIT, `${arm.name}: gate after the use`);
  const gateShut = await allClosed(subject, trial.gates);
  return { beforeFood, atShut, gateShut, end: await readAll(probes, mobs) };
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
