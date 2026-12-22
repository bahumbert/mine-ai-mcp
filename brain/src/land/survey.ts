// The survey of a land's places (w2 Tasks 4b-2, 4b-3): per kind of plot, the flattening work each place beside the land
// would take, kept in memory. `judge` reads the ground (`spot-work.ts`) and counts the few spots the bot may afford;
// `work()` answers from memory and never reads. A count goes stale when the land or its ground changes, or with age; a
// place whose ground a build refused is held out of `work()` for a while.
import { PLOT_CONTACT, plotBox, sharedSide } from "../../../src/world/plots.ts";
import type { Step } from "../actions.ts";
import { REFUSAL_HOLD_MS, type TillFacts } from "../farming/site.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, Position, ProtectedArea } from "../runtime-client.ts";
import { lineOrder, plotPlaces, ROOM_PLACES, sameCentre, sideOf, spotKey, type PlaceWork, type Plot, type PlotPlace } from "./plots.ts";
import { centreAt, countSpot, estimateSpot, readGround, zoneRead, type SurveyKind } from "./spot-work.ts";

/** New counts a judge may make per kind: each is one level read (12 `view_blocks` calls). */
export const LAND_COUNTS = 10;
/** Counts a judge spends once every place has one: the 2nd and 3rd spots of the place of least estimate. */
const LEFTOVER_COUNTS = 2;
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

/** A spot's measure: the centre it is built at (its level chosen) and the work it takes. */
interface Measure {
  readonly centre: Position;
  readonly work: number;
}

/** What the survey knows of one kind on one land. Spots are keyed by their x and z. */
interface KindRecord {
  readonly kind: SurveyKind;
  readonly landId: number;
  readonly land: readonly Plot[];
  /** The survey's generation when the judge started: a count of an earlier one is not trusted. */
  readonly generation: number;
  /** When the first of the kept counts was made (monotonic ms). */
  readonly judgedAt: number;
  /** Where the judge stood: the order of the places and the ties. */
  readonly standing: Position;
  places: readonly PlotPlace[];
  readonly estimates: Map<string, Measure>;
  readonly counts: Map<string, Measure>;
  /** Spots whose count failed (floating, not loaded, no soil): not counted again. */
  readonly dropped: Set<string>;
  /** Of `dropped`, those whose count threw: nothing is known of their ground, so a further judge counts them again. */
  readonly threw: Set<string>;
  /** A further judge would count more places. */
  stale: boolean;
  /** A count of this judge threw (the count is dropped, the judge goes on; logged once). */
  failed: boolean;
  /** Some spot's ground is not loaded: its columns are unread, so no spot of it is estimated. */
  unread: boolean;
}

/** A judge under way. */
interface Run {
  readonly land: readonly Plot[];
  readonly landId: number;
  readonly generation: number;
  readonly startedAt: number;
  done: Promise<void>;
}

/** What a judge of a step may add: its abort, and the blocks a hoe failed on (no farm soil). */
export interface JudgeOptions {
  readonly signal?: AbortSignal;
  readonly soil?: TillFacts | undefined;
}

/** What a judge is asked. */
interface Asked extends JudgeOptions {
  readonly kind: SurveyKind;
  readonly runtime: BotRuntime;
  readonly areas: readonly ProtectedArea[];
  readonly standing: Position;
  readonly self: string;
  readonly log: (line: string) => void;
}

type Place = Pick<PlotPlace, "beside" | "side">;

/** A place is one plot's one sector. */
function placeKey(place: Place): string {
  return `${place.beside.regionId}|${place.side}`;
}

function horizontalFrom(spot: Position, standing: Position): number {
  return Math.hypot(spot.x - standing.x, spot.z - standing.z);
}

/** Measures least work first; ties the nearer to `standing`, then x, z. */
function byWork(standing: Position): (left: Measure, right: Measure) => number {
  return (left, right) => left.work - right.work || horizontalFrom(left.centre, standing) - horizontalFrom(right.centre, standing) || left.centre.x - right.centre.x || left.centre.z - right.centre.z;
}

/** The measures `from` holds for the place's spots, least work first. */
function measuresOf(from: ReadonlyMap<string, Measure>, place: PlotPlace, standing: Position): Measure[] {
  return place.spots.map((spot) => from.get(spotKey(spot))).filter((measure): measure is Measure => measure !== undefined).sort(byWork(standing));
}

/** The place's counted measure: the least work among its counted spots, or undefined when none is counted. */
function countedOf(record: KindRecord, place: PlotPlace): Measure | undefined {
  return measuresOf(record.counts, place, record.standing)[0];
}

/** The place's candidate spots: estimated and not dropped, least estimate first. */
function candidatesOf(record: KindRecord, place: PlotPlace): Measure[] {
  return measuresOf(record.estimates, place, record.standing).filter((measure) => !record.dropped.has(spotKey(measure.centre)));
}

/**
 * The places in rounds (the order wherever they tie): each plot's places sorted by `measure` (ties clockwise from north,
 * the order `plotPlaces` gives), then every plot's first, every plot's second, and so on by region id.
 */
function roundsOrder(places: readonly PlotPlace[], measure: (place: PlotPlace) => number): PlotPlace[] {
  const byPlot = new Map<number, PlotPlace[]>();
  for (const place of places) byPlot.set(place.beside.regionId, [...(byPlot.get(place.beside.regionId) ?? []), place]);
  const lists = [...byPlot.entries()].sort(([left], [right]) => left - right).map(([, list]) => list.sort((left, right) => measure(left) - measure(right)));
  const ordered: PlotPlace[] = [];
  for (let round = 0; lists.some((list) => round < list.length); round += 1) for (const list of lists) if (round < list.length) ordered.push(list[round]!);
  return ordered;
}

/** One count of a spot: its work kept, or the spot dropped (a count that throws drops that spot only, the judge goes on). */
async function countOne(record: KindRecord, asked: Asked, measure: Measure): Promise<void> {
  const key = spotKey(measure.centre);
  let work: number | null;
  try {
    work = await countSpot(asked.runtime, record.kind, measure.centre, asked.soil);
  } catch (error) {
    if (!record.failed) asked.log(`a count of the ground beside the land failed: ${String(error)}`);
    record.failed = true;
    record.threw.add(key);
    work = null;
  }
  if (work === null) record.dropped.add(key);
  else record.counts.set(key, { centre: measure.centre, work });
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

/** Whether a count was made of one of the place's spots, whatever it gave. */
function triedOf(record: KindRecord, place: PlotPlace): boolean {
  return place.spots.some((spot) => record.counts.has(spotKey(spot)) || record.dropped.has(spotKey(spot)));
}

/**
 * Counts each place's best spot, the places of least estimate first (those no judge has tried before them), `budget`
 * new counts at most. Returns the counts left.
 */
async function countPlaces(record: KindRecord, asked: Asked, budget: number): Promise<number> {
  const estimate = (place: PlotPlace) => candidatesOf(record, place)[0]?.work ?? Infinity;
  const ordered = roundsOrder(record.places, estimate)
    .map((place) => ({ place, tried: triedOf(record, place) }))
    .sort((left, right) => Number(left.tried) - Number(right.tried) || estimate(left.place) - estimate(right.place));
  let left = budget;
  for (const { place } of ordered) {
    if (left === 0 || asked.signal?.aborted === true) break;
    const best = candidatesOf(record, place)[0];
    // A spot two places hold is counted once.
    if (best === undefined || record.counts.has(spotKey(best.centre))) continue;
    left -= 1;
    await countOne(record, asked, best);
  }
  return left;
}

/** With every place counted, the counts left go to the next spots of the place of least estimate. */
async function countLeftovers(record: KindRecord, asked: Asked, budget: number): Promise<void> {
  if (record.places.some((place) => countedOf(record, place) === undefined && candidatesOf(record, place).length > 0)) return;
  const [least] = record.places.filter((place) => candidatesOf(record, place).length > 0).sort((left, right) => candidatesOf(record, left)[0]!.work - candidatesOf(record, right)[0]!.work);
  if (least === undefined) return;
  const spots = candidatesOf(record, least).filter((measure) => !record.counts.has(spotKey(measure.centre))).slice(0, Math.min(budget, LEFTOVER_COUNTS));
  for (const measure of spots) {
    if (asked.signal?.aborted === true) return;
    await countOne(record, asked, measure);
  }
}

/**
 * Reads the ground of the record's spots, estimates each, and counts what the budget allows. True when it came to nothing:
 * no place counted because the counts failed or the ground is not loaded.
 */
async function measure(record: KindRecord, asked: Asked): Promise<boolean> {
  record.places = plotPlaces(record.kind, record.land, asked.areas, asked.standing, asked.self);
  record.estimates.clear();
  const spots = new Map<string, Position>();
  for (const place of record.places) for (const spot of place.spots) spots.set(spotKey(spot), spot);
  if (spots.size > 0) {
    const ground = await readGround(asked.runtime, record.kind, [...spots.values()], asked.standing);
    record.unread = [...spots.values()].some((spot) => !zoneRead(record.kind, spot, ground));
    for (const [key, spot] of spots) {
      const estimate = estimateSpot(record.kind, spot, ground);
      if (estimate !== null) record.estimates.set(key, { centre: centreAt(record.kind, spot, estimate.level), work: estimate.work });
    }
  }
  await countLeftovers(record, asked, await countPlaces(record, asked, LAND_COUNTS));
  const counted = record.places.filter((place) => countedOf(record, place) !== undefined).length;
  // Only an untried place keeps it stale: each is tried once, so a land of unfit ground is not judged again and again.
  const untried = record.places.some((place) => !triedOf(record, place) && candidatesOf(record, place).length > 0);
  // A land whose counts all failed, or whose ground is not loaded, stays stale: it is judged again. Loaded ground with no
  // dry spot is not: it is tried once.
  const nothingCounted = counted === 0 && (record.failed || record.unread);
  record.stale = asked.signal?.aborted === true || (counted < ROOM_PLACES && untried) || nothingCounted;
  return nothingCounted;
}

/** The survey: one per agent (`SkillContext.landSurvey`). A kind's record holds one land at a time. */
export class LandSurvey {
  readonly #records = new Map<SurveyKind, KindRecord>();
  readonly #running = new Map<SurveyKind, Run>();
  /** Kinds whose last judge came to nothing (or threw), with its land and ground, and until when the work call leaves them. */
  readonly #rests = new Map<SurveyKind, { readonly landId: number; readonly generation: number; readonly until: number }>();
  /** Held places by `kind|place`, with the plot they are beside and when the hold ends (monotonic ms). */
  readonly #holds = new Map<string, { readonly regionId: number; readonly until: number }>();
  #generation = 0;
  #failing = false;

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
      places: [], estimates: new Map(), counts: new Map(kept?.counts), dropped: new Set([...(kept?.dropped ?? [])].filter((key) => !kept?.threw.has(key))), threw: new Set(), stale: true, failed: false, unread: false,
    };
    let cameToNothing = true;
    try {
      cameToNothing = await measure(record, asked);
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
  stepEnded(skill: Step["skill"], position: Position, tendedKnownFarm: boolean): void {
    if (!GROUND_STEPS.has(skill) || (skill === "farm" && tendedKnownFarm)) return;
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

  /** A build refused the ground at `centre`: its places are left out of `work()` for `REFUSAL_HOLD_MS`. */
  hold(kind: SurveyKind, land: readonly Plot[], centre: Position): void {
    const until = monotonicNow() + REFUSAL_HOLD_MS;
    for (const place of this.#placesAt(kind, land, centre)) this.#holds.set(`${kind}|${placeKey(place)}`, { regionId: place.beside.regionId, until });
  }

  /** A build stands at `centre`: its places are held no more. */
  clearHold(kind: SurveyKind, land: readonly Plot[], centre: Position): void {
    for (const place of this.#placesAt(kind, land, centre)) this.#holds.delete(`${kind}|${placeKey(place)}`);
  }

  held(kind: SurveyKind, place: Place): boolean {
    const hold = this.#holds.get(`${kind}|${placeKey(place)}`);
    return hold !== undefined && monotonicNow() < hold.until;
  }

  /**
   * The places of `kind` on the land `landId`, in rounds: a counted place with its least-work spot; a place with no
   * estimated spot unread, and with fewer than `ROOM_PLACES` counted places the others too. Held places are left out, and
   * with the places as they are now (`current`), a place or counted spot that is no longer one. Empty when there is no
   * record of that land. Never reads.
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
      return few || measuresOf(record.estimates, place, record.standing).length === 0 ? [{ beside: place.beside, side: place.side, unread: true }] : [];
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
