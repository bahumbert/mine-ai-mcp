// Hunt scenes for the cave caution: one collect_mob_drop of a chicken, the cave setting injected, the quarry and the
// body observed on the real server. Task 0 records what the old code does; the expectations come with Task 3.
import assert from "node:assert/strict";
import type { MinecraftRuntimeOptions } from "@aibengineering/mine-ai-mcp";
import { z } from "zod";
import { huntMobResultSchema } from "../../../src/actions/hunt-mob/contract.ts";
import { arenaActionInput, type ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import { createMeasureReader } from "../contract/checks/combat-data-measure.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { DRIVER_CLOCK_STOPPED_MS, waitServerTicks } from "./server-ticks.ts";

/** Draws the hunt asked of the injected random in the current runtime; reset by each runtime's hook. */
let draws = 0;

/** The one collection random of a runtime: a fixed 0 (a play-safe or cautious draw), counted for the driver. */
export function scenarioRuntimeOptions(_params: unknown): Pick<MinecraftRuntimeOptions, "collectionRandom"> {
  draws = 0;
  return { collectionRandom: () => { draws++; return 0; } };
}

/** How many times the hunt drew from the injected random since its runtime was made. */
export function drawsTaken(): number {
  return draws;
}

/** Every coordinate is translated once; the input carries the scene's cave setting (`{}` on the old code). */
export function huntCaveFrame(arena: ArenaFrame, params: unknown) {
  const parsed = z.strictObject({
    caveInput: z.record(z.string(), z.unknown()),
    checkpoint: arenaPoint(arena),
    boxes: z.record(z.string(), z.tuple([arenaPoint(arena), arenaPoint(arena)])),
    moveTo: arenaPoint(arena).optional(),
    // The name of the box whose chicken is teleported to `moveTo`; a selector limited to that box, never every chicken.
    moveFrom: z.string().optional(),
    responseWithinTicks: z.number().int().positive(),
  }).parse(params);
  if (parsed.moveTo !== undefined) assert.ok(parsed.moveFrom !== undefined && parsed.boxes[parsed.moveFrom], "moveTo needs moveFrom, a named box");
  const input = arenaActionInput({ mob_name: "chicken", drop_name: "chicken", count: 1, ...parsed.caveInput }, arena);
  return { ...parsed, input };
}

type HuntCaveFrame = ReturnType<typeof huntCaveFrame>;

/** The selector arguments of a box: the chickens whose feet are inside it (the lane's own frame, so no other lane's chicken). */
function boxSelector([[x0, y0, z0], [x1, y1, z1]]: HuntCaveFrame["boxes"][string]): string {
  return `type=chicken,x=${x0},y=${y0},z=${z0},dx=${x1 - x0 + 1},dy=${y1 - y0 + 1},dz=${z1 - z0 + 1}`;
}

/** The `if entity` query for every named box: a chicken with its feet inside the box, read on the server. */
function presenceCommands(boxes: HuntCaveFrame["boxes"]): string[] {
  return Object.values(boxes).map(box => `if entity @e[${boxSelector(box)}]`);
}

/** The draw the hunt reports for its one run, read from the result as the schema of this task defines it. */
function reportedDraw(result: unknown): number | undefined {
  return z.object({ hunt: z.object({ caves: z.object({ runs: z.array(z.object({ risk: z.object({ draw: z.number() }) })) }).optional() }) })
    .parse(result).hunt.caves?.runs[0]?.risk.draw;
}

export const run: ScenarioRun = async context => {
  const frame = huntCaveFrame(context.arena, context.scenario.params);
  const reader = createMeasureReader(context, { responseWithinTicks: frame.responseWithinTicks, stallMs: DRIVER_CLOCK_STOPPED_MS });
  const start = context.bot.entity.position.clone();
  let lowestY = start.y, moved = false;
  // The lowest feet y is a running minimum over the client's physics ticks (20 a second at any server rate), not over
  // server ticks: at 20 tps the two sample the same positions; at 10 tps this is unmeasured (plan Task 3 proof).
  // The moveTo scene teleports its quarry once the bot starts walking; the selector covers only that box's chicken.
  const sample = () => {
    const { position } = context.bot.entity;
    lowestY = Math.min(lowestY, position.y);
    if (frame.moveTo && frame.moveFrom && !moved && position.distanceTo(start) > 0.5) {
      moved = true;
      context.bot.chat(`/tp @e[${boxSelector(frame.boxes[frame.moveFrom]!)}] ${frame.moveTo.join(" ")}`);
    }
  };
  const startedAge = context.bot.time.age;
  context.bot.on("physicsTick", sample);
  let output: Awaited<ReturnType<ScenarioContext["call"]>>;
  try { output = await context.call("collect_mob_drop", frame.input); }
  finally { context.bot.off("physicsTick", sample); }
  const hunt = huntMobResultSchema.parse(output.result);
  const ticks = context.bot.time.age - startedAge;
  const answers = await reader.read(presenceCommands(frame.boxes), context.signal);
  const present = Object.fromEntries(Object.keys(frame.boxes).map((name, i) => [name, answers[i]?.present ?? false]));
  if (Object.keys(frame.caveInput).length === 0) assert.equal(drawsTaken(), 0, "no cave setting, no draw");
  else {
    assert.equal(drawsTaken(), 1, "one draw per run");
    assert.equal(reportedDraw(output.result), 0, "the reported draw is the injected 0");
  }
  const [x, y, z] = frame.checkpoint;
  const back: { output?: Awaited<ReturnType<ScenarioContext["call"]>> } = {};
  const navigated = context.call("navigate", { x, y, z, range: 0, dig: false, scaffold: false }).then(out => { back.output = out; return out; });
  await waitServerTicks(context.bot, frame.responseWithinTicks, { signal: context.signal, until: () => back.output !== undefined });
  await navigated;
  const detail = { status: hunt.termination, lowestY, ticks, present, moved, navigated: back.output?.result.status, position: context.bot.entity.position.toArray() };
  context.log?.(`hunt_cave ${JSON.stringify(detail)}`);
  return { status: "succeeded", detail: JSON.stringify(detail) };
};
