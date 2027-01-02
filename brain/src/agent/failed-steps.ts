// The steps that failed lately for any objective, kept for the work tier, which refuses a second repeat.
import { sameDimension } from "../bot-data-sql.ts";
import { DEATH_AFTER_TRIP_MINUTES, pileDeathsClause } from "../death-danger.ts";
import type { LastDeath } from "../last-death.ts";
import { readable } from "../death-watch.ts";
import { FAILED_STEP_MINUTES, MAX_STEP_FAILURES, MOVED_BLOCKS, type EarlierFailure, type Objective } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { itemsLostAtDeath, PILE_SCAN_RADIUS, recoveryPileOf } from "../../../src/bot-data/death-loss.ts";
import { distanceBetween } from "../skills/positions.ts";
import { respawnPile } from "./situation-options.ts";
import { SKILL_TRAITS, stepKey, type Step } from "../actions.ts";
import { bedtimeActive, coordinates, isHomeShutIn, shelterNightOf } from "./situations.ts";
import { carriedOf } from "./work.ts";

/** How many failed steps are kept (live 2026-10-10). */
const FAILED_STEP_MEMORY = 8;

/** A death under a step (spec p5-orders D1): the game's message (null: none), where, and the item names carried when the step began. */
export interface StepDeath { readonly cause: string | null; readonly position: Position; readonly kinds: readonly string[] }

/** One failure: when it happened, in which window (null: the clock was unknown), and the death when it was one. */
interface Failure { readonly at: number; readonly inWindow: boolean | null; readonly death?: StepDeath }

/** A step as it is kept: the words and state of its latest failure, and its failures. */
interface KeptStep {
  readonly objective: Objective; readonly step: string; readonly key: string; readonly detail: string; readonly at: number;
  readonly failures: readonly Failure[]; readonly carried: string | null; readonly position: Position | null; readonly nightRule: boolean;
  /** The landings the step's failures said to walk to first, each once. */
  readonly landings: readonly Position[];
}

/** What one failure tells of its step. */
type ToldFailure = Pick<KeptStep, "objective" | "step" | "key" | "detail" | "carried" | "position">;

/** The argument fields that name a step's place (spec p5-orders D1: fields of the step schema, no step names); `home: true` does too. */
const PLACE_FIELDS = ["x", "x1", "area", "stretch", "zone", "beside", "owner", "to"];

/** Whether a failure of `at` is still remembered at `now`. */
const recent = (at: number, now: number): boolean => now - at <= FAILED_STEP_MINUTES * 60_000;

/** The deaths under a kept step still remembered, oldest first. */
function deathsOf({ failures }: KeptStep, now: number): StepDeath[] {
  return failures.flatMap(({ at, death }) => (death !== undefined && recent(at, now) ? [death] : []));
}

/** Whether the step of `key` (`stepKey`) says in its own arguments where it goes. */
function namesPlace(key: string): boolean {
  const args = JSON.parse(key) as Readonly<Record<string, unknown>>;
  return args.home === true || PLACE_FIELDS.some((field) => args[field] !== undefined);
}

/** Whether `named` is none of the landings already `told`. */
function newLanding(named: Position, told: readonly Position[]): boolean {
  return !told.some(({ x, y, z }) => x === named.x && y === named.y && z === named.z);
}

/** Whether the bag holds an item name none of the tries that ended in `deaths` began with. */
function carriesNewKind(snapshot: BotSnapshot, deaths: readonly StepDeath[]): boolean {
  const began = new Set(deaths.flatMap(({ kinds }) => kinds));
  return snapshot.inventory.some(({ name }) => !began.has(name));
}

/** The deaths as the model is told of them: each game message with how often it came, and the latest place. */
function summaryOf(deaths: readonly StepDeath[]): NonNullable<EarlierFailure["deaths"]> {
  const causes = new Map<string | null, number>();
  for (const { cause } of deaths) causes.set(cause, (causes.get(cause) ?? 0) + 1);
  return { count: deaths.length, causes: [...causes].map(([cause, count]) => ({ cause, count })), position: deaths[deaths.length - 1]!.position };
}

/** `kept` cut to {@link FAILED_STEP_MEMORY}: the oldest step without a death goes first, never the last (it just failed). */
function trimmed(kept: KeptStep[], now: number): KeptStep[] {
  while (kept.length > FAILED_STEP_MEMORY) {
    const plain = kept.slice(0, -1).findIndex((step) => deathsOf(step, now).length === 0);
    kept.splice(Math.max(plain, 0), 1);
  }
  return kept;
}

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

/** The window a failure of a `skill` step that ended in `after` counts in. */
export function stepFailureWindow(skill: Step["skill"], after: BotSnapshot | null): FailureWindow {
  const nightRule = SKILL_TRAITS[skill].answersNight === true;
  return { inWindow: failureWindowOf(after, nightRule), nightRule };
}

/** A held drop is honoured only from within this many blocks of where the walk was held. */
export const HELD_STAY_BLOCKS = 2;

/** A `go_to` as the model sent it: its place, the height optional (a go_to with no y walks to the open floor at x z). */
export interface WalkTo { readonly x: number; readonly y?: number; readonly z: number }

/**
 * Whether two sent go_to places are the same walk: the same x and z, and the same y or one of the two with no y. Two
 * heights are two walks.
 */
export function sameWalk(a: WalkTo, b: WalkTo): boolean {
  return a.x === b.x && a.z === b.z && (a.y === undefined || b.y === undefined || a.y === b.y);
}

/** The drop a held `go_to` was told of: what its next send may take, and what ends that leave. */
export interface HeldDropRecord {
  readonly key: string;
  /** The place the held walk was sent to, as the model sent it (`sameWalk` finds the record by it). */
  readonly to: WalkTo;
  readonly requester: string | undefined;
  readonly dimension: string;
  /** Where the walk ended held, not where it started. */
  readonly position: Position;
  /** The last death when the walk began (`observedAt`), null when there was none. */
  readonly death: string | null;
  readonly damage: number;
  readonly criticalHealth: number;
  /** A jump over a fall or beside lava that is the only way on (`heldDrop.risk`): taken below the danger line of a certain drop. */
  readonly risk?: boolean;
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

type RecoverStep = Extract<Step, { skill: "recover_items" }>;

/**
 * Two recovery steps go to the same pile on this snapshot (Task 8b): the same step key, or the same retained pile. A running
 * trip to the one is kept for the other only then.
 */
export function sameRecoveryPile(snapshot: BotSnapshot, a: RecoverStep, b: RecoverStep): boolean {
  if (stepKey(a) === stepKey(b)) return true;
  const pileOfStep = (step: RecoverStep) => recoveryPileOf(snapshot.lastDeath, snapshot.recentDeaths ?? [], snapshot.inventory, snapshot.position, snapshot.dimension,
    step.x === undefined || step.z === undefined ? null : { x: step.x, z: step.z });
  const [pileA, pileB] = [pileOfStep(a), pileOfStep(b)];
  return pileA !== null && pileB !== null && pileA.observedAt === pileB.observedAt;
}

export class FailedSteps {
  /** Steps that failed lately, whatever the objective, newest last: shown to the work tier, which refuses a second repeat. */
  private readonly failedSteps: KeptStep[] = [];

  /** The pile trips of the last {@link FAILED_STEP_MINUTES} minutes that ended without the things back, one per trip, newest last, at most 8. */
  private pileTrips: PileTrip[] = [];
  /** The trip whose step is running: its end is recorded when the step ends. */
  private openTrip: PileTrip | null = null;
  /** The span of the running trip (`tripTimes`), ended with it. */
  private openTripTime: TripTime | null = null;
  /** When each pile trip began and ended, the last {@link FAILED_STEP_MEMORY}; never lifted by a trip's end (`tripOutcomes`). */
  private tripTimes: TripTime[] = [];

  /** The one held drop told and not yet spent, with when it was told. */
  private heldDrop: (HeldDropRecord & { readonly at: number }) | null = null;
  /**
   * The step whose next failure counts alone, so the guard lets it be sent once more: its drop record was just held or kept,
   * or (`landing`) it was told to walk there first, and no failure of it named that landing before.
   */
  private countsAlone: { readonly key: string; readonly landing?: Position } | null = null;

  /** Keeps what a held walk told, in place of any earlier drop; the failure that told it counts as the step's only one. */
  holdDrop(record: HeldDropRecord): void {
    this.heldDrop = { ...record, at: monotonicNow() };
    this.countsAlone = { key: record.key };
  }

  /**
   * The failure of `key` now being told asks for a walk to `landing` first, then the same step (a jump past one search, or
   * past a drop that led nowhere): it counts alone when no failure of the step named that landing before. A landing named
   * again is counted, also after another one in between.
   */
  countNewLandingAlone(key: string, landing: Position): void {
    this.countsAlone = { key, landing };
  }

  /**
   * The damage the go_to of `key` to `to` may take now, or undefined. The record is found by the same walk (`sameWalk`),
   * so a go_to with its height left off takes it too; it then takes that go_to's key. A rule that no longer holds (place,
   * dimension, death, requester, health down to the danger line, age) forgets the record; another walk's record is left alone.
   * A risk record (`risk`) skips the health rule: the jump is sent at any health.
   */
  takeDrop(key: string, to: WalkTo, now: { readonly snapshot: BotSnapshot; readonly requester: string | undefined }): number | undefined {
    this.countsAlone = null;
    const held = this.heldDrop;
    if (held === null || !sameWalk(held.to, to)) return undefined;
    const { snapshot, requester } = now;
    const holds = distanceBetween(held.position, snapshot.position) <= HELD_STAY_BLOCKS
      && sameDimension(held.dimension, snapshot.dimension)
      && (snapshot.lastDeath?.observedAt ?? null) === held.death
      && held.requester === requester
      // A risk record (a jump over a fall, the only way on) is taken below the line of a certain drop: its damage is the risk taken.
      && (held.risk === true || snapshot.health > held.damage + held.criticalHealth)
      && monotonicNow() - held.at <= FAILED_STEP_MINUTES * 60_000;
    if (holds) {
      this.heldDrop = held.key === key ? held : { ...held, key };
      return held.damage;
    }
    this.heldDrop = null;
    return undefined;
  }

  /** The body was taken before the walk of `key` answered: its record stays, and that failure counts alone. */
  keepDrop(key: string): void {
    if (this.heldDrop?.key === key) this.countsAlone = { key };
  }

  /** The walk of `key` answered: its record is spent. */
  spendDrop(key: string): void {
    if (this.heldDrop?.key === key) this.heldDrop = null;
  }

  /**
   * A trip to the pile `snapshot` shows begins: on record at once as `cut short`, appended to the earlier records (none is
   * replaced: an earlier trip to the same pile may be the one whose death a later trip must still find). Nothing is
   * recorded when no pile is known.
   */
  beginPileTrip(snapshot: BotSnapshot, chosen: LastDeath | null = null): void {
    this.openTrip = null;
    this.openTripTime = null;
    const pile = chosen ?? pileOf(snapshot);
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

  /** Why a trip from `snapshot` to `chosen` (else the newest pile) is refused (the text the step fails with), or null: that pile was not tried from here with these things. */
  pileTripRefusal(snapshot: BotSnapshot, chosen: LastDeath | null = null): string | null {
    const pile = chosen ?? pileOf(snapshot);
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
   * whose skill answers the night). A failure in the other window starts a fresh count; a death stays.
   */
  remember(objective: Objective, step: string, key: string, detail: string, carried: string | null, position: Position | null, window: FailureWindow): void {
    this.keep({ objective, step, key, detail, carried, position }, window);
  }

  /**
   * A step a death ended, whatever its outcome (spec p5-orders D1), kept as a failure of it. The caller leaves out
   * recover_items: one key covers every pile, and each pile has its own rule. The place compared later is the death's: the
   * bot is elsewhere once it respawned. Returns what the step's record adds to its text, nothing for a first death.
   */
  rememberDeath(objective: Objective, step: string, key: string, detail: string, carried: string | null, window: FailureWindow, death: StepDeath): string {
    const cause = death.cause === null ? "" : readable(death.cause);
    const kept = this.keep({ objective, step, key, detail, carried, position: death.position }, window, { ...death, cause: cause === "" ? null : cause });
    const deaths = deathsOf(kept, kept.at).length;
    return deaths < MAX_STEP_FAILURES ? "" : `; you have died doing this ${deaths} times in the last ${FAILED_STEP_MINUTES} min`;
  }

  /** One failure joins those of its step, which becomes the latest kept. */
  private keep(told: ToldFailure, window: FailureWindow, death?: StepDeath): KeptStep {
    const now = monotonicNow();
    const { key } = told;
    const { inWindow } = window;
    const previous = this.failedSteps.find((failure) => failure.key === key);
    const leave = this.countsAlone?.key === key ? this.countsAlone : null;
    if (leave !== null) this.countsAlone = null;
    const named = previous?.landings ?? [];
    const added = leave?.landing !== undefined && newLanding(leave.landing, named) ? leave.landing : null;
    const alone = leave !== null && (leave.landing === undefined || added !== null);
    const before = (previous?.failures ?? []).filter((failure) => recent(failure.at, now)
      && (failure.death !== undefined || (!alone && (failure.inWindow === null || inWindow === null || failure.inWindow === inWindow))));
    // A death's text does not replace the reason of a failure still counted beside it.
    const detail = death !== undefined && previous !== undefined && before.some((failure) => failure.death === undefined) ? previous.detail : told.detail;
    const latest: KeptStep = { ...told, detail, at: now, failures: [...before, { at: now, inWindow, ...(death !== undefined && { death }) }], nightRule: window.nightRule === true, landings: added === null ? named : [...named, added] };
    const others = this.failedSteps.filter((failure) => failure.key !== key && recent(failure.at, now));
    this.failedSteps.splice(0, this.failedSteps.length, ...trimmed([...others, latest], now));
    return latest;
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

  /** The steps that failed lately for any objective, this one included, most recent first (`earlierFailureOf`). */
  earlier(snapshot: BotSnapshot): EarlierFailure[] {
    const now = monotonicNow();
    return this.failedSteps
      .filter((failure) => recent(failure.at, now))
      .reverse()
      .map((kept) => earlierFailureOf(kept, snapshot, now));
  }
}

/**
 * One kept step as `snapshot` sees it. `count` counts the failures in the window `snapshot` is in (the bed window; the
 * shelter night for a night-answering step), and every death: another failure of the other window is not counted.
 * `changed`: the inventory or the place differs from the state after the step's last failure, or the window differs from
 * the window of that failure (unknown state: not changed); for a strict step, a new kind of item is carried.
 */
function earlierFailureOf(kept: KeptStep, snapshot: BotSnapshot, now: number): EarlierFailure {
  const { step, key, detail, objective, at, failures, carried, position, nightRule } = kept;
  const window = failureWindowOf(snapshot, nightRule);
  const lastWindow = failures.at(-1)?.inWindow ?? null;
  const deaths = deathsOf(kept, now);
  const strict = deaths.length >= MAX_STEP_FAILURES && namesPlace(key);
  const moved = position !== null && snapshot.position !== null && distanceBetween(position, snapshot.position) >= MOVED_BLOCKS;
  return {
    step, key, detail, objective: objective.text, minutesAgo: Math.max(1, Math.round((now - at) / 60_000)),
    count: failures.filter((failed) => recent(failed.at, now) && (failed.death !== undefined || failed.inWindow === null || failed.inWindow === window)).length,
    changed: strict ? carriesNewKind(snapshot, deaths)
      : (carried !== null && carried !== carriedOf(snapshot)) || moved || (lastWindow !== null && lastWindow !== window),
    ...(deaths.length > 0 && { deaths: summaryOf(deaths) }),
    ...(strict && { strict: true as const }),
  };
}
