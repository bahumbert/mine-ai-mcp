// The home hint's site survey: the best house sites among the chunks a bot has seen, read from its own bot data, no walk.
import { placeText } from "#src/world/place-text.js";
import { plotBox } from "../../../src/world/plots.ts";
import { CHUNK_DOOR, homeHereSql, homeSitesSql } from "../bot-data-sql.ts";
import { describeWay } from "../gathering/fetch-farther.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import { overlapsOf } from "../skills/protected-areas.ts";
import { basesApartFrom, homePlotClash, knownBases, nearOthersZone, sameDimension } from "../land/plots.ts";
import { siteBox } from "./house-site.ts";
import { houseStands, takenMarks } from "./house-standing.ts";
import { planTemplate, siteAt } from "./plan.ts";
import type { Style } from "./styles.ts";
import { starterFor } from "./templates.ts";

/** How far from the bot a known site may lie, in blocks (the survey's radius, O3). */
export const SURVEY_RADIUS = 256;

/** The survey is read at most once per this many milliseconds of monotonic time while the home hint fires. */
export const SURVEY_CACHE_MS = 60_000;

/** A bot that has moved this many blocks (horizontally) since its last read reads the bot data again: one chunk. */
export const SURVEY_MOVE_BLOCKS = 16;

/** Rows read from the bot data before the ones whose house box overlaps a protected area are dropped. */
const SITE_ROWS = 64;

/** Of the 8 chunks around a known one: how many are explored, and how many of those give room to grow (`known`, `room`). */
export interface Surroundings {
  readonly room: number;
  readonly known: number;
}

/** A known chunk's site: its door (the house's north-facing door at the ground's height) and what its window showed. */
export interface HomeSite extends Surroundings {
  readonly door: Position;
  /** Max minus min of the dry columns' ground: 0 is flat. */
  readonly spread: number;
  /** Of the 100 window columns, the ones with water above their ground. */
  readonly wet: number;
  /** Of the 100 window columns, the ones with a tree part above their ground. */
  readonly trees: number;
}

/** One survey read: the best sites, and the room around the bot's own chunk (null when that chunk is not explored). */
export interface HomeSurveyRead {
  readonly sites: readonly HomeSite[];
  readonly here: Surroundings | null;
}

/**
 * The best sites for a small home within {@link SURVEY_RADIUS} blocks, best first, at most `limit`: a site whose house box
 * (the starter `build` plans for a door facing north) overlaps a protected area, or whose 9 x 9 home plot (`self`'s, spec
 * 2026-12-24-small-homes D7) would overlap a plot, or come too close to another's land, or that holds a house
 * (`houseStands`), is dropped. Reads the bot data, then the blocks at each candidate; no walk. `partner`, a pending
 * move's: no distance from their land.
 */
export async function homeSites(runtime: BotRuntime, snapshot: BotSnapshot, areas: readonly ProtectedArea[], style: Style, self: string, limit = 3, partner?: string): Promise<HomeSite[]> {
  // Those of this dimension only, filtered once here where they enter: the same columns of another dimension stand in no way.
  const here = areas.filter((area) => sameDimension(area, snapshot.dimension));
  const bases = basesApartFrom(knownBases(here, self), partner);
  // The statement leaves those doors out, so its row limit counts doors still open; each row is checked again below.
  const sql = homeSitesSql(snapshot.position, SURVEY_RADIUS, snapshot.dimension, SITE_ROWS, bases);
  if (sql === null) return [];
  const sites: HomeSite[] = [];
  // The style family's starter; with no starter shipped there is no box to test, so no site is dropped for a claim.
  const template = starterFor(style.family);
  for (const row of await runtime.queryBotData(sql)) {
    const site = siteFromRow(row);
    if (site === null) continue;
    if (template !== undefined && overlapsOf(here, siteBox(planTemplate(template, siteAt(site.door, null)))).length > 0) continue;
    if (homePlotClash(here, self, snapshot.dimension, site.door, true) !== undefined) continue;
    // The zone is measured from the full 21 x 21 home plot, as the statement above measures it (never nearer for a small home).
    if (nearOthersZone(bases, plotBox("home", site.door)).length > 0) continue;
    // A spot with a house on it is no site: the house is read from the world now (or remembered while unloaded).
    if (await houseStands(runtime, snapshot.dimension, site.door)) continue;
    sites.push(site);
    if (sites.length === limit) break;
  }
  return sites;
}

/** A row of `homeSitesSql` as a site; null for a row of another shape (a reply the survey does not know). */
function siteFromRow(row: readonly (string | number | null)[]): HomeSite | null {
  if (row.length !== 8 || !row.every((cell) => typeof cell === "number" && Number.isFinite(cell))) return null;
  const [chunkX, chunkZ, groundY, spread, wet, trees, room, known] = row as number[];
  const door = { x: chunkX! * 16 + CHUNK_DOOR.x, y: groundY!, z: chunkZ! * 16 + CHUNK_DOOR.z };
  return { door, spread: spread!, wet: wet!, trees: trees!, room: room!, known: known! };
}

/** The 8 chunks around a chunk: the room-to-grow count's denominator. */
const SIDES = 8;

/**
 * The room the bot's own chunk gives to grow on (`homeHereSql`), or null when the chunk the bot stands in is not explored.
 * Reads the bot data only, no block and no walk.
 */
export async function homeHere(runtime: BotRuntime, snapshot: BotSnapshot): Promise<Surroundings | null> {
  const sql = homeHereSql(snapshot.position, snapshot.dimension);
  if (sql === null) return null;
  const row = (await runtime.queryBotData(sql))[0];
  if (row === undefined || row.length !== 2 || !row.every((cell) => typeof cell === "number" && Number.isFinite(cell))) return null;
  const [room, known] = row as number[];
  return { room: room!, known: known! };
}

/**
 * The home hint's sites clause (spec D6): `; best known sites: 37 blocks north-east at x=120 y=70 z=-44 (flat within 1, dry, 3 of 100
 * columns under trees, room to grow on 3 of 8 sides, 5 unexplored); ...`; empty when there are none.
 */
export function sitesClause(sites: readonly HomeSite[], from: Position): string {
  if (sites.length === 0) return "";
  const parts = sites.map((site) => `${describeWay(from, site.door)} at ${placeText(site.door)} (${groundText(site)}, ${site.trees} of 100 columns under trees, ${roomText(site)})`);
  return `; best known sites: ${parts.join("; ")}`;
}

/** A site's ground: `flat within 1, dry`, or `flat within 1, water in 4 of 100 columns`. */
export function groundText(site: HomeSite): string {
  return `flat within ${site.spread}, ${site.wet === 0 ? "dry" : `water in ${site.wet} of 100 columns`}`;
}

/** `room to grow on R of 8 sides, U unexplored`: the room of a site, and its unexplored chunks (8 less the explored ones). */
function roomText(surroundings: Surroundings): string {
  return `room to grow on ${surroundings.room} of ${SIDES} sides, ${SIDES - surroundings.known} unexplored`;
}

/** The home hint's here clause, for the chunk the bot stands in: `; here: room to grow on 3 of 8 sides, 4 unexplored`; empty when none. */
export function hereClause(here: Surroundings | null): string {
  return here === null ? "" : `; here: ${roomText(here)}`;
}

/**
 * One bot's survey reads, kept for {@link SURVEY_CACHE_MS} while the bot stays in its dimension and within
 * {@link SURVEY_MOVE_BLOCKS} of the place it was read from, and while no new spot was marked as taken (`takenMarks`). A
 * failed read gives no sites and is logged once per streak of failures; the next read after a success is logged again
 * if it fails.
 */
export class HomeSurvey {
  private cached: { readonly at: number; readonly dimension: string; readonly from: Position; readonly partner: string | undefined; readonly marks: number; readonly survey: HomeSurveyRead } | null = null;
  private failing = false;

  constructor(private readonly log: (line: string) => void) {}

  /** The sites and the room around the bot's own chunk, both from one read that the cache keeps (see the class note). */
  async sites(runtime: BotRuntime, snapshot: BotSnapshot, style: Style, self: string, partner?: string): Promise<HomeSurveyRead> {
    const now = monotonicNow();
    const kept = this.cached;
    if (kept !== null && now - kept.at < SURVEY_CACHE_MS && kept.dimension === snapshot.dimension && kept.partner === partner
      && Math.hypot(snapshot.position.x - kept.from.x, snapshot.position.z - kept.from.z) < SURVEY_MOVE_BLOCKS
      && takenMarks(runtime) === kept.marks) return kept.survey;
    // Taken before the read: the read itself may mark a house, and that must invalidate this cache next time.
    const marks = takenMarks(runtime);
    let survey: HomeSurveyRead;
    try {
      const sites = await homeSites(runtime, snapshot, await runtime.protectedRegions(), style, self, undefined, partner);
      survey = { sites, here: await homeHere(runtime, snapshot) };
      this.failing = false;
    } catch (error) {
      if (!this.failing) this.log(`could not read the known house sites, so the home hint names none: ${String(error)}`);
      this.failing = true;
      survey = { sites: [], here: null };
    }
    this.cached = { at: now, dimension: snapshot.dimension, from: snapshot.position, partner, marks, survey };
    return survey;
  }
}

/** One site survey per bot: its 60 s cache must not be shared between bots. */
const surveys = new WeakMap<BotRuntime, HomeSurvey>();

/** The survey of this runtime's bot, made at its first read (`log`: where a failed read is said). */
export function surveyFor(runtime: BotRuntime, log: (line: string) => void): HomeSurvey {
  const existing = surveys.get(runtime);
  if (existing !== undefined) return existing;
  const created = new HomeSurvey(log);
  surveys.set(runtime, created);
  return created;
}

/** Forgets the home survey of this runtime's bot: a row written or dropped changes the sites, so the next hint reads them again. */
export function dropHomeSurvey(runtime: BotRuntime): void {
  surveys.delete(runtime);
}
