// A lit creeper in a one-wide lane: the bot's escape must step up one block onto a raised floor; a two-block ledge is the control.
import assert from "node:assert/strict";
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { z } from "zod";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { isSwelling } from "../../../src/survival/perception/combat/creepers.ts";
import type { CreeperRetreatOutcome } from "../../../src/survival/responses/fight/creeper-retreat.ts";
import { retreatFromCreepers } from "../../../src/survival/responses/fight/creeper-retreat.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { setFlightPolicy } from "./evade-flight-policy.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";

type Cell = { readonly x: number; readonly y: number; readonly z: number };
export interface Verdict { readonly passed: boolean; readonly detail: string }
export interface EscapeReading {
  readonly outcome: CreeperRetreatOutcome;
  readonly start: Cell;
  readonly end: Cell;
  readonly creeper: Cell;
  readonly health: number;
}

/** The step escape passes only when it finished one block up, more than 7 blocks from the creeper's cell, at 20 health. */
export function judgeStepEscape(reading: EscapeReading): Verdict {
  const rise = reading.end.y - reading.start.y;
  const distance = Math.hypot(reading.end.x - reading.creeper.x, reading.end.z - reading.creeper.z);
  const problems = [
    reading.outcome !== "finished" && `outcome ${reading.outcome}, not finished`,
    rise !== 1 && `rise ${rise}, not 1`,
    !(distance > 7) && `distance ${distance}, not more than 7`,
    reading.health !== 20 && `health ${reading.health}, not 20`,
  ].filter((problem): problem is string => typeof problem === "string");
  return problems.length === 0
    ? { passed: true, detail: `finished, rise 1, distance ${distance}, health 20` }
    : { passed: false, detail: problems.join("; ") };
}

/** The two-block ledge is the control: the escape must stay blocked. */
export function judgeLedgeControl(outcome: CreeperRetreatOutcome): Verdict {
  return outcome === "blocked"
    ? { passed: true, detail: "ledge control: outcome blocked" }
    : { passed: false, detail: `ledge control: outcome ${outcome}, not blocked` };
}

/** The control's raised layer over the step: the lane's world coordinates of arena-local x -24..-2, z -8..8 at y -59. */
export function ledgeFillCommand(frame: ArenaFrame): string {
  const [x1, y, z1] = frame.world([-24, -59, -8]);
  const [x2, , z2] = frame.world([-2, -59, 8]);
  return `fill ${x1} ${y} ${z1} ${x2} ${y} ${z2} grass_block`;
}

/** The scene's world cells: the actor's start, the creeper's spawn, the ticks to observe, and the control's probe cell at the ledge's edge. */
export function escapeCells({ arena, scenario }: Pick<ScenarioContext, "arena" | "scenario">) {
  const point = arenaPoint(arena);
  const p = z.object({ start: point, creeper: point, observeTicks: z.number().int().positive() }).parse(scenario.params);
  return { ...p, probe: arena.world([-2, -59, 0]) };
}

/** The creeper of this spawn: the nearest one to its point, so a previous creeper of the scene is never read. */
function nearestCreeper(bot: ScenarioContext["bot"], point: Vec3) {
  return Object.values(bot.entities)
    .filter((entity) => entity.name === "creeper" && entity.isValid)
    .sort((a, b) => a.position.distanceTo(point) - b.position.distanceTo(point))[0];
}

function anyCreeper(bot: ScenarioContext["bot"]): boolean {
  return Object.values(bot.entities).some((entity) => entity.name === "creeper" && entity.isValid);
}

/** One arrangement: summon a creeper with a 30-tick fuse, wait for its swell, run the escape, then kill it whatever happens. */
async function runEscape(context: ScenarioContext, cells: ReturnType<typeof escapeCells>): Promise<EscapeReading> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const tag = `creeper_escape_${bot.username}`;
  const at = new Vec3(...cells.creeper);
  // The start and end are the server's position (S3), not the client's prediction.
  const start = (await readResumeObservation(context, "entity @s", "escape_start")).position.floored();
  try {
    assert.ok(await acknowledgedCommand(context, [`summon creeper ${cells.creeper.join(" ")} {Fuse:30,PersistenceRequired:1b,Tags:["${tag}"]}`],
      `if entity @e[type=creeper,tag=${tag}]`), "creeper summon not confirmed");
    const swelling = () => { const creeper = nearestCreeper(bot, at); return creeper !== undefined && isSwelling(bot, creeper); };
    await waitServerTicksOrStall(context, cells.observeTicks, () => swelling() || bot.health <= 0);
    assert.ok(bot.health > 0, "actor died before the creeper swelled");
    const creeper = nearestCreeper(bot, at);
    assert.ok(creeper !== undefined && isSwelling(bot, creeper),
      `no live swelling creeper observed: creeper ${creeper?.position ?? "not on the client"}, actor ${bot.entity.position}, health ${bot.health}`);
    // The cell the creeper was lit in: the blast reaches from there, not from where the chase ends.
    const lit = creeper.position.floored();
    const outcome = await retreatFromCreepers(bot, signal, () => bot.health <= 0);
    const end = (await readResumeObservation(context, "entity @s", "escape_end")).position.floored();
    return { outcome, start, end, creeper: lit, health: bot.health };
  } finally {
    assert.ok(await acknowledgedCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "creeper clearance not confirmed");
    // A killed creeper stays on the client until the server's removal (mineflayer lib/plugins/entities.js:309-318 clears isValid on entity_destroy; the 19-tick stay is facts fake-bot-combat-and-entities.md:19): the next arrangement and its retreat must not see it.
    await waitServerTicksOrStall(context, 40, () => !anyCreeper(bot));
    assert.ok(!anyCreeper(bot), "killed creeper still on the client");
  }
}

/** Return the actor to its start cell in the lane, confirmed by the server before the next arrangement. */
async function returnToStart(context: ScenarioContext, start: readonly [number, number, number]): Promise<void> {
  const [x, y, z] = start;
  assert.ok(await acknowledgedCommand(context, [`tp @s ${start.join(" ")}`], `execute positioned ${x} ${y} ${z} if entity @s[distance=..1]`),
    "return to start not confirmed");
}

export const run: ScenarioRun = async (context): Promise<ClientCompletion> => {
  const cells = escapeCells(context);
  // The bot's own hostile reflex would leave the lane before the creeper lights (2026-12-29: 21 blocks away at the bound): only the escape under test may move it.
  await setFlightPolicy(context, { melee: false, bow: false, retreat: false });
  const step = await runEscape(context, cells);
  const stepVerdict = judgeStepEscape(step);
  await returnToStart(context, cells.start);
  assert.ok(await acknowledgedCommand(context, [ledgeFillCommand(context.arena)], `if block ${cells.probe.join(" ")} grass_block`),
    "ledge control not built");
  const ledgeOutcome = (await runEscape(context, cells)).outcome;
  const controlVerdict = judgeLedgeControl(ledgeOutcome);
  return {
    status: stepVerdict.passed && controlVerdict.passed ? "succeeded" : "failed",
    detail: `step: ${stepVerdict.detail}; control: ${controlVerdict.detail}`,
  };
};
