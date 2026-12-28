// A block the server changes by its own command in the middle of a scene, so the bot neither digs nor places it: a door
// taken away, a neighbour's sign that appears, grass over a dirt cell. The player needs `op: true`.
import { Vec3 } from "vec3";
import { isAir } from "../../../src/world/block-classification.ts";
import { SERVER_ANSWER_TICKS } from "../../../src/world/world-age.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/**
 * Sends `/setblock` for the world cell (`block` may carry states and data) and ends when the bot's copy of the world
 * shows the block's name there, a server answer read as a state, bounded by the server's answer ticks. Null when it
 * does, else why not. A cell that already holds the name is refused: the scene would have nothing to change.
 */
export async function setByServer(context: ScenarioContext, cell: { x: number; y: number; z: number }, block: string): Promise<string | null> {
  const { bot } = context;
  const at = new Vec3(cell.x, cell.y, cell.z);
  const where = `${cell.x} ${cell.y} ${cell.z}`;
  const name = block.split(/[[{]/u, 1)[0]!;
  const clears = isAir({ name });
  if (bot.blockAt(at)?.name === name) return `${where} is already ${name}: there is nothing for the server to ${clears ? "remove" : "set"}`;
  bot.chat(`/setblock ${where} ${block}`);
  const waited = await waitServerTicks(bot, SERVER_ANSWER_TICKS, { until: () => bot.blockAt(at)?.name === name });
  if (waited === "stalled") return `The server's clock stood still while ${where} was ${clears ? "cleared" : "set"}`;
  return bot.blockAt(at)?.name === name ? null : `The server did not ${clears ? "clear" : `set ${name} at`} ${where} within its answer ticks`;
}
