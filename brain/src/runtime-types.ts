// The shapes the runtime's replies are reduced to for the brain (positions, areas, messages, foreground actions, crafting and smelting knowledge, block reads); `runtime-client.ts` re-exports them.
import type { BlockKind } from "./runtime-blocks.ts";
import type { PlotKind } from "../../src/world/plots.ts";

export interface Position {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** A box this bot never digs or scaffolds in (ADR-012), as the runtime reports it. */
export interface ProtectedArea {
  readonly regionId: number;
  readonly label: string;
  readonly owner: string;
  readonly min: Position;
  readonly max: Position;
  /** The plot this row is (ADR-035: its kind and centre); absent on a box and on an old row. */
  readonly plot?: { readonly kind: PlotKind; readonly centre: Position };
  /** The land the row counts in: the id of its first plot; null for a row that is its own land; absent on an old row. */
  readonly landId?: number | null;
  /** The dimension the row is in, as the store keeps it; absent on an old row. */
  readonly dimension?: string;
  /** A village row (collaboration S1): its plot is touchable by any member's plot; absent on an ordinary row. */
  readonly village?: boolean;
  /** A seen row (collaboration S1c): the zone pass saw this plot or box, it is not the bot's own claim; absent on an ordinary row. */
  readonly seen?: true;
  /** A village row of a neighbour, a player no member said yes to (spec players-in-villages D1). The brain's mark: never stored, never sent. */
  readonly neighbour?: true;
}

export interface AreaRequest {
  readonly min: Position;
  readonly max: Position;
  /** Omitted: the bot's own. */
  readonly owner?: string;
  readonly label: string;
  readonly reason: string;
  /** A built box that joins the land of this plot (its region id): the box must lie inside the plot. */
  readonly land?: number;
  /** A village box (collaboration S1): it needs `owner`, another member's name (the store refuses its own); the row is flagged. */
  readonly village?: true;
}

/** A plot to reserve on a centre (`protect_region` with `plot`, ADR-035); the runtime runs the plot rule. */
export interface PlotRequest {
  readonly kind: PlotKind;
  readonly centre: Position;
  /** A home only: its 9 x 9 plot (the small first house), not the home's full side. */
  readonly small?: true;
  /** Omitted: the bot's own. */
  readonly owner?: string;
  readonly label: string;
  readonly reason: string;
  /** A village plot (collaboration S1): it needs `owner`, another member's name (the store refuses its own); the row is flagged. */
  readonly village?: true;
}

export type AreaOutcome =
  /** `created`: the runtime stored a new row (false: the same row was already there). */
  | { readonly status: "succeeded"; readonly area: ProtectedArea; readonly created?: boolean }
  | { readonly status: "failed"; readonly error: string };

export interface NearbyPlayer {
  readonly username: string;
  /** Null when the player is online but not loaded around the bot. */
  readonly position: Position | null;
}

export interface PlayerMessage {
  readonly username: string;
  readonly channel: "chat" | "whisper";
  readonly message: string;
  /** The runtime's own check: the message names the bot's username as a word. */
  readonly addressed: boolean;
}

export type ActionStatus = "succeeded" | "partial" | "failed" | "cancelled";

/** Foreground tools the brain drives (all are body-locking tasks in the runtime). */
export type ForegroundTool =
  | "navigate" | "collect_block" | "drop_item" | "pick_up_items" | "place_block"
  | "use_container" | "craft_item" | "smelt_item" | "eat_food" | "equip" | "sleep" | "collect_mob_drop" | "build_structure" | "note_save" | "note_delete"
  | "tend_crops" | "use_bucket" | "raw_action" | "place_sign" | "use_on_animals" | "breed_animals" | "lead_animals" | "use_gate";

export type ForegroundState =
  | { readonly state: "pending"; readonly actionId: string }
  | {
    readonly state: "settled";
    readonly actionId: string;
    readonly status: ActionStatus;
    readonly error: string | null;
    /** The action's whole `result` (e.g. `build_structure`'s `structure` audit), when the runtime returned one. */
    readonly result?: Readonly<Record<string, unknown>>;
    /** The action's own checkpoint as it ended (`src/actions/checkpoint-schemas.ts`), when the runtime returned one. */
    readonly checkpoint?: Readonly<Record<string, unknown>>;
  }
  | {
    readonly state: "refused";
    readonly code: string;
    readonly error: string;
    readonly activeActionId: string | null;
    readonly unretrievedActionId: string | null;
  };

export interface ItemCount {
  readonly item: string;
  readonly count: number;
}

/** The runtime's recursive crafting plan for a batch (`view_crafting_requirements`), reduced to what the brain uses. */
export interface CraftingNeeds {
  /** `unknown`: Minecraft has no such item. `uncraftable`: no recipe (gathered, not crafted). */
  readonly status: "ready" | "missing_materials" | "uncraftable" | "planner_failed" | "unknown";
  /** Leaf materials the bot lacks, including a crafting table's own when none is carried or in reach. */
  readonly missing: readonly ItemCount[];
  /** Why there is no plan, in the runtime's words (an unknown name comes with the registry names close to it). */
  readonly error?: string;
  /** Every item the plan consumes, carried or not: the raw leaves and what the intermediate steps take (what a craft must never drop to make room). */
  readonly inputs?: readonly string[];
  /** Chosen recipe edges, when the runtime provided complete provenance. */
  readonly recipes?: readonly { readonly result: string; readonly ingredients: readonly ItemCount[] }[];
  /** With `planner_failed` or `uncraftable`: the ingredients of the recipes it could not plan, what to get first. */ readonly ingredients?: readonly string[];
}

/** One furnace recipe: any one of `inputs` cooks into `count` of `output`. */
export interface SmeltingRecipe {
  readonly output: string;
  readonly count: number;
  readonly inputs: readonly string[];
}

/** One block an item drops from by an ordinary break (`view_block_drops`). */
export interface DropSource {
  readonly block: string;
  /** How often one break yields it. */
  readonly chance: number;
  /** A crop the item grows into (wheat for wheat seeds): breaking it takes from a farm. */
  readonly planted: boolean;
  /** For a planted source, the item the crop is planted from (wheat_seeds for wheat). */
  readonly seed?: string;
}

/** Furnace knowledge for some items: the recipes making each (none: not smeltable) and how far each fuel goes. */
export interface SmeltingKnowledge {
  /** `unknown`: Minecraft has no such item (or no smelting data ships for this version). */
  readonly status: "known" | "unknown";
  readonly recipes: Readonly<Record<string, readonly SmeltingRecipe[]>>;
  /** Items one of each fuel smelts. */
  readonly fuels: Readonly<Record<string, number>>;
}

/** A block found by name or selector: where, and which block it is. */
export interface FoundBlock extends Position {
  readonly name: string;
  readonly situation?: "under_water" | "roofed";
}

/** The blocks of a box as read by the runtime: name by position, and what each name is. */
export interface BlockArea {
  /** Block name at `x,y,z` (keys from {@link areaKey}). */
  readonly blocks: ReadonlyMap<string, string>;
  readonly kinds: Readonly<Record<string, BlockKind>>;
}

export function areaKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

/**
 * One column of a surface read (`view_blocks` surface, `src/actions/view-blocks/contract.ts`): `groundY` is the feet level
 * above the column's highest solid block (the runtime's own number; the land's levelling reads the solid top, `groundY - 1`),
 * `surfaceY` the feet level above its water top (`groundY` when it holds no water), `topY` its top cell, and the flags.
 */
export interface SurfaceColumn {
  readonly groundY: number;
  readonly surfaceY: number;
  readonly topY: number;
  readonly wet: boolean;
  readonly lava: boolean;
  readonly tree: boolean;
}

/** The columns of a surface read by {@link columnKey}: null where the column's chunk is not loaded (or has no height hint). */
export type SurfaceArea = ReadonlyMap<string, SurfaceColumn | null>;

export function columnKey(x: number, z: number): string {
  return `${x},${z}`;
}

/** How much of the ground along a line is water, from the chunks of it the bot explored. */
export interface WaterShare {
  readonly chunks: number;
  readonly share: number;
}
