import type { Bot } from "mineflayer";
import { waterAtOf, type NavigationRuntime } from "../../../navigation/index.js";
import { isClimbable, isSafeSupport, navigationFeet } from "../../../navigation/world/block-geometry.js";
import type { Position3 } from "../../../utils/index.js";
import { dragonDanger } from "../../../world/dragon-hazards.js";
import { isBurning, isInLava } from "../../perception/body.js";
import { incomingFireball } from "../../perception/combat/fireball.js";
import { incomingShieldProjectiles } from "../../perception/combat/shield-projectiles.js";
import { HOSTILE_OBSERVATION_RANGE, observeExposedAvoidanceContact } from "../../perception/combat/threats.js";
import { combatDecisionEvidence, decideCombatResponse } from "../../policy/combat/decision.js";
import { recoveryHealth } from "../../policy/combat/health.js";
import type { HostileDirective } from "../../policy/combat/response.js";
import { contextPolicy } from "./context.js";
import { evade } from "../../responses/evade.js";
import { hideInPlace } from "../../responses/hide.js";
import type { Facts } from "../../state/answered.js";
import type { ResponseContext } from "./context.js";
import { observeCombatDecision } from "./observation.js";
import { deflectWithinCombat } from "./respond.js";
import { answeredResponses, responseScope } from "./scopes/response.js";

export type CombatHandoff =
  | {
      readonly kind: "safe";
      readonly basis: "clear" | "separated" | "sheltered";
      readonly position: Position3;
      readonly observedAt: number;
    }
  | { readonly kind: "unsafe"; readonly reason: string; readonly position: Position3; readonly observedAt: number };

/** When and where the handoff's verdict was read. */
function observedNow(bot: Bot): { observedAt: number; position: Position3 } {
  return { observedAt: Date.now(), position: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z } };
}

/** A fireball, a blockable shot or a dragon threatening the body now. */
function isUnderIncomingDanger(bot: Bot): boolean {
  return (
    incomingFireball(bot, HOSTILE_OBSERVATION_RANGE) !== undefined ||
    dragonDanger(bot) ||
    // The body is stationary here. Expanding it to a retreat corridor can
    // intersect a projectile outside the walls of a completed shelter.
    incomingShieldProjectiles(bot).length > 0
  );
}

/** A living, unburnt body on safe support with nothing incoming. */
function isOnSafeFooting(bot: Bot, navigation: NavigationRuntime): boolean {
  const feet = navigationFeet(bot.entity.position, bot.entity.onGround);
  return (
    bot.health > 0 &&
    bot.entity.onGround &&
    !isBurning(bot) &&
    !isInLava(bot) &&
    !isUnderIncomingDanger(bot) &&
    isSafeSupport(navigation.world.blockAt(feet.x, feet.y - 1, feet.z))
  );
}

/** The footing a body that met no fight lacks, in the words the model reads: the first that holds. */
function missingFooting(bot: Bot, navigation: NavigationRuntime): string {
  if (isInLava(bot)) return "in lava";
  if (isBurning(bot)) return "on fire";
  const feet = navigationFeet(bot.entity.position, bot.entity.onGround);
  const isWaterAt = waterAtOf((x, y, z) => navigation.world.blockAt(x, y, z));
  if (isWaterAt(feet.x, feet.y, feet.z) || isWaterAt(feet.x, feet.y + 1, feet.z)) return "in water";
  if (bot.entity.onGround) return "on unsafe ground";
  return isClimbable(navigation.world.blockAt(feet.x, feet.y, feet.z)) ? "on a vine or ladder" : "in the air";
}

/** What one spent response left: the basis on which the body is now safe, or why it still is not and whether it fought. */
type ResponseAttempt =
  | { readonly basis: "sheltered" | "separated" }
  | { readonly why: string; readonly fought: boolean };

/** The shared services one response of a handoff runs on. */
interface HandoffServices {
  readonly navigation: NavigationRuntime;
  /** The context the decision saw: its blocked responses include the ones this handoff spent. */
  readonly observed: ResponseContext;
  readonly policy: ReturnType<typeof contextPolicy>;
  readonly signal: AbortSignal;
}

/** Hide where the bot stands; a shell that could not be built is remembered for this scope. */
async function shelterForHandoff(bot: Bot, { navigation, observed, policy, signal }: HandoffServices): Promise<ResponseAttempt> {
  const scope = responseScope(bot, policy, "hide");
  const result = await hideInPlace(bot, {
    navigation, signal,
    threatContext: observed,
    recoverTo: recoveryHealth(policy().combat),
    maximumMs: policy().combat.recovery_timeout_ms,
  });
  signal.throwIfAborted();
  if (result.kind !== "failed" && isOnSafeFooting(bot, navigation)) return { basis: "sheltered" };
  const why = `Shelter: ${result.error ?? result.kind}.`;
  if (result.kind === "failed") observed.survival.answered.remember(scope, { kind: "enclosure_failed", why });
  return { why, fought: true };
}

/** Withdraw from what the decision saw; a flight that did not separate is remembered for this scope. */
async function withdrawForHandoff(
  bot: Bot,
  response: Extract<HostileDirective, { kind: "evade" }>,
  { navigation, observed, policy, signal }: HandoffServices,
): Promise<ResponseAttempt> {
  const scope = responseScope(bot, policy, "evade");
  const result = await evade(bot, navigation, response, observed, bot.health, signal);
  signal.throwIfAborted();
  if (result.result.kind === "separated" && isOnSafeFooting(bot, navigation)) return { basis: "separated" };
  const why = `Withdrawal: ${"reason" in result.result ? result.result.reason : result.result.kind}.`;
  if (result.result.kind !== "separated") observed.survival.answered.remember(scope, { kind: "escape_failed", why });
  // `ends` keeps every contact the flight saw, one dead or gone before the next pass too.
  const fought = result.result.kind !== "separated" || result.attacks > 0 || result.ends.length > 0
    || result.projectileGuards > 0;
  return { why, fought };
}

/** Response choice is shared; this owner proves the current physical handoff. */
export async function secureCombatHandoff(
  bot: Bot,
  navigation: NavigationRuntime,
  context: ResponseContext,
  signal: AbortSignal,
  recordDecision: (evidence: Facts) => void,
): Promise<CombatHandoff> {
  const survival = context.survival;
  const policy = contextPolicy(context);
  const spent = new Set<string>();
  const observed: ResponseContext = {
    ...context,
    survival,
    get blockedResponses() {
      return new Set([...answeredResponses(bot, policy, survival), ...spent]);
    },
  };
  const services: HandoffServices = { navigation, observed, policy, signal };
  const failures: string[] = [];
  // Without any sign of a fight, an unsafe end is a physical one and names no combat rule (r64).
  let fought = false;
  for (;;) {
    signal.throwIfAborted();
    // Read on every pass, safe footing or not: a contact met at any time makes this a fight.
    const contacts = observeExposedAvoidanceContact(bot, context);
    fought ||= contacts.length > 0 || isUnderIncomingDanger(bot);
    if (contacts.length === 0 && isOnSafeFooting(bot, navigation))
      return { kind: "safe", basis: "clear", ...observedNow(bot) };
    if (bot.health <= 0) return { kind: "unsafe", reason: "The bot died before handoff.", ...observedNow(bot) };
    const facts = observeCombatDecision(bot, observed);
    const purpose = { kind: "handoff" } as const;
    const response = decideCombatResponse(facts, purpose);
    recordDecision(combatDecisionEvidence(facts, purpose, response));
    if (response.kind === "deflect") {
      await deflectWithinCombat(bot, response.targetId, observed, signal);
      continue;
    }
    if (response.kind !== "hide" && response.kind !== "evade")
      return {
        kind: "unsafe",
        reason: fought
          ? [
              ...failures,
              response.kind === "constrained"
                ? response.reason
                : "Immediate explosive projectile or dragon defence is still required.",
            ].join(" ")
          : `The body did not end on safe footing: ${missingFooting(bot, navigation)}.`,
        ...observedNow(bot),
      };
    spent.add(response.kind);
    const attempt = response.kind === "hide"
      ? await shelterForHandoff(bot, services)
      : await withdrawForHandoff(bot, response, services);
    if ("basis" in attempt) return { kind: "safe", basis: attempt.basis, ...observedNow(bot) };
    fought ||= attempt.fought;
    failures.push(attempt.why);
  }
}
