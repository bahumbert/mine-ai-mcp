// The one warning before a walk or a build into a place this bot was hurt or died at (spec 2027-01-01-p5-orders D6).
import type { Step } from "../actions.ts";
import { dangerAt, dangerClause, type Danger } from "../danger-places.ts";
import type { HomeRecord } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { leftAs, resumesUnfinished } from "../village/build-as.ts";
import { buildsOwnHouse, moveHouseLeft } from "../village/move-house.ts";

/** A hurt this long after the telling is news; a death is news at once. */
const HURT_RETOLD_MS = 30 * 60_000;

/** An area the bot was already warned about: the destination told, the record's reach and the wall time of the telling. */
export interface ToldDanger {
  readonly x: number;
  readonly z: number;
  readonly reach: number;
  readonly at: number;
}

/** Where a step takes the bot; a walk is not held from inside the danger, a build is. */
interface Destination {
  readonly x: number;
  readonly z: number;
  readonly dimension: string;
  readonly walk: boolean;
}

/** What the warning reads of a step's context to find where the step goes. */
export type DangerContext = Pick<SkillContext, "home" | "ownHouse" | "building" | "villageMove" | "self" | "requester" | "claims" | "runtime" | "style" | "templates">;

function atHome(home: HomeRecord | null, walk: boolean): Destination | null {
  return home === null ? null : { x: home.door.x, z: home.door.z, dimension: home.dimension, walk };
}

/** The door of the house `improve_house` swaps (`ownHouse`), which need not be the home. */
function atImproved(context: DangerContext, dimension: string): Destination | null {
  const house = context.ownHouse?.()?.house;
  return house === undefined ? null : { x: house.door.x, z: house.door.z, dimension: house.dimension ?? dimension, walk: false };
}

/** Whether the village alone gives a new house its site, which is then unknown before the step runs (`villageSite`, `build-house.ts`). */
function villageGivesSite(step: Extract<Step, { skill: "build" }>, context: DangerContext, named: boolean): boolean {
  const wished = step.beside !== undefined || step.side !== undefined;
  if (step.as !== undefined) return wished || !named;
  const move = context.villageMove?.pendingMove();
  if (move?.partnerOnline !== true || step.structure !== "house" || (named && !wished)) return false;
  return buildsOwnHouse(context, step);
}

/**
 * Where a `build` goes, read as the build reads it (a door is named by x, y and z together): that door, else the
 * unfinished house it goes back to, else where the bot stands; null when only the village can give the site.
 */
async function buildSite(step: Extract<Step, { skill: "build" }>, snapshot: BotSnapshot, context: DangerContext): Promise<Destination | null> {
  const { dimension, position } = snapshot;
  const named = step.x !== undefined && step.y !== undefined && step.z !== undefined;
  const unfinished = context.building?.unfinished;
  const back = named ? null : leftAs(step, unfinished, dimension) ?? await moveHouseLeft(context, step, unfinished, dimension);
  if (back !== null && resumesUnfinished(context, step, unfinished!)) return { x: back.x, z: back.z, dimension, walk: false };
  if (villageGivesSite(step, context, named)) return null;
  return named ? { x: step.x!, z: step.z!, dimension, walk: false } : { x: Math.floor(position.x), z: Math.floor(position.z), dimension, walk: false };
}

/** The place a step goes to or builds at, null for a step with none known before it runs. */
async function destinationOf(step: Step, snapshot: BotSnapshot, context: DangerContext): Promise<Destination | null> {
  const { dimension } = snapshot;
  const home = context.home?.() ?? null;
  switch (step.skill) {
    case "go_to": return { x: step.x, z: step.z, dimension, walk: true };
    case "sleep": return step.home === true ? atHome(home, true) : null;
    case "store_items": return step.to === "warehouse" ? null : atHome(home, true);
    case "improve_house": return atImproved(context, dimension);
    case "build": return await buildSite(step, snapshot, context);
    default: return null;
  }
}

/** Whether a record speaks for `place` that is news since the telling at `toldAt`. */
function newsSince(dangers: readonly Danger[], place: Destination, toldAt: number, nowMs: number): boolean {
  return dangers.some((danger) => Date.parse(danger.at) > toldAt + (danger.died ? 0 : HURT_RETOLD_MS)
    && dangerAt([danger], place, place.dimension, nowMs) !== undefined);
}

/**
 * The words that answer `step` instead of running it: it goes into a place where this bot was hurt or died and was not
 * told yet; null when it runs. The telling is kept in `told`, so the same step sent again starts.
 */
export async function dangerHold(step: Step, snapshot: BotSnapshot, context: DangerContext, told: ToldDanger[], nowMs: number): Promise<string | null> {
  const dangers = snapshot.dangers ?? [];
  if (dangers.length === 0) return null;
  const place = await destinationOf(step, snapshot, context);
  if (place === null) return null;
  const danger = dangerAt(dangers, place, place.dimension, nowMs);
  if (danger === undefined) return null;
  if (place.walk && dangerAt([danger], snapshot.position, snapshot.dimension, nowMs) !== undefined) return null;
  const known = told.findLastIndex((area) => (area.x - place.x) ** 2 + (area.z - place.z) ** 2 <= area.reach ** 2);
  if (known >= 0) {
    if (!newsSince(dangers, place, told[known]!.at, nowMs)) return null;
    told.splice(known, 1);
  }
  told.push({ x: place.x, z: place.z, reach: danger.reach, at: nowMs });
  return `not started: at ${place.x} ${place.z}${dangerClause(dangers, place, place.dimension, nowMs)}; this step sent again starts`;
}
