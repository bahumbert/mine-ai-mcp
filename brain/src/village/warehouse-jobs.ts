// The warehouse jobs of the board (collaboration S3 D1: one warehouse a village): which bots build one now. A holder is of
// an asker's village when their lands lead to a member of both, so villages apart build each their own.
import { sameOwner } from "../../../src/world/plots.ts";

export class WarehouseJobs {
  private readonly holders: string[] = [];

  /** `membersOf`: the members a bot's land holds, itself included. */
  constructor(private readonly membersOf: (name: string) => readonly string[]) {}

  /** Takes the job of `by`'s village, at once (no await between the look and the take). False while another holds it. */
  take(by: string): boolean {
    const holder = this.of(by);
    if (holder === null) this.holders.push(by);
    return holder === null || sameOwner(holder, by);
  }

  /** Ends the job `by` holds; another holder keeps its own. */
  end(by: string): void {
    const at = this.holders.findIndex((holder) => sameOwner(holder, by));
    if (at !== -1) this.holders.splice(at, 1);
  }

  /** The bot that holds the job of `asker`'s village (itself before another), or null. */
  of(asker: string): string | null {
    const own = this.holders.find((holder) => sameOwner(holder, asker));
    if (own !== undefined) return own;
    const village = this.villageOf(asker);
    return this.holders.find((holder) => [...this.villageOf(holder)].some((member) => village.has(member))) ?? null;
  }

  /** `name` and every member its land leads to, member by member (lower case): two bots whose sets meet are of one village. */
  private villageOf(name: string): ReadonlySet<string> {
    const found = new Set([name.toLowerCase()]);
    // A set iterates what is added while it is walked, each name once.
    for (const member of found) for (const next of this.membersOf(member)) found.add(next.toLowerCase());
    return found;
  }
}
