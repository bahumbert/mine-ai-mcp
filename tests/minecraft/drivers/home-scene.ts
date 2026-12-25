// The parts the home scenes share: `small-home.ts`, `small-home-swap.ts` and `house-open-claim.ts` read the same params (the
// template, the door, the facing) and start the scene the same way; the two house scenes (`small-home.ts`, `house-open-claim.ts`)
// also time each phase of a run by the server's ticks and walk the bot off the house after the build. A driver imports them from
// here; this module imports no scene's driver.
import assert from "node:assert/strict";
import { z } from "zod";
import { FACINGS } from "#brain/building/blueprint.ts";
import { navigateInput } from "#brain/skills/positions.ts";
import type { ScenarioContext } from "../scenario.ts";
import { arenaCell } from "../arena/params.ts";
import type { createBedtimeAgent } from "../bedtime/agent.ts";
import { waitFor } from "../bedtime/scripted-scene.ts";

/** The agent's start-up, in server ticks: a stall backstop of `waitFor`, the same bound in every home scene. */
const FIRST_ASK_TICKS = 200;
/** A give of items the bot carries from the next moment, in server ticks: the same bound as the door and the sign. */
export const GIFT_TICKS = 40;
/** The walk away from the door (x and z), past the plot and the house, so the sign watch has a move to scan after the build. */
const WALK_AWAY = { x: 8, z: -4 };

export type Scene = Awaited<ReturnType<typeof createBedtimeAgent>>;
export type Bot = ScenarioContext["bot"];
export type Cell = { x: number; y: number; z: number };

/** A cell as the witnesses and failures name it. */
export const cellText = ({ x, y, z }: Cell): string => `${x} ${y} ${z}`;
export const sameCell = (a: Cell, b: Cell): boolean => a.x === b.x && a.y === b.y && a.z === b.z;

/** The params every home scene reads: the house's template, its door cell (arena-local) and the facing. A scene adds its own with `.extend`. */
export function homeParams(arena: Parameters<typeof arenaCell>[0]) {
  return z.strictObject({
    template: z.string().min(1),
    door: arenaCell(arena),
    facing: z.enum(FACINGS).default("north"),
  });
}

/** The server ticks of each named phase of a run, read from the world age: `span(name)` ends the phase that began at the last span. */
export function phaseSpans(bot: Bot) {
  const spans: string[] = [];
  let from = bot.time.age;
  const span = (name: string) => {
    spans.push(`${name} ${bot.time.age - from}`);
    from = bot.time.age;
  };
  return { spans, span };
}

/** Starts the scene and waits, at most FIRST_ASK_TICKS server ticks, until its real Agent listens. */
export async function startListening(scene: Scene, bot: Bot, signal: AbortSignal): Promise<void> {
  void scene.start();
  await waitFor(bot, "the agent listens", FIRST_ASK_TICKS, () => scene.logs.some((line) => line.startsWith("listening as")), signal);
}

/** Walks to WALK_AWAY from the door, so the sign watch has a move to scan after the build. */
export async function walkAway(scene: Scene, door: Cell, signal: AbortSignal): Promise<void> {
  const target = { x: door.x + WALK_AWAY.x, y: door.y, z: door.z + WALK_AWAY.z };
  const walked = await scene.agent["body"].act("navigate", navigateInput(target, 0), "Walk away from my house.", { signal });
  assert.equal(walked.status, "succeeded", `walk away from the house to ${cellText(target)}: ${walked.error ?? walked.status}`);
}
