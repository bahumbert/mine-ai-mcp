// How the body is held for a dig made where it stands: the connected bot's dig hold, then the floor the plan counted on.
import type { MovementControl } from "../execution/movement-controller.js";
import type { BlockPosition } from "../world/world.js";
import type { MineflayerBotSurface } from "./bot-surface.js";

type SetControl = (control: MovementControl, active: boolean) => void;

/** Holds the body for a dig from `stance` until `release`; `settle` is awaited before the swing. */
export function startDigStance(
  bot: Pick<MineflayerBotSurface, "holdDigStance" | "landOnStanceFloor">,
  stance: BlockPosition | undefined,
  control: SetControl,
  signal: AbortSignal,
): { settle(): Promise<void>; release(): void } {
  const release = bot.holdDigStance(signal, control, stance);
  return {
    // The planner priced a dig from a stance over a solid floor as standing (`digContextAt`), and Minecraft digs
    // x5 slower off the ground: the hold lets the body sink onto that floor, and the swing waits for it, bounded.
    async settle() {
      if (stance) await bot.landOnStanceFloor?.(stance, signal);
    },
    release,
  };
}
