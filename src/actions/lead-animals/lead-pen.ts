/**
 * The steps of a bring into a pen from the lead to the lane inside (plan 2026-12-14-animal-farm-capture-a3 task b5a; facts `animal-pen-exit.md` "For `lead-pen.ts`"):
 * lead the followers to the first gate's outside cell, open every gate, walk in along the doorway axis to the far row, wait for them to come in, walk to the far corner
 * of the lane and wait, walk down the lane to the row next to the gates and wait. Every walk inside is `penWalk`: straight, sprint off, in legs of `LEAD_LEG` with a wait
 * for the followers after each while the food is held. Only the tests call it until task b5b wires the whole sequence (the gates' shut, the food away, the way out), so no
 * half-done sequence is reachable from the tool.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { waitForServerPaced } from "../../world/server-paced.js";
import type { ActionContext } from "../action.js";
import { useGate } from "../use-gate/index.js";
import { leadAnimalsOutcomes, penAdmission, penCell, type LeadAnimalsRequest, type LeadAnimalsResult, type LeadCell, type PenFrame } from "./contract.js";
import { followedOf, holdFood, liveAnimal, lostOf, runLead, waitAndAssess, walkLegs, whereOf, type PenReading, type Run, type Stop } from "./lead-animals.js";
import { PEN_LEG_TICKS, penWalk, type PenWalkEnd } from "./pen-walk.js";

/**
 * World ticks the bot waits for the followers to come in after its walk to the far row: the p90 of the arrival-to-all-inside ticks was 0 in 350 of 351 trials at both
 * rates (20 in one), rounded up to 20 and at least 60 (facts `animal-pen-exit.md` "For `lead-pen.ts`": inside wait 60). A wait that ends on it is no failure.
 */
export const PEN_INSIDE_WAIT = 60;
/** World ticks of the wait at the far corner of the lane (the exit check's `LURE_WAIT`, the same row: corner 40). */
export const PEN_CORNER_WAIT = 40;
/** World ticks of the wait at the lane cell, in the row next to the gates (the exit check's `LANE_WAIT`, the same row: lane 20). */
export const PEN_LANE_WAIT = 20;

const cellOf = (point: { readonly x: number; readonly y: number; readonly z: number }): LeadCell => ({ x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) });
const withinBox = (box: PenFrame["box"], cell: LeadCell): boolean =>
  cell.x >= box.min.x && cell.x <= box.max.x && cell.y >= box.min.y && cell.y <= box.max.y && cell.z >= box.min.z && cell.z <= box.max.z;

/** The walk's target at a row along the doorway axis and a column across it (the look and the stop read x and z). */
function pointAt(frame: PenFrame, row: number, column: number): { readonly x: number; readonly z: number } {
  const { x, z } = penCell(frame, row, column);
  return { x, z };
}

/** The followers inside the box and the gates' state, read when the receipt is made: true when any gate reads open, false when all read shut, null when one is no gate or not loaded. */
function penReading(bot: Bot, run: Run, frame: PenFrame): PenReading {
  const gateOpen = (gate: LeadCell): boolean | null => {
    const open: unknown = bot.blockAt(new Vec3(gate.x, gate.y, gate.z))?.getProperties().open;
    return typeof open === "boolean" ? open : null;
  };
  return {
    inside: () => run.tally.followers.filter(({ id }) => {
      const animal = liveAnimal(bot, id);
      return animal !== null && withinBox(frame.box, cellOf(animal.position));
    }).length,
    gateOpen: () => {
      const states = frame.gates.map(gateOpen);
      return states.includes(true) ? true : states.includes(null) ? null : false;
    },
  };
}

const stalled = (run: Run): Stop => ({ error: leadAnimalsOutcomes.stalled(whereOf(run.bot), followedOf(run.tally)) });

/** Open every gate from the outside cell, one use each: the stop with the use's own text when one does not open. An abort ends the call (the receipt says the gates' state). */
async function openGates(run: Run, frame: PenFrame): Promise<Stop | null> {
  run.tally.phase = "opening the gates";
  for (const gate of frame.gates) {
    const opened = await useGate(run.bot, { x: gate.x, y: gate.y, z: gate.z, open: true }, { signal: run.signal });
    run.signal?.throwIfAborted();
    if (opened.status !== "succeeded") return { error: opened.error };
  }
  return null;
}

/** What a walk that did not arrive says: the server's clock stopped, or the feet where it stopped against the target. Null when it arrived. */
function stopOfWalk(run: Run, end: PenWalkEnd, target: { readonly x: number; readonly z: number }, y: number): Stop | null {
  if (end.reached) return null;
  if (end.stalled) return stalled(run);
  return { error: leadAnimalsOutcomes.penBlocked(whereOf(run.bot), cellOf({ x: target.x, y, z: target.z }), followedOf(run.tally), lostOf(run.tally)) };
}

/**
 * One walk inside the pen with the food held: in legs, each followed by the wait for the followers (the phase `waitPhase` for its time), then a check that some follower
 * is left. The stop, or null when the bot stands at the target.
 */
async function walkWithFollowers(run: Run, frame: PenFrame, target: { readonly x: number; readonly z: number }, axis: "x" | "z", phases: { readonly walk: string; readonly wait: string }): Promise<Stop | null> {
  const { bot, signal, tally } = run;
  tally.phase = phases.walk;
  const afterLeg = async () => {
    const waited = await waitAndAssess(run, phases.wait);
    tally.phase = phases.walk;
    return waited;
  };
  const stopped = stopOfWalk(run, await penWalk(bot, target, axis, PEN_LEG_TICKS, signal, afterLeg), target, frame.y);
  if (stopped !== null) return stopped;
  return followedOf(tally) === 0 ? { error: leadAnimalsOutcomes.allLost(run.request.animal, whereOf(bot), lostOf(tally)) } : null;
}

/** Stand still `ticks` world ticks in the phase: the stop when the server's clock stopped. */
async function standStill(run: Run, ticks: number, phase: string, until?: () => boolean): Promise<Stop | null> {
  run.tally.phase = phase;
  const end = await waitForServerPaced(run.bot, ticks, { signal: run.signal, until });
  return end === "stalled" || end === "wall" ? stalled(run) : null;
}

/** Whether every follower the call still counts stands inside the box. */
function allInside(run: Run, frame: PenFrame): boolean {
  return run.tally.followers.every(({ id, lost }) => {
    const animal = liveAnimal(run.bot, id);
    return lost || animal === null || withinBox(frame.box, cellOf(animal.position));
  });
}

/**
 * Steps 2 to 4 of the bring: from where the followers are to the lane cell inside the pen with every gate open and the food held. The stop (with its text), or null when
 * the bot stands in the lane. A cancel, a reflex or a death rejects with the abort's reason: `runLead` makes the receipt (the food held, the gates as read, the followers inside).
 */
export async function walkIntoPen(run: Run, frame: PenFrame): Promise<Stop | null> {
  const { bot, signal, tally } = run;
  tally.pen = penReading(bot, run, frame);
  const led = await walkLegs({ ...run, request: { ...run.request, to: frame.outside } });
  if (led !== null) return led;
  const opened = await openGates(run, frame);
  if (opened !== null) return opened;
  const held = await holdFood(run);
  if (held !== null) return held;
  // The lead ends within a block of the outside cell: line the body up with the first gate's column before the walk in, so it goes through the doorway.
  const aligned = pointAt(frame, bot.entity.position[frame.along], frame.gateColumn + 0.5);
  const lined = stopOfWalk(run, await penWalk(bot, aligned, frame.across, PEN_LEG_TICKS, signal), aligned, frame.y);
  if (lined !== null) return lined;
  const far =frame.farRow + 0.5;
  const inWalk = await walkWithFollowers(run, frame, pointAt(frame, far, frame.gateColumn + 0.5), frame.along, { walk: "walking in", wait: "waiting in the pen" });
  if (inWalk !== null) return inWalk;
  const cameIn = await standStill(run, PEN_INSIDE_WAIT, "waiting for the followers to come in", () => allInside(run, frame));
  if (cameIn !== null) return cameIn;
  const corner = await walkWithFollowers(run, frame, pointAt(frame, far, frame.laneColumn + 0.5), frame.across, { walk: "walking to the corner", wait: "waiting in the pen" });
  if (corner !== null) return corner;
  const cornerWait = await standStill(run, PEN_CORNER_WAIT, "waiting at the corner");
  if (cornerWait !== null) return cornerWait;
  const lane = await walkWithFollowers(run, frame, pointAt(frame, frame.firstRow + 0.5, frame.laneColumn + 0.5), frame.along, { walk: "walking down the lane", wait: "waiting in the pen" });
  if (lane !== null) return lane;
  return await standStill(run, PEN_LANE_WAIT, "waiting in the lane");
}

/**
 * A bring into a pen as far as the lane inside, gates open (task b5a; task b5b adds the shut, the food away and the way out, and reaches it from `lead_animals`). Ends
 * `succeeded` with the bot in the lane cell, the food held, the gates open and the followers inside as read; a stop, a cancel or a reflex ends with the receipt so far.
 */
export async function leadIntoPenInside(bot: Bot, navigation: NavigationRuntime, request: LeadAnimalsRequest, context: ActionContext): Promise<LeadAnimalsResult> {
  return await runLead(bot, navigation, request, context, async (run) => {
    const { gates, box } = request;
    if (gates === undefined || box === undefined) throw new Error("[LEAD_BAD_PEN] a bring into a pen needs gates and box");
    const admitted = penAdmission(box, gates);
    return "error" in admitted ? { error: admitted.error } : await walkIntoPen(run, admitted.frame);
  });
}
