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
 * The one rule of what an explore result counts as, for the misses of an objective and the last hour's searches alike
 * (spec 2026-12-16-l6-explore-enough D2, D3). A walk with no target, or cut short, counts nothing; a find clears its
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

/** How long a search is shown to the models, and a place named by a walk is remembered: the last hour. */
export const RECENT_SEARCH_MS = 60 * MS_PER_MINUTE;
/** The most targets shown. */
export const RECENT_SEARCH_TARGETS = 5;

/** One miss of the last hour: when its step ended (`monotonicNow()`) and the minutes it took. */
interface RecentMiss {
  readonly at: number;
  readonly minutes: number;
}

/**
 * The fruitless explores of the last hour, by target, across objectives and for orders and situations too: what the work
 * and goal prompts say the bot already searched for (spec 2026-12-16-l6-explore-enough D3). The rule of what counts is
 * {@link countExplore}, the one `Misses` uses; the first walk that names a place for a target is remembered for the hour.
 * Kept in memory only: a brain restart forgets it.
 */
export class RecentSearches {
  private readonly misses = new Map<string, { label: string; entries: RecentMiss[] }>();
  /** The targets whose first walk with a place named is past, and when. */
  private readonly placed = new Map<string, number>();

  /** Notes one explore result: `ms` is how long its step took, `now` when it ended. */
  note(outcome: ExploreOutcome, ms: number, now: number): void {
    this.forgetBefore(now);
    const count = countExplore(outcome, new Set(this.placed.keys()));
    if (count.kind === "found") {
      this.misses.delete(count.target);
      this.placed.delete(count.target);
    } else if (count.kind === "placed") {
      this.placed.set(count.target, now);
    } else if (count.kind === "missed") {
      const record = this.misses.get(count.target) ?? { label: count.label, entries: [] };
      record.label = count.label;
      record.entries.push({ at: now, minutes: ms / MS_PER_MINUTE });
      this.misses.set(count.target, record);
    }
  }

  /** The last hour's searches at `now`: at most five targets, the most minutes first. New objects: nothing changes through them. */
  view(now: number): readonly Search[] {
    const searches: Search[] = [];
    for (const [target, { label, entries }] of this.misses) {
      const recent = entries.filter(({ at }) => now - at <= RECENT_SEARCH_MS);
      if (recent.length > 0) searches.push({ target, label, times: recent.length, minutes: recent.reduce((sum, { minutes }) => sum + minutes, 0) });
    }
    return searches.sort((a, b) => b.minutes - a.minutes).slice(0, RECENT_SEARCH_TARGETS);
  }

  /** Drops what is more than an hour old at `now`, so the record never grows past what a bot can search in an hour. */
  private forgetBefore(now: number): void {
    for (const [target, record] of this.misses) {
      record.entries = record.entries.filter(({ at }) => now - at <= RECENT_SEARCH_MS);
      if (record.entries.length === 0) this.misses.delete(target);
    }
    for (const [target, at] of this.placed) if (now - at > RECENT_SEARCH_MS) this.placed.delete(target);
  }
}
