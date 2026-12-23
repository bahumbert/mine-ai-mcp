// What an objective's explores looked for and did not find (spec 2026-12-16-l6-explore-enough D2), read from each result's `ExploreOutcome`, never from its text.
import type { ExploreOutcome } from "../skills.ts";

/** The fruitless explores of one target: how many, the word sent last, and the minutes they took. */
export interface Search {
  readonly target: string;
  readonly label: string;
  readonly times: number;
  readonly minutes: number;
}

const MS_PER_MINUTE = 60_000;

/** What one explore result is to the search record of its target (see {@link countExplore}). */
export type ExploreCount =
  | { readonly kind: "none" }
  | { readonly kind: "found"; readonly target: string }
  /** The first walk that named a place for the target: the model is sent there first, so it is no miss. */
  | { readonly kind: "placed"; readonly target: string }
  | { readonly kind: "missed"; readonly target: string; readonly label: string };

/**
 * The one rule of what an explore result counts as, for the misses of an objective (spec 2026-12-16-l6-explore-enough D2).
 * A walk with no target, or cut short, counts nothing; a find clears its
 * target; a walk that went its whole way and found nothing is a miss, except the first one whose report names a place
 * for its target (`placed` holds the targets whose first such walk is past).
 */
export function countExplore(outcome: ExploreOutcome, placed: ReadonlySet<string>): ExploreCount {
  const { target } = outcome;
  if (target === null) return { kind: "none" };
  if (outcome.found) return { kind: "found", target };
  if (!outcome.complete) return { kind: "none" };
  if (outcome.known && !placed.has(target)) return { kind: "placed", target };
  return { kind: "missed", target, label: outcome.label ?? target };
}

/**
 * The misses of one objective, by target: what {@link countExplore} counts, kept until the objective ends.
 */
export class Misses {
  private readonly searches = new Map<string, Search>();
  /** The targets whose first walk with a place named is past. */
  private readonly placed = new Set<string>();

  /** Notes one explore result (`ms`: how long its step took). */
  note(outcome: ExploreOutcome, ms: number): void {
    const count = countExplore(outcome, this.placed);
    if (count.kind === "found") {
      this.searches.delete(count.target);
      this.placed.delete(count.target);
    } else if (count.kind === "placed") {
      this.placed.add(count.target);
    } else if (count.kind === "missed") {
      const before = this.searches.get(count.target);
      this.searches.set(count.target, { target: count.target, label: count.label, times: (before?.times ?? 0) + 1, minutes: (before?.minutes ?? 0) + ms / MS_PER_MINUTE });
    }
  }

  /** The target missed most (the most minutes among equals), or null when none is missed. A copy: the count is not changed through it. */
  worst(): Search | null {
    let worst: Search | null = null;
    for (const search of this.searches.values()) {
      if (worst === null || search.times > worst.times || (search.times === worst.times && search.minutes > worst.minutes)) worst = search;
    }
    return worst === null ? null : { ...worst };
  }
}
