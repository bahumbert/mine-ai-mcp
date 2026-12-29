// The digs of a build the server did not confirm, one after another: past the limit the build ends.
import { DIG_NOT_CONFIRMED, UNCONFIRMED_DIG_LIMIT } from "../../../world/unconfirmed-digs.js";

export class UnconfirmedDigs {
  #row = 0;
  /** The blocks dug and placed when the last one was counted: a change since starts the row again. */
  #changes = 0;

  /** A dig failed with `reason`; `changes` is the blocks the build has seen dug or placed. */
  note(reason: string, changes: number): void {
    if (!reason.includes(DIG_NOT_CONFIRMED)) return;
    this.#row = changes === this.#changes ? this.#row + 1 : 1;
    this.#changes = changes;
  }

  /** Why no more digs are tried, else null. A block dug or placed after the last one counted clears it. */
  stop(changes: number): string | null {
    if (this.#row < UNCONFIRMED_DIG_LIMIT || changes !== this.#changes) return null;
    return `${DIG_NOT_CONFIRMED} ${this.#row} digs in a row were not confirmed by the server, so no more are tried: ` +
      `the blocks are still there. Work somewhere else.`;
  }
}
