// The pen exit's walks (plan 2026-12-14-animal-farm-capture-a2, task b1e; moved here by plan 2026-12-14-animal-farm-capture-a3, task c1a):
// the bot's steps, waits and gate uses of one Q trial, and the helpers they share with the rows in `animal-pen-exit.ts`.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import { ANSWER_WALL_MS, afterServerTicks } from "../server-answer.ts";
import { type ContractSubject, type LocalPoint, settleWithin } from "../subject.ts";
import { holdInHand } from "./combat-scene.ts";
import { FLOOR, SETTLE_TICKS, type Probes, type Rig, type ServerReading, waitFor, walkAlong } from "./animal-follow-scene.ts";
import { type Point, insidePen } from "./animal-pen-geometry.ts";
import type { PenExitArm, Tracker } from "./animal-pen-exit.ts";

export const DOORWAY: LocalPoint = [0.5, FLOOR, 1.5];
export const EXIT_CELL: LocalPoint = [0.5, FLOOR, -0.6];

export const COME_TICKS = 100;
export const FOOD_HOLD = 5;
export const IN_TICKS = 140;
export const WAIT_IN = 200;
export const LURE_TICKS = 60;
export const LURE_WAIT = 40;
export const LANE_TICKS = 100;
export const LANE_WAIT = 20;
export const DOOR_TICKS = 60;
export const DOOR_WAIT = 20;
export const EXIT_TICKS = 60;
export const SHUT_WAIT = 35;
/** A gate use's own settle inside the shut-inside step. */
export const SHUT_SETTLE = 5;

/** A cow within this many blocks of the bot is "at the bot" before it walks in (as the probe). */
const NEAR = 3.2;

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

export async function readAll(probes: Probes, mobs: Entity[]): Promise<ServerReading[]> {
  const out: ServerReading[] = [];
  for (const mob of mobs) out.push(await probes.read(mob));
  return out;
}

export async function allClosed(subject: ContractSubject, cells: readonly Vec3[]): Promise<boolean> {
  for (const cell of cells) if (!(await subject.blockIs(cell, "oak_fence_gate", { open: false }))) return false;
  return true;
}

/** One gate use per cell of the first `count` gates: its reach is recorded, its answer must come without error. */
export async function useGates(trial: Trial, count: number, label: string, settle: number) {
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
export async function enterPen(trial: Trial) {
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
export async function lureAndShut(trial: Trial, stops: Stops) {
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
export async function leaveAndShut(trial: Trial, stops: Stops) {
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
