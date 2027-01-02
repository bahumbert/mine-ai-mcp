// What it takes to pass a cell a movement needs clear: as it stands, by opening it, by digging it, or not at all.
import {
  isDry, isFalling, isHeadPassable, isLiquid, isPassable, isWater,
} from "../world/block-geometry.js";
import { type BlockObservation, type LoadedBlock, activationGroupAt, packKey } from "../world/world.js";
import type { MovementGenerationContext } from "./catalogue.js";
import { type Dig, priceExcavation, releasesLava } from "./excavation.js";
import { type CellRole, FEET, HEAD, NO_CELL } from "./expansion-cells.js";
import { canOccupyWater } from "./water-admission.js";

/** The cell as this expansion's overlay shows it. */
export function look(context: MovementGenerationContext, x: number, y: number, z: number): BlockObservation {
  return context.cells.look(x, y, z);
}

/** The cell as this expansion sees it, prepared once for a movement's feet and shared by every movement that needs it: its handle, or `NO_CELL`. */
export function prepareCell(x: number, y: number, z: number, context: MovementGenerationContext): number {
  return prepare(x, y, z, context, FEET);
}

/** The same cell, asked whether the bot's head and chest fit through it. */
export function prepareHeadCell(x: number, y: number, z: number, context: MovementGenerationContext): number {
  return prepare(x, y, z, context, HEAD);
}

/** The cell, or `NO_CELL` when it is one dig that would let lava in. */
export function unlessLava(context: MovementGenerationContext, cell: number, x: number, y: number, z: number): number {
  const cells = context.cells;
  if (cell === NO_CELL || !cells.cellDug(cell) || cells.cellColumn(cell) !== null) return cell;
  return releasesLava(context.view.blockAt, x, y, z) ? NO_CELL : cell;
}

function prepare(x: number, y: number, z: number, context: MovementGenerationContext, role: CellRole): number {
  const cells = context.cells;
  const slot = cells.prepareSlot(x, y, z);
  return cells.prepared(slot, role) ?? evaluateCell(x, y, z, context, role, slot);
}

/** Whether the cell may be passed as it stands: wading for water, the block's own geometry otherwise. */
function passableAs(
  role: CellRole,
  block: LoadedBlock,
  context: MovementGenerationContext,
  x: number,
  y: number,
  z: number,
) {
  if (isWater(block)) return canOccupyWater(context, x, role === FEET ? y : y - 1, z);
  return role === FEET ? isPassable(block) : isHeadPassable(block);
}

function evaluateCell(
  x: number,
  y: number,
  z: number,
  context: MovementGenerationContext,
  role: CellRole,
  slot: number,
): number {
  const cells = context.cells;
  const block = cells.lookSlot(slot, x, y, z);
  if (block.kind === "unloaded") return cells.refuse(slot, role);
  if (passableAs(role, block, context, x, y, z)) return cells.passable(slot, role, x, y, z, block.stateId);
  if (!cells.clearanceKnown(slot)) settleClearance(x, y, z, block, context, slot);
  return cells.viaClearance(slot, role);
}

/** Heuristic pillar plus re-dig at the removed block's price, not a refusal: arrivals are keyed by cell (P4-20, 2026-11-16). */
function undercutPrice(context: MovementGenerationContext, x: number, y: number, z: number, digTicks: number, digPenalty: number): number {
  const feet = context.state.node.feet;
  if (context.policy.allowDownward || (x === feet.x && y === feet.y - 1 && z === feet.z)) return 0;
  const key = packKey(x, y + 1, z);
  if (!context.protectedFeet?.has(key) && !context.routeFeet?.has(key)) return 0;
  return context.policy.movementTicks.pillar + context.policy.placementPenalty + digTicks + digPenalty;
}

/** Price each column member independently so shared digs keep the same cost. */
function priceColumnUndercuts(context: MovementGenerationContext, digs: readonly Dig[]): readonly Dig[] {
  let priced: Dig[] | undefined;
  for (let i = 0; i < digs.length; i++) {
    const dig = digs[i]!;
    const price = undercutPrice(context, dig.position.x, dig.position.y, dig.position.z, dig.expectedTicks, dig.penalty);
    if (price > 0) {
      priced ??= [...digs];
      priced[i] = { ...dig, penalty: dig.penalty + price };
    }
  }
  return priced ?? digs;
}

/**
 * Work out what it takes to pass a cell that cannot be passed as it stands,
 * and keep it in its slot: an activation, one dig, a falling column, or a
 * refusal. Asked once per solid cell an expansion touches, so it allocates
 * nothing for the common answer, one dig priced by what its state settles.
 */
function settleClearance(
  x: number,
  y: number,
  z: number,
  block: LoadedBlock,
  context: MovementGenerationContext,
  slot: number,
): void {
  const cells = context.cells;
  const policy = context.policy;
  if (isLiquid(block)) {
    cells.refuseClearance(slot);
    return;
  }
  if (block.traits.openable && policy.allowDoors) {
    cells.settleOpening(slot, x, y, z, block.stateId, activationGroupAt(block, { x, y, z }), 1);
    return;
  }
  if (!policy.allowDigging) {
    cells.refuseClearance(slot);
    return;
  }
  // What removing this cell releases from above. A fluid pours in and is not modelled, so it refuses, except the one dig
  // of a non-falling block that `opensUnderLiquid` allows. A falling column is different: Baritone charges its mining
  // time into the target's own cost (`getMiningDurationTicks` with `includeFalling` recurses upward) and mines through
  // it. Refusing instead makes every cell of a sand column unreachable, and a mining goal that names one can never be
  // satisfied.
  let top = y;
  for (;;) {
    const above = look(context, x, top + 1, z);
    if (!isDry(above)) {
      if (top === y && isLiquid(above) && !isFalling(block) && policy.opensUnderLiquid?.(x, y, z, context.view) === true) break;
      cells.refuseClearance(slot);
      return;
    }
    if (!isFalling(above)) break;
    top += 1;
  }
  if (top === y) {
    // Nearly every cell has nothing falling above it and is one dig, priced
    // from the block in hand by what its state settles. The rules that read
    // around the cell, the policy's and the lava beside it, are asked of the
    // digs search keeps, when a movement is settled.
    const evaluation = policy.priceBreak(block, x, y, z, context.view);
    if (evaluation.decision.kind === "prohibited") {
      cells.refuseClearance(slot);
      return;
    }
    const ticks = policy.digTimeEstimator.estimate(block, evaluation.tool, context.digContext);
    const penalty = evaluation.decision.kind === "penalized" ? evaluation.decision.cost : 0;
    cells.settleDig(
      slot,
      x,
      y,
      z,
      block.stateId,
      ticks,
      penalty + undercutPrice(context, x, y, z, ticks, penalty),
      evaluation.tool.itemType,
    );
    return;
  }
  // A column is priced top down, every dig of it confirmed where it is, and
  // the lava rule asked of its foot here: a column is rare.
  if (releasesLava(context.view.blockAt, x, y, z)) {
    cells.refuseClearance(slot);
    return;
  }
  const excavation = priceExcavation({
    world: context.view,
    policy,
    position: { x, y, z },
    digContext: context.digContext,
  });
  if (excavation.kind === "unavailable") {
    cells.refuseClearance(slot);
    return;
  }
  cells.settleColumn(slot, x, y, z, block.stateId, priceColumnUndercuts(context, excavation.digs));
}
