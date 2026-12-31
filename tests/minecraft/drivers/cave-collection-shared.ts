// Server-confirmed cave and pool removal: shared by the cave collection and the lava pool drivers (no `run` here).
import { setTimeout as delay } from "node:timers/promises";
import type { Vec3 } from "vec3";
import type { ScenarioContext } from "../scenario.ts";
import { STALE_AGE_TICKS, waitForWorldAge } from "../../../src/world/world-age.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

// Match waitServerTicks' margin: the entry age may already be 19 server ticks old (scenario-ticks, 2026-11-15).
export const TIME_PACKET_MARGIN_TICKS = STALE_AGE_TICKS + 1;

/** Require the server's answer, rather than Mineflayer's predicted air after digging. */
export async function serverRemoved(context: ScenarioContext, cells: readonly Vec3[], sleep: (ms: number) => Promise<void> = delay): Promise<boolean> {
  const confirmed = new Set<string>();
  const answer = (message: string) => { if (message.startsWith("pool-air-")) confirmed.add(message); };
  context.bot.on("messagestr", answer);
  try {
    cells.forEach((cell, index) => context.bot.chat(`/execute if block ${cell.x} ${cell.y} ${cell.z} minecraft:air run tellraw @s {"text":"pool-air-${index}"}`));
    await waitForWorldAge(context.bot, 40 + TIME_PACKET_MARGIN_TICKS, {
      wallMs: Infinity, stallMs: DRIVER_CLOCK_STOPPED_MS, sleep,
      until: () => confirmed.size === cells.length,
    });
    return confirmed.size === cells.length;
  } finally {
    context.bot.off("messagestr", answer);
  }
}
