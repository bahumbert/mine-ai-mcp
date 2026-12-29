// The digs of a leveling the server did not confirm: in a row over its layers, past the limit it ends.
import { DIG_NOT_CONFIRMED, UNCONFIRMED_DIG_LIMIT } from "#src/world/unconfirmed-digs.ts";
import { refusedWith } from "./structure-audit.ts";

export class UnconfirmedLayers {
  /** Cells refused for want of a confirmation since the last layer that changed a block. */
  #row = 0;
  /** Such cells in all. */
  total = 0;

  /** A layer that went through. */
  confirmed(): void {
    this.#row = 0;
  }

  /** A layer that left cells refused: why the leveling ends, when too many in a row went unconfirmed, else null. */
  note(result: Readonly<Record<string, unknown>> | undefined): string | null {
    const { count, changed } = refusedWith(result, DIG_NOT_CONFIRMED);
    this.total += count;
    this.#row = changed ? 0 : this.#row + count;
    return this.#row < UNCONFIRMED_DIG_LIMIT ? null : this.reason();
  }

  /** Why the leveling failed for want of confirmations. */
  reason(): string {
    return `${DIG_NOT_CONFIRMED} the server confirmed none of the last ${this.#row} digs, so no more are tried: the blocks are still there. Choose another place.`;
  }

  /** The unconfirmed cells among those a finished leveling left, as its answer says them. */
  clause(): string {
    return this.total === 0 ? "" : `; ${this.total} of them the server did not confirm: ${DIG_NOT_CONFIRMED}`;
  }
}
