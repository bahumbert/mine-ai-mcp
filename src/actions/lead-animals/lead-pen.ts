/**
 * A bring into a pen (plan 2026-12-14-animal-farm-capture-a3 tasks b5a and b5b, exit N of plan -a4; facts `animal-pen-exit.md` "For `lead-pen.ts`"): lead the followers to the
 * first gate's outside cell, open every gate, walk in along the doorway axis to the far row, wait for them to come in, walk to the far corner of the lane and wait, walk down
 * the lane to the row next to the gates and wait (`walkIntoPen`); shut every gate from the lane cell, put the food away, wait for the animals to settle, walk alone along
 * the row to the doorway cell, open the first gate with no wait, walk out until the body is clear of the gate cell and shut it at once (`leavePen`). Every walk is `penWalk`:
 * straight, sprint off, in legs of `LEAD_LEG` with a wait for the followers after each while the food is held. The call ends outside the shut pen with the food away.
 */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { cellIntersectsPlayerBody } from "../../utils/index.js";
import { isFoodOf, tagsOfItemFor } from "../../world/animal-food.js";
import { emptyHandWithoutToss } from "../../world/inventory-capacity.js";
import { insideFenceLine } from "../../world/pen-inside.js";
import { isProtectedAnimal } from "../../world/protected-animals.js";
import { waitForServerPaced } from "../../world/server-paced.js";
import { AGE_PACKET_TICKS, serverPacedWallMs } from "../../world/world-age.js";
import type { ActionContext } from "../action.js";
import { useGate, type UseGateResult } from "../use-gate/index.js";
import { cellOf, insideLeadBox, leadAnimalsOutcomes, penAdmission, penCell, type LeadAnimalsRequest, type LeadAnimalsResult, type LeadCell, type PenFrame } from "./contract.js";
import { allLostText, dropGoneFollowers, followedOf, holdFood, liveAnimal, lostOf, runLead, waitAndAssess, walkLegs, whereOf, withPenState, type PenReading, type Run, type Stop } from "./lead-animals.js";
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

/** The walk's target at a row along the doorway axis and a column across it (the look and the stop read x and z). */
function pointAt(frame: PenFrame, row: number, column: number): { readonly x: number; readonly z: number } {
  const { x, z } = penCell(frame, row, column);
  return { x, z };
}

/** Whether the gate reads open now: true or false, or null when the block is no gate or not loaded. */
function gateReadsOpen(bot: Bot, gate: LeadCell): boolean | null {
  const open: unknown = bot.blockAt(new Vec3(gate.x, gate.y, gate.z))?.getProperties().open;
  return typeof open === "boolean" ? open : null;
}

/** What a use of the call on `gate` still waits for: what it asked and the gate does not read yet, or null. */
function awaitedUse(run: Run, gate: LeadCell): "opening" | "closing" | null {
  const asked = run.tally.unanswered.get(gate);
  return asked === undefined || gateReadsOpen(run.bot, gate) === (asked === "opening") ? null : asked;
}

/**
 * The followers inside the box and the gates' state, read when the receipt is made: true when any gate reads open, false when all read shut, null when one is no gate or not
 * loaded. The animals of the kind that walked in or stood outside (`joined`, `others`) are read against the ids noted inside the fence line just before the first gate opens
 * (`note`): before that call, both read as nothing. A follower the call lost is one of the `others` when it stands outside, and never one that `joined`.
 */
function penReading(bot: Bot, run: Run, frame: PenFrame): PenReading {
  const noting: { ids: ReadonlySet<number> | null } = { ids: null };
  const followerIds = (): ReadonlySet<number> => new Set(run.tally.followers.map(({ id }) => id));
  const countedIds = (): ReadonlySet<number> => new Set(run.tally.followers.filter(({ lost }) => !lost).map(({ id }) => id));
  const kindAnimals = (): Entity[] => Object.values(bot.entities).filter((entity) => entity !== bot.entity && entity.name === run.request.animal && entity.isValid);
  const inLine = (entity: Entity): boolean => insideFenceLine(entity.position, frame.box);
  return {
    penned: inLine,
    inside: () => run.tally.followers.filter(({ id }) => {
      const animal = liveAnimal(bot, id);
      return animal !== null && insideLeadBox(frame.box, cellOf(animal.position));
    }).length,
    gateOpen: () => {
      const states = frame.gates.map((gate) => gateReadsOpen(bot, gate));
      return states.includes(true) ? true : states.includes(null) ? null : false;
    },
    foodHeld: () => bot.heldItem?.name === run.food,
    note: () => {
      noting.ids = new Set(kindAnimals().filter(inLine).map((entity) => entity.id));
    },
    joined: () => {
      const noted = noting.ids;
      if (noted === null) return 0;
      const followers = followerIds();
      return kindAnimals().filter((entity) => inLine(entity) && !followers.has(entity.id) && !noted.has(entity.id)).length;
    },
    others: () => {
      if (noting.ids === null) return null;
      const followers = countedIds();
      const cells = kindAnimals().filter((entity) => !inLine(entity) && !followers.has(entity.id) && !isProtectedAnimal(bot, entity)).map((entity) => cellOf(entity.position));
      return cells.length > 0 ? cells : null;
    },
    useUnanswered: () => frame.gates.some((gate) => awaitedUse(run, gate) !== null),
  };
}

/**
 * A stop inside the pen. Its words come without what the gates read: `leadIntoPen` adds that (`withPenState`) once the stop has shut the gates the call opened, so the
 * words never say a gate is open after it was shut. `stalled`: the server's clock stopped, so no answer would come and nothing is shut.
 */
interface PenStop extends Stop {
  readonly raw: string;
  readonly stalled: boolean;
}
const isPenStop = (stop: Stop): stop is PenStop => "raw" in stop;
const stopInside = (error: string, stalled = false): PenStop => ({ error, raw: error, stalled });
const stalled = (run: Run): PenStop => stopInside(leadAnimalsOutcomes.stalled(whereOf(run.bot), followedOf(run.tally)), true);

/** Take a gate off the list of the gates the call opened, once it is shut. */
function forget(openedGates: LeadCell[], gate: LeadCell): void {
  const at = openedGates.indexOf(gate);
  if (at >= 0) openedGates.splice(at, 1);
}

/**
 * One gate use of the call. A use that ends with the gate's state unknown (the call was cut, or the server is late) is noted in the tally, and the call's own
 * sent use goes to the navigator at once (`keepLeftOpen`), whether or not the call opened the gate: nobody sends a second use while it may still be queued. The
 * signal is read first, so a cancel already in before the call notes nothing. A use of the gate still unanswered from before the call is waited for, never sent twice.
 */
async function useOnGate(run: Run, gate: LeadCell, open: boolean): Promise<UseGateResult> {
  run.signal?.throwIfAborted();
  const used = await useGate(run.bot, { x: gate.x, y: gate.y, z: gate.z, open }, { signal: run.signal }, {
    awaitsUse: (cell) => run.navigation.awaitsUse(cell),
    settle: (cell) => run.navigation.settle(cell),
    keepLeftOpen: (gates) => run.navigation.keepLeftOpen(gates),
  });
  if (used.status !== "failed" && used.status !== "succeeded" && used.open === null) run.tally.unanswered.set(gate, open ? "opening" : "closing");
  else run.tally.unanswered.delete(gate);
  return used;
}

/**
 * Open one gate for the call: the stop with the use's own text when it does not open. With `record` it joins `openedGates` before the use is sent (a cancel after the
 * send may leave it open), and leaves again only when the use was refused before the send (`failed`). An abort ends the call.
 */
async function openGate(run: Run, gate: LeadCell, openedGates: LeadCell[], record: boolean): Promise<Stop | null> {
  if (record) openedGates.push(gate);
  const opened = await useOnGate(run, gate, true);
  if (opened.status === "failed") forget(openedGates, gate);
  run.signal?.throwIfAborted();
  return opened.status === "succeeded" ? null : { error: opened.error };
}

/**
 * Open every gate from the outside cell, one use each. A gate already open before the call is not the call's (it did not open it) and is not recorded. One
 * whose earlier use has no answer may read open and still turn shut, so that the call opens it: it is recorded.
 */
async function openGates(run: Run, frame: PenFrame, openedGates: LeadCell[]): Promise<Stop | null> {
  run.tally.phase = "opening the gates";
  for (const gate of frame.gates) {
    const stop = await openGate(run, gate, openedGates, gateReadsOpen(run.bot, gate) !== true || run.navigation.awaitsUse(gate));
    if (stop !== null) return stop;
  }
  return null;
}

/** What a walk that did not arrive says: the server's clock stopped, or the feet where it stopped against the target (`blocked` words that: the walk in, or the walk along the row). Null when it arrived. */
function stopOfWalk(run: Run, end: PenWalkEnd, target: { readonly x: number; readonly z: number }, y: number, blocked = leadAnimalsOutcomes.penBlocked): Stop | null {
  if (end.reached) return null;
  if (end.stalled) return stalled(run);
  return stopInside(blocked(whereOf(run.bot), cellOf({ x: target.x, y, z: target.z }), followedOf(run.tally), lostOf(run.tally)));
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
  return followedOf(tally) === 0 ? stopInside(allLostText(run)) : null;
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
    return lost || animal === null || insideLeadBox(frame.box, cellOf(animal.position));
  });
}

/**
 * Steps 2 to 4 of the bring: from where the followers are to the lane cell inside the pen with every gate open and the food held. The stop (with its text), or null when
 * the bot stands in the lane. A cancel, a reflex or a death rejects with the abort's reason: `runLead` makes the receipt (the food held, the gates as read, the followers inside).
 * The gates this call opens are pushed on `openedGates`.
 */
export async function walkIntoPen(run: Run, frame: PenFrame, openedGates: LeadCell[]): Promise<Stop | null> {
  const { bot, signal, tally } = run;
  const reading = penReading(bot, run, frame);
  tally.pen = reading;
  const led = await walkLegs({ ...run, request: { ...run.request, to: frame.outside } });
  if (led !== null) return led;
  // The animals inside the fence line now are the ones that were in before the gates opened: noted here, read at the end (`joined`).
  reading.note();
  const opened = await openGates(run, frame, openedGates);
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
 * (`useGate` answers a cancel with a receipt, never a throw). A gate shut here leaves `openedGates`.
 */
async function shutGatesInside(run: Run, frame: PenFrame, openedGates: LeadCell[]): Promise<Stop | null> {
  const { signal, tally } = run;
  tally.insideShut = true;
  for (const gate of frame.gates) {
    tally.phase = "shutting the gates";
    const shut = await useOnGate(run, gate, false);
    signal?.throwIfAborted();
    if (shut.status !== "succeeded") return { error: shut.error };
    forget(openedGates, gate);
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
async function openFirstGate(run: Run, frame: PenFrame, openedGates: LeadCell[]): Promise<Stop | null> {
  run.tally.phase = "opening the gate";
  const stop = await openGate(run, frame.gates[0]!, openedGates, true);
  if (stop === null) run.tally.insideShut = false;
  return stop;
}

/**
 * Walk out through the open first gate until the body is clear of its cell (the test `use_gate` refuses a shut on), then shut it at once. A body still in the cell after the
 * first walk walks `PEN_STEP_MORE` further, once; still in it, the gate stays open and the stop says so. The followers are read after the shut, never before it.
 */
async function walkOutAndShut(run: Run, frame: PenFrame, openedGates: LeadCell[]): Promise<Stop | null> {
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
  const shut = await useOnGate(run, gate, false);
  signal?.throwIfAborted();
  if (shut.status !== "succeeded") return { error: shut.error };
  forget(openedGates, gate);
  dropGoneFollowers(bot, tally);
  return null;
}

/**
 * Steps 5 to 8 of the bring: from the lane cell with the gates open and the food held to outside the shut pen with the food away. Exit N of the pen exit check: the food away
 * and a settle at the lane cell, the walk alone along the row to the doorway cell, the open on arrival, the walk out, the shut. A cancel, a reflex or a death before the gate
 * opens ends with the gates read shut and the bot inside (`penStateText` says so); after it, with the gate as read.
 */
export async function leavePen(run: Run, frame: PenFrame, openedGates: LeadCell[]): Promise<Stop | null> {
  const shut = await shutGatesInside(run, frame, openedGates);
  if (shut !== null) return shut;
  const away = await putFoodAway(run);
  if (away !== null) return away;
  const settled = await standStill(run, PEN_LEAVE_SETTLE, "settling before the walk out");
  if (settled !== null) return settled;
  const doorway = pointAt(frame, frame.firstRow + 0.5, frame.gateColumn + 0.5);
  run.tally.phase = "walking to the gate";
  const arrived = stopOfWalk(run, await penWalk(run.bot, doorway, frame.across, PEN_LEG_TICKS, run.signal), doorway, frame.y, leadAnimalsOutcomes.penRowBlocked);
  if (arrived !== null) return arrived;
  const opened = await openFirstGate(run, frame, openedGates);
  return opened ?? await walkOutAndShut(run, frame, openedGates);
}

/**
 * A stop that is not an abort, met while the call has opened gates: each gate it opened that the body is not in is shut (a stalled stop shuts nothing: no answer would
 * come). The gate the body is in stays open and goes to the navigator (`handOpenGates`). The words of a pen stop then get what the gates read now (`withPenState`), and a stalled one its next step last (`stalledNext`).
 */
async function settleStop(run: Run, frame: PenFrame, stop: Stop, openedGates: LeadCell[]): Promise<Stop> {
  if (!(isPenStop(stop) && stop.stalled)) await shutOpenedAtStop(run, frame, openedGates);
  if (!isPenStop(stop)) return stop;
  const text = withPenState(run.tally, stop.raw);
  return { error: stop.stalled ? text + leadAnimalsOutcomes.stalledNext : text };
}

/**
 * Shut each gate the call opened that the body is not in. A shut the server refuses leaves its gate in `openedGates` (handed to the navigator) and the others are still
 * tried: the stop keeps its own text whatever the shuts answer. A gate whose use has no answer yet is left to the navigator too: a shut of one that still reads shut
 * sends nothing, and a second use on one closing would open it again. When every gate is shut and the bot stands inside the box, the gates now read as shut with the bot
 * inside (`insideShut`: walking out opens a gate).
 */
async function shutOpenedAtStop(run: Run, frame: PenFrame, openedGates: LeadCell[]): Promise<void> {
  const { bot, signal, tally } = run;
  let shutAny = false;
  for (const gate of [...openedGates]) {
    if (cellIntersectsPlayerBody(gate, bot.entity.position) || awaitedUse(run, gate) !== null) continue;
    tally.phase = "shutting the gates";
    const shut = await useOnGate(run, gate, false);
    signal?.throwIfAborted();
    if (shut.status !== "succeeded") continue;
    forget(openedGates, gate);
    shutAny = true;
  }
  if (shutAny && openedGates.length === 0 && insideLeadBox(frame.box, whereOf(bot))) tally.insideShut = true;
}

/**
 * The gates the call opened and left open, or whose use has no answer yet (a cancel, a reflex, a death, a late server, or a stop the body is in): handed to the
 * navigator, which keeps them for its next run and closes them then (`NavigationRuntime.keepLeftOpen`). Nothing is handed when the call has none. Of a gate
 * the navigator already waits for: one that reads open keeps that use (the merge) and is owed a close; a shut one whose opening this call did not send adds nothing.
 */
function handOpenGates(navigation: NavigationRuntime, run: Run, openedGates: readonly LeadCell[]): void {
  if (openedGates.length === 0) return;
  navigation.keepLeftOpen(openedGates.map((gate) => {
    const unanswered = awaitedUse(run, gate);
    return unanswered === null ? gate : { ...gate, unanswered };
  }));
}

/**
 * A whole bring into a pen (`lead_animals` with `gates` and `box`): lead them in and to the lane (`walkIntoPen`), then shut the gates, put the food away and walk out alone
 * (`leavePen`). Ends `succeeded` with the bot outside, every gate shut, the food away and the followers inside as read. A stop shuts the gates the call opened that the
 * body is not in (a stalled one shuts none); a cancel, a reflex or a death shuts none. Every gate still open when the call ends goes to the navigator.
 */
export async function leadIntoPen(bot: Bot, navigation: NavigationRuntime, request: LeadAnimalsRequest, context: ActionContext): Promise<LeadAnimalsResult> {
  return await runLead(bot, navigation, request, context, async (run) => {
    const { gates, box } = request;
    if (gates === undefined || box === undefined) throw new Error("[LEAD_BAD_PEN] a bring into a pen needs gates and box");
    const admitted = penAdmission(box, gates);
    if ("error" in admitted) return { error: admitted.error };
    const openedGates: LeadCell[] = [];
    try {
      const stop = (await walkIntoPen(run, admitted.frame, openedGates)) ?? await leavePen(run, admitted.frame, openedGates);
      return stop === null ? null : await settleStop(run, admitted.frame, stop, openedGates);
    } finally {
      handOpenGates(navigation, run, openedGates);
    }
  });
}
