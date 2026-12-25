// Building the village warehouse (collaboration S3 D1-D2, plan 2026-12-23-collab-s3-warehouse Task 5): who may start it,
// its site beside the village land, its fit in a warehouse plot, its one job a village on the board, what the village is
// told while it stands or goes, and what the prompts offer. The model chooses to build it; code says why it cannot.
import { insideColumns, plotBox, sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import type { Step } from "../actions.ts";
import { ACTIVITIES } from "../activities.ts";
import { feelingOf } from "../activity-draw.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { groundedDoor, houseBox, siteBox } from "../building/house-site.ts";
import { planTemplate, siteAt, type HousePlan, type Site } from "../building/plan.ts";
import { housesOf, resumeStep, TEMPLATES, type Template } from "../building/templates.ts";
import { farmLand, ownerWords, type FarmHome, type LandPlot } from "../land/farm-land.ts";
import { findPlot, placesLine, plotName, plotPlaces, unreadWork, type PlotWish } from "../land/places.ts";
import { nearestPlot, PLOT_SIDES, sameCentre, sameDimension, type Plot } from "../land/plots.ts";
import { releasePlot } from "../land/reserve.ts";
import { claimsOver, claimsToKeepOff, overlapsOf } from "../protected-areas.ts";
import type { ItemCount, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { walkKeeping } from "../walks.ts";
import type { WarehouseTold } from "./card.ts";
import type { VillageDeps } from "./controller.ts";
import { villageMembers } from "./land.ts";
import { columnsOf, firstLoaded } from "./move.ts";
import type { Need } from "./need.ts";
import { warehouseNoteOf, type WarehouseNote } from "./places-note.ts";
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
  return warehouse.room === null ? usage : `${usage} Place it at a place of the room for a warehouse ("beside" its plot, "side" its direction), no x y z.`;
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
    return board.takeWarehouseJob(self) ? null : board.warehouseJobOf();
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
    // A second plot of its own, at another door than the warehouse it knows, ends nothing the members were told.
    if (note === null || sameCentre(note.door, door)) this.rows.keep(null, { ended: door, builder: this.deps.self });
    this.endJob();
  }

  dropped(error: unknown): void {
    this.deps.log(`village: the warehouse was not settled after a failed build: ${error instanceof Error ? error.message : String(error)}`);
  }

  offered(): boolean {
    const { board, self, tastes, memory: { areas } } = this.deps;
    const feeling = feelingOf("building", tastes);
    if (feeling !== "loves" && feeling !== "likes") return false;
    const holder = board.warehouseJobOf();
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

/**
 * Why this bot may not start the village's warehouse from `template`, else null with the job taken. A warehouse resumed
 * takes the job again (a restart lost it) and is refused nothing: its plot is older than any told since.
 */
export function startWarehouse(context: SkillContext, template: Template, { unfinished, resumed }: { readonly unfinished: UnfinishedHouse | null | undefined; readonly resumed: UnfinishedHouse | null }): SkillResult | null {
  const why = resumed === null ? startRefusal(context, template, unfinished) : null;
  if (why !== null) return { status: "failed", detail: why };
  const holder = context.villageMove?.warehouse?.takeJob() ?? null;
  return holder === null || resumed !== null ? null : { status: "failed", detail: `${holder} is building the village warehouse: one is enough; choose other work` };
}

/** The door of the warehouse left unfinished in this dimension, which the next `build` as the warehouse goes back to; else null. */
export function warehouseLeft(step: Extract<Step, { skill: "build" }>, unfinished: UnfinishedHouse | null | undefined, dimension: string): Position | null {
  if (step.as !== "warehouse" || unfinished?.as !== "warehouse" || unfinished.dimension === undefined) return null;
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

/**
 * After a warehouse build: with every part standing it is told ready; its plot is kept while its unfinished note is, else it
 * is released, the note cleared and the end told.
 */
export async function settleWarehouse(context: SkillContext, plot: Plot, built: boolean): Promise<void> {
  if (built) return context.villageMove?.warehouse?.built(plot.centre);
  const note = context.building?.unfinished;
  if (note?.as === "warehouse" && sameCentre(note.site.door, plot.centre)) return;
  const released = await releasePlot(context, plot);
  if (released.status === "done") context.villageMove?.warehouse?.released(plot.centre);
}

/** The reason of {@link startWarehouse}'s refusal that no job decides, in the order a bot can act on; null when there is none. */
function startRefusal(context: SkillContext, template: Template, unfinished: UnfinishedHouse | null | undefined): string | null {
  const warehouse = context.villageMove?.warehouse;
  const areas = context.areas ?? [];
  const moving = warehouse?.movingTo() ?? null;
  if (moving !== null) return `your move beside ${moving} is not done: a shared warehouse is for a village's members; build your house there first, without "as"`;
  if (warehouse === undefined || !warehouse.isMember()) return `you are in no village: a shared warehouse is a village's; build without "as"`;
  if (unfinished?.as === "warehouse") return `your village warehouse is unfinished: ${resumeStep(unfinished)} finishes it, or abandon_house gives it up`;
  const own = areas.find((area) => area.plot?.kind === "warehouse" && sameOwner(area.owner, context.self ?? ""));
  if (own !== undefined) return `you hold a warehouse plot #${own.regionId} already: release_area #${own.regionId} if no warehouse stands there`;
  const known = warehouse.known();
  if (known !== null) return `you know ${ownerWords(known.builder)} village warehouse at ${placeText(known.door)}: one is enough; choose other work`;
  if (fitsWarehouse(template)) return null;
  const fitting = housesOf(context.templates ?? TEMPLATES).filter(fitsWarehouse).map((house) => house.id).sort();
  return `the ${template.kind} does not fit the warehouse plot: build the warehouse with "template": ${fitting.join(", ")}`;
}

/** The village land a warehouse goes beside, and what may stand in the way of a site there. */
interface SiteSearch {
  readonly context: SkillContext;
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

/** `findPlot`'s choice for a warehouse: the grounded door on the first clear, loaded spot, walking to the land when none is. */
async function chooseDoor(search: SiteSearch, spots: readonly Position[], land: readonly LandPlot[]): Promise<{ readonly centre: Position } | { readonly refused: string }> {
  const { context } = search;
  const home = context.home?.() ?? null;
  const onVillageLand = land.some((plot) => plot.member !== undefined || (home !== null && insideColumns({ min: home.door, max: home.door }, plot)));
  if (!onVillageLand) return { refused: "this is not your village's land: walk back to it, then send build again" };
  const standing = await standingIn(search, (await context.runtime.status()).dimension);
  const clear = spots.filter((spot) => siteClear(search, standing, spot));
  if (clear.length === 0) return { refused: "every place for the warehouse beside your village land is taken or claimed: try another \"beside\" or \"side\", or choose other work" };
  let spot = await firstLoaded(context, clear);
  if (spot === undefined) {
    const target = nearestPlot(land, (await context.runtime.status()).position)!.centre;
    const outcome = await walkKeeping(context, target, "Walk to my village land to find a site for the warehouse.", { items: [], reserve: [], scaffold: [] }, []);
    if (context.signal.aborted) return { refused: "stopped" };
    if (outcome.status !== "succeeded") return { refused: `could not reach your village land at ${placeText(target)}: ${outcome.error ?? outcome.status}; send build again to try` };
    spot = await firstLoaded(context, clear);
    if (spot === undefined) return { refused: "the ground beside your village land is not loaded: walk closer and send build again" };
  }
  return { centre: await groundedDoor(context.runtime, spot) };
}

/**
 * The place a warehouse step wishes. A side word in `beside` is the side of the land, not a plot's name (17 of 40 builds of
 * the second bench sent "beside":"north" with no "side"): it takes that side's place, of the one plot that has one there. A
 * `side` that is another word contradicts it: a refusal.
 */
function warehouseWish(step: Extract<Step, { skill: "build" }>): { readonly wish: PlotWish } | { readonly refused: string } {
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
  const wished = step.beside !== undefined || step.side !== undefined;
  if (at !== null && !wished) return null;
  const picked = warehouseWish(step);
  if ("refused" in picked) return { status: "failed", detail: picked.refused };
  const search: SiteSearch = { context, planAt, facing: step.facing, ignoreClaims: step.ignore_claims };
  const found = await findPlot(context, "warehouse", picked.wish, (spots, land) => chooseDoor(search, spots, land));
  if (context.signal.aborted) return { status: "stopped" };
  return "refused" in found ? { status: "failed", detail: found.refused } : { door: found.centre };
}

/**
 * The places the work prompt names for a warehouse beside the village land ("room for a warehouse: south of your home,
 * ..."), ground unread; null with none.
 */
export function warehouseRoom(facts: { readonly areas: readonly ProtectedArea[]; readonly self: string; readonly dimension: string; readonly position: Position; readonly home: FarmHome }): string | null {
  const { areas, self, dimension, position, home } = facts;
  const here = home !== null && sameDimensionName(home.dimension, dimension) ? home : null;
  // The village land is the home's own: a bot far from it is still told the places on it.
  const land = farmLand(areas, self, dimension, here, here?.door ?? position);
  if (!land.some((plot) => plot.member !== undefined)) return null;
  const places = plotPlaces("warehouse", land, areas.filter((area) => sameDimension(area, dimension)), position, self);
  const whose = (plot: LandPlot) => (land.find((other) => other.regionId === plot.regionId)?.member === undefined ? `your ${plotName(plot, land)}` : plotName(plot, land));
  return placesLine("room for a warehouse", unreadWork(places), whose, () => "");
}
