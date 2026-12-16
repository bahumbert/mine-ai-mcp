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

/**
 * The misses of one objective, by target. A walk that went its whole way and found nothing is a miss; a find clears its
 * target; a walk with no target or cut short counts nothing; the first walk whose report names a place for its target is
 * remembered, no miss (the model is sent there first), a later one is.
 */
export class Misses {
  private readonly searches = new Map<string, Search>();
  /** The targets whose first walk with a place named is past. */
  private readonly placed = new Set<string>();

  /** Notes one explore result (`ms`: how long its step took). */
  note(outcome: ExploreOutcome, ms: number): void {
    const { target } = outcome;
    if (target === null) return;
    if (outcome.found) {
      this.searches.delete(target);
      this.placed.delete(target);
      return;
    }
    if (!outcome.complete) return;
    if (outcome.known && !this.placed.has(target)) {
      this.placed.add(target);
      return;
    }
    const before = this.searches.get(target);
    this.searches.set(target, { target, label: outcome.label ?? target, times: (before?.times ?? 0) + 1, minutes: (before?.minutes ?? 0) + ms / MS_PER_MINUTE });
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
