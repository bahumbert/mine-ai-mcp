// pen-visit: what a step that went into the pen reads and says when it comes out: the census before, the gates after, the animals gone (plan 2026-12-19 l6-review-b-fixes Task 2).
import type { CensusAnswer } from "../agent/pen-census.ts";
import type { KnownPen, PenCensus } from "../memory.ts";
import type { SkillContext } from "../skills.ts";
import { penStep, penWords } from "./pen-note.ts";
import { shutGates } from "./pen-gates.ts";

/** The census of the pen read at once, before a step goes in; null when it cannot be read (not loaded, failed, no pen, or the context has no reader). */
export async function visitBefore(context: SkillContext): Promise<PenCensus | null> {
  const answer = await context.penCensus?.();
  return answer?.kind === "census" ? answer.census : null;
}

/** The clause of a gate that could not be shut, with the words of why (shared by the pen's step and a visit's clause). */
export const notShutClause = (text: string): string => `the gates of your pen could not be shut: ${text}`;

/** The clause of a bot that is still inside its pen after the walk out was refused (shared by the pen's step and a visit's clause). */
export const stillInsideClause = (text: string): string => `you are still inside your pen: ${text}`;

/** The pen's gates after a visit, as the clause the step's answer takes, or `stopped` when the signal aborted while they were shut. */
export async function gatesAfterVisit(context: SkillContext, pen: KnownPen): Promise<{ readonly stopped: true } | { readonly clause: string }> {
  const shut = await shutGates(context, pen);
  switch (shut.kind) {
    case "stopped": return { stopped: true };
    case "shut": return { clause: shut.stillInside === undefined ? "the gates of your pen read shut" : `the gates of your pen read shut; ${stillInsideClause(shut.stillInside)}` };
    case "unread": return { clause: `a gate of ${penWords(pen)} could not be read: ${penStep(pen, "build")} checks and shuts it` };
    case "failed": return { clause: notShutClause(shut.text) };
  }
}

/**
 * The animals that left the pen during a visit, as clauses for the answer: per kind of the census before, the fall of grown plus young,
 * less the `expected` count of its kind (the kills the step made); each kind with a fall left gives `; <n> <kind> left your pen`. A side of
 * the count that was not read says so and no number is claimed from the other.
 */
export function fewerClause(before: PenCensus | null, after: CensusAnswer, expected: { readonly animal: string; readonly count: number } | null): string {
  const unread = [...(before === null ? ["before"] : []), ...(after.kind === "census" ? [] : ["after"])];
  if (before === null || after.kind !== "census") return unread.map((side) => `; your pen could not be counted ${side} the visit`).join("");
  const herd = (entries: PenCensus["animals"], name: string): number => {
    const kind = entries.find((entry) => entry.name === name);
    return (kind?.adults ?? 0) + (kind?.young ?? 0);
  };
  return before.animals.flatMap((kind) => {
    const missing = herd(before.animals, kind.name) - herd(after.census.animals, kind.name) - (expected?.animal === kind.name ? expected.count : 0);
    return missing > 0 ? [`; ${missing} ${kind.name} left your pen`] : [];
  }).join("");
}
