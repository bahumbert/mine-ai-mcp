// Observed surface entrances beside the prepared passage, for the strafing dragon's sightline.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { exactBlockGoal, isSafeSupport, isPassable, isHeadPassable, type Goal, type WorldView } from "../../../navigation/index.js";
import type { MovementPolicy } from "../../../navigation/movements/policy.js";
import { cloudExposure, readDragonBreathHazards, type DragonCloud } from "../../../world/dragon-hazards.js";
import { dragonPhase } from "../../../world/end-fight.js";
import type { PerchObservation } from "../../perception/combat/perch.js";
import type { Facts } from "../../state/answered.js";
import { observedEyeHeight } from "../../../world/block-visibility.js";
import { clearPlannedRay } from "../../positioning/combat/geometry.js";

const point = (p: Vec3) => ({ x: p.x, y: p.y, z: p.z });

type EntranceAttempt = {
  selection(selection: PerchEntranceSelection): number;
  admission(sequence: number, details: object): void;
  release(result: unknown, cause: unknown, threw: boolean): void;
};
type Ledger = { requestId: number; attempts: number; selections: number; admissions: number; active?: EntranceAttempt };
const ledgers = new WeakMap<PerchObservation, Ledger>();
let nextRequestId = 0;

/** Counters belong to the logical observation, which survives physical attempt preemption. */
export function beginPerchEntranceAttempt(observation: PerchObservation, targetId: number, sink: (e: Facts) => void) {
  let ledger = ledgers.get(observation);
  if (!ledger) { ledger = { requestId: ++nextRequestId, attempts: 0, selections: 0, admissions: 0 }; ledgers.set(observation, ledger); }
  const state = ledger, attemptId = ++state.attempts;
  let selections = 0, admissions = 0, first: number | null = null, last: number | null = null, released = false;
  const emit = (reason: string, details: object) => {
    try { sink(JSON.parse(JSON.stringify({ boundary: "dragon_perch", targetId, atMs: Date.now(), reason,
      details: { requestId: state.requestId, attemptId, ...details } })) as Facts); } catch { /* diagnostic loss cannot control combat */ }
  };
  const attempt = {
    selection(selection: PerchEntranceSelection) {
      const selectionSequence = ++state.selections; selections++; first ??= selectionSequence; last = selectionSequence;
      emit("entrance_selection", { selectionSequence, ...selection }); return selectionSequence;
    },
    admission(selectionSequence: number, details: object) {
      admissions++; state.admissions++; emit("entrance_admission", { selectionSequence, ...details });
    },
    release(result: unknown, cause: unknown, threw: boolean) {
      if (released) return; released = true;
      try {
        let rendered: string | null = null;
        if (threw) { try { rendered = String(cause); } catch { rendered = "<unprintable>"; } }
        emit("entrance_attempt_released", { selections, admissions, firstSelectionSequence: first, lastSelectionSequence: last,
          totalSelections: state.selections, totalAdmissions: state.admissions, result, cause: rendered, threw });
      } finally { if (state.active === attempt) delete state.active; }
    },
  };
  state.active = attempt;
  emit("entrance_attempt_started", {});
  return attempt;
}
export function currentPerchEntranceAttempt(observation: PerchObservation): EntranceAttempt | undefined {
  return ledgers.get(observation)?.active;
}

/** Record the whole physical attempt, including early exits and phase cleanup. */
export async function withPerchEntranceAttempt<T>(observation: PerchObservation, targetId: number,
  sink: (e: Facts) => void, run: () => Promise<T>): Promise<T> {
  const attempt = beginPerchEntranceAttempt(observation, targetId, sink);
  let result: T | undefined, cause: unknown, threw = false;
  try { return result = await run(); }
  catch (error) { cause = error; threw = true; throw error; }
  finally { attempt.release(result ?? null, cause, threw); }
}
export type PerchEntranceSelection = Readonly<{
  branch: "pocket_columns" | "current_surface" | "none"; destination: ReturnType<typeof point> | null;
  pocket: ReturnType<typeof point>; feet: ReturnType<typeof point>; cell: ReturnType<typeof point>; grounded: boolean;
  column: boolean | null; ray: boolean | null; safety: ReturnType<typeof readPerchEntranceSafety> | null;
}>;

export function readPerchEntranceSafety(world: WorldView, cell: Vec3, clouds: readonly DragonCloud[]) {
  const support = world.blockAt(cell.x, cell.y - 1, cell.z), body = world.blockAt(cell.x, cell.y, cell.z),
    head = world.blockAt(cell.x, cell.y + 1, cell.z), centre = point(cell.offset(0.5, 0, 0.5));
  const safeSupport = isSafeSupport(support), bodyPassable = isPassable(body), headPassable = isHeadPassable(head);
  const exposures = clouds.map(cloud => ({ cloud: { ...cloud }, exposure: cloudExposure(cloud, centre) }));
  return { support: structuredClone(support), body: structuredClone(body), head: structuredClone(head), centre,
    safeSupport, bodyPassable, headPassable, exposures,
    clear: safeSupport && bodyPassable && headPassable && exposures.every(c => c.exposure === 0) };
}
type EntranceMove = { kind: "arrived" } | { kind: "changed" } | { kind: "failed"; reason: string; blockingCloudIds?: readonly number[] };

/** Walk to a surface sightline while its cell remains supported and breath-clear. */
export async function moveToPerchEntrance(options: {
  bot: Bot; world: WorldView; observation: PerchObservation; dragon: Bot["entity"]; signal: AbortSignal;
  report: (reason: string, details: Facts) => void; danger: () => boolean;
  movements: (clouds: DragonCloud[]) => MovementPolicy;
  move: (goal: Goal, signal: AbortSignal, obsolete: () => boolean, movements: MovementPolicy) => Promise<EntranceMove>;
}): Promise<EntranceMove> {
  const { bot, world, observation, dragon, signal, report } = options;
  const clouds = readDragonBreathHazards(bot);
  const attempt = currentPerchEntranceAttempt(observation);
  let sequence = 0;
  const entrance = selectPerchEntrance(bot, world, observation.preparationTarget!, clouds, dragon.position,
    selection => { sequence = attempt?.selection(selection) ?? 0; });
  if (!entrance) return { kind: "failed", reason: "[PERCH_ENTRANCE_UNAVAILABLE] No loaded, supported, breath-clear entrance is observed beside the prepared passage. Request the perch attack again once a surface cell there is loaded and clear of breath, or move to an exposed position so the strafing dragon can see you." };
  observation.stage = "waiting";
  observation.blockedBy = "Giving the strafing dragon a surface sightline before returning to the prepared passage.";
  report(bot.entity.position.floored().equals(entrance) ? "waiting_for_perched_head" : "moving_to_surface_entrance",
    { destination: { x: entrance.x, y: entrance.y, z: entrance.z } });
  let firstGuard = true;
  const moved = await options.move(exactBlockGoal(entrance), signal,
    () => {
      const obsolete = options.danger() || dragonPhase(bot, dragon) !== 1 || !perchEntranceIsClear(world, entrance, readDragonBreathHazards(bot));
      if (firstGuard) { firstGuard = false; attempt?.admission(sequence, { phase: dragonPhase(bot, dragon), danger: options.danger(),
        safety: readPerchEntranceSafety(world, entrance, readDragonBreathHazards(bot)), admitted: !obsolete,
        targetId: dragon.id, targetValid: dragon.isValid, sameTarget: bot.entities[dragon.id] === dragon,
        dimension: bot.game.dimension, selectedDimension: observation.dimension }); }
      return obsolete;
    },
    options.movements(clouds));
  return moved.kind === "failed"
    ? { kind: "failed", reason: `Cannot reach the passage entrance to end the dragon's strafe: ${moved.reason}` } : moved;
}

/** Loaded support, body and head room, and no breath at the standing centre the route itself judges. */
export function perchEntranceIsClear(world: WorldView, cell: Vec3, clouds: readonly DragonCloud[]): boolean {
  return readPerchEntranceSafety(world, cell, clouds).clear;
}

/** A column offers only its highest block's top: a rejected surface never sends the search underground. */
function columnEntrance(bot: Bot, world: WorldView, top: Vec3, pocketY: number, clouds: readonly DragonCloud[]): Vec3 | null {
  for (let y = top.y; y > pocketY; y--) {
    if (bot.blockAt(new Vec3(top.x, y, top.z))?.boundingBox !== "block") continue;
    const cell = new Vec3(top.x, y + 1, top.z);
    return perchEntranceIsClear(world, cell, clouds) ? cell : null;
  }
  return null;
}

/** Prefer a local column top, then the occupied surface with positive visibility; null without safe evidence. */
export function selectPerchEntrance(bot: Bot, world: WorldView, pocket: Vec3, clouds: readonly DragonCloud[], sightlineTarget?: Vec3,
  observe?: (selection: PerchEntranceSelection) => void): Vec3 | null {
  const candidates: Vec3[] = [];
  // Preparation can leave an open vertical shaft. Its centre no longer has a surface block, so the adjoining lip
  // is searched too, instead of accepting the underground pocket as its own entrance.
  for (let x = pocket.x - 2; x <= pocket.x + 2; x++)
    for (let z = pocket.z - 2; z <= pocket.z + 2; z++) {
      const cell = columnEntrance(bot, world, new Vec3(x, pocket.y + 16, z), pocket.y, clouds);
      if (cell) candidates.push(cell);
    }
  const distance = (cell: Vec3) => cell.offset(0.5, 0, 0.5).distanceTo(bot.entity.position);
  // The stable sort keeps the x then z scan order between equally near cells.
  candidates.sort((a, b) => distance(a) - distance(b));
  const verdict: { column: boolean | null; ray: boolean | null } = { column: null, ray: null };
  const local = candidates[0], current = !local && sightlineTarget ? currentSurfaceEntrance(bot, world, pocket, clouds, sightlineTarget, verdict) : null;
  const selected = local ?? current ?? null;
  observe?.({ branch: local ? "pocket_columns" : current ? "current_surface" : "none", destination: selected ? point(selected) : null,
    pocket: point(pocket), feet: point(bot.entity.position), cell: point(bot.entity.position.floored()), grounded: bot.entity.onGround,
    safety: selected ? readPerchEntranceSafety(world, selected, clouds) : null, ...verdict });
  return selected;
}

/** Admit only the occupied surface, with the inherited column bounds and a loaded ray to the selected dragon. */
function currentSurfaceEntrance(bot: Bot, world: WorldView, pocket: Vec3, clouds: readonly DragonCloud[], target: Vec3,
  verdict: { column: boolean | null; ray: boolean | null }): Vec3 | null {
  const feet = bot.entity.position.floored();
  if (!bot.entity.onGround || feet.y <= pocket.y || !perchEntranceIsClear(world, feet, clouds)) return null;
  const surface = columnEntrance(bot, world, new Vec3(feet.x, pocket.y + 16, feet.z), pocket.y, clouds);
  verdict.column = !!surface?.equals(feet);
  if (!verdict.column) return null;
  const eye = feet.offset(0.5, observedEyeHeight(bot.entity), 0.5);
  verdict.ray = clearPlannedRay(world, [], eye, target);
  return verdict.ray ? feet : null;
}
