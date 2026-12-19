// The pen exit's walks (plan 2026-12-14-animal-farm-capture-a2, task b1e; moved here by plan 2026-12-14-animal-farm-capture-a3, task c1a; paced legs and exit A by task c1b):
// the bot's legs, waits and gate uses of one trial, and the helpers they share with the rows in `animal-pen-exit.ts`.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import { ANSWER_WALL_MS, afterServerTicks } from "../server-answer.ts";
import { type ContractSubject, type LocalPoint, holdsWithin, settleWithin } from "../subject.ts";
import { holdInHand } from "./combat-scene.ts";
import { FLOOR, SETTLE_TICKS, type Probes, type Rig, type ServerReading, waitFor, walkAlong } from "./animal-follow-scene.ts";
import { distance } from "./animal-follow-analysis.ts";
import { type Point, insidePen } from "./animal-pen-geometry.ts";
import type { PenExitArm, Tracker } from "./animal-pen-exit.ts";
import { cellIntersectsBody, cellIntersectsPlayerBody } from "../../../../src/utils/geometry.ts";

export const DOORWAY: LocalPoint = [0.5, FLOOR, 1.5];
export const EXIT_CELL: LocalPoint = [0.5, FLOOR, -0.6];
/** The item every server read asks about in the bot's main hand (`held`): after the swap it is dirt, so the read is false, which is the proof the food is gone. */
export const HELD = "wheat";

export const COME_TICKS = 100;
export const FOOD_HOLD = 5;
export const WAIT_IN = 200;
export const LURE_WAIT = 40;
export const LANE_WAIT = 20;
export const DOOR_WAIT = 20;
export const SHUT_WAIT = 35;
/** A gate use's own settle inside the shut-inside step. */
export const SHUT_SETTLE = 5;
/** Exit A's settle at the lane cell: the reads at the swap, at +20 and at +40 proven ticks (a trial value, its 10 tps end unmeasured). */
export const LEAVE_SETTLE = 40;
/** Server ticks one walk leg may take: a `walkAlong` budget (the plan's `LEG_TICKS`). */
export const LEG_TICKS = 60;
/**
 * The longest leg of a paced walk, in blocks. Its value is `LEAD_LEG` of the facts row "Constants for the planned lead-animals constants module"
 * (`.agent/knowledge/facts/animal-farm.md`, "Tempt and follow"): 0.087 blocks a tick x 60 ticks, rounded down to 5.
 */
export const PACE_LEG = 5;
/**
 * A cow counts as near the bot within this many blocks: `FOLLOW_NEAR` of the same row, the 2.11 stand-off + 1 (the stand-off is measured, 60 of 60 readings).
 */
export const PACE_NEAR = 3.11;
/**
 * The most a leg's wait for the cows lasts: `FOLLOW_WAIT` of the same row, the 10 tps p90 catch-up of 41 ticks rounded up to 20.
 */
export const LEG_WAIT = 60;
/** A cow within this many blocks of the bot is "at the bot" before it walks in (as the probe). */
const NEAR = 3.2;
/** Float slack for "within PACE_NEAR": a cow placed at exactly 3.11 may measure 3.1100000000000003. */
const NEAR_EPSILON = 1e-6;

export const round = (value: number) => Math.round(value * 100) / 100;
export const localOf = (gate: Point, point: Point): Point => ({ x: point.x - gate.x, y: point.y - gate.y, z: point.z - gate.z });

/**
 * Which side of a pen a point stands on, in the gate cell's frame: the fence's centre line rule (`insidePen`) everywhere, the doorway cell too:
 * a cow there with its centre at z 0.5 or past it, behind a shut gate, is inside; one before that plane is outside (it followed the bot out).
 * One rule for the counts and the rows (a first version labelled that cell "gate" and counted a cow at z 0.82 as lost, b1e batch at 20 tps).
 */
export function penSideOf(half: number, point: Point): "inside" | "outside" {
  return insidePen(half, point) ? "inside" : "outside";
}

/** The pen's points in the gate cell's frame: the far row (where the bot walks in), the corner by the far wall, the lane's foot by the gate. */
export function penPoints(arm: PenExitArm) {
  const far: LocalPoint = [0.5, FLOOR, 2 * arm.half + 1.5];
  const corner: LocalPoint = [arm.half + 0.5, FLOOR, far[2]];
  const lane: LocalPoint = [arm.half + 0.5, FLOOR, 1.5];
  return { far, corner, lane };
}

export type Stops = Record<string, { x: number; z: number }>;

/** One trial's state: its rig and arm, the arm's gate cells, the cows, the tracker, and each gate use's eye-to-centre reach. */
export interface Trial {
  readonly rig: Rig;
  readonly arm: PenExitArm;
  readonly gates: readonly Vec3[];
  readonly mobs: Entity[];
  readonly tracker: Tracker;
  readonly reach: number[];
}

export const gateWorld = (trial: Trial): Vec3 => trial.gates[0]!;
export const insideTrial = (trial: Trial, point: Point) => penSideOf(trial.arm.half, localOf(gateWorld(trial), point)) === "inside";
export const feetOf = (gate: Point, reading: ServerReading) => {
  const local = localOf(gate, reading.bot);
  return { x: round(local.x), z: round(local.z) };
};

/** One server read of every cow, each with the bot's main hand asked about `held` (`HELD` on every read of the exit). */
export async function readAll(probes: Probes, mobs: Entity[], held?: string): Promise<ServerReading[]> {
  const out: ServerReading[] = [];
  for (const mob of mobs) out.push(await probes.read(mob, held));
  return out;
}

const copy = ({ x, y, z }: Point): Point => ({ x, y, z });

/** The client's readings of the bot and each cow now, in the shape of a server read (`held` null: the client has no batch to ask). */
export function clientReadings(trial: Trial): ServerReading[] {
  const { subject } = trial.rig;
  return trial.mobs.map((mob) => ({ tick: subject.bot.time.age, bot: copy(subject.bot.entity.position), mob: copy(mob.position), held: null }));
}

export async function allClosed(subject: ContractSubject, cells: readonly Vec3[]): Promise<boolean> {
  for (const cell of cells) if (!(await subject.blockIs(cell, "oak_fence_gate", { open: false }))) return false;
  return true;
}

/**
 * Whether the bot's body (0.6 wide, 1.8 high, its feet at `feet`) meets the gate cell: a gate shut with the body in its cell does not close (the body
 * stands in the way). Feet at z -0.29 meet the gate at z 0, -0.30 do not (the body's half width is 0.3).
 */
export const bodyMeetsGate = (gate: Point, feet: Point): boolean => cellIntersectsPlayerBody({ x: gate.x, y: gate.y, z: gate.z }, feet);

/** Whether a point lies in the gate cell: half-open, so z 0.00 and 0.99 are in, -0.01 and 1.00 are not (x and y by the same rule). */
export const inGateCell = (gate: Point, point: Point): boolean =>
  point.x - gate.x >= 0 && point.x - gate.x < 1 && point.y - gate.y >= 0 && point.y - gate.y < 1 && point.z - gate.z >= 0 && point.z - gate.z < 1;

/** Whether a cow's body (its width and height from the entity) overlaps the gate cell. */
export const overGate = (gate: Point, cow: { readonly position: Point; readonly width: number; readonly height: number }): boolean =>
  cellIntersectsBody({ x: gate.x, y: gate.y, z: gate.z }, cow);

/** Which side of a centre a cow stands on, against the bot: nearer the centre than the bot is ahead of it, farther is behind. */
export const side = (centre: Point, bot: Point, mob: Point): "ahead" | "behind" =>
  distance(mob, centre) < distance(bot, centre) ? "ahead" : "behind";

/**
 * One gate use per cell of the first `count` gates: its reach is recorded, its answer must come without error, and the gate must turn over in the client's
 * world (the server's answer; the use's promise settles when the packet is written, so it alone proves nothing) within `ANSWER_WALL_MS`.
 */
export async function useGates(trial: Trial, count: number, label: string, settle: number) {
  const { subject } = trial.rig;
  for (const cell of trial.gates.slice(0, count)) {
    const block = subject.bot.blockAt(cell);
    assert.ok(block, "a gate block is not in the client's world");
    const eye = subject.bot.entity.position.offset(0, subject.bot.entity.height * 0.9, 0);
    trial.reach.push(round(eye.distanceTo(block.position.offset(0.5, 0.5, 0.5))));
    const before = block.getProperties().open;
    const answer = await settleWithin(subject, subject.bot.activateBlock(block), ANSWER_WALL_MS);
    assert.ok(answer !== null && !answer.error, `${label}: the gate use failed: ${answer?.error?.message ?? "not answered"}`);
    const turned = await holdsWithin(subject, () => subject.bot.blockAt(cell)?.getProperties().open !== before, ANSWER_WALL_MS);
    assert.ok(turned, `${label}: the gate use failed: not answered`);
    if (settle > 0) await afterServerTicks(subject, settle, label);
  }
}

/** One leg of a paced walk: its target (the other axes are the target's) and its length in blocks. */
export interface Leg { readonly to: LocalPoint; readonly length: number }

/**
 * The legs of a walk from `from` to `to` along `axis`: each `PACE_LEG` long, the last the remainder (a walk of 5 is one leg, 5.01 two, 12 is 5, 5 and 2).
 * The leg targets are absolute, so a leg that stops short does not move the next one's target.
 */
export function legTargets(from: LocalPoint, to: LocalPoint, axis: "x" | "z"): Leg[] {
  const index = axis === "x" ? 0 : 2;
  const total = Math.abs(to[index] - from[index]);
  const count = Math.max(1, Math.ceil(total / PACE_LEG - 1e-9));
  const sign = Math.sign(to[index] - from[index]);
  const legs: Leg[] = [];
  let at = from[index];
  for (let i = 1; i <= count; i += 1) {
    const next = i === count ? to[index] : from[index] + sign * PACE_LEG * i;
    const point: LocalPoint = axis === "x" ? [next, to[1], to[2]] : [to[0], to[1], next];
    legs.push({ to: point, length: Math.abs(next - at) });
    at = next;
  }
  return legs;
}

/** One leg's row: its length, the farthest bot-to-cow gap while it walked and waited, whether the wait ended near (null on the last leg, which has none), the wait's ticks, and whether the walk arrived. */
export interface LegRow { readonly length: number; readonly farthestGap: number; readonly near: boolean | null; readonly ticks: number; readonly reached: boolean }

/** The farthest bot-to-cow gap while `run` runs, read on each client tick, and the listener removed after (T6). */
async function farthestGapDuring<T>(trial: Trial, run: () => Promise<T>): Promise<{ result: T; farthest: number }> {
  const { subject } = trial.rig;
  let farthest = 0;
  const onTick = () => {
    for (const mob of trial.mobs) farthest = Math.max(farthest, mob.position.distanceTo(subject.bot.entity.position));
  };
  subject.bot.on("physicsTick", onTick);
  try {
    const result = await run();
    return { result, farthest };
  } finally {
    subject.bot.off("physicsTick", onTick);
  }
}

/**
 * The wait after a leg but the last: until every cow is within `PACE_NEAR` of the bot (3.11 counts as near, 3.12 does not) or `LEG_WAIT` proven ticks pass.
 * A wait that ends on its bound is a result, not a failure: the row says whether it ended near.
 */
export async function legWait(trial: Trial): Promise<{ near: boolean; ticks: number }> {
  const { subject } = trial.rig;
  const start = subject.bot.time.age;
  const near = () => trial.mobs.every((mob) => mob.position.distanceTo(subject.bot.entity.position) <= PACE_NEAR + NEAR_EPSILON);
  const ended = await waitFor(subject, near, LEG_WAIT, `${trial.arm.name}: cows near the bot after a leg`);
  return { near: ended, ticks: subject.bot.time.age - start };
}

/**
 * Walks the bot from its feet to `target` along `axis` in legs of at most `PACE_LEG`, each a `walkAlong` of `LEG_TICKS`, and after each leg but the last
 * waits for the cows (`legWait`). Returns each leg's row; a leg that did not arrive is a row with `reached: false`, not a throw.
 */
export async function pacedWalk(trial: Trial, target: LocalPoint, axis: "x" | "z"): Promise<LegRow[]> {
  const { subject } = trial.rig;
  const at = localOf(gateWorld(trial), subject.bot.entity.position);
  const legs = legTargets([at.x, at.y, at.z], target, axis);
  const rows: LegRow[] = [];
  for (const [index, leg] of legs.entries()) {
    const last = index === legs.length - 1;
    const { result, farthest } = await farthestGapDuring(trial, async () => {
      const reached = await walkAlong(subject, leg.to, axis, LEG_TICKS);
      return { reached, wait: last ? null : await legWait(trial) };
    });
    rows.push({ length: leg.length, farthestGap: round(farthest), near: result.wait?.near ?? null, ticks: result.wait?.ticks ?? 0, reached: result.reached });
  }
  return rows;
}

/** The cows come to the bot outside, it walks in along the far row, and the cows are waited for inside. */
export async function enterPen(trial: Trial) {
  const { subject } = trial.rig;
  const { arm, mobs, tracker } = trial;
  const came = await waitFor(subject, () => mobs.every((mob) => mob.position.distanceTo(subject.bot.entity.position) <= NEAR), COME_TICKS, `${arm.name}: cows at the bot outside`);
  tracker.setPhase("in");
  const walkedIn = await pacedWalk(trial, penPoints(arm).far, "z");
  const arrived = subject.bot.time.age;
  const cowsIn = await waitFor(subject, () => mobs.every((mob) => insideTrial(trial, mob.position)), WAIT_IN, `${arm.name}: cows inside`);
  const allInTicks = subject.bot.time.age - arrived;
  await afterServerTicks(subject, SETTLE_TICKS, `${arm.name}: cows settle`);
  return { came, walkedIn, cowsIn, allInTicks, afterIn: await readAll(trial.rig.probes, mobs) };
}

/** The lure: the bot walks to the corner, then down the lane, with the cows following (each walk paced); the gates are shut from inside. */
export async function lureAndShut(trial: Trial, stops: Stops) {
  const { subject, probes } = trial.rig;
  const { arm, mobs, tracker } = trial;
  const { corner, lane } = penPoints(arm);
  tracker.setPhase("lure");
  const lured = await pacedWalk(trial, corner, "x");
  await afterServerTicks(subject, LURE_WAIT, `${arm.name}: cows follow to the corner`);
  stops.corner = feetOf(gateWorld(trial), (await readAll(probes, mobs))[0]!);
  tracker.setPhase("lane");
  const lanes = await pacedWalk(trial, lane, "z");
  await afterServerTicks(subject, LANE_WAIT, `${arm.name}: cows follow down the lane`);
  stops.lane = feetOf(gateWorld(trial), (await readAll(probes, mobs))[0]!);
  tracker.setPhase("shut inside");
  await useGates(trial, arm.gates, "shut from inside", SHUT_SETTLE);
  return { lured, lanes, shutInside: await allClosed(subject, trial.gates) };
}

/** The gaps of each cow to `point` (the doorway cell) and the gap between two cows, from one reading. */
function openGapsOf(readings: ServerReading[], point: Vec3) {
  return {
    toDoor: readings.map(({ mob }) => round(distance(mob, point))),
    between: readings.length === 2 ? round(distance(readings[0]!.mob, readings[1]!.mob)) : null,
  };
}

/**
 * The shut from outside (both exits): the body is checked at the send, with the client's feet. A body that meets the gate cell sends no shut (the gate would
 * not close, and the row says so); otherwise the shut is sent from the exit cell, its answer awaited as any gate use (its reach recorded).
 */
export async function shutFromOutside(trial: Trial): Promise<{ sent: boolean; bodyInGate: boolean }> {
  const { subject } = trial.rig;
  if (bodyMeetsGate(gateWorld(trial), subject.bot.entity.position)) return { sent: false, bodyInGate: true };
  trial.tracker.shutSent();
  await useGates(trial, 1, "shut from outside", 0);
  return { sent: true, bodyInGate: false };
}

/** The swap of the food for dirt at the lane cell, and the cows read at the swap, at +20 and at +40 proven ticks (`LEAVE_SETTLE`). */
async function swapAndSettle(trial: Trial) {
  const { subject, probes } = trial.rig;
  const { arm, mobs, tracker } = trial;
  tracker.setPhase("settle");
  await holdInHand(subject, "dirt");
  tracker.startTrace();
  const swap = await readAll(probes, mobs, HELD);
  await afterServerTicks(subject, LEAVE_SETTLE / 2, `${arm.name}: cows after the swap, +20`);
  const twenty = await readAll(probes, mobs, HELD);
  await afterServerTicks(subject, LEAVE_SETTLE / 2, `${arm.name}: cows after the swap, +40`);
  const forty = await readAll(probes, mobs, HELD);
  return { swap, twenty, forty };
}

/**
 * Exit A (plan c1b, `leaveAlone`; the shut and the reads by plan a4 task d1a): at the lane cell after the inside shut, the food is swapped for dirt and the cows
 * are read (`swapAndSettle`). Then the bot walks to the doorway cell, waits 20 ticks, reads every cow (its gap to the doorway and between the two cows), opens
 * the first gate with no wait, walks out to the exit cell, shuts the gate at once (`shutFromOutside`), waits 35 ticks and reads.
 */
export async function leaveAlone(trial: Trial, stops: Stops) {
  const { subject, probes } = trial.rig;
  const { mobs, tracker } = trial;
  const { swap, twenty, forty } = await swapAndSettle(trial);
  tracker.setPhase("leave");
  await walkAlong(subject, DOORWAY, "x", LEG_TICKS);
  await afterServerTicks(subject, DOOR_WAIT, `${trial.arm.name}: cows behind the bot`);
  const atDoor = await readAll(probes, mobs, HELD);
  stops.door = feetOf(gateWorld(trial), atDoor[0]!);
  const openGaps = openGapsOf(atDoor, subject.world(DOORWAY));
  tracker.setPhase("open");
  tracker.opened();
  await useGates(trial, 1, "open to leave", 0);
  tracker.setPhase("out");
  await walkAlong(subject, EXIT_CELL, "z", LEG_TICKS);
  tracker.setPhase("shut");
  const shutSend = await shutFromOutside(trial);
  const atShut = await readAll(probes, mobs, HELD);
  stops.shut = feetOf(gateWorld(trial), atShut[0]!);
  await afterServerTicks(subject, SHUT_WAIT, `${trial.arm.name}: gate after the use`);
  const gateShut = await allClosed(subject, trial.gates);
  return { openSource: "server" as const, swap, twenty, forty, atDoor, openGaps, shutSend, atShut, gateShut, end: await readAll(probes, mobs, HELD) };
}

/**
 * Exit N (plan a4 task d1a): as exit A up to the settle reads, then the bot walks to the doorway cell with no doorway wait and no server read (a command round
 * trip is time a cow uses). The door stop and the gaps at the open come from the client's places at the walk's end; the first gate is opened with no wait, the
 * bot walks out to the exit cell, shuts the gate at once (`shutFromOutside`), waits 35 ticks and reads once.
 */
export async function leaveOnArrival(trial: Trial, stops: Stops) {
  const { subject, probes } = trial.rig;
  const { mobs, tracker } = trial;
  const { swap, twenty, forty } = await swapAndSettle(trial);
  tracker.setPhase("leave");
  await walkAlong(subject, DOORWAY, "x", LEG_TICKS);
  const atOpen = clientReadings(trial);
  stops.door = feetOf(gateWorld(trial), atOpen[0]!);
  const openGaps = openGapsOf(atOpen, subject.world(DOORWAY));
  tracker.setPhase("open");
  tracker.opened();
  await useGates(trial, 1, "open to leave", 0);
  tracker.setPhase("out");
  await walkAlong(subject, EXIT_CELL, "z", LEG_TICKS);
  tracker.setPhase("shut");
  const shutSend = await shutFromOutside(trial);
  await afterServerTicks(subject, SHUT_WAIT, `${trial.arm.name}: gate after the use`);
  const atShut = await readAll(probes, mobs, HELD);
  stops.shut = feetOf(gateWorld(trial), atShut[0]!);
  const gateShut = await allClosed(subject, trial.gates);
  return { openSource: "client" as const, swap, twenty, forty, atOpen, openGaps, shutSend, atShut, gateShut, end: atShut };
}
