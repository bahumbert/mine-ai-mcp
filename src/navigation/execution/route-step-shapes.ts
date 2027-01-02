/** What the route executor reads of one planned step: its dig time, its mutation targets and its handoff. */
import type { NavigationBot } from "../bot.js";
import { type BlockMatcher, type PlannedOperation, type PlannedStep, stateMatcher } from "../movements/movement.js";
import { type BlockPosition, type WorldView, activationGroupAt, samePosition } from "../world/world.js";

/** The longest the body can take to dig a break operation from its state now (0 for any other operation, an unloaded block or a bot that cannot tell). */
export function longestDigTime(bot: NavigationBot, operation: PlannedOperation): number {
  return operation.kind === "break" ? (bot.longestBreakDurationMs?.(operation) ?? 0) : 0;
}

/** Track a whole activated passage or the single mutation and its falling column. */
export function mutationTargets(world: WorldView, step: PlannedStep, operation: Exclude<PlannedOperation, { kind: "move" }>, position: BlockPosition, before: BlockMatcher, after: BlockMatcher) {
  const activationGroup = operation.kind === "activate"
    ? activationGroupAt(world.blockAt(position.x, position.y, position.z), position)
    : null;
  if (operation.kind === "activate" && activationGroup) return step.effects.flatMap((effect) => {
    if (effect.kind !== "activate") return [];
    return activationGroupAt(world.blockAt(effect.position.x, effect.position.y, effect.position.z), effect.position) === activationGroup
      ? [{ position: effect.position, before: stateMatcher(effect.stateId), after }]
      : [];
  });
  return [{
    position, before, after,
    ...(operation.kind === "break" && operation.brings.length > 0 && { owned: [position, ...operation.brings] }),
  }];
}

export function canHandoffToInteraction(step: PlannedStep, next: PlannedStep | undefined): boolean {
  return Boolean(
    next &&
    (step.kind === "walk" || step.kind === "sprint") &&
    step.validArrivals.length === 1 &&
    samePosition(step.validArrivals[0]!, step.to) &&
    samePosition(step.to, next.from) &&
    next.operations.some((operation) => operation.kind !== "move"),
  );
}
