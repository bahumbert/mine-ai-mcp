// Never shut in (spec 2026-12-24-small-homes D2a "Getting out"): before a step, the closed doorway of her own small home
// with no door is dug open, from the world and her house records alone, so a cancel, a death or a restart loses nothing.
import type { SkillName, Step } from "../actions.ts";
import { shelterNightOf } from "../agent/situations.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { carriesFamily } from "../inventory-room.ts";
import type { KnownPlace } from "../mind.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { RESUME_RANGE } from "../skills/build-house.ts";
import { mayFinishStandingHome } from "../skills/small-home-build.ts";
import { distanceBetween } from "../skills/positions.ts";
import { isHomeHouse, markHomeHung } from "../skills/set-home.ts";
import type { SkillContext } from "../skills.ts";
import { bedInRoom, layoutOfHouse, type HomeLayout } from "./home-shelter.ts";
import { openDoorway, taken } from "./home-doorway.ts";
import { inHome, readDoorway } from "./home-shut.ts";
import type { ShelterAct } from "./resume.ts";

type SmallHome = NonNullable<KnownPlace["house"]>;

/** The steps that cannot walk: they never open the doorway. */
const STAYS_PUT: ReadonlySet<SkillName> = new Set<SkillName>(["eat", "equip", "wait", "combat_stance", "list_houses", "set_home", "release_area", "abandon_house", "call_off_fight", "ask_chest", "ask_help"]);
/** Outside by day, any walking step opens the doorway this close to its door (estimate). */
const HOME_DOORWAY_RANGE = 16;
/** A doorway cell this far from her eyes is dug with no walk: under the raw dig's 4.5-block reach (`raw-action.ts`). */
const HOME_DIG_REACH = 4;
const EYE_HEIGHT = 1.62;
const DOORWAY_WHY = "Open my small home's doorway before my next step.";

/** Her small homes with no door, from her house records. */
function doorlessHomes(context: SkillContext): SmallHome[] {
  return (context.ownHouses?.() ?? []).flatMap(({ house }) => (house?.starter === true && house.hung !== true ? [house] : []));
}

/** Whether this small home is her home (the house her steps at home go to). */
function isHomeOf(context: SkillContext, house: SmallHome): boolean {
  return isHomeHouse(context.home?.(), house.door, house.dimension);
}

/** Whether the step uses this home: its chests, its building, its door, its bed. */
async function usesHome(context: SkillContext, step: Step, snapshot: BotSnapshot, house: SmallHome, layout: HomeLayout): Promise<boolean> {
  const isHome = isHomeOf(context, house);
  const onColumn = (x: number, z: number) => [...layout.room, ...layout.doorway, ...layout.walls].some((cell) => cell.x === x && cell.z === z);
  switch (step.skill) {
    case "store_items": return isHome && step.to !== "warehouse";
    case "go_to": return onColumn(step.x, step.z);
    case "build":
      if (step.structure !== "house") return false;
      // As `standingSmallHome` picks the house a build step is at.
      if (!mayFinishStandingHome(context, step)) return false;
      if (step.x !== undefined && step.z !== undefined) return onColumn(step.x, step.z);
      return step.template === house.template && distanceBetween(house.door, snapshot.position) <= RESUME_RANGE;
    case "improve_house": {
      const improved = context.ownHouse?.()?.house;
      return improved === undefined ? isHome : improved.door.x === house.door.x && improved.door.y === house.door.y && improved.door.z === house.door.z;
    }
    case "sleep": return step.home === true ? isHome : bedInRoom(context.runtime, layout);
    default: return false;
  }
}

/**
 * Whether the step opens the doorway first: any walking step from inside (a `sleep` only with no bed there or carried, or
 * with `home` from a house that is not her home) and from outside by day close by; else only a step that uses this home.
 */
async function opensFirst(context: SkillContext, step: Step, snapshot: BotSnapshot, house: SmallHome, layout: HomeLayout): Promise<boolean> {
  if (inHome(layout, snapshot.position)) {
    // A `sleep` with `home` from another house walks there (`usesHome`): a walking step, so the doorway opens first.
    if (step.skill === "sleep" && step.home === true && !isHomeOf(context, house)) return true;
    return step.skill !== "sleep" || !(carriesFamily(snapshot.inventory, "bed") || await bedInRoom(context.runtime, layout));
  }
  if (!shelterNightOf(snapshot) && distanceBetween(house.door, snapshot.position) <= HOME_DOORWAY_RANGE) return true;
  return usesHome(context, step, snapshot, house, layout);
}

/** Walks to the front cell when a doorway cell is out of reach (never round to the inside: the walls are in the way), then digs. */
async function openFrom(context: SkillContext, layout: HomeLayout, position: Position): Promise<"opened" | "stopped" | null> {
  const act: ShelterAct = (tool, input) => context.body.act(tool, input, DOORWAY_WHY, { signal: context.signal });
  const inReach = (cell: Position) => Math.hypot(cell.x + 0.5 - position.x, cell.y + 0.5 - position.y - EYE_HEIGHT, cell.z + 0.5 - position.z) <= HOME_DIG_REACH;
  if (!layout.doorway.every(inReach)) {
    const walk = await act("navigate", { ...layout.outer, range: 0 });
    if (context.signal.aborted || taken(walk)) return "stopped";
    if (walk.status !== "succeeded") return null;
  }
  const dug = await openDoorway(context, act, layout);
  if (dug === "cut") return "stopped";
  return dug === null ? "opened" : null;
}

/**
 * Opens the doorway before `step` when it must: `opened` when it did, `stopped` when the step was stopped or the body taken
 * doing it, null when it could not (the step goes on: its walk's own escape is the last guard). Null at once, with no
 * promise, when the step or her records leave nothing to open: the step then starts in the caller's own turn.
 */
export function openHomeDoorway(context: SkillContext, step: Step): Promise<"opened" | "stopped" | null> | null {
  if (STAYS_PUT.has(step.skill) || (step.skill === "dig_shelter" && step.home === true)) return null;
  const homes = doorlessHomes(context);
  return homes.length === 0 ? null : openFirstClosed(context, step, homes);
}

async function openFirstClosed(context: SkillContext, step: Step, homes: readonly SmallHome[]): Promise<"opened" | "stopped" | null> {
  const snapshot = await context.runtime.status();
  for (const house of homes) {
    if (house.dimension !== undefined && !sameDimension(house.dimension, snapshot.dimension)) continue;
    const layout = layoutOfHouse(house, context.templates);
    if (layout === null) continue;
    const doorway = await readDoorway(context.runtime, layout);
    // A door found there: the home is hung, written so, and the door is left as it hangs.
    if (doorway.some(({ hold }) => hold === "door")) markHomeHung(context, house.door, house.dimension);
    // Closed: a cell holds a full block (an unloaded one is not read as such).
    if (!doorway.some(({ hold }) => hold === "full") || !await opensFirst(context, step, snapshot, house, layout)) continue;
    return openFrom(context, layout, snapshot.position);
  }
  return null;
}
