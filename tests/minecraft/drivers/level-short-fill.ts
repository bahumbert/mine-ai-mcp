// The short-fill scene: the real Agent levels a 6 x 6 zone with 8 one-deep holes (`level_area`, sent by a scripted model) from
// the 8 dirt it carries. The first fill call is held while 2 of that dirt are taken off the bot by command, so the build ends
// two cells short; the levelling fetches 2 dirt from the patch outside the zone and sends the batch again. The loss is made by
// hand: the scene proves the fetch, not what loses dirt in a game. Witnesses: the step is done and the 8 cells hold dirt.
import assert from "node:assert/strict";
import type { ClientCompletion } from "mine-labs/client";
import { z } from "zod";
import { arenaCell } from "../arena/params.ts";
import { playOnBedtimeAgent, skillSteps, waitFor, type BedtimeScene, type Cell } from "../bedtime/scripted-scene.ts";
import type { ScenarioContext } from "../scenario.ts";
import { cellText, GIFT_TICKS, phaseSpans, startListening } from "./home-scene.ts";
import { acknowledgedCommand } from "./server-commands.ts";

/** The dirt the Actor starts with (one per hole) and how many of it are taken off it during the first fill call. */
const CARRIED_DIRT = 8;
const LOST_DIRT = 2;
/**
 * The level step's backstop, in server ticks: the fill, the fetch of the lost dirt and the second fill. 4 times the longest
 * measured span (300 to 400 in 8 runs at 20 ticks a second, 153 to 200 in 7 at 10), and under the goal's timeout at both.
 */
const LEVEL_TICKS = 1600;

type Bot = ScenarioContext["bot"];

const dirtCarried = (bot: Bot): number => bot.inventory.items().filter((item) => item.name === "dirt").reduce((sum, item) => sum + item.count, 0);

/** The block names the cells hold now, every chunk loaded. */
async function blocksAt(scene: BedtimeScene, cells: readonly Cell[]): Promise<string[]> {
  const reads = await scene.runtime.cellsAt(cells);
  return cells.map((cell, index) => {
    const read = reads[index];
    assert.ok(read?.loaded, `the cell ${cellText(cell)} is loaded`);
    return read.name;
  });
}

/** Takes {@link LOST_DIRT} dirt off the bot on the server and waits until its inventory shows it. */
async function loseDirt(bot: Bot, signal: AbortSignal): Promise<void> {
  assert.ok(await acknowledgedCommand({ bot, signal }, [`clear @s dirt ${LOST_DIRT}`]), "the clear command was not answered");
  await waitFor(bot, `the bot carries ${CARRIED_DIRT - LOST_DIRT} dirt`, GIFT_TICKS, () => dirtCarried(bot) === CARRIED_DIRT - LOST_DIRT, signal);
}

/**
 * Holds the first `build_structure` call of the body (the fill: this zone has nothing to dig) while the dirt is taken off the
 * bot; returns how many such calls were sent.
 */
function holdFirstFill(scene: BedtimeScene, bot: Bot, signal: AbortSignal): () => number {
  const body = scene.agent["body"];
  const act = body.act.bind(body);
  let builds = 0;
  body.act = async (...args: Parameters<typeof act>) => {
    const [tool, input] = args;
    if (tool === "build_structure" && ++builds === 1) {
      const blocks = input.blocks as readonly { readonly block_name: string }[];
      assert.ok(blocks.every(({ block_name }) => block_name === "dirt"), "the first build call is the dirt fill");
      await loseDirt(bot, signal);
    }
    return act(...args);
  };
  return () => builds;
}

/** The scene: the step, its end and the witnesses. */
async function levelShortOfDirt(context: ScenarioContext, scene: BedtimeScene, signal: AbortSignal): Promise<string> {
  const { bot } = context;
  const params = z.strictObject({ from: arenaCell(context.arena), to: arenaCell(context.arena), holes: z.array(arenaCell(context.arena)) }).parse(context.scenario.params);
  const { from, to, holes } = params;
  const { spans, span } = phaseSpans(bot);
  await startListening(scene, bot, signal);
  await waitFor(bot, "the bot carries its dirt and shovel", GIFT_TICKS, () => dirtCarried(bot) === CARRIED_DIRT && bot.inventory.items().some((item) => item.name === "stone_shovel"), signal);
  assert.deepEqual(await blocksAt(scene, holes), holes.map(() => "air"), "the holes are open at the start");
  span("listen");
  const builds = holdFirstFill(scene, bot, signal);
  scene.action.reply({ step: { skill: "level_area", x1: from.x, z1: from.z, x2: to.x, z2: to.z, y: from.y } }, { done: "level step ended" });
  scene.agent["take"]({ text: "level this ground", requester: "Player", purpose: null });
  await waitFor(bot, "the level step ends", LEVEL_TICKS, () => skillSteps(scene.events, "level_area").length >= 1, signal);
  span("level");
  const step = skillSteps(scene.events, "level_area")[0]!;
  assert.equal(step.outcome, "done", `the level step is done: ${step.detail}`);
  // A hold that no longer sits on the skill's route would take no dirt, and 8 dirt fill 8 holes in one build.
  assert.ok(builds() >= 2, `the fill ran short and was sent again, not ${builds()} build calls`);
  assert.deepEqual(await blocksAt(scene, holes), holes.map(() => "dirt"), "the 8 cells hold dirt");
  return `step done after ${builds()} build calls: ${step.detail}; 8 cells hold dirt; server ticks: ${spans.join(", ")}`;
}

/** Runs the scene on the bare bot with the real Agent, its runtime and a scripted model. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  return playOnBedtimeAgent(context, (scene, _start, signal) => levelShortOfDirt(context, scene, signal), {
    record: (scene) => `steps: ${skillSteps(scene.events, "level_area").map((step) => `${step.outcome} ${step.detail}`).join(" | ") || "none"}`,
    cleanup: () => {},
  });
}
