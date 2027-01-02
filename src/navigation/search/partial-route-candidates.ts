// Where a search would walk if it had to stop now: one candidate node per appetite for spending.
import type { PartialRouteCheckpoint } from "./search-result.js";
import type { NodeStore } from "./node-store.js";

/** A node index that names no node: the root has no parent, and a search may have no goal node yet. */
export const NO_NODE = -1;

const PROGRESS_COEFFICIENTS = [1.5, 2, 2.5, 3, 4, 5, 10] as const;
/**
 * How far a partial route must carry the bot before it is worth committing.
 *
 * Baritone's `AbstractNodeCostSearch.MIN_DIST_PATH`, also five. Its `bestSoFar`
 * walks the coefficient family and returns the first node that has travelled
 * this far, giving up entirely rather than hand back a path that barely moves.
 * The lowest-heuristic node is where that matters here: it is regularly one
 * step toward a target it cannot actually reach, and committing to it spends a
 * movement to arrive somewhere no better.
 */
export const MINIMUM_PARTIAL_ROUTE_BLOCKS = 5;

export interface ProgressSelection {
  readonly node: number;
  readonly selectedBy: PartialRouteCheckpoint["selectedBy"];
  /** Whether the node cleared `MINIMUM_PARTIAL_ROUTE_BLOCKS` of displacement. */
  readonly travelled: boolean;
}

/**
 * The best node seen for one appetite for spending.
 *
 * A node scores `progress + cost / coefficient`. A small coefficient charges
 * the cost nearly in full, so the slot holds a node that got nearer the goal
 * cheaply; a large one barely charges it, so the slot holds whatever is
 * nearest the goal at almost any price.
 */
interface Candidate {
  readonly coefficient: number;
  node: number;
  score: number;
}

/**
 * Where the search would walk if it had to stop now.
 *
 * One candidate per coefficient, strict to permissive, plus the nearest node
 * at any price for the diagnostics. Selection prefers the strictest candidate
 * that has actually gone somewhere: at least `MINIMUM_PARTIAL_ROUTE_BLOCKS`
 * from the start. The first time any candidate has, the search has a
 * fallback and stays that way; that is Baritone's `failing` flag turning off,
 * and it is what lets the short primary timeout apply.
 */
export class PartialRouteCandidates {
  readonly #store: NodeStore;
  readonly #candidates: readonly Candidate[];
  /** The nearest node by progress alone, whatever it cost: the limit of the family. */
  #nearest = NO_NODE;
  #nearestHeuristic = Number.POSITIVE_INFINITY;
  /** The best node by the most permissive score, kept even when it never beat the root, so a checkpoint can say how far short it fell. */
  #mostPermissive: { readonly node: number; readonly score: number } | null = null;
  #hasTravelled = false;

  constructor(
    store: NodeStore,
    readonly root: number,
  ) {
    this.#store = store;
    const estimate = store.progress[root]!;
    this.#candidates = PROGRESS_COEFFICIENTS.map((coefficient) => ({ coefficient, node: root, score: estimate }));
  }

  consider(node: number): void {
    const heuristic = this.#store.progress[node]!;
    const cost = this.#store.cost[node]!;
    if (heuristic < this.#nearestHeuristic) {
      this.#nearest = node;
      this.#nearestHeuristic = heuristic;
    }
    const permissiveScore = heuristic + cost / this.#candidates[this.#candidates.length - 1]!.coefficient;
    if (permissiveScore < (this.#mostPermissive?.score ?? Number.POSITIVE_INFINITY)) {
      this.#mostPermissive = { node, score: permissiveScore };
    }
    for (const candidate of this.#candidates) {
      const score = heuristic + cost / candidate.coefficient;
      if (score >= candidate.score) continue;
      candidate.score = score;
      candidate.node = node;
      if (!this.#hasTravelled && this.travelled(node)) this.#hasTravelled = true;
    }
  }

  /** Whether some candidate has ever gone far enough to be worth walking to. */
  get hasTravelled(): boolean {
    return this.#hasTravelled;
  }

  /** Whether the node is at least `MINIMUM_PARTIAL_ROUTE_BLOCKS` from where the search started. */
  travelled(node: number): boolean {
    const from = this.#store.feet(this.root);
    const to = this.#store.feet(node);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    return dx * dx + dy * dy + dz * dz >= MINIMUM_PARTIAL_ROUTE_BLOCKS ** 2;
  }

  /** The goal if reached; else the strictest travelled candidate; else the strictest that moved; else `closest`. */
  select(goal: number, closest: number): ProgressSelection {
    if (goal !== NO_NODE) return { node: goal, selectedBy: "goal", travelled: true };
    const moved = (candidate: Candidate) => this.#store.parent[candidate.node] !== NO_NODE;
    const travelled = this.#candidates.find((candidate) => moved(candidate) && this.travelled(candidate.node));
    if (travelled) return { node: travelled.node, selectedBy: "long_progress", travelled: true };
    const first = this.#candidates.find(moved);
    if (first) return { node: first.node, selectedBy: "progress", travelled: this.travelled(first.node) };
    return { node: closest, selectedBy: "closest", travelled: this.travelled(closest) };
  }

  get nearest(): number {
    return this.#nearest;
  }

  /** The best node by the most permissive score, and the coefficient it was scored with. */
  get mostPermissive(): Candidate | null {
    const seen = this.#mostPermissive;
    return seen && { coefficient: this.#candidates[this.#candidates.length - 1]!.coefficient, ...seen };
  }
}
