// Building a house for the village, `build` with `as` (collaboration S3 D1-D2 and D4, plan 2026-12-23-collab-s3-warehouse
// Tasks 5 and 10): the warehouse or a free house for a newcomer. Who may start one, its site beside the village land, its
// plot, what the village is told while it stands or goes; for the warehouse its one job a village on the board and what
// the prompts offer. The model chooses to build; code says why it cannot.
import { insideColumns, liesBeside, plotBox, plotGap, sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import type { Step } from "../actions.ts";
import { ACTIVITIES } from "../activities.ts";
import { feelingOf } from "../activity-draw.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { builtWith } from "../building/house-facts.ts";
import { groundedDoor, houseBox, siteBox } from "../building/house-site.ts";
import { planTemplate, siteAt, type HousePlan, type Site } from "../building/plan.ts";
import { housesOf, resumeStep, TEMPLATES, type BuildAs, type Template } from "../building/templates.ts";
import { farmLand, ownerWords, type FarmHome, type LandPlot } from "../land/farm-land.ts";
import { findPlot, placesLine, plotName, plotPlaces, unreadWork, type PlotWish } from "../land/places.ts";
import { bareDimension, FREE_PLOT_LABEL, nearestPlot, PLOT_SIDES, sameCentre, sameDimension, type Plot } from "../land/plots.ts";
import { releasePlot } from "../land/reserve.ts";
import { claimsOver, claimsToKeepOff, overlapsOf } from "../protected-areas.ts";
import { isVillageWarehouse } from "../../../src/world/protected-regions.ts";
import type { ItemCount, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { keptBehind, type PreviousNote } from "../skills/unfinished-note.ts";
import { walkKeeping } from "../walks.ts";
import type { HouseTold, WarehouseTold } from "./card.ts";
import type { VillageDeps } from "./controller.ts";
import { villageMembers } from "./land.ts";
import { columnsOf, firstLoaded } from "./move.ts";
import type { Need } from "./need.ts";
import { addFreeHouse, endFreeHouse, warehouseNoteOf, type FreeHouseNote, type WarehouseNote } from "./places-note.ts";
import type { VillageRows } from "./rows.ts";

/** What a build and the prompts need of the village's warehouse (`VillageController.warehouse`). */
export interface VillageWarehouse {
  /** The warehouse this bot knows (its note), null with none. */
  known(): WarehouseNote | null;
  /** The open needs of the village's members, as posted on the board. */
  needs(): readonly Need[];
  /** What the warehouse holds after this bot's store or take, noted and told; `stored` is what it put in, journalled. */
  stocked(stock: readonly ItemCount[], stored: readonly ItemCount[]): void;
  /** Whether this bot is a member of a village: one that still has to move there is not. */
  isMember(): boolean;
  /** The host this bot still has to move beside, null with no move to make. */
  movingTo(): string | null;
  /** An error that settling it after a failed build dropped: logged. */
  dropped(error: unknown): void;
  /** Takes the village's one warehouse job: null with it taken, else the member that builds it now. */
  takeJob(): string | null;
  /** Ends the job this bot holds. */
  endJob(): void;
  /** Its plot is reserved: noted and told, not ready yet. */
  reserved(told: WarehouseTold, dimension?: string): void;
  /** Every part stands: told ready, written in the journal, and the job ends. */
  built(door: Position): void;
  /** Its plot is released: the note cleared, the end told to the members, and the job ends. */
  released(door: Position): void;
  /** Whether building it is offered to this bot now: a member that likes building, knows none, and no member builds it. */
  offered(): boolean;
}

/** What a build and the claim visit need of this bot's free houses (`VillageController.freeHouses`). */
export interface VillageFreeHouses {
  /** Whether the note holds this bot's own free house at `door`: not claimed, not ended. */
  holds(door: Position): boolean;
  /** Every part stands: noted, told to the members, written in the journal. */
  built(told: HouseTold, dimension?: string): void;
  /** Its plot is released: when it was a noted free house of this bot, dropped from the note and its end told. */
  released(door: Position): void;
  /** The free house of `builder` at `door` is taken: dropped from the note, its end kept to be passed on. */
  gone(door: Position, builder: string): void;
  /** This bot claimed the house at `door` (`builder`: undefined for a player's): `gone`, written in the journal and told. */
  claimed(door: Position, builder: string | undefined): void;
  /**
   * The free houses standing, when building one is offered to this bot (S3 D4): a member that likes building, whatever
   * its village's size, while fewer free houses stand than players in game who are no member could take; else null.
   * An unfinished one of its own is the caller's to check.
   */
  offered(): number | null;
}

/** One bot's free houses: the controller's own, and the rows that keep the note and tell its change. */
export class BuilderFreeHouses implements VillageFreeHouses {
  /**
   * `outsiders` counts the players in game who are neither this bot nor a member of its village: a free house is only
   * offered while one of them could take it. `tell` sends the cards that say this bot claimed the house at `door`, to its
   * members and the builder.
   */
  constructor(private readonly deps: Pick<VillageDeps, "self" | "memory" | "tastes" | "journal">, private readonly rows: Pick<VillageRows, "keepFree">, private readonly isMember: () => boolean, private readonly outsiders: () => number, private readonly tell: (door: Position, builder: string | undefined) => void) {}

  offered(): number | null {
    const { tastes, memory } = this.deps;
    if (!likesBuilding(tastes) || !this.isMember()) return null;
    const standing = memory.villageFree.houses.length;
    return standing < this.outsiders() ? standing : null;
  }

  holds(door: Position): boolean {
    return this.own(door) !== undefined;
  }

  built(told: HouseTold, dimension?: string): void {
    const already = this.holds(told.door);
    const house: FreeHouseNote = { ...told, ...(dimension !== undefined && { dimension }) };
    this.rows.keepFree(addFreeHouse(this.deps.memory.villageFree, house));
    if (!already) this.deps.journal({ kind: "village", event: "free_built", detail: placeText(told.door) });
  }

  released(door: Position): void {
    if (this.holds(door)) this.gone(door, this.deps.self);
  }

  gone(door: Position, builder: string): void {
    this.rows.keepFree(endFreeHouse(this.deps.memory.villageFree, { ended: door, builder }));
  }

  claimed(door: Position, builder: string | undefined): void {
    if (builder !== undefined) this.gone(door, builder);
    this.deps.journal({ kind: "village", event: "claimed", detail: placeText(door) });
    this.tell(door, builder);
  }

  private own(door: Position): FreeHouseNote | undefined {
    return this.deps.memory.villageFree.houses.find((house) => sameOwner(house.builder, this.deps.self) && sameCentre(house.door, door));
  }
}

/** The work prompt's warehouse, only while building it is offered: the places for it beside the village land, if any. */
export interface WarehouseLines {
  readonly room: string | null;
}

/**
 * The warehouse's step in the house part of the `build` usage line, only while it is offered: a whole step with a house that
 * fits a warehouse plot, one of the character's own `family` where it has one. After the list of walls it read as one of them
 * (warehouse bench, 25 Dec).
 */
export function warehouseUsage(warehouse: WarehouseLines | undefined, family: string, templates: ReadonlyMap<string, Template>): string {
  if (warehouse === undefined) return "";
  const fitting = housesOf(templates).filter(fitsWarehouse);
  const house = fitting.find((template) => template.family === family) ?? fitting[0];
  const usage = ` {"skill":"build","template":"${house?.id ?? "<id>"}","as":"warehouse"}  builds your village's shared warehouse, its chests open to every member.`;
  return warehouse.room === null ? usage : `${usage} ${placeClause("warehouse")}`;
}

/** The free house's step there, only while building one is offered (S3 D4); `free`'s room as the warehouse's. */
export function freeUsage(free: WarehouseLines | undefined): string {
  if (free === undefined) return "";
  const usage = ` {"skill":"build","size":"small","as":"free"}  builds a free house on your village land for a newcomer, not your home.`;
  return free.room === null ? usage : `${usage} ${placeClause("free house")}`;
}

/** How a step takes a place of the room line: no place named by the line's own words, no coordinates. */
const placeClause = (noun: string): string => `Place it at a place of the room for a ${noun} ("beside" its plot, "side" its direction), no x y z.`;

/** Whether the persona loves or likes building: only then is a building for the village offered to it (S3 D1, D4). */
function likesBuilding(tastes: VillageDeps["tastes"]): boolean {
  const feeling = feelingOf("building", tastes);
  return feeling === "loves" || feeling === "likes";
}

/** One bot's part in its village's warehouse: the controller's own, and the rows that keep the note and tell its change. */
export class BuilderWarehouse implements VillageWarehouse {
  /** `movingTo`: the host this bot still has to move beside, null with no move to make; `tell` tells the members a fresh stock. */
  constructor(private readonly deps: Pick<VillageDeps, "self" | "board" | "memory" | "tastes" | "journal" | "log" | "wallNow">, private readonly rows: Pick<VillageRows, "keep">, readonly movingTo: () => string | null, private readonly tell: (stored: readonly ItemCount[]) => void) {}

  known(): WarehouseNote | null {
    return this.deps.memory.villagePlaces;
  }

  needs(): readonly Need[] {
    const { board, self, memory: { areas } } = this.deps;
    return villageMembers(areas, self).flatMap((name) => ACTIVITIES.flatMap((activity) => board.openNeed(name, activity) ?? []));
  }

  stocked(stock: readonly ItemCount[], stored: readonly ItemCount[]): void {
    const note = this.known();
    if (note === null) return;
    // Kept first: keeping a changed note tells the members too, and the word of the fresh stock is the one that must last.
    // Wall time (it is saved and compared between bots), and past the one this bot knew: two stores in one millisecond.
    this.rows.keep({ ...note, stock, stockAt: Math.max((this.deps.wallNow ?? Date.now)(), (note.stockAt ?? 0) + 1) }, null);
    this.tell(stored);
    if (stored.length > 0) this.deps.journal({ kind: "village", event: "stored_warehouse", detail: describeMaterials(stored) });
  }

  isMember(): boolean {
    // A mover holds its host's rows (from the host's card) before its own house is on the land: no member yet.
    return this.movingTo() === null && villageMembers(this.deps.memory.areas, this.deps.self).length > 0;
  }

  takeJob(): string | null {
    const { board, self } = this.deps;
    return board.takeWarehouseJob(self) ? null : board.warehouseJobOf(self);
  }

  endJob(): void {
    this.deps.board.endWarehouseJob(this.deps.self);
  }

  reserved(told: WarehouseTold, dimension?: string): void {
    const known = this.known();
    // Resumed after it was told ready (a stop at its sign): it stays ready, with what it stores.
    const standing = known?.ready === true && sameCentre(known.door, told.door);
    this.rows.keep(warehouseNoteOf(standing ? { ...told, ready: true, stock: known.stock ?? [], ...(known.stockAt !== undefined && { stockAt: known.stockAt }) } : told, "built", dimension), null);
  }

  built(door: Position): void {
    const note = this.known();
    const already = note?.ready === true && sameCentre(note.door, door);
    if (note !== null) this.rows.keep({ ...note, ready: true }, null);
    if (!already) this.deps.journal({ kind: "village", event: "warehouse_built", detail: placeText(door) });
    this.endJob();
  }

  released(door: Position): void {
    const note = this.known();
    // A second plot of its own, at another door than the warehouse it knows, ends nothing the members were told; nor does
    // its plot under another member's warehouse, built on the same door while it was away.
    if (note === null || (sameCentre(note.door, door) && sameOwner(note.builder, this.deps.self))) this.rows.keep(null, { ended: door, builder: this.deps.self });
    this.endJob();
  }

  dropped(error: unknown): void {
    this.deps.log(`village: the warehouse was not settled after a failed build: ${error instanceof Error ? error.message : String(error)}`);
  }

  offered(): boolean {
    const { board, self, tastes, memory: { areas } } = this.deps;
    if (!likesBuilding(tastes)) return false;
    const holder = board.warehouseJobOf(self);
    return this.isMember() && this.known() === null && !areas.some((area) => area.plot?.kind === "warehouse") && (holder === null || sameOwner(holder, self));
  }
}

/**
 * The sign's words and the remembered name of a warehouse: the members who share it, the builder first. A member's name can
 * be a sign's first line, so it is quoted: the words reach the prompts.
 */
export function warehouseWords(areas: readonly ProtectedArea[], self: string): string {
  return `the shared warehouse of ${[self, ...villageMembers(areas, self).map((member) => JSON.stringify(member))].join(", ")}`;
}

/** {@link fitsWarehouse} of each template asked once: planning a house is slow, and the work prompt asks at every call. */
const fitted = new WeakMap<Template, boolean>();

/** Whether a house of `template` has its protected box in the columns of a warehouse plot around its door (the same for any facing and door). */
function fitsWarehouse(template: Template): boolean {
  let fits = fitted.get(template);
  if (fits === undefined) {
    const door = { x: 0, y: 64, z: 0 };
    fits = insideColumns(houseBox(planTemplate(template, { door, facing: "north" }).batches.flat()), plotBox("warehouse", door));
    fitted.set(template, fits);
  }
  return fits;
}

/** A `build` "as" about to start: the house left unfinished, the one it goes back to, and the dimension it is asked in. */
export interface BuildStart {
  readonly unfinished: UnfinishedHouse | null | undefined;
  readonly resumed: UnfinishedHouse | null;
  readonly dimension: string;
}

/**
 * Why this bot may not start the village's warehouse from `template`, else null with the job taken. A warehouse resumed
 * takes the job again (a restart lost it); only another member's warehouse, begun after this one was dropped, refuses it.
 */
export function startWarehouse(context: SkillContext, template: Template, { unfinished, resumed, dimension }: BuildStart): SkillResult | null {
  const why = replacedRefusal(context, unfinished) ?? (resumed === null ? startRefusal(context, template, unfinished, dimension) : null);
  if (why !== null) return { status: "failed", detail: why };
  const holder = context.villageMove?.warehouse?.takeJob() ?? null;
  return holder === null || resumed !== null ? null : { status: "failed", detail: `${holder} is building the village warehouse: one is enough; choose other work` };
}

/** Why this bot may not start a free house from `template`, else null. A free house resumed is refused nothing. */
export function startFree(context: SkillContext, template: Template, { unfinished, resumed, dimension }: BuildStart): SkillResult | null {
  const why = resumed === null ? freeRefusal(context, template, unfinished, dimension) : null;
  return why === null ? null : { status: "failed", detail: why };
}

/** The door of the house built "as" left unfinished in this dimension, which the next `build` of the same `as` goes back to; else null. */
export function leftAs(step: Extract<Step, { skill: "build" }>, unfinished: UnfinishedHouse | null | undefined, dimension: string): Position | null {
  if (step.as === undefined || unfinished?.as !== step.as || unfinished.dimension === undefined) return null;
  return sameDimensionName(unfinished.dimension, dimension) ? unfinished.site.door : null;
}

/** The job lasts while the warehouse is unfinished: a build that leaves no note of one, built or given up or refused, ends it. */
export async function withWarehouseJob(context: SkillContext, run: () => Promise<SkillResult>): Promise<SkillResult> {
  try {
    return await run();
  } finally {
    if (context.building?.unfinished?.as !== "warehouse") context.villageMove?.warehouse?.endJob();
  }
}

/** The plot of the warehouse being built is noted and told, not ready: before its sign is written. */
export function announceWarehouse(context: SkillContext, plan: HousePlan, plot: Plot, dimension: string | undefined): void {
  const { door, facing } = plan.site;
  context.villageMove?.warehouse?.reserved({ builder: context.self ?? "", door, facing, min: plot.min, max: plot.max, template: plan.template.id, ready: false, stock: [] }, dimension);
}

/** How a build "as" ended: whether every part stands, and the dimension it stands in. */
interface BuildEnd {
  readonly built: boolean;
  readonly dimension: string | undefined;
}

/**
 * After a build "as": with every part standing it is told (the warehouse ready, the free house on the card); else its plot
 * is kept while its unfinished note is, and released with the end told.
 */
export async function settleBuildAs(context: SkillContext, as: BuildAs, plan: HousePlan, plot: Plot, { built, dimension }: BuildEnd): Promise<void> {
  const village = context.villageMove;
  if (built) {
    if (as === "warehouse") village?.warehouse?.built(plot.centre);
    else village?.freeHouses?.built(freeTold(context.self ?? "", plan), dimension);
    return;
  }
  const note = context.building?.unfinished;
  if (note?.as === as && sameCentre(note.site.door, plot.centre)) return;
  const released = await releasePlot(context, plot);
  if (released.status !== "done") return;
  if (as === "warehouse") village?.warehouse?.released(plot.centre);
  else village?.freeHouses?.released(plot.centre);
}

/** The free house of `builder` built to `plan`, as its card tells it. */
function freeTold(builder: string, plan: HousePlan): HouseTold {
  const { template } = plan;
  const { min, max } = houseBox(plan.batches.flat());
  return { builder, ...builtWith(plan), min, max, template: template.id, ...(template.classic !== undefined && { size: template.classic.size, style: template.classic.style }) };
}

/** Why a house for the village may not be started by one who is no member of one, the words of each case in `why`; null for a member. */
function memberRefusal(context: SkillContext, why: { readonly moving: string; readonly none: string }): string | null {
  const village = context.villageMove?.warehouse;
  const moving = village?.movingTo() ?? null;
  if (moving !== null) return `your move beside ${moving} is not done: ${why.moving}; build your house there first, without "as"`;
  return village === undefined || !village.isMember() ? `you are in no village: ${why.none}; build without "as"` : null;
}

/** The dimension a house stands in when it is not `dimension`, else null: from here no step resumes it. */
function awayIn(house: Pick<UnfinishedHouse, "dimension">, dimension: string): string | null {
  return house.dimension !== undefined && !sameDimensionName(house.dimension, dimension) ? bareDimension(house.dimension) : null;
}

/** The refusal of a new house "as" while one is unfinished; from another dimension no step here would resume it. */
function unfinishedRefusal(noun: string, unfinished: UnfinishedHouse, dimension: string): string {
  const away = awayIn(unfinished, dimension);
  const finish = away === null ? `: ${resumeStep(unfinished)} finishes it` : ` in ${away}: finish it there`;
  return `your ${noun} is unfinished${finish}, or abandon_house gives it up`;
}

/**
 * The refusal while the unfinished house "as" is kept behind the house begun after it (`unfinished`, in the slot): that
 * one is finished or given up first, which brings the kept note back.
 */
function keptRefusal(noun: string, unfinished: UnfinishedHouse, kept: PreviousNote, dimension: string): string {
  const [away, keptAway] = [awayIn(unfinished, dimension), awayIn(kept, dimension)];
  const first = away === null ? `: ${resumeStep(unfinished)} finishes that one` : ` in ${away}: finish that one there`;
  const then = keptAway === null ? `${resumeStep(kept)} goes on with your ${noun}` : `go on with your ${noun} in ${keptAway}`;
  return `your ${noun} is unfinished, kept behind the ${unfinished.kind} you began after it${first}, or abandon_house gives it up; then ${then}`;
}

/** The reason of {@link startFree}'s refusal, in the order a bot can act on; null when there is none. */
function freeRefusal(context: SkillContext, template: Template, unfinished: UnfinishedHouse | null | undefined, dimension: string): string | null {
  const stranger = memberRefusal(context, { moving: "a free house is for your village's newcomer", none: "a free house is built for a village's newcomer" });
  if (stranger !== null) return stranger;
  if (unfinished?.as === "free") return unfinishedRefusal("free house", unfinished, dimension);
  const kept = keptBehind(unfinished, "free");
  if (kept !== null) return keptRefusal("free house", unfinished!, kept, dimension);
  if (template.structure !== "house") return `a ${template.kind} is no house: build a free house from a house template`;
  return template.starter === true ? `a small home is your own shelter, no free house: build the free house with "template": ${houseIds(context, () => true)}` : null;
}

/** The ids of the houses a refusal names: those of `context`'s templates that `fits` (a small home is none of them). */
const houseIds = (context: SkillContext, fits: (template: Template) => boolean): string => housesOf(context.templates ?? TEMPLATES).filter(fits).map((house) => house.id).sort().join(", ");

/**
 * Another member's warehouse this bot knows, by its note or by its village row (the older word of its own can stay in the
 * note); null with none.
 */
function otherWarehouse(context: SkillContext): { readonly builder: string; readonly door: Position } | null {
  const self = context.self ?? "";
  const known = context.villageMove?.warehouse?.known() ?? null;
  if (known !== null && !sameOwner(known.builder, self)) return known;
  const row = context.areas?.find((area) => isVillageWarehouse(area) && !sameOwner(area.owner, self));
  return row?.plot === undefined ? null : { builder: row.owner, door: row.plot.centre };
}

/**
 * Why this bot's own unfinished warehouse is not to be finished: another member's stands for the village, begun while
 * this bot was away. Null with no unfinished warehouse, or no other one.
 */
export function replacedRefusal(context: SkillContext, unfinished: UnfinishedHouse | null | undefined): string | null {
  const kept = keptBehind(unfinished, "warehouse");
  if (unfinished?.as !== "warehouse" && kept === null) return null;
  const other = otherWarehouse(context);
  if (other === null) return null;
  const why = `you know ${ownerWords(other.builder)} village warehouse at ${placeText(other.door)}: one is enough, so yours is not to be finished`;
  const givesUp = `{"skill":"abandon_house"} gives`;
  return kept === null ? `${why}; ${givesUp} it up with its plot (what stands stays)`
    : `${why}; it is kept behind the ${unfinished!.kind} you began after it: once that house is finished or given up, ${givesUp} yours up with its plot (what stands stays)`;
}

/** The reason of {@link startWarehouse}'s refusal that no job decides, in the order a bot can act on; null when there is none. */
function startRefusal(context: SkillContext, template: Template, unfinished: UnfinishedHouse | null | undefined, dimension: string): string | null {
  const stranger = memberRefusal(context, { moving: "a shared warehouse is for a village's members", none: "a shared warehouse is a village's" });
  if (stranger !== null) return stranger;
  const warehouse = context.villageMove!.warehouse!;
  const areas = context.areas ?? [];
  if (unfinished?.as === "warehouse") return unfinishedRefusal("village warehouse", unfinished, dimension);
  const kept = keptBehind(unfinished, "warehouse");
  if (kept !== null) return keptRefusal("village warehouse", unfinished!, kept, dimension);
  const own = areas.find((area) => area.plot?.kind === "warehouse" && sameOwner(area.owner, context.self ?? ""));
  if (own !== undefined) return `you hold a warehouse plot #${own.regionId} already: release_area #${own.regionId} if no warehouse stands there`;
  const known = warehouse.known();
  if (known !== null) return `you know ${ownerWords(known.builder)} village warehouse at ${placeText(known.door)}: one is enough; choose other work`;
  if (template.starter !== true && fitsWarehouse(template)) return null;
  const why = template.starter === true ? "a small home is your own shelter, no village warehouse" : `the ${template.kind} does not fit the warehouse plot`;
  return `${why}: build the warehouse with "template": ${houseIds(context, fitsWarehouse)}`;
}

/** The village land a house for the village goes beside, and what may stand in the way of a site there. */
interface SiteSearch {
  readonly context: SkillContext;
  /** What the refusals call it: "warehouse" or "free house". */
  readonly noun: string;
  readonly planAt: (site: Site) => HousePlan;
  readonly facing: HousePlan["site"]["facing"] | undefined;
  readonly ignoreClaims: boolean | undefined;
}

/** The areas and claims that stand in the way of a site: those of the bot's dimension only. */
interface Standing {
  readonly areas: readonly ProtectedArea[];
  readonly claims: readonly SignClaimFact[];
}

/** What stands in `dimension` now: the store's areas and the claims the step keeps off. */
async function standingIn(search: SiteSearch, dimension: string): Promise<Standing> {
  const areas = await search.context.runtime.protectedRegions();
  const claims = claimsToKeepOff(search.context, search.ignoreClaims);
  return { areas: areas.filter((area) => sameDimension(area, dimension)), claims: claims.filter((claim) => sameDimensionName(claim.dimension, dimension)) };
}

/** Whether no area or claim stands in the columns a house with its door on `spot` and its leveling take. */
function siteClear(search: SiteSearch, standing: Standing, spot: Position): boolean {
  const columns = columnsOf(siteBox(search.planAt(siteAt(spot, null, search.facing))));
  return overlapsOf(standing.areas, columns).length === 0 && claimsOver(standing.claims, columns).length === 0;
}

/** Whether `land` is the village's: it holds a member's plot, or this bot's home. */
function isVillageLand(context: SkillContext, land: readonly LandPlot[]): boolean {
  const home = context.home?.() ?? null;
  return land.some((plot) => plot.member !== undefined || (home !== null && insideColumns({ min: home.door, max: home.door }, plot)));
}

/** `findPlot`'s choice for a house for the village: the grounded door on the first clear, loaded spot, walking to the land when none is. */
async function chooseDoor(search: SiteSearch, spots: readonly Position[], land: readonly LandPlot[]): Promise<{ readonly centre: Position } | { readonly refused: string }> {
  const { context, noun } = search;
  if (!isVillageLand(context, land)) return { refused: "this is not your village's land: walk back to it, then send build again" };
  const standing = await standingIn(search, (await context.runtime.status()).dimension);
  const clear = spots.filter((spot) => siteClear(search, standing, spot));
  if (clear.length === 0) return { refused: `every place for the ${noun} beside your village land is taken or claimed: try another "beside" or "side", or choose other work` };
  let spot = await firstLoaded(context, clear);
  if (spot === undefined) {
    const target = nearestPlot(land, (await context.runtime.status()).position)!.centre;
    const outcome = await walkKeeping(context, target, `Walk to my village land to find a site for the ${noun}.`, { items: [], reserve: [], scaffold: [] }, []);
    if (context.signal.aborted) return { refused: "stopped" };
    if (outcome.status !== "succeeded") return { refused: `could not reach your village land at ${placeText(target)}: ${outcome.error ?? outcome.status}; send build again to try` };
    spot = await firstLoaded(context, clear);
    if (spot === undefined) return { refused: "the ground beside your village land is not loaded: walk closer and send build again" };
  }
  return { centre: await groundedDoor(context.runtime, spot) };
}

/**
 * The place a step "as" wishes. A side word in `beside` is the side of the land, not a plot's name (17 of 40 builds of the
 * second warehouse bench sent "beside":"north" with no "side"): it takes that side's place, of the one plot that has one
 * there. A `side` that is another word contradicts it: a refusal.
 */
function placeWish(step: Extract<Step, { skill: "build" }>): { readonly wish: PlotWish } | { readonly refused: string } {
  const sideWord = PLOT_SIDES.find((side) => side === step.beside);
  if (sideWord === undefined) return { wish: { ...(step.beside !== undefined && { beside: step.beside }), ...(step.side !== undefined && { side: step.side }) } };
  if (step.side !== undefined && step.side !== sideWord) return { refused: `"beside" "${sideWord}" is a side, and "side" "${step.side}" is another: give one side, or the same word` };
  return { wish: { side: sideWord, isSideAlone: true } };
}

/**
 * The door of a new warehouse beside the village land, at the step's `beside` and `side` (as a farm's plot is chosen); null
 * when the step names its own coordinates and no place. A refusal ends the step.
 */
export async function warehouseSite(context: SkillContext, step: Extract<Step, { skill: "build" }>, planAt: (site: Site) => HousePlan, at: Position | null): Promise<{ readonly door: Position } | SkillResult | null> {
  if (at !== null && step.beside === undefined && step.side === undefined) return null;
  return wishedSite(context, "warehouse", step, { context, noun: "warehouse", planAt, facing: step.facing, ignoreClaims: step.ignore_claims });
}

/**
 * The door of a new free house (S3 D4): at the step's coordinates when they stand beside the village land and off the
 * builder's own home plot (null then: the step's door is taken), else beside the village land at its `beside` and `side`,
 * as a warehouse's. A refusal ends the step.
 */
export async function freeHouseSite(context: SkillContext, step: Extract<Step, { skill: "build" }>, planAt: (site: Site) => HousePlan, at: Position | null): Promise<{ readonly door: Position } | SkillResult | null> {
  if (at !== null && step.beside === undefined && step.side === undefined) {
    const why = await namedSiteRefusal(context, at);
    return why === null ? null : { status: "failed", detail: why };
  }
  return wishedSite(context, "home", step, { context, noun: "free house", planAt, facing: step.facing, ignoreClaims: step.ignore_claims });
}

/** The door at the place of the room the step wishes, for a plot of `kind`. */
async function wishedSite(context: SkillContext, kind: "warehouse" | "home", step: Extract<Step, { skill: "build" }>, search: SiteSearch): Promise<{ readonly door: Position } | SkillResult> {
  const picked = placeWish(step);
  if ("refused" in picked) return { status: "failed", detail: picked.refused };
  const found = await findPlot(context, kind, picked.wish, (spots, land) => chooseDoor(search, spots, land));
  if (context.signal.aborted) return { status: "stopped" };
  return "refused" in found ? { status: "failed", detail: found.refused } : { door: found.centre };
}

/** Why a free house may not have its door at `at`: on the builder's own home plot, or beside no plot of the village land; else null. */
async function namedSiteRefusal(context: SkillContext, at: Position): Promise<string | null> {
  const { dimension } = await context.runtime.status();
  const self = context.self ?? "";
  const areas = await context.runtime.protectedRegions();
  const box = plotBox("home", at);
  const own = areas.find((area) => area.plot?.kind === "home" && sameOwner(area.owner, self) && sameDimension(area, dimension) && plotGap(box, area) === -1);
  if (own !== undefined) return `a free house at ${placeText(at)} overlaps your own ${own.label === FREE_PLOT_LABEL ? FREE_PLOT_LABEL : "home"} plot #${own.regionId}: a free house takes its own ground beside your village land; leave out x y z, or give "beside" or "side"`;
  const home = context.home?.() ?? null;
  const land = farmLand(areas, self, dimension, home !== null && sameDimensionName(home.dimension, dimension) ? home : null, at);
  if (isVillageLand(context, land) && land.some((plot) => liesBeside(plot, box))) return null;
  return `a free house at ${placeText(at)} is not beside your village land: give "beside" or "side", or leave out x y z`;
}

/**
 * The places the work prompt names for a warehouse beside the village land ("room for a warehouse: south of your home,
 * ..."), ground unread; null with none.
 */
export function warehouseRoom(facts: RoomFacts): string | null {
  return villageRoom(facts, "warehouse", "warehouse");
}

/** The places a free house's plot fits beside the village land, for its `build` step; else null. */
export function freeHouseRoom(facts: RoomFacts): string | null {
  return villageRoom(facts, "home", "free house");
}

/** What a room line reads of the bot: its rows, its home, and where it stands. */
export interface RoomFacts {
  readonly areas: readonly ProtectedArea[];
  readonly self: string;
  readonly dimension: string;
  readonly position: Position;
  readonly home: FarmHome;
}

/** The places a `plot` of the kind fits beside the village land, as the room line names them for a `noun`; else null. */
function villageRoom(facts: RoomFacts, plot: "warehouse" | "home", noun: string): string | null {
  const { areas, self, dimension, position, home } = facts;
  const here = home !== null && sameDimensionName(home.dimension, dimension) ? home : null;
  // The village land is the home's own: a bot far from it is still told the places on it.
  const land = farmLand(areas, self, dimension, here, here?.door ?? position);
  if (!land.some((plot) => plot.member !== undefined)) return null;
  const places = plotPlaces(plot, land, areas.filter((area) => sameDimension(area, dimension)), position, self);
  const whose = (beside: LandPlot) => (land.find((other) => other.regionId === beside.regionId)?.member === undefined ? `your ${plotName(beside, land)}` : plotName(beside, land));
  return placesLine(`room for a ${noun}`, unreadWork(places), whose, () => "");
}
