// The counts of a land's places (w2 Tasks 4b-2, 4b-3, moved out of `survey.ts` by plan 2026-12-22-level6-d-fixes-brain B6): which
// spot of each place is counted, how many counts a judge spends, and the record one kind keeps on one land.
import type { TillFacts } from "../farming/site.ts";
import type { BotRuntime, Position, ProtectedArea } from "../runtime-client.ts";
import { plotPlaces, ROOM_PLACES } from "./places.ts";
import { spotKey, type Plot, type PlotPlace } from "./plots.ts";
import { centreAt, countSpot, estimateSpot, readGround, zoneRead, type SurveyKind } from "./spot-work.ts";

/** New counts a judge may make per kind: each is one level read (12 `view_blocks` calls). */
export const LAND_COUNTS = 10;
/** Counts a judge spends once every place has one: the 2nd and 3rd spots of the place of least estimate. */
const LEFTOVER_COUNTS = 2;

/** A spot's measure: the centre it is built at (its level chosen) and the work it takes. */
export interface Measure {
  readonly centre: Position;
  readonly work: number;
}

/** What the survey knows of one kind on one land. Spots are keyed by their x and z. */
export interface KindRecord {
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
  /** The spots whose ground is not loaded: no spot of them is estimated, and their place is listed unread until it is tried. */
  readonly unreadSpots: Set<string>;
}

/** What a judge of a step may add: its abort, and the blocks a hoe failed on (no farm soil). */
export interface JudgeOptions {
  readonly signal?: AbortSignal;
  readonly soil?: TillFacts | undefined;
}

/** What a judge is asked. */
export interface Asked extends JudgeOptions {
  readonly kind: SurveyKind;
  readonly runtime: BotRuntime;
  readonly areas: readonly ProtectedArea[];
  readonly standing: Position;
  readonly self: string;
  readonly log: (line: string) => void;
}

export type Place = Pick<PlotPlace, "beside" | "side">;

/** A place is one plot's one sector. */
export function placeKey(place: Place): string {
  return `${place.beside.regionId}|${place.side}`;
}

export function horizontalFrom(spot: Position, standing: Position): number {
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

/**
 * Every spot of the record that was judged and no count dropped, the least work first (a count where one was made, else
 * the estimate); ties the nearer to `standing`, then x, z. Each at its judged centre.
 */
export function spotsByWorkOf(record: KindRecord, standing: Position): Position[] {
  const measures = [...record.estimates].filter(([key]) => !record.dropped.has(key)).map(([key, estimate]) => record.counts.get(key) ?? estimate);
  return measures.sort(byWork(standing)).map((measure) => measure.centre);
}

/** The place's counted measure: the least work among its counted spots, or undefined when none is counted. */
export function countedOf(record: KindRecord, place: PlotPlace): Measure | undefined {
  return measuresOf(record.counts, place, record.standing)[0];
}

/** The place's candidate spots: estimated and not dropped, least estimate first. */
export function candidatesOf(record: KindRecord, place: PlotPlace): Measure[] {
  return measuresOf(record.estimates, place, record.standing).filter((measure) => !record.dropped.has(spotKey(measure.centre)));
}

/**
 * The places in rounds (the order wherever they tie): each plot's places sorted by `measure` (ties clockwise from north,
 * the order `plotPlaces` gives), then every plot's first, every plot's second, and so on by region id.
 */
export function roundsOrder(places: readonly PlotPlace[], measure: (place: PlotPlace) => number): PlotPlace[] {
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

/** Whether a count was made of one of the place's spots, whatever it gave. */
export function triedOf(record: KindRecord, place: PlotPlace): boolean {
  return place.spots.some((spot) => record.counts.has(spotKey(spot)) || record.dropped.has(spotKey(spot)));
}

/** Whether a judge refused one of the place's spots: its count answered no. A count that threw refused nothing. */
export function refusedOf(record: KindRecord, place: PlotPlace): boolean {
  return place.spots.some((spot) => record.dropped.has(spotKey(spot)) && !record.threw.has(spotKey(spot)));
}

/**
 * Counts each place's best spot, the places of least estimate first (those no judge has tried before them), `budget`
 * new counts at most. A place whose best spot was refused has its next spot counted in a further pass, while a pass
 * still counts something. Returns the counts left.
 */
async function countPlaces(record: KindRecord, asked: Asked, budget: number): Promise<number> {
  const estimate = (place: PlotPlace) => candidatesOf(record, place)[0]?.work ?? Infinity;
  const ordered = roundsOrder(record.places, estimate)
    .map((place) => ({ place, tried: triedOf(record, place) }))
    .sort((left, right) => Number(left.tried) - Number(right.tried) || estimate(left.place) - estimate(right.place));
  let left = budget;
  let pass = true;
  while (pass && left > 0) {
    pass = false;
    for (const { place } of ordered) {
      if (left === 0 || asked.signal?.aborted === true) break;
      const best = candidatesOf(record, place)[0];
      // A spot two places hold is counted once.
      if (best === undefined || record.counts.has(spotKey(best.centre))) continue;
      left -= 1;
      pass = true;
      await countOne(record, asked, best);
    }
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
export async function measureRecord(record: KindRecord, asked: Asked): Promise<boolean> {
  record.places = plotPlaces(record.kind, record.land, asked.areas, asked.standing, asked.self);
  record.estimates.clear();
  record.unreadSpots.clear();
  const spots = new Map<string, Position>();
  for (const place of record.places) for (const spot of place.spots) spots.set(spotKey(spot), spot);
  if (spots.size > 0) {
    const ground = await readGround(asked.runtime, record.kind, [...spots.values()], asked.standing);
    for (const [key, spot] of spots) {
      if (!zoneRead(record.kind, spot, ground)) record.unreadSpots.add(key);
      const estimate = estimateSpot(record.kind, spot, ground);
      if (estimate !== null) record.estimates.set(key, { centre: centreAt(record.kind, spot, estimate.level), work: estimate.work });
    }
  }
  await countLeftovers(record, asked, await countPlaces(record, asked, LAND_COUNTS));
  const counted = record.places.filter((place) => countedOf(record, place) !== undefined).length;
  // Only an untried place keeps it stale: a place is tried until a judge refuses it, so a land of unfit ground is not judged again and again.
  const untried = record.places.some((place) => !triedOf(record, place) && candidatesOf(record, place).length > 0);
  // A land whose counts all failed, or whose ground is not loaded, stays stale: it is judged again. Loaded ground with no
  // dry spot is not: it is tried once.
  const nothingCounted = counted === 0 && (record.failed || record.unreadSpots.size > 0);
  record.stale = asked.signal?.aborted === true || (counted < ROOM_PLACES && untried) || nothingCounted;
  return nothingCounted;
}
