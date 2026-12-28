/**
 * The plot rule (ADR-035): the plot sizes, the box of a plot, the gaps and shared sides between plots, and the store's
 * decision for a new plot. Pure, imports only types: the store and the brain's fake both run `decidePlot`, so a
 * refusal cannot differ between them.
 */

/** Every plot kind: the one list the protect_region input, the answers' schemas and the store's row enum are made from. The SQL CHECK in `bot-data.sql` repeats it by hand: keep the two in step (a migration widens the CHECK). */
export const PLOT_KINDS = ["home", "farm", "pen", "warehouse"] as const;
export type PlotKind = (typeof PLOT_KINDS)[number];

/** Side of each plot on x and z, odd so that every plot has a middle block (ADR-035); a warehouse is 13 (collaboration S3). */
export const PLOT_SIDE: Readonly<Record<PlotKind, number>> = { home: 21, farm: 13, pen: 15, warehouse: 13 };
/** Side of a small home's plot (owner 2026-12-24, spec D7): the first house gets 9 x 9 round its door, not 21 x 21. */
export const SMALL_HOME_PLOT_SIDE = 9;
/** Rows of a plot below and above its centre's row (the door, the water, the pen's middle). */
export const PLOT_BELOW = 4;
export const PLOT_ABOVE = 10;
/** A farm or pen: land the world shows. Every other plot or box holds a house. */
export function isGroundPlot(kind: PlotKind | null | undefined): boolean {
  return kind === "farm" || kind === "pen";
}
/** The fewest blocks of one side a new farm or pen plot shares with a plot of its land (owner 2026-12-21: it touches
 * its land; a corner alone is no contact). */
export const PLOT_CONTACT = 4;
/** The most lands one bot keeps (each land counts once, whatever its number of rows). */
export const MAX_LANDS = 64;

export interface PlotCentre {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface PlotBox {
  readonly min: PlotCentre;
  readonly max: PlotCentre;
}

/** What the rule reads of a stored row. */
export interface LandRow {
  readonly regionId: number;
  readonly dimension: string;
  readonly owner: string;
  readonly min: PlotCentre;
  readonly max: PlotCentre;
  readonly plot?: { readonly kind: PlotKind; readonly centre: PlotCentre };
  readonly landId: number | null;
  /** A village row (collaboration S1): its plots are touchable by any owner's ask. Absent or false: an ordinary row. */
  readonly village?: boolean;
  /** A seen row (collaboration S2, D7): the zone pass saw it, so it counts no land. Absent or false: an ordinary row. */
  readonly seen?: boolean;
  /** The row's label: what tells a leveling margin, which blocks no plot and counts no land (`isLevelingMargin`). */
  readonly label?: string;
}

export interface PlotAsk {
  readonly dimension: string;
  readonly owner: string;
  readonly kind: PlotKind;
  readonly centre: PlotCentre;
  /** The ask is a village plot (collaboration S1): it may also touch the plots of `self`, the bot that stores it. */
  readonly village?: boolean;
  /** The bot that stores the plot (its own name); a village ask may touch that bot's plots. */
  readonly self?: string;
  /** The ask is a seen row (collaboration S1c): it counts no land, so no land limit refuses it, and it needs no contact. */
  readonly seen?: boolean;
  /** A home only: its plot is `SMALL_HOME_PLOT_SIDE` square, not the home's full side. */
  readonly small?: true;
}

export type PlotDecision =
  | { readonly kind: "existing"; readonly row: LandRow }
  | { readonly kind: "plot_overlap"; readonly row: LandRow }
  | { readonly kind: "not_touching" }
  | { readonly kind: "limit_reached" }
  | { readonly kind: "create"; readonly box: PlotBox; readonly landId: number | null };

/** Blocks from a plot's centre column to its edge on x and z: (side - 1) / 2. */
export function plotHalf(kind: PlotKind): number {
  return (PLOT_SIDE[kind] - 1) / 2;
}

/** A stored plot's own reach from its centre column, read from its box (a small home's 4, a normal home's 10). */
export function plotHalfOf(row: Pick<PlotBox, "min" | "max">): number {
  return (row.max.x - row.min.x) / 2;
}

/**
 * The box a plot of `kind` covers around its centre: its side on x and z, PLOT_BELOW and PLOT_ABOVE rows on y. `small`:
 * a home's 9 x 9 plot (SMALL_HOME_PLOT_SIDE); only a home can be small.
 */
export function plotBox(kind: PlotKind, centre: PlotCentre, small?: true): PlotBox {
  if (small === true && kind !== "home") throw new Error("Only a home plot can be small.");
  const half = small === true ? (SMALL_HOME_PLOT_SIDE - 1) / 2 : plotHalf(kind);
  return {
    min: { x: centre.x - half, y: centre.y - PLOT_BELOW, z: centre.z - half },
    max: { x: centre.x + half, y: centre.y + PLOT_ABOVE, z: centre.z + half },
  };
}

/** The raw gap on x and on z: a negative value means the two ranges on that axis overlap. */
function axisGaps(a: PlotBox, b: PlotBox): { readonly x: number; readonly z: number } {
  return {
    x: Math.max(a.min.x - b.max.x - 1, b.min.x - a.max.x - 1),
    z: Math.max(a.min.z - b.max.z - 1, b.min.z - a.max.z - 1),
  };
}

/** Free blocks between two boxes (the larger axis gap); -1 when their columns overlap on both axes, whatever their rows. */
export function plotGap(a: PlotBox, b: PlotBox): number {
  const gap = axisGaps(a, b);
  if (gap.x < 0 && gap.z < 0) return -1;
  return Math.max(0, gap.x, gap.z);
}

/**
 * The rows of the bot's own ground that count against a neighbour's box stored as row `replaced`: its plots, and its
 * boxes stored before that row, since the store takes a box over any row and a later one opens nothing (review
 * 2026-12-28 F3). All of them for a box not stored yet (`replaced` absent).
 */
export function ownGroundBefore<Row extends { readonly regionId: number; readonly plot?: unknown }>(own: readonly Row[], replaced: number | undefined): Row[] {
  return own.filter((row) => row.plot !== undefined || replaced === undefined || row.regionId < replaced);
}

/** Whether two boxes share a block: columns and heights. */
export function sharesBlock(a: PlotBox, b: PlotBox): boolean {
  return plotGap(a, b) === -1 && a.min.y <= b.max.y && b.min.y <= a.max.y;
}

/**
 * The parts of `box` holding `keep` that are clear of `other`: west, east, north or south of it; only where `keep` lies in
 * its columns, under or over it. A part under or over `other` would open the ground beside it at the heights cut away,
 * which shares no block with `other`.
 */
function partsClearOf({ min, max }: PlotBox, keep: PlotCentre, other: PlotBox): PlotBox[] {
  const beside = [
    ...(keep.x < other.min.x ? [{ min, max: { ...max, x: other.min.x - 1 } }] : []),
    ...(keep.x > other.max.x ? [{ min: { ...min, x: other.max.x + 1 }, max }] : []),
    ...(keep.z < other.min.z ? [{ min, max: { ...max, z: other.min.z - 1 } }] : []),
    ...(keep.z > other.max.z ? [{ min: { ...min, z: other.max.z + 1 }, max }] : []),
  ];
  if (beside.length > 0) return beside;
  return [
    ...(keep.y < other.min.y ? [{ min, max: { ...max, y: other.min.y - 1 } }] : []),
    ...(keep.y > other.max.y ? [{ min: { ...min, y: other.max.y + 1 }, max }] : []),
  ];
}

const blockCount = ({ min, max }: PlotBox): number => (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);

/**
 * A claim's `box` cut until it shares no block with one of `others`, still holding `keep`: each cut keeps the part with
 * the most blocks. A box over or under another on the same columns is not cut (review 2026-12-28 F1; a new plot is
 * still refused by columns, `decidePlot`). Null where `keep` lies in one of them.
 */
export function boxClearOf(box: PlotBox, keep: PlotCentre, others: readonly PlotBox[]): PlotBox | null {
  let clear = box;
  for (const other of others) {
    if (!sharesBlock(clear, other)) continue;
    const [first, ...rest] = partsClearOf(clear, keep, other);
    if (first === undefined) return null;
    clear = rest.reduce((most, part) => (blockCount(part) > blockCount(most) ? part : most), first);
  }
  return clear;
}

/** Blocks of one side two boxes share when they touch; 0 when apart, overlapping, or meeting at a corner only. */
export function sharedSide(a: PlotBox, b: PlotBox): number {
  const gap = axisGaps(a, b);
  if (gap.x === 0 && gap.z < 0) return overlapLength(a.min.z, a.max.z, b.min.z, b.max.z);
  if (gap.z === 0 && gap.x < 0) return overlapLength(a.min.x, a.max.x, b.min.x, b.max.x);
  return 0;
}

function overlapLength(aMin: number, aMax: number, bMin: number, bMax: number): number {
  return Math.min(aMax, bMax) - Math.max(aMin, bMin) + 1;
}

/**
 * A plot or a box as village contact reads it: a stored row (`plot`), a plot read from one (`kind`, `centre`), or a plain
 * box (neither). `village`: a village row, or a village ask.
 */
export interface ContactSide extends PlotBox {
  readonly kind?: PlotKind | undefined;
  readonly centre?: PlotCentre | undefined;
  readonly plot?: { readonly kind: PlotKind; readonly centre: PlotCentre } | undefined;
  readonly village?: boolean | undefined;
}

/**
 * The box contact is judged on between the plots of a village: a home's full 21 x 21 round its door, whatever size is
 * stored (a small home's row is 9 x 9, and a bot that knows only its sign holds 21 x 21, so both answer alike); any
 * other plot or box as it is. Overlap (`plotGap`, `decidePlot`) stays on the stored box.
 */
export function contactBox({ kind, centre, plot, min, max }: ContactSide): PlotBox {
  const door = (plot?.kind ?? kind) === "home" ? (plot?.centre ?? centre) : undefined;
  return door === undefined ? { min, max } : plotBox("home", door);
}

/** Whether two plots of a village are in contact: their contact boxes overlap or share PLOT_CONTACT blocks of a side. */
export function meetsPlot(left: ContactSide, right: ContactSide): boolean {
  const a = contactBox(left);
  const b = contactBox(right);
  return plotGap(a, b) === -1 || sharedSide(a, b) >= PLOT_CONTACT;
}

/** Whether a new village plot on `box` would be beside `row`: in contact (`meetsPlot`), no column of the stored boxes shared. */
export function liesBeside(row: ContactSide, box: ContactSide): boolean {
  return plotGap(row, box) !== -1 && meetsPlot(row, box);
}

/**
 * Whether two plots are joined by their sides: as `meetsPlot` once either is a village one, else PLOT_CONTACT blocks of
 * side of the stored boxes (a bot with no village reads its own land as before).
 */
export function plotsTouch(left: ContactSide, right: ContactSide): boolean {
  return left.village === true || right.village === true ? meetsPlot(left, right) : sharedSide(left, right) >= PLOT_CONTACT;
}

/** Minecraft usernames are case-insensitive, and players type them however they like: the one owner compare of every reader. */
export function sameOwner(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/** Whether `box` lies in the columns (x and z, whatever the heights) of `outer`: a built box inside its plot, a door inside a home plot. */
export function insideColumns(
  box: { readonly min: { readonly x: number; readonly z: number }; readonly max: { readonly x: number; readonly z: number } },
  outer: { readonly min: { readonly x: number; readonly z: number }; readonly max: { readonly x: number; readonly z: number } },
): boolean {
  return box.min.x >= outer.min.x && box.min.z >= outer.min.z && box.max.x <= outer.max.x && box.max.z <= outer.max.z;
}

/**
 * The label of the region a leveling job sets aside while it works, left behind if the job is killed. The label is the
 * one fact of the row that tells it.
 */
export const LEVELING_LABEL = "leveling ";

/**
 * Whether a row is a leveling job's margin: its bot's own row and no ground, so no house, land or light counts it (whose
 * it is, the caller knows). A row read with no label is none.
 */
export function isLevelingMargin(row: { readonly label?: string | undefined }): boolean {
  return row.label?.startsWith(LEVELING_LABEL) === true;
}

/** Whether a row is a loose box of `name`: a row of that owner with no plot (a built box, a plain one). */
export function isBoxOf(row: Pick<LandRow, "plot" | "owner">, name: string): boolean {
  return row.plot === undefined && sameOwner(row.owner, name);
}

/**
 * Whether a row blocks a plot of `owner`: a plot of any owner, or another owner's row; never the owner's own non-plot rows,
 * nor any leveling margin (no ground: it refuses no house). `toldTo`: the bot storing a plot the village told it, a fact
 * about another member's land, which its own non-plot rows do not block either (they stay, with their digging
 * protection): else two members hold different land (village run H5).
 */
export function blocksPlot(row: Pick<LandRow, "plot" | "owner" | "label">, owner: string, toldTo?: string): boolean {
  return !isLevelingMargin(row) && !isBoxOf(row, owner) && (toldTo === undefined || !isBoxOf(row, toldTo));
}

/** The land count of the ordinary rows: distinct COALESCE(landId, regionId). A seen row or a leveling margin counts no land. */
export function landCount(rows: readonly LandRow[]): number {
  return new Set(rows.filter((row) => row.seen !== true && !isLevelingMargin(row)).map((row) => row.landId ?? row.regionId)).size;
}

function isSameCentre(left: PlotCentre, right: PlotCentre): boolean {
  return left.x === right.x && left.y === right.y && left.z === right.z;
}

/** The row already holding this plot: same kind, centre, owner and dimension. */
function isSamePlot(row: LandRow, ask: PlotAsk): boolean {
  return (
    row.plot !== undefined &&
    row.plot.kind === ask.kind &&
    isSameCentre(row.plot.centre, ask.centre) &&
    sameOwner(row.owner, ask.owner) &&
    row.dimension === ask.dimension
  );
}

/**
 * A plot a new plot may touch, in the same dimension: a plot of the asking owner, a village plot (any owner's), and for a
 * village ask the plots of `self`, the bot that stores it. An unflagged plot of a third party is never touchable. Not
 * `isOwnPlot` (protected-regions.ts), which ignores the dimension.
 */
function isTouchablePlot(row: LandRow, ask: PlotAsk): boolean {
  if (row.plot === undefined || row.dimension !== ask.dimension) return false;
  if (sameOwner(row.owner, ask.owner) || row.village === true) return true;
  return ask.village === true && ask.self !== undefined && sameOwner(row.owner, ask.self);
}

/** What `standsBeside` reads of an ask: `kind` absent for a box, `owner` absent for a plot the pass found, not yet given one. */
export interface SideAsk {
  readonly kind?: PlotKind;
  readonly owner?: string;
  readonly self?: string;
  readonly seen?: boolean;
}

/**
 * Whether a row and an ask are a farm or pen and a house that protect side by side: neither blocks or replaces the other,
 * since the house's square is a guess about land and a fence with animals is a fact (collaboration S1c D3). Two readings
 * of the zone pass always; a told or asked one unless the row or the ask is the storing bot's own, or no bot is named.
 */
export function standsBeside(row: Pick<LandRow, "plot" | "owner" | "seen">, { kind, owner, self, seen }: SideAsk): boolean {
  if (isGroundPlot(row.plot?.kind) === isGroundPlot(kind)) return false;
  if (seen === true && row.seen === true) return true;
  return self !== undefined && !sameOwner(row.owner, self) && (owner === undefined || !sameOwner(owner, self));
}

/** The store's rule, shared by the store and the brain's fake (one source): existing, overlap, contact, land, limit. */
export function decidePlot(rows: readonly LandRow[], ask: PlotAsk): PlotDecision {
  const existing = rows.find((row) => isSamePlot(row, ask));
  if (existing !== undefined) return { kind: "existing", row: existing };
  const askBox = plotBox(ask.kind, ask.centre, ask.small);
  // A seen row is what the zone pass read, its owner a guess: it gives way to every stored row but one it stands beside.
  const toldTo = ask.village === true && ask.seen !== true ? ask.self : undefined;
  const blocking = rows.find(
    (row) => row.dimension === ask.dimension && blocksPlot(row, ask.owner, toldTo) && !standsBeside(row, ask) && plotGap(row, askBox) === -1,
  );
  if (blocking !== undefined) return { kind: "plot_overlap", row: blocking };
  const asked: ContactSide = { ...askBox, kind: ask.kind, centre: ask.centre, village: ask.village };
  const touching = rows
    .filter((row) => isTouchablePlot(row, ask) && plotsTouch(row, asked))
    .sort((left, right) => left.regionId - right.regionId);
  // A seen ask needs no contact: the zone pass linked it, maybe to another signer's home (collaboration S1c, spec D4).
  if (touching.length === 0 && ask.kind !== "home" && ask.seen !== true) return { kind: "not_touching" };
  const first = touching[0];
  const landId = first === undefined ? null : (first.landId ?? first.regionId);
  if (landId === null && ask.seen !== true && landCount(rows) >= MAX_LANDS) return { kind: "limit_reached" };
  return { kind: "create", box: askBox, landId };
}
