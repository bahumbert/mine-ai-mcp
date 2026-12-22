/**
 * Where the held controls land an airborne body whose free fall is deep: the game's own physics asked on a copy of the
 * body, so a jump that grazes a wall for a tick and lands under its forward key is not read as a fall. Asked anew on
 * every read, with what is held then; it moves neither the bot, its controls nor the world.
 */
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { WorldView } from "../../navigation/world/world.js";
import { footprintColumns } from "../../world/player-physics.js";

/** The fall the game forgives: no damage for a landing this far below the peak. */
export const SAFE_FALL = 3;
/** The client ticks the engine is asked at most; the depth stop ends a real fall's simulation sooner. */
const HELD_LANDING_TICKS = 20;

/** Each of Mineflayer's movement controls, held or not. */
export type HeldControls = Record<"forward" | "back" | "left" | "right" | "jump" | "sprint" | "sneak", boolean>;

/** The fields of the engine's player state the forecast reads back (`prismarine-physics` ships no typings). */
interface EnginePlayerState {
  readonly pos: Vec3;
  readonly onGround: boolean;
  readonly isInWater: boolean;
  readonly isInLava: boolean;
}
interface Engine {
  simulatePlayer(state: EnginePlayerState, world: { getBlock(at: Vec3): unknown }): unknown;
}

const { PlayerState } = createRequire(import.meta.url)("prismarine-physics") as {
  PlayerState: new (bot: Bot, controls: HeldControls) => EnginePlayerState;
};

/** The bots already told once that their forecast failed. */
const warned = new WeakSet<Bot>();

/** The controls held now, read one by one: Mineflayer's `controlState` names are not enumerable (`physics.js:293-304`). */
export function heldControls(bot: Bot): HeldControls {
  const { forward, back, left, right, jump, sprint, sneak } = bot.controlState;
  return { forward, back, left, right, jump, sprint, sneak };
}

/** A control that moves the body sideways in the air is held. */
export function holdsHorizontal({ forward, back, left, right }: HeldControls): boolean {
  return forward || back || left || right;
}

/**
 * True only when the body, flown with `controls`, comes to stand within `SAFE_FALL` of `peakY` on ground that does not
 * hurt. Everything else is false, so the caller's fall save stays owed: a deeper fall, a liquid, an unloaded cell, no
 * ground within the bound, or an engine that fails.
 */
export function standsWithinReach(
  bot: Bot, world: Pick<WorldView, "blockAt">, peakY: number, controls: HeldControls,
): boolean {
  try {
    return flownToGround(bot, world, peakY, controls);
  } catch (cause) {
    if (!warned.has(bot)) {
      warned.add(bot);
      console.warn(`[recover_footing] The landing under the held controls could not be computed, so the fall save is claimed: ${String(cause)}`);
    }
    return false;
  }
}

/** The engine stepped on a copy of the body until it stands, sinks past the safe depth or meets what it cannot judge. */
function flownToGround(bot: Bot, world: Pick<WorldView, "blockAt">, peakY: number, controls: HeldControls): boolean {
  const engine = bot.physics as unknown as Engine;
  const state = new PlayerState(bot, controls);
  let unloaded = false;
  // The blocks as `physics.js:20` hands them to the engine, which takes a missing one for air.
  const blocks = {
    getBlock: (at: Vec3) => {
      const block = bot.blockAt(at, false);
      if (!block) {
        unloaded = true;
        return null;
      }
      return bot.collisionShapesAt ? bot.collisionShapesAt(block) : block;
    },
  };
  for (let tick = 0; tick < HELD_LANDING_TICKS; tick++) {
    engine.simulatePlayer(state, blocks);
    if (unloaded || state.isInWater || state.isInLava || peakY - state.pos.y > SAFE_FALL) return false;
    // The first grounded state ends it: the engine's ground branch writes the attributes it shares with the bot.
    if (state.onGround) return !hurtsToStandOn(world, state.pos);
  }
  return false;
}

/** A block under the body's footprint that damages it, or a cell there that cannot be read. */
function hurtsToStandOn(world: Pick<WorldView, "blockAt">, feet: Vec3): boolean {
  const y = Math.floor(feet.y - 0.001);
  for (const { x, z } of footprintColumns(feet)) {
    const block = world.blockAt(x, y, z);
    if (block.kind !== "loaded" || block.traits.damaging || block.traits.liquid === "lava") return true;
  }
  return false;
}
