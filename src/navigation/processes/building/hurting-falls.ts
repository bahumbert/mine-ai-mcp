/** How far a build's own digs may let the body fall: a fall that hurts is its last resort, never one under the critical health. */
import type { Bot } from "mineflayer";
import { readCriticalHealth } from "../../../survival/state/combat-policy.js";
import type { BlockPosition } from "../../index.js";
import { DEFAULT_MAXIMUM_DROP } from "../../mineflayer/movement-policy.js";
import { breakWouldHurtByFall, floorBesideStrands, standsOverDropOnlyOn } from "../../world/body-support.js";
import type { Position3, WorldView } from "../../world/world.js";
import { digsClear, TARGET_KINDS, type BuildCell,type BuildCellState } from "./build-cell.js";
import { keyOf } from "./build-enclosure.js";
import type { BuildProgress, BuildRequest, BuildTargeting } from "./build-process.js";

type States = ReadonlyMap<number, BuildCellState>;

/** The work left when the falls were allowed (each cell's kind), and what tells later that a fall was taken. */
interface Allowed {
  readonly work: ReadonlyMap<number, BuildCellState["kind"]>;
  readonly dug: number;
  /** The highest the feet have been since. */
  highest: number;
}

const workIn = (states: States) => new Map([...states].filter(([, { kind }]) => TARGET_KINDS.has(kind)).map(([key, { kind }]) => [key, kind]));

/**
 * When one build request may take a fall that hurts: only once nothing else is left to do (`allowHurtingFalls`), and until
 * other work appears or such a fall was taken. Kept across the attempts a reflex cuts the request into.
 */
export class HurtingFalls {
  /** The cells whose dig was held back for its fall alone. */
  readonly #withheld = new Set<number>();
  #allowed: Allowed | null = null;
  /** The blocks placed and dug when the falls were last allowed: without new work they are not allowed again. */
  #allowedAt = -1;

  get allowed(): boolean {
    return this.#allowed !== null;
  }

  withhold(key: number): void {
    this.#withheld.add(key);
  }

  /** The cells to give another look, once for each block placed or dug. */
  take(done: number): readonly number[] {
    if (this.#allowedAt === done) return [];
    const cells = [...this.#withheld];
    this.#withheld.clear();
    if (cells.length > 0) this.#allowedAt = done;
    return cells;
  }

  allow(states: States, dug: number, feetY: number): void {
    this.#allowed = { work: workIn(states), dug, highest: feetY };
  }

  /**
   * Whether a fall was taken since the falls were allowed: that ends the allowance (its damage is told only later), and
   * the cells no route reached from up there are looked at again from where the body landed.
   */
  landed({ dug, refused }: BuildProgress, feetY: number): boolean {
    const allowed = this.#allowed;
    if (allowed === null) return false;
    allowed.highest = Math.max(allowed.highest, feetY);
    if (dug === allowed.dug || feetY >= allowed.highest - DEFAULT_MAXIMUM_DROP) return false;
    this.#allowed = null;
    for (const [key, { cause }] of refused) if (cause === "route") refused.delete(key);
    return true;
  }

  /** Other work than what was left when the falls were allowed ends the allowance. */
  look(states: States): void {
    const work = this.#allowed?.work;
    if (work !== undefined && [...workIn(states)].some(([key, kind]) => work.get(key) !== kind)) this.#allowed = null;
  }
}

/**
 * Where a build would end short: true when it goes on, since digs held back for their fall alone may now be done, or such a
 * fall has just brought the body to other work.
 */
export function allowHurtingFalls(bot: Bot, targeting: BuildTargeting): boolean {
  const { progress } = targeting;
  if (progress.falls.landed(progress, bot.entity.position.y)) {
    targeting.refresh();
    if (targeting.targets().length > 0) return true;
  }
  const cells = progress.falls.take(progress.placed + progress.dug);
  // A refusal with another cause (a protected cell, a dig the server denied) stands.
  for (const key of cells) if (progress.refused.get(key)?.cause === "route") progress.refused.delete(key);
  targeting.refresh();
  const states = targeting.states();
  if (!cells.some((key) => states.get(key)?.kind === "diggable")) return false;
  progress.falls.allow(states, progress.dug, bot.entity.position.y);
  return true;
}

/** One dig a build asks about, from a place the body stands or may stand. */
export interface FallQuestion {
  readonly bot: Bot;
  readonly cell: BlockPosition;
  readonly standing: Position3;
  readonly read: WorldView["blockAt"];
  readonly progress: BuildProgress;
  readonly takingDown: BuildRequest["takingDown"];
  readonly mayDig: (cell: BlockPosition) => boolean;
  /** The request's own cell there. */
  readonly cellAt: (cell: BlockPosition) => BuildCell | undefined;
}

/** Whether the body falls more than `drop` by this dig, or a take-down would cut its own way back over such a fall. */
function fallsPast({ bot, cell, standing, read, takingDown }: FallQuestion, drop: number, dropByDig = drop): boolean {
  const world = { blockAt: read };
  if (breakWouldHurtByFall(world, standing, cell, dropByDig)) return true;
  if (!takingDown?.cells.has(keyOf(cell))) return false;
  return standsOverDropOnlyOn(world, standing, (at) => takingDown.placed.has(keyOf(at)), drop, bot.entity.position.y);
}

/** Whether a floor beside the body, that the build does not take away itself, would leave it up there. */
function strands({ cell, standing, read, progress, takingDown, mayDig, cellAt }: FallQuestion): boolean {
  const scaffold = takingDown?.placed ?? progress.scaffold;
  const comesDown = (at: BlockPosition) => {
    const own = cellAt(at);
    return scaffold.has(keyOf(at)) || (own !== undefined && digsClear(own));
  };
  return floorBesideStrands(standing, cell, DEFAULT_MAXIMUM_DROP, read, mayDig, comesDown);
}

/**
 * Whether a dig is `free` to do for its fall, `withheld` until nothing else is left, or `refused`. The game takes one
 * health for each block fallen past the safe drop, so the longest fall leaves the critical health. Beside a floor with no
 * way down it is free at once: the body would step there, dig from it and be left on it.
 */
export function fallOfDig(question: FallQuestion): "free" | "withheld" | "refused" {
  const { bot, cell, standing, progress } = question;
  if (!fallsPast(question, DEFAULT_MAXIMUM_DROP)) return "free";
  // A body in the air is already falling: how far in all shows once it has landed.
  if (standing === bot.entity.position && !bot.entity.onGround) return "refused";
  const longest = DEFAULT_MAXIMUM_DROP + Math.max(0, Math.floor(bot.health - readCriticalHealth(bot)));
  // The fall counts from the feet, which stand higher than the dug block through the sand on it.
  const above = Math.max(0, Math.ceil(standing.y) - 1 - cell.y);
  if (fallsPast(question, longest, Math.max(DEFAULT_MAXIMUM_DROP, longest - above))) return "refused";
  return progress.falls.allowed || strands(question) ? "free" : "withheld";
}
