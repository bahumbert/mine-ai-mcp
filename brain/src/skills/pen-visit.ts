// pen-visit: what a step that went into a pen reads and says when it comes out: the census before, the gates after, the animals gone (plan 2026-12-19 l6-review-b-fixes Task 2), for the pen the call was sent into and the pen the bot ends in (plan 2026-12-22-level6-d-fixes-brain Task B3b).
import { sameDimension } from "../bot-data-sql.ts";
import type { CensusAnswer } from "../agent/pen-census.ts";
import { penKey, type KnownPen, type PenCensus } from "../memory.ts";
import { BodyStopped } from "../runtime-stopped.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { cellText, penStep, penWords } from "./pen-note.ts";
import { endsInPen, shutGates } from "./pen-gates.ts";

/** The census of the pen read at once, before a step goes in; null when it cannot be read (not loaded, failed, no pen, or the context has no reader). */
export async function visitBefore(context: SkillContext): Promise<PenCensus | null> {
  const answer = await context.penCensus?.();
  return answer?.kind === "census" ? answer.census : null;
}

/** The clause of a gate that could not be shut, with the words of why (shared by the pen's step and a visit's clause). */
export const notShutClause = (text: string, pen: string): string => `the gates of ${pen} could not be shut: ${text}`;

/** The clause of a bot that is still inside its pen after the walk out was refused (shared by the pen's step and a visit's clause). */
export const stillInsideClause = (text: string, pen: string): string => `you are still inside ${pen}: ${text}`;

/**
 * The pen's gates after a visit, as the clause the step's answer takes, or `stopped` when the signal aborted while they were shut.
 * `elsewhere` names a pen that is not the step's own pick.
 */
export async function gatesAfterVisit(context: SkillContext, pen: KnownPen, elsewhere?: string): Promise<{ readonly stopped: true } | { readonly clause: string }> {
  const shut = await shutGates(context, pen);
  const named = elsewhere ?? penWords(pen);
  switch (shut.kind) {
    case "stopped": return { stopped: true };
    case "shut": return { clause: shut.stillInside === undefined ? `the gates of ${named} read shut` : `the gates of ${named} read shut; ${stillInsideClause(shut.stillInside, named)}` };
    case "unread": return { clause: `a gate of ${named} could not be read: ${penStep(pen, "build")} checks and shuts it` };
    case "failed": return { clause: notShutClause(shut.text, named) };
  }
}

/**
 * The animals that left the pen during a visit, as clauses for the answer: per kind of the census before, the fall of grown plus young,
 * less the `expected` count of its kind (the kills the step made); each kind with a fall left gives `; <n> <kind> left your pen`. A side of
 * the count that was not read says so and no number is claimed from the other. `named` is the pen in words (`penWords`).
 */
export function fewerClause(before: PenCensus | null, after: CensusAnswer, expected: { readonly animal: string; readonly count: number } | null, named: string): string {
  const unread = [...(before === null ? ["before"] : []), ...(after.kind === "census" ? [] : ["after"])];
  if (before === null || after.kind !== "census") return unread.map((side) => `; ${named} could not be counted ${side} the visit`).join("");
  const herd = (entries: PenCensus["animals"], name: string): number => {
    const kind = entries.find((entry) => entry.name === name);
    return (kind?.adults ?? 0) + (kind?.young ?? 0);
  };
  return before.animals.flatMap((kind) => {
    const missing = herd(before.animals, kind.name) - herd(after.census.animals, kind.name) - (expected?.animal === kind.name ? expected.count : 0);
    return missing > 0 ? [`; ${missing} ${kind.name} left ${named}`] : [];
  }).join("");
}

/**
 * How a call that may have walked into a pen ended: `taken` (a cancel that is not ours: a reflex or a death has the body), `never_entered`
 * (refused before it moved), `put_away` (it ran, no food of the kind in hand), `held` (it ran and the food may still be in the hand).
 */
export type VisitEnd = "taken" | "never_entered" | "put_away" | "held";

/** The ready pen of the bot's own that the bot stands in now, the step's pick first; null when it stands in none. Its place is read only when it keeps a ready pen. */
async function penAround(context: SkillContext, pick: KnownPen | null): Promise<KnownPen | null> {
  const ready = (context.pens?.() ?? []).filter((pen) => pen.state === "ready");
  if (ready.length === 0) return null;
  const { position, dimension } = await context.runtime.status();
  const holding = ready.filter((pen) => sameDimension(pen.dimension, dimension) && endsInPen(pen, position));
  return holding.find((pen) => pick !== null && penKey(pen) === penKey(pick)) ?? holding[0] ?? null;
}

/** What a stopped step says of a pen it may have left open: each step words its own; `named` is what the answer calls the pen. */
type NotChecked = (pen: KnownPen, named: string) => string;

export interface PenCall {
  readonly end: VisitEnd;
  /** The pen whose inside box the call was sent with (`within`), and the census read before it; null when none was sent. */
  readonly sent: { readonly pen: KnownPen; readonly before: PenCensus | null } | null;
  readonly notChecked: NotChecked;
}

/** The pens a call may have left open: the one the bot stands in, then the one it was sent into, each once. */
async function pensAfter(context: SkillContext, pick: KnownPen | null, sent: KnownPen | null): Promise<readonly KnownPen[]> {
  // An answered call keeps its answer when the bot's place cannot be read, unless it was sent into a pen: the step-end watch reads the
  // gates from the runner's own place read. A stopped body still throws.
  const around = await penAround(context, pick).catch((error: unknown) => {
    if (!(error instanceof BodyStopped) && (context.signal.aborted || sent === null)) return null;
    throw error;
  });
  if (around === null) return sent === null ? [] : [sent];
  return sent === null || penKey(sent) === penKey(around) ? [around] : [around, sent];
}

/**
 * The step's answer with what follows a breed or a use for the pens it may have left open. The place decides, not the step's field: a call
 * with no `within` that walked into a pen of its own gets the same end as one sent into it. A body taken over reads and sends nothing; a
 * call that never entered adds nothing; with the food still held, or once the step is stopped, nothing is walked (a walk out with the food
 * in hand makes the herd follow through the open gate) and the answer says why; else each pen's gates are read and shut, and the pen the
 * call was sent into is counted again. A stop during that returns `stopped`, the gates as they are. The status of the call stays its own.
 */
export async function afterPenCall(context: SkillContext, call: PenCall, result: Exclude<SkillResult, { status: "stopped" }>): Promise<SkillResult> {
  const { end, sent, notChecked } = call;
  if (end === "never_entered" || (end === "taken" && sent === null)) return result;
  const pick = context.pen?.() ?? null;
  const elsewhere = (pen: KnownPen): string | undefined => (pick === null || penKey(pen) === penKey(pick) ? undefined : `${penWords(pen)} at ${cellText(pen.gate)}`);
  const said = (clause: string) => ({ ...result, detail: `${result.detail}; ${clause}` });
  if (end === "taken") return said(`the gates of ${elsewhere(sent!.pen) ?? penWords(sent!.pen)} were not read: your body was taken over; ${penStep(sent!.pen, "build")} checks and shuts them`);
  const pens = await pensAfter(context, pick, sent?.pen ?? null);
  const first = pens[0];
  if (first === undefined) return result;
  if (end === "held") return said(`the gates of ${elsewhere(first) ?? penWords(first)} were not shut: the food may still be in your hand, so the animals would follow you out; put it away, then ${penStep(first, "build")} shuts them`);
  if (context.signal.aborted) return said(notChecked(first, elsewhere(first) ?? penWords(first)));
  let detail = result.detail;
  for (const pen of pens) {
    const gates = await gatesAfterVisit(context, pen, elsewhere(pen));
    if ("stopped" in gates) return { status: "stopped" };
    detail = `${detail}; ${gates.clause}`;
    if (sent === null || penKey(pen) !== penKey(sent.pen)) continue;
    const after = (await context.penCensus?.()) ?? { kind: "not_loaded" as const };
    if (context.signal.aborted) return { status: "stopped" };
    detail = `${detail}${fewerClause(sent.before, after, null, penWords(pen))}`;
  }
  return { ...result, detail };
}
