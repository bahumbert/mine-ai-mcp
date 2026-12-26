/**
 * Where a build's body works a cell from. The route's goal judges every standing cell from its centre, so the bot's own
 * cell and the others can never disagree (a walk to and fro between two of them, run 64). A body resting off that centre
 * is walked there, and a standing cell that still serves nothing is no goal for that block while nothing changes.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { cellKey } from "../../../utils/index.js";
import type { Goal } from "../../goals/goal.js";
import { setSneaking } from "../../mineflayer/sneak.js";
import { centerBodyOnCell } from "../../steering/local-steering.js";
import { navigationFeet } from "../../world/block-geometry.js";
import type { BlockPosition } from "../../world/world.js";
import { feetOf } from "./build-enclosure.js";
import { placementRevision } from "./build-placement-goal.js";
import type { BuildCell } from "./build-cell.js";
import type { BuildRequest, BuildTargeting } from "./build-process.js";
import { reachGoal } from "./build-reach.js";

/** A horizontal move inside a cell that makes another walk to its centre worth trying. */
const PLACE_CHANGED = 0.05;

function centreOf({ x, y, z }: BlockPosition) {
  return { x: x + 0.5, y, z: z + 0.5 };
}

interface Missed {
  readonly stand: BlockPosition;
  /** The states of the cells from the eye and feet to the block, as they were. */
  readonly blocks: string;
  /** Where in the cell the body stood. */
  readonly x: number;
  readonly z: number;
}

/**
 * The standing cells the body stood in and could not work a block from, though the cell's centre said it could. Such a
 * cell is no goal for that block until the block or a block between changes (`has`): a walk through it again must not
 * make it one, or a wide floor is walked without end. The body resting elsewhere in it is worth another walk to the
 * centre from there (`triedFrom`).
 */
export class MissedStances {
  readonly #missed = new Map<string, Map<string, Missed>>();
  readonly #seen = new Set<string>();

  constructor(private readonly bot: Bot) {}

  /** The (block, standing cell) pairs ever missed: a new one is the build's progress, as it changes what is tried next. */
  get count(): number {
    return this.#seen.size;
  }

  add(target: BlockPosition, stand: BlockPosition): void {
    const block = cellKey(target);
    const pairs = this.#missed.get(block) ?? new Map<string, Missed>();
    this.#missed.set(block, pairs);
    const { x, z } = this.bot.entity.position;
    pairs.set(cellKey(stand), { stand, blocks: this.#between(target, stand), x, z });
    this.#seen.add(`${block} ${cellKey(stand)}`);
  }

  has(target: BlockPosition, stand: BlockPosition): boolean {
    const pairs = this.#missed.get(cellKey(target));
    const missed = pairs?.get(cellKey(stand));
    if (missed === undefined) return false;
    if (missed.blocks === this.#between(target, stand)) return true;
    pairs!.delete(cellKey(stand));
    return false;
  }

  /** Whether a walk to this cell's centre already failed from where the body stands in it now. */
  triedFrom(target: BlockPosition, stand: BlockPosition): boolean {
    if (!this.has(target, stand)) return false;
    const missed = this.#missed.get(cellKey(target))!.get(cellKey(stand))!;
    const { position } = this.bot.entity;
    return Math.hypot(position.x - missed.x, position.z - missed.z) <= PLACE_CHANGED;
  }

  /** `reason` a block is given up for, led by where it could not be worked from when that is so. */
  told(target: BlockPosition, reason: string): string {
    const last = [...(this.#missed.get(cellKey(target))?.values() ?? [])].at(-1);
    if (last === undefined) return reason;
    const { x, y, z } = last.stand;
    return `the bot stood at ${x}, ${y}, ${z} and could not work it from there, and the way to another place failed: ${reason}; clear room to stand on another side of it`;
  }

  /** The states of the box that holds the eye's cell, the feet's and the block: what a ray between them crosses. */
  #between(target: BlockPosition, stand: BlockPosition): string {
    const states: number[] = [];
    const span = (...values: number[]) => ({ from: Math.min(...values), to: Math.max(...values) });
    const x = span(stand.x, target.x);
    const y = span(stand.y, stand.y + 1, target.y);
    const z = span(stand.z, target.z);
    for (let atX = x.from; atX <= x.to; atX += 1)
      for (let atY = y.from; atY <= y.to; atY += 1)
        for (let atZ = z.from; atZ <= z.to; atZ += 1) states.push(this.bot.blockAt(new Vec3(atX, atY, atZ))?.stateId ?? -1);
    return states.join();
  }
}

/** The route's goal for one workable cell: within reach, and for a dig or a placement workable from the cell's centre. */
export function workGoal(targeting: BuildTargeting, target: BuildCell, range: number): Goal {
  const approach = reachGoal(target.position, range);
  return {
    resolve: (observation) => {
      const spatial = approach.resolve(observation);
      if (spatial.kind === "invalid") return spatial;
      const { kind } = targeting.stateOf(target);
      if (kind !== "placeable" && kind !== "diggable") return spatial;
      // A body in the air or on a ladder is not where its cell's centre says: its own cell is an arrival only if the block
      // is workable from where the body is. So the route waits for the landing, or climbs to another cell.
      const offFloor = observation.stance === "airborne" || observation.stance === "climbing";
      const unrested = offFloor ? cellKey(navigationFeet(observation.position, false)) : null;
      return {
        ...spatial,
        revision: kind === "placeable" ? placementRevision(spatial.revision, observation, target.position) : `visible-dig:${spatial.revision}`,
        isSatisfied: (node, world) =>
          (cellKey(node.feet) !== unrested || targeting.canWorkFrom(target, observation.position)) &&
          spatial.isSatisfied(node, world) &&
          targeting.canWorkFrom(target, centreOf(node.feet)) &&
          !targeting.missed.has(target.position, node.feet),
      };
    },
  };
}

/**
 * Nothing is workable from where the body is, yet from the centre of its cell something is: the route's goal judged the
 * stance there, so the body walks to it. A stance that still serves nothing is recorded (`MissedStances`). True when a
 * cell became workable.
 */
export async function centreToWork(bot: Bot, request: BuildRequest, targeting: BuildTargeting, signal?: AbortSignal): Promise<boolean> {
  const stand = feetOf(bot);
  const centre = centreOf(stand);
  const served = targeting.targets().filter((cell) =>
    targeting.reaches(cell.position) && targeting.canWorkFrom(cell, centre) &&
    !targeting.canWorkFrom(cell, bot.entity.position) && !targeting.missed.triedFrom(cell.position, stand));
  const swimming = (bot.entity as { isInWater?: boolean }).isInWater === true;
  // In the air the body is not where it will rest: nothing is judged there.
  if (served.length === 0 || !(bot.entity.onGround || swimming)) return false;
  const workable = () => served.some((cell) => targeting.canWorkFrom(cell, bot.entity.position));
  const stop = AbortSignal.any([signal, request.stopSignal].filter((one) => one !== undefined));
  const sneaked = bot.getControlState("sneak");
  // Sneaking, so that each push moves the body a short step and the centre is not overshot. In water sneak sinks.
  if (!swimming) setSneaking(bot, true);
  try {
    await centerBodyOnCell(bot, stand, stop, workable);
  } catch (error) {
    signal?.throwIfAborted();
    if (!request.stopSignal?.aborted) throw error;
    return false;
  } finally {
    if (!swimming) setSneaking(bot, sneaked);
  }
  if (workable()) return true;
  for (const cell of served) targeting.missed.add(cell.position, stand);
  return false;
}
