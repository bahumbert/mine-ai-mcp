/**
 * A bring into a pen (plan 2026-12-14-animal-farm-capture-a3 tasks b5a and b5b, exit N of plan -a4; facts `animal-pen-exit.md` "For `lead-pen.ts`"): lead the followers to the
 * first gate's outside cell, open every gate, walk in along the doorway axis to the far row, wait for them to come in, walk to the far corner of the lane and wait, walk down
 * the lane to the row next to the gates and wait (`walkIntoPen`); shut every gate from the lane cell, put the food away, wait for the animals to settle, walk alone along
 * the row to the doorway cell, open the first gate with no wait, walk out until the body is clear of the gate cell and shut it at once (`leavePen`). Every walk is `penWalk`:
 * straight, sprint off, in legs of `LEAD_LEG` with a wait for the followers after each while the food is held. The call ends outside the shut pen with the food away.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { cellIntersectsPlayerBody } from "../../utils/index.js";
import { isFoodOf, tagsOfItemFor } from "../../world/animal-food.js";
import { emptyHandWithoutToss } from "../../world/inventory-capacity.js";
import { waitForServerPaced } from "../../world/server-paced.js";
import { AGE_PACKET_TICKS, serverPacedWallMs } from "../../world/world-age.js";
import type { ActionContext } from "../action.js";
import { useGate } from "../use-gate/index.js";
import { leadAnimalsOutcomes, penAdmission, penCell, type LeadAnimalsRequest, type LeadAnimalsResult, type LeadCell, type PenFrame } from "./contract.js";
import { dropGoneFollowers, followedOf, holdFood, liveAnimal, lostOf, runLead, waitAndAssess, walkLegs, whereOf, withPenState, type PenReading, type Run, type Stop } from "./lead-animals.js";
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
/** World ticks the bot stands after each gate it shuts from inside (the exit check's `SHUT_SETTLE`, the same row: 5 after each inside shut). */
export const PEN_SHUT_SETTLE = 5;
/** World ticks the bot stands at the lane cell after the food left its hand, before it walks to the doorway (the exit check's `LEAVE_SETTLE`, the same row: 40). */
export const PEN_LEAVE_SETTLE = 40;
/** Blocks past the first gate cell's outer face the walk out aims at: the stop every measured exit used (the exit check's `EXIT_CELL`, z -0.6 in the gate cell's frame). */
const PEN_EXIT_PAST = 0.6;
/** Blocks further out a second walk aims at when the body still meets the gate cell after the first (plan -a4 task b5b: 0.5 further, then shut once). */
const PEN_STEP_MORE = 0.5;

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
    foodHeld: () => bot.heldItem?.name === run.food,
  };
}

/** A stop inside the pen: its text, with what the gates read added (open: shut each once outside; shut with the bot inside: walking out opens a gate). */
const stopInside = (run: Run, error: string): Stop => ({ error: withPenState(run.tally, error) });
const stalled = (run: Run): Stop => stopInside(run, leadAnimalsOutcomes.stalled(whereOf(run.bot), followedOf(run.tally)));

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

/** What a walk that did not arrive says: the server's clock stopped, or the feet where it stopped against the target (`blocked` words that: the walk in, or the walk along the row). Null when it arrived. */
function stopOfWalk(run: Run, end: PenWalkEnd, target: { readonly x: number; readonly z: number }, y: number, blocked = leadAnimalsOutcomes.penBlocked): Stop | null {
  if (end.reached) return null;
  if (end.stalled) return stalled(run);
  return stopInside(run, blocked(whereOf(run.bot), cellOf({ x: target.x, y, z: target.z }), followedOf(run.tally), lostOf(run.tally)));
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
  return followedOf(tally) === 0 ? stopInside(run, leadAnimalsOutcomes.allLost(run.request.animal, whereOf(bot), lostOf(tally))) : null;
}

/**
 * The wall backstop of a wait of `ticks` world ticks in a pen: the shared one for `ticks` plus one more packet interval. A short wait ends at the first age packet at or past the
 * packet age it started from + ticks + 20, which is 40 ticks away for any `ticks` under 20, and `serverPacedWallMs(5)` is 3.75 s against those 4 s at 10 tps: the 5-tick settle
 * ended "wall" there when it started within about 2.5 ticks after a packet, a false stall (task b5b review, F2).
 */
export const penWaitWallMs = (ticks: number): number => serverPacedWallMs(ticks + AGE_PACKET_TICKS);

/** Stand still `ticks` world ticks in the phase: the stop when the server's clock stopped. */
async function standStill(run: Run, ticks: number, phase: string, until?: () => boolean): Promise<Stop | null> {
  run.tally.phase = phase;
  const end = await waitForServerPaced(run.bot, ticks, { signal: run.signal, until, wallMs: penWaitWallMs(ticks) });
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
  const far = frame.farRow + 0.5;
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
 * Shut every gate from the lane cell, a settle of `PEN_SHUT_SETTLE` after each. The stop with the gate's own text when one does not shut. A cancel rejects with its reason
 * (`useGate` answers a cancel with a receipt, never a throw).
 */
async function shutGatesInside(run: Run, frame: PenFrame): Promise<Stop | null> {
  const { bot, signal, tally } = run;
  tally.insideShut = true;
  for (const gate of frame.gates) {
    tally.phase = "shutting the gates";
    const shut = await useGate(bot, { x: gate.x, y: gate.y, z: gate.z, open: false }, { signal });
    signal?.throwIfAborted();
    if (shut.status !== "succeeded") return { error: shut.error };
    const settled = await standStill(run, PEN_SHUT_SETTLE, "shutting the gates");
    if (settled !== null) return settled;
  }
  return null;
}

/**
 * Take the food out of the hand so the animals stop following: the hand emptied when Mineflayer keeps the stack (a free hotbar slot, else a free slot of the bag), else an
 * item of the hotbar that is not food of the kind in hand. The stop when no slot is free and every hotbar item is the animals' food: the bot never walks out holding it.
 */
async function putFoodAway(run: Run): Promise<Stop | null> {
  const { bot, signal, request, food, tally } = run;
  tally.phase = "putting the food away";
  if (await emptyHandWithoutToss(bot)) {
    signal?.throwIfAborted();
    return null;
  }
  const registryItems = Object.keys(bot.registry.itemsByName);
  const tagsOfItem = tagsOfItemFor(bot);
  const other = bot.inventory.items().find((item) => item.slot >= bot.inventory.hotbarStart && item.slot < bot.inventory.hotbarStart + 9 && !isFoodOf(request.animal, item.name, registryItems, tagsOfItem));
  if (other === undefined) return { error: leadAnimalsOutcomes.foodHeld(food) };
  await bot.equip(other, "hand");
  signal?.throwIfAborted();
  return null;
}

/** Open the first gate from the doorway cell, at once (the gate is the exit check's: no read of the followers and no wait before the open). The stop with the gate's text when it does not open. */
async function openFirstGate(run: Run, frame: PenFrame): Promise<Stop | null> {
  const { bot, signal, tally } = run;
  const gate = frame.gates[0]!;
  tally.phase = "opening the gate";
  const opened = await useGate(bot, { x: gate.x, y: gate.y, z: gate.z, open: true }, { signal });
  signal?.throwIfAborted();
  if (opened.status !== "succeeded") return { error: opened.error };
  tally.insideShut = false;
  return null;
}

/**
 * Walk out through the open first gate until the body is clear of its cell (the test `use_gate` refuses a shut on), then shut it at once. A body still in the cell after the
 * first walk walks `PEN_STEP_MORE` further, once; still in it, the gate stays open and the stop says so. The followers are read after the shut, never before it.
 */
async function walkOutAndShut(run: Run, frame: PenFrame): Promise<Stop | null> {
  const { bot, signal, tally } = run;
  const gate = frame.gates[0]!;
  const outerFace = frame.inward > 0 ? gate[frame.along] : gate[frame.along] + 1;
  const target = (further: number) => pointAt(frame, outerFace - frame.inward * (PEN_EXIT_PAST + further), frame.gateColumn + 0.5);
  const inTheWay = () => cellIntersectsPlayerBody(gate, bot.entity.position);
  tally.phase = "walking out";
  let end = await penWalk(bot, target(0), frame.along, PEN_LEG_TICKS, signal);
  if (end.stalled) return stalled(run);
  if (inTheWay()) {
    end = await penWalk(bot, target(PEN_STEP_MORE), frame.along, PEN_LEG_TICKS, signal);
    if (end.stalled) return stalled(run);
    if (inTheWay()) return { error: leadAnimalsOutcomes.gateStuck(gate) };
  }
  tally.phase = "shutting the gate";
  const shut = await useGate(bot, { x: gate.x, y: gate.y, z: gate.z, open: false }, { signal });
  signal?.throwIfAborted();
  if (shut.status !== "succeeded") return { error: shut.error };
  dropGoneFollowers(bot, tally);
  return null;
}

/**
 * Steps 5 to 8 of the bring: from the lane cell with the gates open and the food held to outside the shut pen with the food away. Exit N of the pen exit check: the food away
 * and a settle at the lane cell, the walk alone along the row to the doorway cell, the open on arrival, the walk out, the shut. A cancel, a reflex or a death before the gate
 * opens ends with the gates read shut and the bot inside (`penStateText` says so); after it, with the gate as read.
 */
export async function leavePen(run: Run, frame: PenFrame): Promise<Stop | null> {
  const shut = await shutGatesInside(run, frame);
  if (shut !== null) return shut;
  const away = await putFoodAway(run);
  if (away !== null) return away;
  const settled = await standStill(run, PEN_LEAVE_SETTLE, "settling before the walk out");
  if (settled !== null) return settled;
  const doorway = pointAt(frame, frame.firstRow + 0.5, frame.gateColumn + 0.5);
  run.tally.phase = "walking to the gate";
  const arrived = stopOfWalk(run, await penWalk(run.bot, doorway, frame.across, PEN_LEG_TICKS, run.signal), doorway, frame.y, leadAnimalsOutcomes.penRowBlocked);
  if (arrived !== null) return arrived;
  const opened = await openFirstGate(run, frame);
  return opened ?? await walkOutAndShut(run, frame);
}

/**
 * A whole bring into a pen (`lead_animals` with `gates` and `box`): lead them in and to the lane (`walkIntoPen`), then shut the gates, put the food away and walk out alone
 * (`leavePen`). Ends `succeeded` with the bot outside, every gate shut, the food away and the followers inside as read; a stop, a cancel or a reflex ends with the receipt so far.
 */
export async function leadIntoPen(bot: Bot, navigation: NavigationRuntime, request: LeadAnimalsRequest, context: ActionContext): Promise<LeadAnimalsResult> {
  return await runLead(bot, navigation, request, context, async (run) => {
    const { gates, box } = request;
    if (gates === undefined || box === undefined) throw new Error("[LEAD_BAD_PEN] a bring into a pen needs gates and box");
    const admitted = penAdmission(box, gates);
    if ("error" in admitted) return { error: admitted.error };
    return (await walkIntoPen(run, admitted.frame)) ?? await leavePen(run, admitted.frame);
  });
}
