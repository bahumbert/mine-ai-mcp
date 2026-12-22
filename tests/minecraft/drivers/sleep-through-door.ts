// A night `sleep` for a bed with a wall between it and the bot, in the bot's own home plot. The hour, the cells, the walk's
// way and the shut door are the navigation scenes' checks (nav-scene-run.ts); this adds the home plot, the bed the server
// says the bot went to sleep in, and the house read again block by block: nothing dug, nothing placed.
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { bedSleptIn } from "../../../src/actions/sleep/bed-take-back.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { runNavScene } from "./nav-scene-run.ts";
import { waitServerTicks } from "./server-ticks.ts";

type Cell = { x: number; y: number; z: number };

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const cell = arenaCell(context.arena);
  const { plotCentre, bed, keepMin, keepMax, ...scene } = context.scenario.params as Record<string, unknown>;
  const own = z.strictObject({ plotCentre: cell, bed: z.array(cell).length(2), keepMin: cell, keepMax: cell })
    .parse({ plotCentre, bed, keepMin, keepMax });
  const { bot } = context;
  const failed = (detail: string): ClientCompletion => ({ status: "failed", detail });

  const home = await context.call("protect_region", { plot: { kind: "home", center: own.plotCentre }, label: "home", reason: "The scene's house stands on the bot's own home plot." });
  if (home.result.status !== "succeeded") return failed(`precondition: protect_region failed: ${home.summary}`);

  const cells = between(own.keepMin, own.keepMax);
  const names = () => cells.map(({ x, y, z }) => bot.blockAt(new Vec3(x, y, z))?.name);
  const loaded = () => names().every((name) => name !== undefined);
  if (await waitServerTicks(bot, 200, { signal: context.signal, until: loaded }) === "stalled" || !loaded()) return failed("precondition: the house is not loaded");
  const before = names();

  let sleptIn = "none";
  const note = () => {
    const at = bedSleptIn(bot)?.position;
    if (at) sleptIn = `${at.x},${at.y},${at.z}`;
  };
  bot.on("sleep", note);
  let walk: ClientCompletion;
  try {
    walk = await runNavScene({ ...context, scenario: { ...context.scenario, params: scene } });
  } finally {
    bot.off("sleep", note);
  }

  const after = names();
  const changed = cells.flatMap(({ x, y, z }, i) => (before[i] === after[i] ? [] : [`${x},${y},${z} ${before[i]} -> ${after[i]}`]));
  const inTheBed = own.bed.some(({ x, y, z }) => sleptIn === `${x},${y},${z}`);
  const read = `slept in ${sleptIn}; blocks changed ${JSON.stringify(changed)}; morning time ${bot.time.timeOfDay}; ${walk.detail}`;
  context.log?.(read);
  const passed = walk.status === "succeeded" && inTheBed && changed.length === 0;
  return { status: passed ? "succeeded" : "failed", detail: read };
}

function between(min: Cell, max: Cell): Cell[] {
  const cells: Cell[] = [];
  for (let x = min.x; x <= max.x; x++) for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) cells.push({ x, y, z });
  return cells;
}
