// The survey of a land's places (w2 Tasks 4b-2, 4b-3): per kind of plot, the flattening work each place beside the land
// would take, kept in memory. `judge` reads the ground (`spot-work.ts`) and counts the few spots the bot may afford;
// `work()` answers from memory and never reads. A count goes stale when the land or its ground changes, or with age; a
// place whose ground a build refused is held out of `work()` for a while (a farm's, a pen's and a house's alike).
import { PLOT_CONTACT, plotBox, sharedSide } from "../../../src/world/plots.ts";
import type { Step } from "../actions.ts";
import { REFUSAL_HOLD_MS } from "../farming/site.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, Position, ProtectedArea } from "../runtime-client.ts";
import { lineOrder, ROOM_PLACES, sideOf } from "./places.ts";
import { sameCentre, spotKey, type PlaceWork, type Plot, type PlotPlace } from "./plots.ts";
import { candidatesOf, countedOf, horizontalFrom, measureRecord, placeKey, refusedOf, roundsOrder, spotsByWorkOf, type Asked, type JudgeOptions, type KindRecord, type Place } from "./survey-counts.ts";
import type { SurveyKind } from "./spot-work.ts";

export { LAND_COUNTS } from "./survey-counts.ts";

/** How long a land's counts are good for (an estimate): players and other bots move ground too. */
export const LAND_SURVEY_MS = 30 * 60_000;
/**
 * A judge older than this (an estimate) is given up: another may start and its late answer is not kept. Also how long the
 * work call leaves a land whose judge came to nothing (`resting`), so it judges it once a minute, not at every call.
 */
export const LAND_JUDGE_MAX_MS = 60_000;
/** A step that moves ground ending within this many blocks of the land's box may have changed a count (the plan's reach). */
const GROUND_STEP_REACH = 13;
/** Our own steps that move ground. A `farm` that only tends a known farm moves none. */
const GROUND_STEPS: ReadonlySet<Step["skill"]> = new Set<Step["skill"]>(["farm", "pen", "build", "improve_house", "level_area", "dig_shelter"]);

/** Whether a step moves ground: a pen step does only when it builds (a bring, cull or release of animals moves none). */
function movesGround(step: Step): boolean {
  return step.skill === "pen" ? step.do === "build" : GROUND_STEPS.has(step.skill);
}

/** A judge under way. */
interface Run {
  readonly land: readonly Plot[];
  readonly landId: number;
  readonly generation: number;
  readonly startedAt: number;
  done: Promise<void>;
}

/** Resolves when `done` settles or `signal` aborts, whichever comes first: a joiner's own abort ends its wait, not the run's. */
function untilAborted(done: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const end = (): void => {
      signal.removeEventListener("abort", end);
      resolve();
    };
    signal.addEventListener("abort", end, { once: true });
    void done.then(end);
  });
}

/** The survey: one per agent (`SkillContext.landSurvey`). A kind's record holds one land at a time. */
export class LandSurvey {
  readonly #records = new Map<SurveyKind, KindRecord>();
  readonly #running = new Map<SurveyKind, Run>();
  /** Kinds whose last judge came to nothing (or threw), with its land and ground, and until when the work call leaves them. */
  readonly #rests = new Map<SurveyKind, { readonly landId: number; readonly generation: number; readonly until: number }>();
  /** Held places by `kind|place`, with the plot they are beside, when the hold ends (monotonic ms), and `other` (`hold`). */
  readonly #holds = new Map<string, { readonly regionId: number; readonly until: number; readonly other?: true }>();
  #generation = 0;
  #failing = false;
  #holdsTaken = 0;

  constructor(private readonly log: (line: string) => void = () => {}) {}

  /**
   * Judges the places of `kind` on `land` seen from `standing`. A judge of the same land already under way is shared. A
   * judge that fails ends without a throw (logged once per streak) and the survey stays stale; its answer is not kept
   * when the land or its ground changed meanwhile.
   */
  judge(kind: SurveyKind, runtime: BotRuntime, land: readonly Plot[], areas: readonly ProtectedArea[], standing: Position, self: string, options: JudgeOptions = {}): Promise<void> {
    const landId = land[0]?.landId;
    if (landId === undefined) return Promise.resolve();
    const now = monotonicNow();
    const running = this.#running.get(kind);
    if (running !== undefined && running.landId === landId && running.generation === this.#generation && now - running.startedAt < LAND_JUDGE_MAX_MS) {
      return options.signal === undefined ? running.done : untilAborted(running.done, options.signal);
    }
    const run: Run = { land, landId, generation: this.#generation, startedAt: now, done: Promise.resolve() };
    this.#running.set(kind, run);
    run.done = this.#run(run, { ...options, kind, runtime, areas, standing, self, log: this.log });
    return run.done;
  }

  async #run(run: Run, asked: Asked): Promise<void> {
    const prior = this.#records.get(asked.kind);
    // The counts of the same land, ground and half hour are kept: a further judge only adds places.
    const kept = prior !== undefined && prior.landId === run.landId && this.#fresh(prior) ? prior : undefined;
    const record: KindRecord = {
      kind: asked.kind, landId: run.landId, land: run.land, generation: run.generation, judgedAt: kept?.judgedAt ?? run.startedAt, standing: asked.standing,
      places: [], estimates: new Map(), counts: new Map(kept?.counts), dropped: new Set([...(kept?.dropped ?? [])].filter((key) => !kept?.threw.has(key))), threw: new Set(), stale: true, failed: false, unreadSpots: new Set(),
    };
    let cameToNothing = true;
    try {
      cameToNothing = await measureRecord(record, asked);
      if (this.#running.get(asked.kind) === run && run.generation === this.#generation) this.#records.set(asked.kind, record);
      this.#failing = false;
    } catch (error) {
      if (!this.#failing) this.log(`could not judge the ground beside the land: ${String(error)}`);
      this.#failing = true;
    } finally {
      if (this.#running.get(asked.kind) === run) {
        this.#running.delete(asked.kind);
        this.#rest(asked, run, cameToNothing);
      }
    }
  }

  /** A judge that came to nothing rests its land; an aborted one tells nothing of the ground, so it rests none. */
  #rest(asked: Asked, run: Run, cameToNothing: boolean): void {
    if (cameToNothing && asked.signal?.aborted !== true) this.#rests.set(asked.kind, { landId: run.landId, generation: run.generation, until: monotonicNow() + LAND_JUDGE_MAX_MS });
    else this.#rests.delete(asked.kind);
  }

  /** Whether the work call leaves `landId` for now: its last judge came to nothing under `LAND_JUDGE_MAX_MS` ago, the ground unchanged since. */
  resting(kind: SurveyKind, landId: number): boolean {
    const rest = this.#rests.get(kind);
    return rest !== undefined && rest.landId === landId && rest.generation === this.#generation && monotonicNow() < rest.until;
  }

  /** Whether the record's counts are of the ground as it is: nothing changed since, and not too old. */
  #fresh(record: KindRecord): boolean {
    return record.generation === this.#generation && monotonicNow() - record.judgedAt < LAND_SURVEY_MS;
  }

  /** Whether a judge of `kind` is under way (the agent starts one only when none is). */
  busy(kind: SurveyKind): boolean {
    const run = this.#running.get(kind);
    return run !== undefined && monotonicNow() - run.startedAt < LAND_JUDGE_MAX_MS;
  }

  /** Whether a judge of `kind` has answered for the land `landId` (none yet, or only failed ones: false). */
  knows(kind: SurveyKind, landId: number): boolean {
    return this.#records.get(kind)?.landId === landId;
  }

  /** Whether a judge of `kind` on `landId` would add to what `work()` says. */
  isStale(kind: SurveyKind, landId: number): boolean {
    const record = this.#records.get(kind);
    return record === undefined || record.landId !== landId || record.stale || !this.#fresh(record);
  }

  /** The land or its ground changed. A released plot's places and holds go at once (its region id may be reused). */
  invalidate(released?: number): void {
    this.#generation += 1;
    if (released === undefined) return;
    for (const record of this.#records.values()) record.places = record.places.filter((place) => place.beside.regionId !== released);
    for (const [key, hold] of this.#holds) if (hold.regionId === released) this.#holds.delete(key);
  }

  /** A step ended at `position`: one that moves ground near a judged land makes the counts stale. */
  stepEnded(step: Step, position: Position, tendedKnownFarm: boolean): void {
    if (!movesGround(step) || (step.skill === "farm" && tendedKnownFarm)) return;
    const lands = [...this.#records.values(), ...this.#running.values()].map((entry) => entry.land);
    const near = lands.some((land) => {
      const outX = Math.max(Math.min(...land.map((plot) => plot.min.x)) - position.x, position.x - Math.max(...land.map((plot) => plot.max.x)));
      const outZ = Math.max(Math.min(...land.map((plot) => plot.min.z)) - position.z, position.z - Math.max(...land.map((plot) => plot.max.z)));
      return Math.max(outX, outZ) <= GROUND_STEP_REACH;
    });
    if (near) this.invalidate();
  }

  /** Every place a `kind` at `centre` lies in: each plot it shares a side with, by the sector it is in from there. */
  #placesAt(kind: SurveyKind, land: readonly Plot[], centre: Position): Place[] {
    const box = plotBox(kind, centre);
    return land.filter((plot) => sharedSide(box, plot) >= PLOT_CONTACT).map((plot) => ({ beside: plot, side: sideOf(plot, centre) }));
  }

  /** The holds taken so far: an answer read before the last one may name a place since held. */
  get holdsTaken(): number {
    return this.#holdsTaken;
  }

  /**
   * A build refused the ground at `centre`: its places are left out of `work()` for `REFUSAL_HOLD_MS`. `other`: the
   * refusal was not the ground's (another's area or claim, a platform in the air); a place keeps it while held.
   */
  hold(kind: SurveyKind, land: readonly Plot[], centre: Position, other?: true): void {
    const until = monotonicNow() + REFUSAL_HOLD_MS;
    this.#holdsTaken += 1;
    for (const place of this.#placesAt(kind, land, centre)) {
      const key = `${kind}|${placeKey(place)}`;
      const kept = other ?? (this.held(kind, place) ? this.#holds.get(key)?.other : undefined);
      this.#holds.set(key, { regionId: place.beside.regionId, until, ...(kept && { other: kept }) });
    }
  }

  /** Whether a live hold of `kind` beside a plot of `land` was made for something other than the ground (`hold`). */
  heldForOther(kind: SurveyKind, land: readonly Plot[]): boolean {
    const plots = new Set(land.map((plot) => plot.regionId));
    const now = monotonicNow();
    return [...this.#holds].some(([key, hold]) => hold.other === true && now < hold.until && key.startsWith(`${kind}|`) && plots.has(hold.regionId));
  }

  /** A build stands at `centre`: its places are held no more. */
  clearHold(kind: SurveyKind, land: readonly Plot[], centre: Position): void {
    for (const place of this.#placesAt(kind, land, centre)) this.#holds.delete(`${kind}|${placeKey(place)}`);
  }

  held(kind: SurveyKind, place: Place): boolean {
    const hold = this.#holds.get(`${kind}|${placeKey(place)}`);
    return hold !== undefined && monotonicNow() < hold.until;
  }

  /** A spot of `kind` at `centre` on `land` is held: it lies in some place, and every place it lies in is held. */
  heldSpot(kind: SurveyKind, land: readonly Plot[], centre: Position): boolean {
    const places = this.#placesAt(kind, land, centre);
    return places.length > 0 && places.every((place) => this.held(kind, place));
  }

  /**
   * The places of `kind` on the land `landId`, in rounds: a counted place with its least-work spot. An uncounted place
   * that a judge refused (a count answered no) is left out until the counts are renewed; any other uncounted place is
   * listed unread when its ground is not loaded, or when fewer than `ROOM_PLACES` places are counted and it has a spot
   * to count or a count that threw. Held places are left out, and with the places as they are now (`current`), a place
   * or counted spot that is no longer one. Empty when there is no record of that land. Never reads.
   */
  work(kind: SurveyKind, landId: number, current?: readonly PlotPlace[]): readonly PlaceWork[] {
    const record = this.#records.get(kind);
    if (record === undefined || record.landId !== landId) return [];
    const now = current === undefined ? undefined : new Map(current.map((place) => [placeKey(place), new Set(place.spots.map(spotKey))]));
    const listed = record.places.filter((place) => {
      if (this.held(kind, place)) return false;
      const spots = now?.get(placeKey(place));
      const counted = countedOf(record, place);
      return now === undefined || (spots !== undefined && (counted === undefined || spots.has(spotKey(counted.centre))));
    });
    const few = listed.filter((place) => countedOf(record, place) !== undefined).length < ROOM_PLACES;
    const ordered = roundsOrder(listed, (place) => countedOf(record, place)?.work ?? candidatesOf(record, place)[0]?.work ?? Infinity);
    return ordered.flatMap((place): PlaceWork[] => {
      const best = countedOf(record, place);
      if (best !== undefined) return [{ beside: place.beside, side: place.side, spot: best.centre, work: best.work }];
      // A place a judge refused is left out until the counts are renewed; the others are listed unread when their ground is
      // not loaded, or when few places are counted and they have a spot to count or a count that threw.
      if (refusedOf(record, place)) return [];
      const unreadHere = place.spots.some((spot) => record.unreadSpots.has(spotKey(spot)));
      const threwHere = place.spots.some((spot) => record.threw.has(spotKey(spot)));
      return unreadHere || (few && (candidatesOf(record, place).length > 0 || threwHere)) ? [{ beside: place.beside, side: place.side, unread: true }] : [];
    });
  }

  /** A place's spot: its least-work counted one (`judged` while the count is fresh), else its best estimated one; null with none. */
  spotOf(kind: SurveyKind, place: Place): { readonly spot: Position; readonly judged: boolean } | null {
    const record = this.#records.get(kind);
    const known = record?.places.find((entry) => placeKey(entry) === placeKey(place));
    if (record === undefined || known === undefined) return null;
    const counted = countedOf(record, known);
    if (counted !== undefined) return { spot: counted.centre, judged: this.#fresh(record) };
    const candidate = candidatesOf(record, known)[0];
    return candidate === undefined ? null : { spot: candidate.centre, judged: false };
  }

  /** Every spot judged for `kind` on the land `landId`, the least work first ({@link spotsByWorkOf}); empty with no record of that land. Never reads. */
  spotsByWork(kind: SurveyKind, landId: number, standing: Position): Position[] {
    const record = this.#records.get(kind);
    return record === undefined || record.landId !== landId ? [] : spotsByWorkOf(record, standing);
  }

  /** Whether a spot of `kind` with this centre (x, y and z) has a fresh count. */
  judged(kind: SurveyKind, centre: Position): boolean {
    const record = this.#records.get(kind);
    const counted = record?.counts.get(spotKey(centre));
    return record !== undefined && counted !== undefined && sameCentre(counted.centre, centre) && this.#fresh(record);
  }

  /**
   * The spots of the `wanted` places in the order a build tries them: the places as the room line orders them (least work,
   * then unread and uncounted, nearest first; with `plotByPlot`, the order given), held places last; each place's own best
   * spot first, then its others as given. A spot not judged is offered on the row of its place's plot.
   */
  offer(kind: SurveyKind, landId: number, wanted: readonly PlotPlace[], plotByPlot: boolean, standing: Position): Position[] {
    const line = new Map(lineOrder(this.work(kind, landId)).map((row, index) => [placeKey(row), index]));
    const rank = (place: PlotPlace) => ({ held: Number(this.held(kind, place)), line: plotByPlot ? 0 : line.get(placeKey(place)) ?? line.size, near: plotByPlot ? 0 : horizontalFrom(place.spots[0]!, standing) });
    const ordered = [...wanted].sort((left, right) => {
      const [a, b] = [rank(left), rank(right)];
      return a.held - b.held || a.line - b.line || a.near - b.near;
    });
    const record = this.#records.get(kind);
    const spots = new Map<string, Position>();
    for (const place of ordered) {
      const best = this.spotOf(kind, place);
      const first = best === null ? undefined : place.spots.find((spot) => spotKey(spot) === spotKey(best.spot));
      for (const spot of first === undefined ? place.spots : [first, ...place.spots]) {
        const counted = record !== undefined && this.#fresh(record) ? record.counts.get(spotKey(spot)) : undefined;
        if (!spots.has(spotKey(spot))) spots.set(spotKey(spot), counted?.centre ?? { ...spot, y: place.beside.centre.y });
      }
    }
    return [...spots.values()];
  }
}
