/** What a connected bot does before a planned dig: the hand it digs with and the point it aims at. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { STANDING_EYE_HEIGHT, visibleBlockAim } from "../../world/block-visibility.js";
import { emptyHandWithoutToss } from "../../world/inventory-capacity.js";
import { DIG_REACH } from "../movements/excavation.js";
import type { BlockPosition, Position3 } from "../world/world.js";
import type { MineflayerBotSurface } from "./bot.js";
import { observeMineflayerBlock } from "./world.js";

/** The stance and vertical aim chosen before a break's preparation begins. */
export interface BreakAim {
  readonly feet: BlockPosition;
  readonly belowFeet: boolean;
  readonly aboveHead: boolean;
  readonly yaw: number | undefined;
}

/** Equip the planned tool, reporting its absence instead of silently digging by hand. */
export async function equipDigTool(bot: MineflayerBotSurface, toolType: number | null): Promise<string | null> {
  if (toolType === null) {
    await bot.putAwayHeldTool?.().catch(() => {});
    return null;
  }
  const item = bot.inventory.items().find((candidate) => candidate.type === toolType);
  if (!item) return `The route planned to break with ${bot.itemName?.(toolType) ?? `item type ${toolType}`}, which is not in the inventory.`;
  await bot.equip(item, "hand");
  return null;
}

/**
 * Put a held tool (an item that wears out) away before a dig no tool speeds up: a pickaxe on dirt digs at hand speed
 * and still loses durability. Something that does not wear out goes in hand, else the hand is emptied.
 * With a full bag the hand would toss its tool (simple_inventory.js:62-72): it stays in hand and wears on this dig.
 */
export async function putAwayHeldTool(bot: Bot): Promise<void> {
  const wears = (type: number) => (bot.registry.items[type]?.maxDurability ?? 0) > 0;
  const held = bot.heldItem;
  if (!held || !wears(held.type)) return;
  const plain = bot.inventory.items().find((candidate) => !wears(candidate.type));
  if (plain) await bot.equip(plain, "hand");
  else await emptyHandWithoutToss(bot);
}

/** The point to aim at on the block at `position` within dig reach of the eyes, or null when no face is in view. */
export function visibleDigAim(bot: Bot, position: Position3): Position3 | null {
  const eyeHeight = (bot.entity as { readonly eyeHeight?: number }).eyeHeight ?? STANDING_EYE_HEIGHT;
  const target = bot.blockAt(new Vec3(position.x, position.y, position.z));
  if (!target) return null;
  return visibleBlockAim(
    bot.world,
    bot.entity.position.offset(0, eyeHeight, 0),
    position,
    DIG_REACH,
    observeMineflayerBlock(target).collisionShapes,
  );
}
