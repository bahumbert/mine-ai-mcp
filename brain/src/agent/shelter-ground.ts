// The dig offers meet the world: the menu lists the small home's shut-in only for a home that can be shut, the plain dig
// for a home open to the night, and the plain dig only where the flow's own search finds a spot, or in a closed cell.
import type { KnownPlace } from "../mind.ts";
import { freeInventory, type OwedItem } from "../relations/items.ts";
import type { BotRuntime, BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import { readClosed } from "../shelter/closed-cell.ts";
import { searchShelter } from "../shelter/dig-in.ts";
import { bedFitsRoom } from "../shelter/home-shelter.ts";
import { breachWords, doorGone, doorShut, hasDoor, inHome, readHome, shutRefusal, type HomeRead } from "../shelter/home-shut.ts";
import { describeNoSpot, underCover } from "../shelter/spot.ts";
import { sleepMs } from "../wall-timers.ts";
import { carriedBed, openHomeLayout, SHELTER_FORM, withPlainDig, withoutShelter, type SituationView } from "./situation-options.ts";
import { atHungDoor, withShutIn } from "./shut-in-menu.ts";

/** The most wall time the ground read may take: 9.7 times the slowest of 341 live single searches (516 ms; p99 213 ms; `reports/2026-11-29-stage1-menu-truth-analysis.md`, Phase 0 "Step time of the single-search failures"). Not paced by server ticks. */
export const GROUND_READ_MS = 5_000;

export interface GroundCheck {
  readonly runtime: Pick<BotRuntime, "status" | "blocksIn" | "peerRegions" | "cellsAt" | "blockKinds" | "itemFamily">;
  readonly areas: readonly ProtectedArea[];
  readonly signal: AbortSignal;
  /** The carried kinds a doorway is not shut with (the shut-in step keeps them back). */
  readonly reserved: (snapshot: BotSnapshot) => ReadonlySet<string>;
  /** What agreed and held trades keep back: not counted for the doorway, as the step does not spend it. */
  readonly owed?: () => readonly OwedItem[];
  /** A read of the doorway that the record may not match: `hung` when a door is found, not when the loaded doorway holds none. */
  readonly onHomeHung?: (door: Position, dimension: string, hung: boolean) => void;
}

/**
 * Cover from the night at a position: the column over her head, except in an own small home with a wall open, with a door
 * not read shut, or with no door and a doorway that is not all full blocks: that roof does not shut the night out, so she
 * is asked inside it too (spec 2026-12-24-small-homes D2a). The doorway as read corrects the record's `hung`, either way.
 */
export async function coveredForNight(runtime: BotRuntime, places: readonly KnownPlace[], at: Position, onHomeHung?: GroundCheck["onHomeHung"]): Promise<boolean> {
  for (const { own, house } of places) {
    // The night is the overworld's (`SituationWatch.nightActive`).
    const layout = own === true && house !== undefined ? openHomeLayout({ ...house, hung: false }, "overworld") : null;
    if (layout === null || !inHome(layout, at)) continue;
    const home = await readHome(runtime, layout);
    const recorded = house!.hung === true;
    const door = hasDoor(home);
    const doorless = !door && (!recorded || doorGone(home));
    if (door ? !recorded : recorded && doorless) onHomeHung?.(layout.doorway[0], "overworld", door);
    if (home.breach !== null || (door && !doorShut(home)) || (doorless && home.doorway.some(({ hold }) => hold !== "full"))) return false;
  }
  return underCover(runtime, at);
}

/** A read under {@link GROUND_READ_MS}: null when it fails, takes longer or is aborted. */
async function withinReadBound<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T | null> {
  const timer = new AbortController();
  const stop = AbortSignal.any([signal, timer.signal]);
  try {
    // The rejection is caught inside the raced promise: a read that fails after the bound is no unhandled rejection.
    return await Promise.race([read().catch(() => null), sleepMs(GROUND_READ_MS, stop).then(() => null, () => null)]);
  } finally { timer.abort(); }
}

/**
 * The menu with the close small home as the read finds it (`shutRefusal`): the shut-in only for a home that can be shut,
 * the stay only for a hung home whose door reads shut with nobody inside, else the plain dig; a wall open offers the plain
 * dig though the home is close and hung, and is named with the build that fills it. A door found in a doorless home hides
 * the dig as for any close home; a hung home found with no door has a doorless home's menu.
 */
async function checkHome(view: SituationView, check: GroundCheck): Promise<SituationView> {
  const home = view.homeCheck;
  if (home === undefined || check.signal.aborted) return view;
  const read = await withinReadBound(check.signal, async () => {
    const snapshot = await check.runtime.status();
    let found = null as HomeRead | null;
    const refusal = await shutRefusal(check.runtime, home.layout, snapshot, freeInventory(snapshot.inventory, check.owed?.() ?? []), check.reserved(snapshot), (cells) => { found = cells; });
    // A carried bed the room has no pair for is put outside: a failed or unloaded read keeps the offer's words.
    const noBedPair = carriedBed(snapshot) && await bedFitsRoom(check.runtime, home.layout, true).catch(() => null) === false;
    return { refusal, found: found!, snapshot, noBedPair };
  });
  // An aborted question is dropped whole: its menu is left alone. Unread: no shut-in can be promised; a hung home stays.
  if (check.signal.aborted) return view;
  if (read === null) return home.shutIn ? withPlainDig(view) : view;
  const { refusal, found, snapshot, noBedPair } = read;
  const [door] = home.layout.doorway;
  // A home recorded hung (the menu lists no shut-in for it) whose doorway holds no door is a home with no door again.
  const lost = !home.shutIn && doorGone(found);
  if (lost) check.onHomeHung?.(door, snapshot.dimension, false);
  if (refusal === null) return home.shutIn || lost ? withShutIn(view, noBedPair) : atHungDoor(view, home.layout, found, snapshot, noBedPair);
  if (refusal.why === "door" || (refusal.why === "wall" && refusal.door)) check.onHomeHung?.(door, snapshot.dimension, true);
  if (refusal.why === "wall") {
    // The shut-in is gone from the menu and nothing else says why, or how the home is mended.
    const { open, fill } = breachWords(home.layout, refusal.at);
    const dug = withPlainDig(view);
    return { ...dug, facts: [...dug.facts, `your small home: ${open}; ${fill}`] };
  }
  if (!home.shutIn && !lost) return atHungDoor(view, home.layout, found, snapshot, noBedPair);
  return withPlainDig(view, refusal.why === "door" ? home.hungHidden : home.plainHidden);
}

/**
 * The menu as it stands when the model is asked. The close small home is checked first (`checkHome`). Then the plain dig
 * goes when the flow's own search (a fresh status, then `searchShelter`) finds no spot and the bot stands in no closed
 * cell: there a read that fails, takes over the bound or is aborted leaves the menu alone, unknown being no "no ground",
 * and the dig's own result then tells the truth.
 */
export async function checkShelterOffer(offered: SituationView, check: GroundCheck): Promise<SituationView> {
  const view = await checkHome(offered, check);
  // A running dig has the bot in its own hole: any step climbs out first, so where it would stand is not readable.
  if (view.sheltering === true || check.signal.aborted || !view.options.some(({ form }) => form === SHELTER_FORM)) return view;
  // Both reads share the bound. With no spot, a closed cell the bot stands in is the shelter (`holdIfClosed` waits in it):
  // its read failing is unknown, so the offer stays.
  const found = await withinReadBound(check.signal, async () => {
    const status = await check.runtime.status();
    const search = await searchShelter(check.runtime, status, check.areas);
    if (search.spots.length > 0) return { keep: true, reason: "" };
    const closed = await readClosed(check.runtime, status.position);
    return { keep: closed !== null, reason: describeNoSpot(search) };
  });
  return found === null || found.keep ? view : withoutShelter(view, found.reason);
}
