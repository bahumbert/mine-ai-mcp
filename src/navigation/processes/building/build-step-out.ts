/** Whether a build's steps out of its structure get anywhere: the idle count and the stop reason of a cycle that does not. */
import type { BuildTargeting } from "./build-process.js";

/**
 * The step outs of one build attempt. A step out is no progress when it left the bot where it was, or when nothing was
 * placed, dug or refused since the attempt's previous one: the next pass routes in, reads the structure the same way
 * (sealed in, or stood in a cell) and steps out again (pf5 try 3: every ~6 s for 5 minutes).
 */
export class StepOutWatch {
  #progressAtLastExit: number | undefined;
  #standing = false;
  #sealing = 0;

  /** What sends the bot out, read from where it stands now: the outside stance's reading comes later and differs. */
  begin(targeting: BuildTargeting): void {
    this.#standing = targeting.standingInStructure();
    this.#sealing = [...targeting.states().values()].filter(({ kind }) => kind === "would_enclose").length;
  }

  /** The idle count after a step out that ended with the work done so far at `passProgress`. */
  idleAfter(passProgress: number, moved: boolean, idlePasses: number): number {
    const changed = passProgress !== this.#progressAtLastExit;
    this.#progressAtLastExit = passProgress;
    return moved && changed ? 0 : idlePasses + 1;
  }

  /** Why the build ends when the idle count is reached after a step out that did (`moved`) or did not move the bot. */
  stopReason(moved: boolean): string {
    if (!moved) return "could not step out of the structure: the way out leaves it where it stands";
    if (this.#standing) return "stepping out and back changed nothing: the route stands the bot in a cell the structure needs";
    const cells = `${this.#sealing} cell${this.#sealing === 1 ? "" : "s"}`;
    return `stepping out and back changed nothing: ${cells} would seal the bot in from where the route stands it`;
  }
}
