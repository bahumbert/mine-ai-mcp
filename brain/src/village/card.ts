// The land card (collaboration S1, warehouse S3): a village member's card, its home, the farms or pens it has on the host's
// land, and its warehouse. The card's rows are written as village rows; the bot's own name is never written from a card.
import type { BlockRole, Facing, Variants } from "../building/blueprint.ts";
import type { Materials } from "../building/plan.ts";
import type { ClassicSize } from "../building/templates.ts";
import { blocksPlot, liesBeside, plotBox,plotGap, plotHalf, plotHalfOf, sameOwner, standsBeside } from "../../../src/world/plots.ts";
import { isVillageWarehouse } from "../../../src/world/protected-regions.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { FREE_PLOT_LABEL, sameCentre, sameDimension } from "../land/plots.ts";
import { protectPlot } from "../land/reserve.ts";
import type { Preferences } from "../persona.ts";
import type { ItemCount, Position, ProtectedArea } from "../runtime-client.ts";
import { isDoorRow, releaseRow, type LandWriter, type ListedHome } from "./land.ts";
import type { NeedTold } from "./needs-told.ts";
import { type EndedPlace, type EndedWarehouse, hasEnded, takesPlaceOf, warehouseNoteOf, type WarehouseNote } from "./places-note.ts";
import type { PlayerWord } from "./player-words.ts";

export interface CardHouse {
  readonly owner: string;
  readonly door: Position;
  /** A small home (main's starter house): its own plot is 9 x 9. */
  readonly small?: true;
}

/** A farm or a pen on the card owner's land, by its centre, with the bot it belongs to. */
export interface CardPlot {
  readonly kind: "farm" | "pen";
  readonly centre: Position;
  readonly owner: string;
}

/** A warehouse as its builder tells it (S3 D2): its door, facing and box, whether it is ready, and what it stores. */
export interface WarehouseTold {
  readonly builder: string;
  readonly door: Position;
  readonly facing: Facing;
  readonly min: Position;
  readonly max: Position;
  readonly template?: string;
  readonly ready: boolean;
  readonly stock: readonly ItemCount[];
  /** When the stock was seen in its chests (wall time), absent with none seen: the newer of two is the one kept. */
  readonly stockAt?: number;
  /** When its plot was first reserved (wall time): what tells which of two warehouses stands (`takesPlaceOf`). */
  readonly begun?: number;
}

/**
 * A free house as told (S3 D4-D5): its builder, door, facing, house box and what it was built from, so another can live in
 * it. Its sign's first line is empty, so no claim names it: members keep its plot from the card.
 */
export interface HouseTold {
  readonly builder: string;
  readonly door: Position;
  readonly facing: Facing;
  readonly min: Position;
  readonly max: Position;
  readonly template?: string;
  readonly size?: ClassicSize;
  readonly style?: string;
  readonly materials: Materials;
  readonly shapes?: Variants;
  readonly plainRoles?: readonly BlockRole[];
}

/**
 * A member's card: its owner, the dimension it is in, the door of its home (null when it has none) and whether that home
 * is temporary (a temporary home is not written), the houses it lists, the farms and pens of its home's land, the
 * warehouse it knows (absent with none) and those that ended, the free houses it knows of and those that ended.
 */
export interface LandCard {
  readonly owner: string;
  readonly dimension: string;
  readonly door: Position | null;
  readonly temporary: boolean;
  /** Its home is a small one (`CardHouse.small`). */
  readonly small?: true;
  readonly houses: readonly CardHouse[];
  readonly plots: readonly CardPlot[];
  readonly warehouse?: WarehouseTold;
  readonly warehouseEnded?: readonly EndedWarehouse[];
  readonly free?: readonly HouseTold[];
  readonly freeEnded?: readonly EndedPlace[];
  /** The door of the free house the owner claimed (S3 D6): its builder lets that house go. */
  readonly claimed?: { readonly door: Position };
  /** Told once after the owner stored in the warehouse or took from it (`[]` for a take): what it put in (L3 keeps a tally of it). */
  readonly stored?: readonly ItemCount[];
  /** The caring needs the owner shows and a member can answer, each with the families still missing (L3, `needs-told.ts`). */
  readonly needs?: readonly NeedTold[];
  /** The owner's own persona lists (spec D1: not stored; absent when its persona has none). */
  readonly tastes?: Preferences;
  /** The words of players the owner keeps that still hold (players-in-villages D2); absent with none. */
  readonly players?: readonly PlayerWord[];
}

/** A plot a card asks for and has not yet been written: a farm, a pen, or a warehouse (owned by its builder). */
interface Pending {
  readonly kind: "farm" | "pen" | "warehouse";
  readonly centre: Position;
  readonly owner: string;
}

/** Every home a card lists, by its owner: the sender's own, the houses it holds and the free houses. */
export function homesOfCard({ owner, door, houses, free = [], dimension }: LandCard): ListedHome[] {
  const own = door === null ? [] : [{ owner, door }];
  const listed = [...own, ...houses, ...free.map((house) => ({ owner: house.builder, door: house.door }))];
  return listed.map((home) => ({ owner: home.owner, door: home.door, dimension }));
}

/**
 * Writes a card's home (under its owner, before its plots), the listed houses, the free houses (no sign claims them) and
 * the plots as village rows, each under its owner; the warehouse is one more plot of the same passes, so it is tried again
 * while another row of the card lands beside it. A free house that ended releases its builder's row first. A row already held
 * is not asked again. A card in another dimension is kept for later and writes nothing; no row of the bot's own name is
 * written. Returns "refused" when a row is still not taken after the last pass (or a release was refused), so the card is
 * tried again.
 */
export async function writeCard(writer: CardWriter, card: LandCard): Promise<"kept" | "written" | "refused"> {
  if (!sameDimensionName(card.dimension, writer.dimension)) return "kept";
  const own = sameOwner(card.owner, writer.self);
  const home = own || card.door === null || card.temporary ? [] : [{ owner: card.owner, door: card.door, small: card.small }];
  // Free houses before the listed houses, which hold their doors too: the row is named a free house, never a home.
  const free = (card.free ?? []).map((house) => ({ owner: house.builder, door: house.door, label: FREE_PLOT_LABEL }));
  let housed = await releaseEndedFree(writer, card.freeEnded ?? []);
  for (const house of [...home, ...free, ...card.houses]) if (!sameOwner(house.owner, writer.self)) housed = await writeHome(writer, house) && housed;
  const cleared = await releaseAll(writer, endsByOthers(card, writer.self).flatMap((ended) => builderWarehouseRows(writer.areas, ended, writer.dimension)));
  const told = await warehousePlotOf(writer, card);
  const pending: Pending[] = card.plots.filter((plot) => !sameOwner(plot.owner, writer.self) && !holdsPlot(writer, plot));
  if (told !== null && told !== "refused") pending.push(told);
  const left = await writePlots(writer, pending);
  return housed && cleared && told !== "refused" && left.length === 0 ? "written" : "refused";
}

/** The warehouses a card says ended, less those of `self`: a bot's own is ended by itself only. */
export function endsByOthers(card: Pick<LandCard, "warehouseEnded">, self: string): readonly EndedWarehouse[] {
  return (card.warehouseEnded ?? []).filter((ended) => !sameOwner(ended.builder, self));
}

/**
 * {@link readyWarehouse} of the card's warehouse. A second one is held back, unless its builder tells it ready: it stands,
 * members keep goods in it, and with no village row it reads as its builder's house.
 */
async function warehousePlotOf(writer: CardWriter, card: LandCard): Promise<Pending | "refused" | null> {
  const { owner, warehouse } = card;
  if (warehouse === undefined) return null;
  const standing = warehouse.ready && sameOwner(owner, warehouse.builder);
  return !standing && isSecondWarehouse(writer, owner, warehouse, endsByOthers(card, writer.self)) ? null : readyWarehouse(writer, warehouse);
}

/**
 * A village row held too large, of a home its card calls small, is released and written small, whoever reads the card: a
 * home first read from its sign is written full (a sign does not say its size), as its claim's box where the full plot
 * meets another row; neither changes its size, and either keeps the farm or pen that stands against the small home
 * unwritten. No row is made for a home not held. A refusal is logged, and the next status tries again while the row stands.
 */
export async function shrinkHomes(writer: LandWriter, card: LandCard): Promise<void> {
  if (!sameDimensionName(card.dimension, writer.dimension)) return;
  const own = card.door !== null && card.small === true ? [{ owner: card.owner, door: card.door }] : [];
  for (const { owner, door } of [...own, ...card.houses.filter((house) => house.small === true)]) {
    if (sameOwner(owner, writer.self)) continue;
    const large = writer.areas.filter((area) => isVillageRowOf(writer, area, owner) && isTooLargeForSmallHome(writer, area, door));
    if (large.length > 0 && await releaseAll(writer, large)) await writeHome(writer, { owner, door, small: true });
  }
}

/**
 * Whether a row of the home on `door` is larger than its small plot: the full plot centred there, or a claim's box holding
 * the door. A box counts only while the small plot would fit, else its release would leave no row.
 */
function isTooLargeForSmallHome(writer: LandWriter, row: ProtectedArea, door: Position): boolean {
  if (row.plot !== undefined) return row.plot.kind === "home" && sameCentre(row.plot.centre, door) && plotHalfOf(row) >= plotHalf("home");
  const small = plotBox("home", door, true);
  // The store's own block rule; a seen row blocks nothing: a told house replaces it or stands beside it.
  const ask = { kind: "home" as const, owner: row.owner, self: writer.self };
  return isDoorRow(row, door) && !writer.areas.some((other) => other !== row && other.seen !== true && sameDimension(other, writer.dimension)
    && blocksPlot(other, row.owner, writer.self) && !standsBeside(other, ask) && plotGap(other, small) === -1);
}

/** Whether a row is a village row of `owner` in the bot's dimension, one the bot's store holds. */
function isVillageRowOf(writer: LandWriter, area: ProtectedArea, owner: string): boolean {
  return area.village === true && area.seen !== true && sameOwner(area.owner, owner) && sameDimension(area, writer.dimension);
}

/** Whether the village row of a card's farm or pen is held already. */
function holdsPlot(writer: LandWriter, plot: CardPlot): boolean {
  return writer.areas.some((area) => isVillageRowOf(writer, area, plot.owner) && area.plot?.kind === plot.kind && sameCentre(area.plot.centre, plot.centre));
}

/**
 * Whether the plot rule could take a farm or pen now (`src/world/plots.ts`, `decidePlot`): it is stored already, or shares a
 * side with a plot of its owner, of the bot or of the village. A warehouse is always asked. A row of the plot's owner that the
 * zone pass saw (`seen`) is no ground for its farm, so a farm that touches only such a row is refused; the bot's own and the
 * village's rows count, `seen` or not. (Unverified in the game: which rows a moved owner keeps as its own.)
 */
function mayBeTaken(writer: LandWriter, plot: Pending): boolean {
  if (plot.kind === "warehouse") return true;
  const box = plotBox(plot.kind, plot.centre);
  return writer.areas.some((area) => area.plot !== undefined && sameDimension(area, writer.dimension)
    && ((sameOwner(area.owner, plot.owner) && area.seen !== true) || area.village === true || sameOwner(area.owner, writer.self))
    && (liesBeside(area, box) || (sameOwner(area.owner, plot.owner) && area.seen !== true && area.plot.kind === plot.kind && sameCentre(area.plot.centre, plot.centre))));
}

/** A card's writer, with the warehouse this bot notes (`noted`): the card's is judged against it. */
export type CardWriter = LandWriter & { readonly noted?: WarehouseNote | null };

/**
 * Whether a card tells a second warehouse, one not to note. Against the warehouse noted in the dimension, this bot's own
 * included, unless the card says it ended: `takesPlaceOf`. With none noted: a village warehouse row already stands at
 * another door, and the older stays (S3 D1); only a builder's own word, over its own older row, is taken all the same.
 * `ends`: the card's own ({@link endsByOthers}).
 */
export function isSecondWarehouse(land: Pick<CardWriter, "areas" | "dimension" | "noted">, teller: string, told: WarehouseTold, ends: readonly EndedWarehouse[] = []): boolean {
  const relayed = !sameOwner(teller, told.builder);
  const noted = land.noted && !hasEnded(ends, land.noted) ? land.noted : null;
  if (noted && (noted.dimension === undefined || sameDimensionName(noted.dimension, land.dimension))) {
    return !takesPlaceOf(warehouseNoteOf(told, relayed ? "relayed" : "told", land.dimension), noted);
  }
  return land.areas.some((area) => isVillageWarehouse(area) && area.plot !== undefined && sameDimension(area, land.dimension)
    && !sameCentre(area.plot.centre, told.door) && (relayed || !sameOwner(area.owner, told.builder)));
}

/**
 * The warehouse a card tells, as a plot to write: a village home or plain row at its door is released first. Null when
 * nothing is to write (the bot's own, a row a sign claim at its door keeps, or the warehouse already written); "refused"
 * when a release was refused.
 */
async function readyWarehouse(writer: LandWriter, told: WarehouseTold): Promise<Pending | "refused" | null> {
  if (sameOwner(told.builder, writer.self)) return null;
  const held = writer.areas.filter((area) => area.village === true && area.seen !== true && sameDimension(area, writer.dimension) && (isDoorRow(area, told.door) || isWarehouseAt(area, told.door, writer.dimension)));
  const claimed = held.find((area) => area.plot?.kind !== "warehouse" && (writer.claims ?? []).some((claim) => claim.door !== undefined && sameCentre(claim.door, told.door) && sameOwner(claim.owner, area.owner) && !sameOwner(claim.owner, told.builder) && sameDimensionName(claim.dimension, writer.dimension)));
  if (claimed !== undefined) {
    writer.log(`${told.builder}'s warehouse at ${placeText(told.door)} is kept: the house of ${claimed.owner} there is written from its sign claim`);
    return null;
  }
  if (held.length === 1 && held[0]?.plot?.kind === "warehouse" && sameOwner(held[0].owner, told.builder)) return null;
  if (!(await releaseAll(writer, held))) return "refused";
  return { kind: "warehouse", centre: told.door, owner: told.builder };
}

/**
 * Releases the village row each ended free house's builder holds at its door; false when a release was refused. A row the
 * builder's own sign claims there is its house since, and stays (spec D2: a claim's row is never replaced by a told one).
 */
async function releaseEndedFree(writer: LandWriter, ended: readonly EndedPlace[]): Promise<boolean> {
  const claimed = (place: EndedPlace) => (writer.claims ?? []).some((claim) => claim.door !== undefined && sameCentre(claim.door, place.ended) && sameOwner(claim.owner, place.builder) && sameDimensionName(claim.dimension, writer.dimension));
  const isEnded = (area: ProtectedArea) => ended.some((place) => sameOwner(area.owner, place.builder) && isDoorRow(area, place.ended) && !claimed(place));
  return releaseAll(writer, writer.areas.filter((area) => area.village === true && area.seen !== true && sameDimension(area, writer.dimension) && isEnded(area)));
}

/** Whether a row is a village warehouse centred on `door`, in `dimension` (in any with none). */
function isWarehouseAt(area: ProtectedArea, door: Position, dimension: string | undefined): boolean {
  return isVillageWarehouse(area) && area.plot !== undefined && sameCentre(area.plot.centre, door) && (dimension === undefined || sameDimension(area, dimension));
}

/** The village warehouse rows of the builder of `ended` at its door: what its end releases. */
export function builderWarehouseRows(areas: readonly ProtectedArea[], { ended, builder }: EndedWarehouse, dimension: string | undefined): ProtectedArea[] {
  return areas.filter((area) => sameOwner(area.owner, builder) && isWarehouseAt(area, ended, dimension));
}

/** Releases each row in order; false (and logged) at the first refusal. */
async function releaseAll(writer: LandWriter, rows: readonly ProtectedArea[]): Promise<boolean> {
  for (const area of rows) {
    const refused = await releaseRow(writer, area);
    if (refused !== null) {
      writer.log(`the row of ${area.owner} at ${placeText(area.min)} is refused release: ${refused}`);
      return false;
    }
  }
  return true;
}

/** A member's home plot at its door, flagged village, unless the row is held; false when it is refused (logged). */
async function writeHome(writer: LandWriter, { owner, door, label, small }: Omit<CardHouse, "small"> & { readonly small?: true | undefined; readonly label?: string }): Promise<boolean> {
  if (writer.areas.some((area) => isVillageRowOf(writer, area, owner) && isDoorRow(area, door))) return true;
  const write = await protectPlot(writer, "home", door, label ?? `${owner}'s home`, "a house on the village land", owner, { village: true, small });
  if (!("refused" in write)) return true;
  writer.log(`${owner}'s house at ${placeText(door)} is refused: ${write.refused}`);
  return false;
}

/**
 * Passes over the plots until a pass writes none new; returns the plots left after the last pass, each refusal logged.
 */
async function writePlots(writer: LandWriter, plots: readonly Pending[]): Promise<readonly Pending[]> {
  let pending = plots;
  let added = true;
  const refused = new Map<Pending, string>();
  while (added && pending.length > 0) {
    added = false;
    const next: Pending[] = [];
    for (const plot of pending) {
      if (!mayBeTaken(writer, plot)) {
        refused.set(plot, "it touches no plot of the land yet");
        next.push(plot);
        continue;
      }
      const write = await protectPlot(writer, plot.kind, plot.centre, `${plot.owner}'s ${plot.kind}`, `a ${plot.kind} on the village land`, plot.owner, { village: true });
      if ("refused" in write) {
        refused.set(plot, write.refused);
        next.push(plot);
        continue;
      }
      refused.delete(plot);
      added ||= write.created;
    }
    pending = next;
  }
  for (const plot of pending) writer.log(`${plot.owner}'s ${plot.kind} at ${placeText(plot.centre)} is refused: ${refused.get(plot) ?? "no answer"}`);
  return pending;
}
