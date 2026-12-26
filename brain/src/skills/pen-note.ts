// pen-note: the shared helpers of the pen skills: a failed answer, the cell words, the note's plan and save, the pen in reach (plan 2026-12-19 l6-review-b-fixes Task 1, Task 4).
import type { Step } from "../actions.ts";
import { PEN_READ_RANGE } from "../agent/pen-census.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { planPen, type PenPlan } from "../building/pen.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { ownPlots, type Plot } from "../land/plots.ts";
import type { KnownPen } from "../memory.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { placeText } from "#src/world/place-text.js";

export type PenStep = Extract<Step, { skill: "pen" }>;

/** The label of the region a pen protects: the monitor and the herd stage find the pen's region by its note, this word tells a person what it is. */
export const PEN_LABEL = "pen";
export const PEN_REASON = "Keep digging out of my animal pen.";
export const NO_PEN = "you have no pen: pen build first";

export const fail = (detail: string): SkillResult => ({ status: "failed", detail });
export const cellText = placeText;

/**
 * A pen in words a person reads: `your cow pen`, or `your pen` for the pen of any kind (plan 2026-12-21-several-pens Task 4b). `whose` is `my`
 * in a fact the bot says of itself (a progress line, which may be told to a player); `size` adds the pen's size (`your size 5 cow pen`).
 */
export const penWords = (pen: Pick<KnownPen, "animal">, { whose = "your", size }: { readonly whose?: "your" | "my"; readonly size?: number } = {}): string =>
  [whose, size === undefined ? "" : `size ${size}`, pen.animal ?? "", "pen"].filter((word) => word !== "").join(" ");

/** Which pen stands and where: `your cow pen stands at gate x=.. y=.. z=..`. */
export const standingPen = (pen: Pick<KnownPen, "animal" | "gate">): string => `${penWords(pen)} stands at gate ${cellText(pen.gate)}`;

/**
 * The next step that names a pen (plan 2026-12-21-several-pens Task 4b): `pen do:"release"` (`,"animal":"cow"` for a pen of one kind), and the
 * build: `pen build` for the pen of any kind, `pen do:"build","size":5,"animal":"cow"` for one kind. The schema refuses a build with no size,
 * so a build of one kind names the pen's own size. `ignoreClaims` keeps the step's `ignore_claims` in the build the text names, when the
 * failed step had it (a build that named the step without it is refused for the claims the model chose to ignore).
 */
export function penStep(pen: Pick<KnownPen, "animal">, form: "release"): string;
export function penStep(pen: Pick<KnownPen, "animal" | "size">, form: "build", ignoreClaims?: boolean): string;
export function penStep(pen: Partial<Pick<KnownPen, "size">> & Pick<KnownPen, "animal">, form: "build" | "release", ignoreClaims = false): string {
  if (form === "release") return `pen do:"release"${pen.animal === undefined ? "" : `,"animal":"${pen.animal}"`}`;
  const claims = ignoreClaims ? ',"ignore_claims":true' : "";
  return pen.animal === undefined ? (ignoreClaims ? `pen do:"build","size":${pen.size}${claims}` : "pen build") : `pen do:"build","size":${pen.size},"animal":"${pen.animal}"${claims}`;
}

/** The clause a build of another size gets when the known pen stands: the size the pen keeps and what changes it (`release`). */
export function keptSizeClause(kept: Pick<KnownPen, "animal" | "size">): string {
  // A kinded pen names its build without the size it keeps: the size is what the build changes, so the text says "another size".
  const then = kept.animal === undefined ? "build another size" : `pen do:"build","animal":"${kept.animal}" and another "size"`;
  return `; ${penWords(kept)} is size ${kept.size} and build does not change it: ${penStep(kept, "release")} frees it, then ${then}`;
}

export const sameCell = (a: Position, b: Position): boolean => a.x === b.x && a.y === b.y && a.z === b.z;

/** The plan of a note: one gate for a note saved before the two-gate pens (`gates` absent), else the gates it has. */
export const planOf = (pen: KnownPen): PenPlan => planPen(pen.gate, pen.facing, pen.size, pen.gates ?? 1);

/** The note a `pen` step keeps: false when the save was not seen to succeed. */
export async function save(context: SkillContext, pen: KnownPen | null): Promise<boolean> {
  return context.rememberPen === undefined ? false : await context.rememberPen(pen);
}

/**
 * The pen's own region among the protected ones: one of the bot's on the pen's box, the one with the note's id, else
 * (a crash before the id was noted) the one labelled `pen`. An id alone is never enough: region ids are handed out again
 * after a delete, so a stale one may name another region, and `release` would free what it protects.
 */
export function regionOf(regions: readonly ProtectedArea[], pen: KnownPen, self: string | undefined): ProtectedArea | undefined {
  const onBox = regions.filter((region) => self !== undefined && sameOwner(region.owner, self) && sameCell(region.min, pen.box.min) && sameCell(region.max, pen.box.max));
  return onBox.find((region) => region.regionId === pen.regionId) ?? onBox.find((region) => region.label === PEN_LABEL);
}

/** The pen's plot: the bot's own pen plot centred on the middle of the note's box, never one found by its label. */
export function penPlotOf(regions: readonly ProtectedArea[], pen: KnownPen, self: string | undefined): Plot | undefined {
  const middle = { x: (pen.box.min.x + pen.box.max.x) / 2, y: pen.gate.y, z: (pen.box.min.z + pen.box.max.z) / 2 };
  return ownPlots(regions, self ?? "", pen.dimension).find((plot) => plot.kind === "pen" && sameCell(plot.centre, middle));
}

/** The pen note when the pen is in the bot's dimension and its gate within the pen's read range, else the refusal that tells the bot to build or go there (the cull and the bring ask the pen first). */
export async function penInReach(context: SkillContext): Promise<KnownPen | SkillResult> {
  const kept = context.pen?.() ?? null;
  const status = await context.runtime.status();
  if (kept === null || !sameDimension(kept.dimension, status.dimension)) return fail(NO_PEN);
  const away = Math.hypot(status.position.x - kept.gate.x, status.position.z - kept.gate.z);
  if (away > PEN_READ_RANGE) return fail(`${penWords(kept)} is ${Math.round(away)} blocks away (gate ${cellText(kept.gate)}): go there first`);
  return kept;
}
