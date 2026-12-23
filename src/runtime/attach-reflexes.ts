// The reflexes one runtime attaches to its bot, in the order their listeners are added: breath first, hunger last.
import type { Bot } from "mineflayer";
import type { ActionRunner } from "../session/action-runner.js";
import type { NavigationRuntime } from "../navigation/index.js";
import type { StepFieldProvider } from "../navigation/step-field.js";
import type { ReflexDriver } from "../survival/control/driver.js";
import type { FootingClaim } from "../survival/control/combat/context.js";
import type { CombatController } from "../survival/index.js";
import type { CombatPerception } from "../survival/perception/combat/observations.js";
import { attachHostileReflex } from "../survival/reflexes/hostile.js";
import { routeAroundHostiles } from "../survival/reflexes/hostile-routing.js";
import { attachHungerReflex } from "../survival/reflexes/hunger.js";
import type { FootingRecovery } from "../survival/responses/footing.js";
import { attachBodyReflexes } from "./runtime-wiring.js";

/** What the reflexes read and act through, handed over together. */
interface ReflexParts {
  readonly reflexes: ReflexDriver;
  readonly navigation: NavigationRuntime;
  readonly runner: ActionRunner;
  readonly combat: CombatController;
  readonly perception: CombatPerception;
  readonly footingRecovery: FootingRecovery;
  readonly footingClaim: FootingClaim;
}

/** Attach each reflex to the runtime's resources; the hostile routing joins navigation with combat's view of threats. */
export function attachReflexes(bot: Bot, resources: AsyncDisposableStack, parts: ReflexParts, stepFieldProvider: StepFieldProvider | undefined): void {
  const { reflexes, navigation, runner, combat, perception, footingRecovery, footingClaim } = parts;
  // Breath, idle water, fire, footing, dragon and enderman gaze, in that order (`runtime-wiring.ts`).
  attachBodyReflexes({ bot, reflexes, navigation, runner, combat, footing: footingRecovery, footingClaimed: () => footingClaim.owned() }, resources);
  const hostiles = resources.use(attachHostileReflex(bot, reflexes, navigation, combat, perception, { footingRecovery, footingClaim }));
  // The one place that holds both the navigation runtime and combat's live view of who is a threat, so the one place that
  // can join them: prices and vetoes (`hostile-routing.ts`).
  routeAroundHostiles(bot, navigation, hostiles, combat, stepFieldProvider);
  resources.use(attachHungerReflex(bot, reflexes, combat, combat.policy));
}
