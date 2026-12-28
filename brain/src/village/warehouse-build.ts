// Building the village's warehouse (`build` with `as: "warehouse"`, collaboration S3 D1-D2, plan
// 2026-12-23-collab-s3-warehouse Task 5): who may start it, its one job a village on the board, its fit, what the village
// is told while it stands or goes, and what the prompts offer.
import { insideColumns, plotBox, sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { ACTIVITIES } from "../activities.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { houseBox } from "../building/house-site.ts";
import { planTemplate, type HousePlan } from "../building/plan.ts";
import { housesOf, type Template } from "../building/templates.ts";
import { ownerWords } from "../land/farm-land.ts";
import type { Plot } from "../land/plots.ts";
import type { ItemCount, Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { keptBehind } from "../skills/unfinished-note.ts";
import { houseIds, keptRefusal, likesBuilding, memberRefusal, placeClause, unfinishedRefusal, type BuildStart, type WarehouseLines } from "./build-as.ts";
import type { WarehouseTold } from "./card.ts";
import type { VillageDeps } from "./controller.ts";
import { villageMembers } from "./land.ts";
import type { Need } from "./need.ts";
import { isSameWarehouse,warehouseNoteOf, type WarehouseNote } from "./places-note.ts";
import { otherWarehouseFromSkill } from "./replaced-warehouse.ts";
import type { VillageRows } from "./rows.ts";

/** What a build and the prompts need of the village's warehouse (`VillageController.warehouse`). */
export interface VillageWarehouse {
  /** The warehouse this bot knows (its note), null with none. */
  known(): WarehouseNote | null;
  /** The open needs of the village's members, as posted on the board. */
  needs(): readonly Need[];
  /** What the warehouse `used` holds after this bot's store or take, noted and told; `stored` is what it put in, journalled. */
  stocked(stock: readonly ItemCount[], stored: readonly ItemCount[], used: Pick<WarehouseNote, "door" | "builder">): void;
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

  stocked(stock: readonly ItemCount[], stored: readonly ItemCount[], used: Pick<WarehouseNote, "door" | "builder">): void {
    const note = this.known();
    // The note may tell another by now (a chat heard on the way): the stock of the one used is not written on it.
    // Kept first: keeping a changed note tells the members too, and the word of the fresh stock is the one that must last.
    // Wall time (it is saved and compared between bots), and past the one this bot knew: two stores in one millisecond.
    if (note !== null && isSameWarehouse(note, used)) this.rows.keep({ ...note, stock, stockAt: Math.max((this.deps.wallNow ?? Date.now)(), (note.stockAt ?? 0) + 1) }, null);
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

  /** The note when it is of this bot's own warehouse at `door`, else null. */
  private ownAt(door: Position): WarehouseNote | null {
    const note = this.known();
    return note !== null && isSameWarehouse(note, { door, builder: this.deps.self }) ? note : null;
  }

  reserved(told: WarehouseTold, dimension?: string): void {
    const own = this.ownAt(told.door);
    // A resume keeps when its plot was first reserved. Wall time: saved, and compared between bots.
    const begun = own?.begun ?? (this.deps.wallNow ?? Date.now)();
    // Resumed after it was told ready (a stop at its sign): it stays ready, with what it stores.
    const stands = own?.ready === true ? { ready: true, stock: own.stock ?? [], ...(own.stockAt !== undefined && { stockAt: own.stockAt }) } : {};
    this.rows.keep(warehouseNoteOf({ ...told, ...stands, begun }, "built", dimension), null);
  }

  built(door: Position): void {
    const own = this.ownAt(door);
    if (own !== null) this.rows.keep({ ...own, ready: true }, null);
    if (own?.ready !== true) this.deps.journal({ kind: "village", event: "warehouse_built", detail: placeText(door) });
    this.endJob();
  }

  released(door: Position): void {
    // Its own end touches only its own rows and note at that door, so it is told whatever warehouse it knows: members may
    // hold one it no longer notes. Another's noted stays. With no note of its own, when it was begun is not known: the end
    // then covers every one it began there before now (wall time, as `begun` is).
    const own = this.ownAt(door);
    this.rows.keep(own === null ? this.known() : null, { ended: door, builder: this.deps.self, begun: own?.begun ?? (this.deps.wallNow ?? Date.now)() });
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

/**
 * Why this bot's own unfinished warehouse is not to be finished: another member's stands for the village, begun while
 * this bot was away. Null with no unfinished warehouse, or no other one.
 */
export function replacedRefusal(context: SkillContext, unfinished: UnfinishedHouse | null | undefined): string | null {
  const kept = keptBehind(unfinished, "warehouse");
  if (unfinished?.as !== "warehouse" && kept === null) return null;
  const other = otherWarehouseFromSkill(context);
  if (other === null) return null;
  const why = `you know ${ownerWords(other.builder)} village warehouse at ${placeText(other.door)}: one is enough, so yours is not to be finished`;
  const givesUp = `{"skill":"abandon_house"} gives`;
  return kept === null ? `${why}; ${givesUp} it up with its plot (what stands stays)`
    : `${why}; it is kept behind the ${unfinished!.kind} you began after it: once that house is finished or given up, ${givesUp} yours up with its plot (what stands stays)`;
}

/** Why no second warehouse is built beside the one known. */
function oneIsEnough(known: { readonly builder: string; readonly door: Position }): string {
  return `you know ${ownerWords(known.builder)} village warehouse at ${placeText(known.door)}: one is enough; choose other work`;
}

/**
 * Asked again right before the plot is reserved: why the warehouse is not built after all, another's having come to be
 * known on the walk to its site; null with none.
 */
export function turnedUpWarehouseRefusal(context: SkillContext): string | null {
  const other = otherWarehouseFromSkill(context);
  return other === null ? null : replacedRefusal(context, context.building?.unfinished) ?? oneIsEnough(other);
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
  if (known !== null) return oneIsEnough(known);
  if (template.starter !== true && fitsWarehouse(template)) return null;
  const why = template.starter === true ? "a small home is your own shelter, no village warehouse" : `the ${template.kind} does not fit the warehouse plot`;
  return `${why}: build the warehouse with "template": ${houseIds(context, fitsWarehouse)}`;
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
