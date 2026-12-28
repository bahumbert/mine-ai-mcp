// The warehouse jobs of the board (collaboration S3 D1: one warehouse a village): which bots build one now. A holder is of
// an asker's village when either one's land holds the other, so villages apart build each their own.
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
    const holds = (land: readonly string[], name: string) => land.some((member) => sameOwner(member, name));
    return this.holders.find((holder) => sameOwner(holder, asker))
      ?? this.holders.find((holder) => holds(this.membersOf(asker), holder) || holds(this.membersOf(holder), asker))
      ?? null;
  }
}
