// The options a caller gives the production movement policy, and the packed cell keys they may read.
import type { BlockObservation, BlockPosition } from "../world/world.js";

/** What a route may bridge with beyond the policy's list: `true` common stock, `"with_logs"` also a carried log as its last step. */
export type ScaffoldFallback = boolean | "with_logs";

/** Packed cell keys read through `has` only; a `ReadonlySet<number>` is one. */
export interface CellKeys {
  has(key: number): boolean;
}

export interface MineflayerMovementPolicyOptions {
  readonly protectedBlockNames?: readonly string[];
  readonly protectedScaffoldNames?: readonly string[] | ReadonlySet<string>;
  /** Item to the count the route keeps back of it: placed only while more are carried (a name in `protectedScaffoldNames` wins). */
  readonly reservedScaffoldCounts?: ReadonlyMap<string, number>;
  readonly scaffolding?: boolean;
  /**
   * Also bridge with a common block the bot carries when it has none of the policy's scaffold blocks (`fallbackScaffoldItem`);
   * `"with_logs"`: and, after that, with a carried log as the last step (`logScaffoldItem`).
   */
  readonly scaffoldFallback?: ScaffoldFallback;
  /** Additional route cost per placed block. Standard navigation uses 20. */
  readonly placementPenalty?: number;
  readonly allowDigging?: boolean;
  readonly maximumDrop?: number;
  readonly allowParkour?: boolean;
  readonly allowDiagonalAscend?: boolean;
  readonly allowDoors?: boolean;
  /** Whether this block and cell are explicitly targeted for removal by the calling task. */
  readonly isRequestedBreak?: (
    block: Extract<BlockObservation, { kind: "loaded" }>,
    position: BlockPosition,
  ) => boolean;
  readonly allowSprinting?: boolean;
  readonly requireHarvestTool?: boolean;
  /** What one break costs beyond its dig time. Defaults to `TERRAIN_BREAK_PENALTY`. */
  readonly breakPenalty?: number;
  /** Cells a route may never dig, as packed keys: the blocks of a structure being built. */
  readonly protectedCells?: CellKeys;
  /** Cells a route may never place scaffold in, as packed keys: where a structure being built will hold its own blocks. */
  readonly scaffoldRefusedCells?: ReadonlySet<number>;
  /**
   * The owner whose protected regions this caller may dig and scaffold in: a build working on its own house (ADR-012).
   * Every other region refuses both.
   */
  readonly ignoreRegionsOwnedBy?: string;
  /** Regions (`openRegionKey`) this policy may dig and scaffold in: those shutting the bot in, for its leg out (`no-path-retries.ts`). */
  readonly openRegions?: ReadonlySet<string>;
  /** A build's village wall cells: a route may dig them on a member's plot edge (`WallCell`), never scaffold in them. */
  readonly villageWallCells?: CellKeys;
  /** No once-per-run reopening of the bot's own regions after a no-path search started inside one. */
  readonly ownRegionsShut?: boolean;
  readonly openOwnPlots?: boolean; // Its own plots, not the boxes on them, open from the first search (shelter climb).
  /** Lets routes swim deep open water (`deep-water.ts`); off by default: it is crossed by boat (`navigate`). */
  readonly allowDeepWater?: boolean;
  /** `"allow"`: a survival escape may land on farmland (a landing tramples the crop); absent, no route lands on it. */
  readonly farmlandLanding?: "allow";
}
