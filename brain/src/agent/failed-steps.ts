// The steps that failed lately for any objective, kept for the work tier, which refuses a second repeat.
import { sameDimension } from "../bot-data-sql.ts";
import { DEATH_AFTER_TRIP_MINUTES, pileDeathsClause } from "../death-danger.ts";
import type { LastDeath } from "../last-death.ts";
import { FAILED_STEP_MINUTES, MOVED_BLOCKS, type EarlierFailure, type Objective } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { itemsLostAtDeath, PILE_SCAN_RADIUS } from "../../../src/bot-data/death-loss.ts";
import { distanceBetween } from "../skills/positions.ts";
import { respawnPile } from "./situation-options.ts";
import type { Step } from "../actions.ts";
import { bedtimeActive, coordinates, isHomeShutIn, shelterNightOf } from "./situations.ts";
import { carriedOf } from "./work.ts";

/** How many failed steps are kept (live 2026-10-10). */
const FAILED_STEP_MEMORY = 8;

/** One failure: when it happened, and in which window (null: the clock was unknown). */
interface Failure { readonly at: number; readonly inWindow: boolean | null }

/**
 * The window a failure is recorded in: `inWindow` (null: unknown), and `nightRule` for a step whose skill answers the night,
 * which counts the shelter night instead of the bed window.
 */
export interface FailureWindow { readonly inWindow: boolean | null; readonly nightRule?: boolean }

/**
 * Whether `snapshot` is in the window a step's failures count in: the shelter night for a `nightRule` step, else the bed
 * window (`bedtimeActive`). Null when there is no snapshot (the window is unknown).
 */
export function failureWindowOf(snapshot: BotSnapshot | null, nightRule: boolean): boolean | null {
  if (snapshot === null) return null;
  return nightRule ? shelterNightOf(snapshot) : bedtimeActive(snapshot);
}

/** The error code of a pile trip whose walk found no route (`src/actions/pick-up-items/pick-up-items.ts`, `approach`). */
const SITE_UNREACHABLE = "RECOVERY_SITE_UNREACHABLE";
/**
 * How a pile trip ended, as the refusal text names it: no route, a death on the way, or `cut short` while the step is
 * still unwinding. A trip is on record from its start as `cut short`, and a running one counts as tried only once a death
 * shows that it caused (`FailedSteps.onItsWay`); its end then lifts it (`endPileTrip`) or keeps it (no route, a death).
 */
type PileTripEnd = typeof SITE_UNREACHABLE | "died" | "cut short";

/** One trip to a pile: which pile (the death's time and dimension), what it held, and the state the bot started it from. */
interface PileTrip {
  readonly pile: Pick<LastDeath, "observedAt" | "dimension" | "position">;
  /** The items the pile held (null: the death did not record what the bot carried). */
  readonly items: number | null;
  readonly carried: string;
  readonly from: Position;
  /** The death times (`observedAt`) the trip's start showed: a death shown later, and not here, is one the trip caused. */
  readonly known: ReadonlySet<string>;
  end: PileTripEnd;
  at: number;
}

/**
 * One pile trip's span, kept apart from the trip records. `startedAt` and `endedAt` are monotonic readings: only the
 * 30-minute window reads them. `startedWall` and `endedWall` are wall stamps taken with `Date.now()` when the span
 * begins and ends: deaths are compared with them (`observedAt`), and a wall step after the start moves nothing. The end
 * fields stay null while the trip runs.
 */
interface TripTime { readonly startedAt: number; readonly startedWall: number; endedAt: number | null; endedWall: number | null }

/** The pile trips of a recent window and the deaths that followed them (`FailedSteps.tripOutcomes`). */
export interface TripOutcomes { readonly trips: number; readonly died: number }

/** The death times a snapshot shows: its last death and the recent ones. */
function deathTimesOf(snapshot: BotSnapshot): string[] {
  return [...(snapshot.lastDeath === null || snapshot.lastDeath === undefined ? [] : [snapshot.lastDeath]), ...(snapshot.recentDeaths ?? [])].map((death) => death.observedAt);
}

/** The pile a recovery trip from `snapshot` goes to (the one the respawn menu offers), or null when there is none. */
function pileOf(snapshot: BotSnapshot): LastDeath | null {
  return respawnPile(snapshot)?.pile ?? null;
}

export class FailedSteps {
  /** Steps that failed lately, whatever the objective, newest last: shown to the work tier, which refuses a second repeat. */
  private readonly failedSteps: { readonly objective: Objective; readonly step: string; readonly key: string; readonly detail: string; readonly at: number; readonly failures: readonly Failure[]; readonly carried: string | null; readonly position: Position | null; readonly nightRule: boolean }[] = [];

  /** The pile trips of the last {@link FAILED_STEP_MINUTES} minutes that ended without the things back, one per trip, newest last, at most 8. */
  private pileTrips: PileTrip[] = [];
  /** The trip whose step is running: its end is recorded when the step ends. */
  private openTrip: PileTrip | null = null;
  /** The span of the running trip (`tripTimes`), ended with it. */
  private openTripTime: TripTime | null = null;
  /** When each pile trip began and ended, the last {@link FAILED_STEP_MEMORY}; never lifted by a trip's end (`tripOutcomes`). */
  private tripTimes: TripTime[] = [];

  /**
   * A trip to the pile `snapshot` shows begins: on record at once as `cut short`, appended to the earlier records (none is
   * replaced: an earlier trip to the same pile may be the one whose death a later trip must still find). Nothing is
   * recorded when no pile is known.
   */
  beginPileTrip(snapshot: BotSnapshot): void {
    this.openTrip = null;
    this.openTripTime = null;
    const pile = pileOf(snapshot);
    if (pile === null) return;
    const lost = itemsLostAtDeath(pile.carried, snapshot.inventory);
    const trip: PileTrip = { pile, items: lost === null ? null : lost.reduce((sum, [, count]) => sum + count, 0), carried: carriedOf(snapshot), from: snapshot.position, known: new Set(deathTimesOf(snapshot)), end: "cut short", at: monotonicNow() };
    this.pileTrips = [...this.pileTrips, trip].slice(-FAILED_STEP_MEMORY);
    this.openTrip = trip;
    this.openTripTime = { startedAt: trip.at, startedWall: Date.now(), endedAt: null, endedWall: null };
    this.tripTimes = [...this.tripTimes, this.openTripTime].slice(-FAILED_STEP_MEMORY);
  }

  /**
   * The running trip's step ended with `result`, after a death `died` or not. No route and a death keep the trip on
   * record; any other end (done, items not seen, a hostile close, a stop) lifts it. Without a begun trip (a refused
   * try began none) nothing changes. Its span ends whatever the result (`tripTimes`).
   */
  endPileTrip(result: SkillResult, died: boolean): void {
    this.endPileTripSpan();
    const trip = this.openTrip;
    if (trip === null) return;
    this.openTrip = null;
    const unreachable = result.status === "failed" && result.detail.startsWith(`[${SITE_UNREACHABLE}]`);
    if (!died && !unreachable) {
      this.pileTrips = this.pileTrips.filter((earlier) => earlier !== trip);
      return;
    }
    trip.end = died ? "died" : SITE_UNREACHABLE;
    trip.at = monotonicNow();
  }

  /**
   * The running trip's span ends now, its records unchanged: a step's span ends whatever its result, and a step that
   * rethrows (BodyDown) gives no result to end the record with. Nothing changes without a running span.
   */
  endPileTripSpan(): void {
    const time = this.openTripTime;
    this.openTripTime = null;
    if (time === null) return;
    time.endedAt = monotonicNow();
    time.endedWall = Date.now();
  }

  /**
   * How the pile trips of the last {@link FAILED_STEP_MINUTES} minutes went: how many began, and how many were followed by a
   * death of `snapshot.recentDeaths` from the trip's start until {@link DEATH_AFTER_TRIP_MINUTES} minutes after its end (its
   * end is now while it runs, its start when it has none). The 30-minute window reads monotonic readings; the death
   * comparison reads the wall stamps, which the death times (`observedAt`) are on.
   */
  tripOutcomes(snapshot: BotSnapshot): TripOutcomes {
    const now = monotonicNow();
    const wallNow = Date.now();
    const deathTimes = (snapshot.recentDeaths ?? []).map((death) => Date.parse(death.observedAt));
    let trips = 0;
    let died = 0;
    for (const time of this.tripTimes) {
      if (now - time.startedAt > FAILED_STEP_MINUTES * 60_000) continue;
      trips += 1;
      const endWall = time.endedWall ?? wallNow;
      const until = endWall + DEATH_AFTER_TRIP_MINUTES * 60_000;
      if (deathTimes.some((at) => at >= time.startedWall && at <= until)) died += 1;
    }
    return { trips, died };
  }

  /** Why a trip from `snapshot` is refused (the text the step fails with), or null: the pile was not tried from here with these things. */
  pileTripRefusal(snapshot: BotSnapshot): string | null {
    const pile = pileOf(snapshot);
    if (pile === null) return null;
    const trip = this.triedFrom(pile, snapshot);
    if (trip === null) return null;
    const minutes = Math.max(1, Math.round((monotonicNow() - trip.at) / 60_000));
    const what = trip.items === null ? "your things" : `${trip.items} items`;
    const deaths = pileDeathsClause(pile, snapshot);
    return `[RECOVERY_TRY_REPEATED] You tried this pile, ${what} at ${coordinates(trip.pile.position)}, from here with the same things carried; it ended "${trip.end}" ${minutes} min ago. It is tried again when what you carry or where you stand changes${deaths === null ? "" : `; ${deaths}`}.`;
  }

  /** Whether the respawn menu should hide the trip to `pile` from `snapshot` (the same answer as {@link pileTripRefusal}). */
  pileTried(pile: LastDeath, snapshot: BotSnapshot): boolean {
    return this.triedFrom(pile, snapshot) !== null;
  }

  /**
   * The trip to `pile` begun from the same place (within {@link MOVED_BLOCKS}) with the same things carried, still remembered.
   * A trip still running with no death since its start is not one: it is on its way, so it is not tried.
   */
  private triedFrom(pile: Pick<LastDeath, "observedAt" | "dimension" | "position">, snapshot: BotSnapshot): PileTrip | null {
    const now = monotonicNow();
    const carried = carriedOf(snapshot);
    return this.pileTrips.find((trip) => this.samePile(trip, pile, snapshot) && now - trip.at <= FAILED_STEP_MINUTES * 60_000
      && trip.carried === carried && distanceBetween(trip.from, snapshot.position) < MOVED_BLOCKS && !this.onItsWay(trip, snapshot)) ?? null;
  }

  /** The running trip that has caused no death yet (the respawn menu is raised before its step ends): it is on its way, not tried. */
  private onItsWay(trip: PileTrip, snapshot: BotSnapshot): boolean {
    return trip === this.openTrip && this.tripDeath(trip, snapshot) === null;
  }

  /**
   * Whether `pile` is the pile of `trip`: the same death, or a death that a trip of this bot caused (A3): a trip death
   * within {@link PILE_SCAN_RADIUS} of the trip's pile, in its dimension. A death at that place with no trip running is
   * a first trip to new items.
   */
  private samePile(trip: PileTrip, pile: Pick<LastDeath, "observedAt" | "dimension" | "position">, snapshot: BotSnapshot): boolean {
    if (!sameDimension(trip.pile.dimension, pile.dimension)) return false;
    if (trip.pile.observedAt === pile.observedAt) return true;
    return distanceBetween(trip.pile.position, pile.position) <= PILE_SCAN_RADIUS
      && this.pileTrips.some((other) => this.tripDeath(other, snapshot) === pile.observedAt);
  }

  /**
   * The death `trip` caused, as the `observedAt` a snapshot shows: the oldest death of `snapshot` the trip's start did
   * not know, when the trip ended "died" or is still running (the respawn menu is raised before the step's end is
   * recorded); null otherwise. A death the start knew is an older one; one after the trip's own death is a later one,
   * and is not this trip's.
   */
  private tripDeath(trip: PileTrip, snapshot: BotSnapshot): string | null {
    if (trip.end !== "died" && trip !== this.openTrip) return null;
    const unknown = deathTimesOf(snapshot).filter((observedAt) => !trip.known.has(observedAt));
    return unknown.length === 0 ? null : unknown.reduce((oldest, observedAt) => (observedAt < oldest ? observedAt : oldest));
  }

  /**
   * A failed step, kept {@link FAILED_STEP_MINUTES} minutes (the latest of each step, with when it failed; at most {@link FAILED_STEP_MEMORY}).
   * `window`: the window it failed in (`inWindow` null: unknown; the bed window, or the shelter night when `nightRule`, a step
   * whose skill answers the night). A failure in the other window starts a fresh count.
   */
  remember(objective: Objective, step: string, key: string, detail: string, carried: string | null, position: Position | null, window: FailureWindow): void {
    const now = monotonicNow();
    const { inWindow } = window;
    const nightRule = window.nightRule === true;
    const before = this.failedSteps.find((failure) => failure.key === key)?.failures ?? [];
    const kept = this.failedSteps.filter((failure) => failure.key !== key);
    const sameWindow = before.filter((failure) => failure.inWindow === null || inWindow === null || failure.inWindow === inWindow);
    kept.push({ objective, step, key, detail, at: now, failures: [...sameWindow.filter((failure) => now - failure.at <= FAILED_STEP_MINUTES * 60_000), { at: now, inWindow }], carried, position, nightRule });
    this.failedSteps.splice(0, this.failedSteps.length, ...kept.slice(-FAILED_STEP_MEMORY));
  }

  /**
   * Whether a shut-in of the small home failed within the window `snapshot` is in (the shelter night): the night menu then
   * offers the plain dig beside it. Forgotten after {@link FAILED_STEP_MINUTES} minutes and when a shut-in succeeds.
   */
  homeShutInFailed(snapshot: BotSnapshot): boolean {
    return this.earlier(snapshot).some(({ key, count }) => count > 0 && isHomeShutIn(JSON.parse(key) as Step));
  }

  /** A step with `key` succeeded: its remembered failure is taken back (the pile trips are not touched). */
  succeeded(key: string): void {
    const kept = this.failedSteps.filter((failure) => failure.key !== key);
    this.failedSteps.splice(0, this.failedSteps.length, ...kept);
  }

  /**
   * The steps that failed lately for any objective, this one included, most recent first. `count` counts the failures in
   * the window `snapshot` is in (the bed window; the shelter night for a night-answering step): a failure of the other
   * window is not counted. `changed`: the inventory or the place in `snapshot` differs from the state after the step's
   * last failure, or the window differs from the window of that failure (unknown state: not changed).
   */
  earlier(snapshot: BotSnapshot): EarlierFailure[] {
    const carried = carriedOf(snapshot);
    const now = monotonicNow();
    return this.failedSteps
      .filter((failure) => now - failure.at <= FAILED_STEP_MINUTES * 60_000)
      .reverse()
      .map(({ step, key, detail, objective, at, failures, carried: after, position, nightRule }) => {
        const window = failureWindowOf(snapshot, nightRule);
        const lastWindow = failures.at(-1)?.inWindow ?? null;
        return {
          step, key, detail, objective: objective.text, minutesAgo: Math.max(1, Math.round((now - at) / 60_000)),
          count: failures.filter((failed) => now - failed.at <= FAILED_STEP_MINUTES * 60_000 && (failed.inWindow === null || failed.inWindow === window)).length,
          changed: (after !== null && after !== carried) || (position !== null && snapshot.position !== null && Math.hypot(position.x - snapshot.position.x, position.y - snapshot.position.y, position.z - snapshot.position.z) >= MOVED_BLOCKS)
            || (lastWindow !== null && lastWindow !== window),
        };
      });
  }
}
