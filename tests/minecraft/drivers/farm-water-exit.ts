// One navigate out of a farm's water cell onto farmland: it fails on a landing that falls more than half a block, the height
// over which the server can trample farmland (a jump out of the water, or a hop on the field).
import { z } from "zod";
import { Vec3 } from "vec3";
import type { ClientCompletion } from "mine-labs/client";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

const paramsSchema = (arena: ArenaFrame) => z.strictObject({ target: arenaPoint(arena), water: arenaPoint(arena) });

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { target: [x, y, z], water: [wx, wy, wz] } = paramsSchema(context.arena).parse(context.scenario.params);
  const bot = context.bot;
  const at = bot.entity.position.floored();
  const wet = () => (bot.entity as { isInWater?: boolean }).isInWater === true;
  if (!wet() || !at.equals(new Vec3(wx, wy, wz))) return { status: "failed", detail: `setup: the bot is not in the water cell (at ${at}, in water ${wet()})` };
  let ground = bot.entity.onGround, peak = bot.entity.position.y;
  const falls: number[] = [];
  const watch = () => {
    const height = bot.entity.position.y;
    if (!bot.entity.onGround) peak = ground ? height : Math.max(peak, height);
    else if (!ground && !wet()) falls.push(Math.round((peak - height) * 100) / 100);
    ground = bot.entity.onGround;
  };
  bot.on("physicsTick", watch);
  let output: ScenarioCall;
  try {
    output = await context.call("navigate", { x, y, z, range: 0, dig: false, scaffold: false });
    if (await waitServerTicks(bot, 40) !== "moved") return { status: "failed", detail: `${output.summary}; server clock stopped` };
  } finally {
    bot.off("physicsTick", watch);
    context.log?.(`FARM_WATER_EXIT ${JSON.stringify(falls)}`);
  }
  const bad = output.result.status !== "succeeded" || falls.length === 0 || falls.some((fall) => fall > 0.5);
  return { status: bad ? "failed" : "succeeded", detail: `falls ${JSON.stringify(falls)}; ${output.summary}` };
}
