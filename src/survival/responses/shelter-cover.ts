// The cover toward the shooters (D1 of spec 2026-12-28-fix-hide-danger-recover-a1): before the shaft is dug, the side of
// the side that faces a visible shooter gets its blocks at feet and head height. The pit then has walls on that side, and
// the ring of the shelter stays a shaft (`ringWalled` in `shelter-build.ts` does not count these blocks).
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { ResponseContext } from "../control/combat/context.js";
import { inDefensiveContact } from "../perception/combat/contact.js";
import { isRangedAttacker } from "../perception/combat/observations.js";
import { isThreat } from "../perception/combat/threats.js";
import { protects } from "../positioning/combat/build-protection.js";
import { entityDimensions } from "../../world/entity-dimensions.js";
import { shooterSeesBody } from "../../world/entity-geometry.js";
import { hasExposedBody } from "../../world/entity-visibility.js";
import { findPlacementSupport, isReplaceableForPlacement } from "../../world/index.js";
import { constructionChanged, sealShelterCell, type ShelterBuild, type StepEnd } from "./shelter-build.js";
import { type Entity, shelterFeet, shelterIntruder } from "./shelter-cells.js";

const UP = new Vec3(0, 1, 0);

/** One side the cover takes, and the shooter that asked for it. */
export interface CoverPick {
  readonly side: Vec3;
  readonly shooter: Entity;
}

/** The shooters in view at the start of a step (a threat, a ranged attacker, its body exposed), nearest first, by id. */
export function shootersInView(bot: Bot, context: ResponseContext): string[] {
  const shooters: { id: string; distance: number }[] = [];
  for (const id in bot.entities) {
    const entity = bot.entities[id];
    if (!entity || !isThreat(bot, entity, context) || !isRangedAttacker(bot, entity) || !hasExposedBody(bot, entity)) continue;
    shooters.push({ id, distance: bot.entity.position.distanceTo(entity.position) });
  }
  return shooters.sort((a, b) => a.distance - b.distance).map((shooter) => shooter.id);
}

/**
 * The next side to cover, from the shooters the step read (`shootersInView`), nearest first. A shooter counts while it is
 * still a threat and the line from its eye to the body's middle leaves the body's column at a height between the feet and
 * the head (`countsAtBody`): the side is the one that line leaves by, along the dominant horizontal axis. When that side is
 * taken already and stands, the side on the other axis (toward the shooter's offset, none for a zero offset) is next, while
 * the shooter still sees the body. A side in `taken` is never returned twice. `blockNames` limits which standing blocks count.
 */
export function shooterSides(bot: Bot, context: ResponseContext, shooters: readonly string[], taken: ReadonlySet<string>,
  blockNames?: readonly string[]): CoverPick | null {
  for (const id of shooters) {
    const entity = bot.entities[id];
    if (!entity || !isThreat(bot, entity, context) || !isRangedAttacker(bot, entity)) continue;
    const delta = entity.position.minus(bot.entity.position);
    if (delta.x === 0 && delta.z === 0) continue;
    if (!countsAtBody(bot, entity, delta)) continue;
    const { dominant, other } = sidesOf(delta);
    if (!taken.has(sideKey(dominant))) return { side: dominant, shooter: entity };
    if (other && !taken.has(sideKey(other)) && sideStands(bot, shelterFeet(bot), dominant, blockNames) && seesBody(bot, entity)) {
      return { side: other, shooter: entity };
    }
  }
  return null;
}

/**
 * Put the cover blocks of the sides `shooterSides` returns, within `budget` blocks, before the shaft is dug. A side is built
 * only when all its missing cells fit the budget; a side with a cell that cannot take a block is skipped. `center` runs once
 * before a side is built. `stopped` is the construction's own stop check (the hazard, the deadline, a liquid, a ban), read
 * before each cell: its end is the end of the hide. Ends with null when no side is left or the step stops (a melee threat
 * in contact, a threat inside the shelter, a failed placement: its refusal is not the hide's refusal, so the record is put
 * back), with the `stopped` end, or with "again" when the body moved.
 */
export async function coverShooters(
  build: ShelterBuild,
  feet: Vec3,
  budget: number,
  center: () => Promise<StepEnd | null>,
  stopped: () => StepEnd | null,
): Promise<StepEnd | null> {
  const { bot, options } = build;
  const refusal = build.refusal;
  const firstRefusal = build.firstPlacementRefusal;
  const shooters = shootersInView(bot, options.threatContext);
  const taken = new Set<string>();
  let left = budget;
  for (;;) {
    options.signal.throwIfAborted();
    const pick = shooterSides(bot, options.threatContext, shooters, taken, options.blockNames);
    if (!pick) return null;
    taken.add(sideKey(pick.side));
    const missing = missingCells(bot, feet, pick.side, options.blockNames);
    if (!missing || missing.length === 0 || missing.length > left) continue;
    if (mobAtHand(bot, options.threatContext)) return null;
    const centred = await center();
    if (centred) return centred === "again" ? "again" : null;
    for (const cell of missing) {
      if (mobAtHand(bot, options.threatContext)) return null;
      const halted = stopped();
      if (halted) return halted;
      if (constructionChanged(build, feet)) return "again";
      if (protects(bot.blockAt(cell), options.blockNames)) continue; // filled since the side was read
      const placed = await sealShelterCell(build, cell);
      if (!placed) {
        build.refusal = refusal;
        build.firstPlacementRefusal = firstRefusal;
      }
      // A placement that reports failure may still have left its block (consumption not seen): that block is cover.
      if (placed || protects(bot.blockAt(cell), options.blockNames)) {
        build.walled += 1;
        build.covered = (build.covered ?? 0) + 1;
        left -= 1;
      }
      if (!placed) return null;
    }
  }
}

/** The cells of a side still to place, feet cell first; null when the side cannot take them (a cell that is not replaceable, or a feet cell with no support). */
function missingCells(bot: Bot, feet: Vec3, side: Vec3, blockNames?: readonly string[]): Vec3[] | null {
  const feetCell = feet.plus(side);
  const missing: Vec3[] = [];
  for (const cell of [feetCell, feetCell.plus(UP)]) {
    const block = bot.blockAt(cell);
    if (protects(block, blockNames)) continue;
    if (!isReplaceableForPlacement(block, bot.version)) return null;
    missing.push(cell);
  }
  if (missing.some((cell) => cell.equals(feetCell)) && !findPlacementSupport(bot, feetCell)) return null;
  return missing;
}

/** Whether both cells of a side (feet, then head) are full protection blocks, of `blockNames` when given. */
function sideStands(bot: Bot, feet: Vec3, side: Vec3, blockNames?: readonly string[]): boolean {
  const feetCell = feet.plus(side);
  return protects(bot.blockAt(feetCell), blockNames) && protects(bot.blockAt(feetCell.plus(UP)), blockNames);
}

/**
 * Whether the line from the shooter's eye to the body's middle, read at the column's edge along the dominant axis, lies
 * between the feet and the head. The horizontal distance to that edge is half a block from the middle.
 */
function countsAtBody(bot: Bot, entity: Entity, delta: Vec3): boolean {
  const middle = bot.entity.height / 2;
  const eyeY = entity.position.y + entityDimensions(bot, entity).height * 0.85;
  const reach = Math.min(1, 0.5 / Math.max(Math.abs(delta.x), Math.abs(delta.z)));
  const height = middle + (eyeY - bot.entity.position.y - middle) * reach;
  return height >= 0 && height < 2;
}

function seesBody(bot: Bot, entity: Entity): boolean {
  const { width, height } = entityDimensions(bot, entity);
  return shooterSeesBody(bot.world, { position: entity.position, width, height }, {
    position: bot.entity.position,
    width: bot.entity.width,
    height: bot.entity.height,
  });
}

/**
 * A threat inside the shelter, or a melee threat in contact with the body: the cover is not built beside it, and the body
 * is not steered to build it (the contact defence runs first).
 */
function mobAtHand(bot: Bot, context: ResponseContext): boolean {
  if (shelterIntruder(bot, context)) return true;
  for (const id in bot.entities) {
    const entity = bot.entities[id];
    if (!entity || !isThreat(bot, entity, context) || isRangedAttacker(bot, entity)) continue;
    if (inDefensiveContact(bot, entity)) return true;
  }
  return false;
}

/** The side along the offset's dominant horizontal axis, and the side on the other axis (null when the offset has none). */
function sidesOf(delta: Vec3): { dominant: Vec3; other: Vec3 | null } {
  if (Math.abs(delta.x) >= Math.abs(delta.z)) {
    return { dominant: new Vec3(sign(delta.x), 0, 0), other: delta.z !== 0 ? new Vec3(0, 0, sign(delta.z)) : null };
  }
  return { dominant: new Vec3(0, 0, sign(delta.z)), other: delta.x !== 0 ? new Vec3(sign(delta.x), 0, 0) : null };
}

function sign(value: number): number {
  return value >= 0 ? 1 : -1;
}

function sideKey(side: Vec3): string {
  return `${side.x},${side.z}`;
}
