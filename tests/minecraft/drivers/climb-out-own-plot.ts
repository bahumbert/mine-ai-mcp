// The night shelter on the bot's own home plot, one row under its centre: the shelter's own calls (three digs, the roof),
// the climb, then a walk to the door (the calls read no time of day, and a lane never changes the server's). The result is
// read from the server's blocks: no block of the ground beside the shaft is broken, the built box's walls stand, and the
// bot is at its door.
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Server ticks between a dig and the next call, as the other shelter scenes wait. */
const SETTLE_TICKS = 20;
/** Server ticks before the final blocks are read: the last block updates have then arrived. */
const READ_TICKS = 40;

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const cell = arenaCell(context.arena);
  const params = z.strictObject({
    spot: cell, plotCentre: cell, boxMin: cell, boxMax: cell, wallsMin: cell, wallsMax: cell, door: cell, groundMin: cell, groundMax: cell,
    /** False sends the climb as the code before this option did: the scene's red run. */
    openOwnPlots: z.boolean(),
  }).parse(context.scenario.params);
  const { spot, plotCentre, door } = params;
  const lines: string[] = [];
  const settle = async (ticks: number) => {
    if (await waitServerTicks(context.bot, ticks) === "stalled") throw new Error("the server's clock stood still");
  };
  const step = async (action: string, input: Record<string, unknown>) => {
    await settle(SETTLE_TICKS);
    const output = await context.call(action, input);
    lines.push(output.summary);
    if (output.result.status !== "succeeded") throw new Error(`${action}: ${output.summary}`);
  };
  const reason = "The climb out of a shelter on my own land.";
  await step("protect_region", { plot: { kind: "home", center: plotCentre }, label: "home", reason });
  await step("protect_region", { corner_a: params.boxMin, corner_b: params.boxMax, label: "house", reason });
  for (const depth of [1, 2, 3]) await step("raw_action", { operation: "dig", x: spot.x, y: spot.y - depth, z: spot.z });
  await step("raw_action", { operation: "place", block_name: "dirt", x: spot.x + 1, y: spot.y - 1, z: spot.z, face: "west" });
  await step("raw_action", { operation: "dig", x: spot.x, y: spot.y - 1, z: spot.z });
  // A climb that starts above the hole proves nothing: the height is part of the verdict.
  await settle(SETTLE_TICKS);
  const feet = Math.floor(context.bot.entity.position.y);
  await step("navigate", { ...spot, range: 1, ...(params.openOwnPlots && { open_own_plots: true }) });
  // The next order from where the climb left her: it has to get there with her own plot shut again.
  await step("navigate", { ...door, range: 1 });
  await settle(READ_TICKS);

  const count = (min: typeof spot, max: typeof spot, wanted: (name: string, x: number, y: number, z: number) => boolean) => {
    let found = 0;
    for (let x = min.x; x <= max.x; x++) for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) {
      const block = context.bot.blockAt(new Vec3(x, y, z));
      if (block === null) throw new Error(`cell ${x} ${y} ${z} is not loaded`);
      if (wanted(block.name, x, y, z)) found++;
    }
    return found;
  };
  const inShaft = (x: number, y: number, z: number) => x === spot.x && z === spot.z && y >= spot.y - 3;
  const broken = count(params.groundMin, params.groundMax, (name, x, y, z) => name === "air" && !inShaft(x, y, z));
  const volume = (a: typeof spot, b: typeof spot) => (b.x - a.x + 1) * (b.y - a.y + 1) * (b.z - a.z + 1);
  const missing = volume(params.wallsMin, params.wallsMax) - count(params.wallsMin, params.wallsMax, (name) => name === "oak_planks");
  const at = context.bot.entity.position;
  const fromDoor = Math.hypot(at.x - (door.x + 0.5), at.y - door.y, at.z - (door.z + 0.5));
  const detail = `broken outside the hole ${broken}, house blocks missing ${missing}, ${fromDoor.toFixed(1)} from the door, climbed from y ${feet}`;
  const passed = feet === spot.y - 3 && broken === 0 && missing === 0 && fromDoor <= 2;
  return { status: passed ? "succeeded" : "failed", detail: `${detail}; ${lines.join("; ")}` };
}
