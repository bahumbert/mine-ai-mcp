// How the body is held for a dig made where it stands: the water stance, then the floor the plan counted on.
import type { MovementControl } from "../execution/movement-controller.js";
import type { BlockPosition } from "../world/world.js";
import type { MineflayerBotSurface } from "./bot-surface.js";
import { holdPerch } from "./hold-perch.js";

type SetControl = (control: MovementControl, active: boolean) => void;

/** Holds the body for a dig from `stance` until `release`; `settle` is awaited before the swing. */
export function holdDigStance(
  bot: Pick<MineflayerBotSurface, "holdWaterStance" | "landOnStanceFloor" | "entity" | "blockAt" | "getControlState">,
  stance: BlockPosition | undefined,
  control: SetControl,
  signal: AbortSignal,
): { settle(): Promise<void>; release(): void } {
  const releaseWater = bot.holdWaterStance(signal, control, stance);
  let releasePerch = () => {};
  return {
    // The planner priced a dig from a stance over a solid floor as standing (`digContextAt`), and Minecraft digs
    // x5 slower off the ground: the hold lets the body sink onto that floor, and the swing waits for it, bounded.
    // A body left on a ladder or a vine is held there instead.
    async settle() {
      if (stance) await bot.landOnStanceFloor?.(stance, signal);
      releasePerch = holdPerch(bot, (held) => control("sneak", held), signal);
    },
    release() {
      releaseWater();
      releasePerch();
    },
  };
}
