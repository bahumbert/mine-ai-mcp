// What a `build_structure` audit says: the cells it refused and why cells were left.
import { z } from "zod";
import { DIG_NOT_CONFIRMED } from "#src/world/unconfirmed-digs.ts";
import { errorCode } from "../runtime-client.ts";

export type Cell = { readonly x: number; readonly y: number; readonly z: number };

/** Two cells are one as two plot centres are: one rule, under the name the cell readers ask it by. */
export { sameCentre as sameCell } from "../land/plots.ts";

/** The part of `build_structure`'s audit that names the cells it left refused (src/actions/build-structure/contract.ts `left`). */
const refusedAuditSchema = z.object({
  structure: z.object({
    left: z.array(z.object({ reason: z.string(), count: z.number(), named: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), cause: z.string().optional(), detail: z.string().optional() })) })),
  }),
});

/**
 * The detail of the first named cell of a refused group whose cause is `entity` (a player or a mob in the cell), when
 * the build is not short of blocks (a missing block is the cause, whatever a body stands in); null otherwise. A policy,
 * route or placement cell is not this.
 */
export function bodyRefusalDetail(result: Readonly<Record<string, unknown>> | undefined): string | null {
  const parsed = refusedAuditSchema.safeParse(result);
  if (!parsed.success) return null;
  if (parsed.data.structure.left.some((group) => group.reason === "block_not_carried")) return null;
  for (const group of parsed.data.structure.left) {
    if (group.reason !== "refused") continue;
    const detail = group.named.find((cell) => cell.cause === "entity")?.detail;
    if (detail !== undefined && detail !== "") return detail;
  }
  return null;
}

/**
 * The cells a `build_structure` audit says were refused for good: by policy (named ones only: the runtime names a few
 * per reason). A body in the cell, a route that failed or a placement that did not take may pass on the next try, so
 * they do not count toward giving the house up.
 */
export function refusedCells(result: Readonly<Record<string, unknown>> | undefined): Cell[] {
  return refusedFor(result, "policy");
}

/** The named cells a `build_structure` audit says were refused because a body (a player, a mob) was in them. */
export function entityRefusedCells(result: Readonly<Record<string, unknown>> | undefined): Cell[] {
  return refusedFor(result, "entity");
}

/** The named cells of the `refused` groups whose cause is `cause`. */
function refusedFor(result: Readonly<Record<string, unknown>> | undefined, cause: string): Cell[] {
  const parsed = refusedAuditSchema.safeParse(result);
  if (!parsed.success) return [];
  return parsed.data.structure.left.filter((group) => group.reason === "refused").flatMap((group) => group.named.filter((cell) => cell.cause === cause).map(({ x, y, z }) => ({ x, y, z })));
}

const leftGroupsSchema = z.object({ structure: z.object({ left: z.array(z.object({ reason: z.string(), named: z.array(z.object({ cause: z.string().optional() })) })) }) });

/**
 * Whether a failed `build_structure` ended for want of a route: the run's last routes found no way (its cells left
 * `not_reached`, still workable), or a cell was refused for cause `route`. The audit's own groups say it; the error text
 * is not read. A call sent with a `reserve_items` that ends so is sent once more without it (plan 2026-11-14 Task 7b).
 */
export function endedForWantOfRoute(error: string | null | undefined, result: Readonly<Record<string, unknown>> | undefined): boolean {
  if (error === undefined || error === null || !(error.startsWith("[BUILD_STOPPED]") || error.startsWith("[BUILD_INCOMPLETE]"))) return false;
  // Cells not tried after unconfirmed digs read `not_reached`: asked again, the server leaves the same digs unanswered.
  if (error.includes(DIG_NOT_CONFIRMED)) return false;
  const parsed = leftGroupsSchema.safeParse(result);
  if (!parsed.success) return false;
  return parsed.data.structure.left.some((group) => group.reason === "not_reached" || group.named.some((cell) => cell.cause === "route"));
}

/**
 * Whether a `build_structure` audit left cells for want of a block to stand on (nothing to place against, or a refused
 * cell of cause `route`) while none of the structure's own blocks ran out: cells above a missing block have nothing to
 * stand on either, and there the block is what to fetch.
 */
export function wantsFooting(result: Readonly<Record<string, unknown>> | undefined): boolean {
  const parsed = refusedAuditSchema.safeParse(result);
  if (!parsed.success) return false;
  const { left } = parsed.data.structure;
  if (left.some((group) => group.reason === "block_not_carried")) return false;
  return left.some((group) => group.reason === "nothing_to_place_against" || (group.reason === "refused" && group.named.some((cell) => cell.cause === "route")));
}

/** The cells a `build_structure` call left covered on all six sides: how many, and the few it names. */
export interface CoveredLeft {
  readonly count: number;
  readonly named: readonly Cell[];
}

/**
 * What a `build_structure` audit left covered, when every cell it left is so (the same call leaves them again: the runtime
 * tries no dig at them); null when it left none, or a cell for another reason too.
 */
export function coveredLeft(result: Readonly<Record<string, unknown>> | undefined): CoveredLeft | null {
  const parsed = refusedAuditSchema.safeParse(result);
  if (!parsed.success) return null;
  const { left } = parsed.data.structure;
  if (left.length === 0 || left.some((group) => group.reason !== "covered_on_every_side")) return null;
  return { count: left.reduce((sum, group) => sum + group.count, 0), named: left.flatMap((group) => group.named.map(({ x, y, z }) => ({ x, y, z }))) };
}

/**
 * The cells the audit leaves for want of a block; 0 when none reads uncarried, or the result has no audit. Those with
 * nothing to place against count too then: behind a missing block of a bridged floor or a column a cell has no support,
 * and the build says so before it looks in the bag (`build-process.ts` `classify`).
 */
export function cellsShort(result: Readonly<Record<string, unknown>> | undefined): number {
  const parsed = refusedAuditSchema.safeParse(result);
  if (!parsed.success) return 0;
  const { left } = parsed.data.structure;
  if (!left.some((group) => group.reason === "block_not_carried")) return 0;
  return left.filter((group) => group.reason === "block_not_carried" || group.reason === "nothing_to_place_against").reduce((sum, group) => sum + group.count, 0);
}

/** How many cells a `build_structure` audit left, when every one of them was refused (0 when some other reason is in it). */
export function onlyRefused(result: Readonly<Record<string, unknown>> | undefined): number {
  const parsed = refusedAuditSchema.safeParse(result);
  if (!parsed.success || !parsed.data.structure.left.every((group) => group.reason === "refused")) return 0;
  return parsed.data.structure.left.reduce((sum, group) => sum + group.count, 0);
}

/** The part of `build_structure`'s audit the skill reports (src/actions/build-structure/contract.ts). */
const structureAuditSchema = z.object({
  structure: z.object({
    placed: z.number(),
    dug: z.number(),
    left: z.array(z.object({ reason: z.string(), count: z.number() })),
    missing: z.array(z.object({ block: z.string(), count: z.number() })),
  }),
});

/** Why the cells a `build_structure` audit left were left, one "<count> <reason>" per group; none without an audit. */
export function leftReasons(result: Readonly<Record<string, unknown>> | undefined): string[] {
  const parsed = structureAuditSchema.safeParse(result);
  return parsed.success ? parsed.data.structure.left.map(({ count, reason }) => `${count} ${reason.replaceAll("_", " ")}`) : [];
}

const unconfirmedAuditSchema = z.object({ structure: z.object({ placed: z.number(), dug: z.number(), unconfirmed: z.number().default(0) }) });

/** What a build's audit says of its digs: the cells whose dig the server did not confirm, and whether it changed any block. */
export function unconfirmedDigsOf(result: Readonly<Record<string, unknown>> | undefined): { readonly count: number; readonly changed: boolean } {
  const parsed = unconfirmedAuditSchema.safeParse(result);
  if (!parsed.success) return { count: 0, changed: false };
  const { placed, dug, unconfirmed } = parsed.data.structure;
  return { count: unconfirmed, changed: dug + placed > 0 };
}

/**
 * Why cells were left, for the planner: `[BUILD_INCOMPLETE]` errors already list it, but `[BUILD_STOPPED]` and
 * tool-loss errors do not.
 */
export function auditSuffix(error: string | null, result: Readonly<Record<string, unknown>> | undefined): string {
  if (errorCode(error) === "BUILD_INCOMPLETE") return "";
  const parsed = structureAuditSchema.safeParse(result);
  if (!parsed.success) return "";
  const { placed, dug, left, missing } = parsed.data.structure;
  const parts = [`placed ${placed}, dug ${dug}`];
  if (left.length > 0) parts.push(`left ${left.map((group) => `${group.count} ${group.reason}`).join(", ")}`);
  if (missing.length > 0) parts.push(`short of ${missing.map((entry) => `${entry.count} ${entry.block}`).join(", ")}`);
  return ` (${parts.join("; ")})`;
}
