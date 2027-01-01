// A hole stays shut beside a mob (plan 2027-01-01-p5-nights Task 0, spec D4): by day the real Agent runs
// `dig_shelter` for a minute, a zombie with a helmet is summoned by the roofed hole, the step must end with the bot
// still below ground and unhurt; the zombie is then killed and a `go_to` must bring the bot out.
import assert from "node:assert/strict";
import type { ClientCompletion } from "mine-labs/client";
import { watchHealthLoss } from "../drivers/home-night.ts";
import type { ScenarioContext } from "../scenario.ts";
import { flooredCell, playOnBedtimeAgent, skillSteps, waitFor, type BedtimeScene, type Cell } from "./scripted-scene.ts";

type Bot = ScenarioContext["bot"];

const TAG = "hole_beside_mob";
/** The summon and kill commands' answers, in server ticks. */
const SETUP_TICKS = 400;
/** The shaft and its roof by hand. */
const DIG_TICKS = 2400;
/** The one-minute shelter (1200 ticks at 20 tps), its climb and as much again. */
const SHELTER_TICKS = 2400;
const WALK_TICKS = 900;
/** The walk out goes this many blocks west of the hole, away from the zombie on its east. */
const OUT_BLOCKS = 5;

const zombies = (bot: Bot) => Object.values(bot.entities).filter((entity) => entity.name === "zombie");

/** Whether the bot stands on the floor of a hole under `surfaceY` with a block over its head: the roof is on. */
function inRoofedHole(bot: Bot, surfaceY: number): boolean {
  const feet = bot.entity.position.floored();
  return feet.y <= surfaceY - 3 && bot.blockAt(feet.offset(0, 2, 0))?.boundingBox === "block";
}

/** Digs in on the order, brings the mob while the bot is under its roof, and reads where the step left the bot. */
async function shelterBesideMob(scene: BedtimeScene, bot: Bot, surface: Cell, signal: AbortSignal): Promise<string> {
  scene.action.reply({ step: { skill: "dig_shelter", minutes: 1 } }, { done: "the shelter step ended" });
  scene.agent["take"]({ text: "dig in and stay a minute", requester: "Player", purpose: null });
  await waitFor(bot, "the hole is roofed", DIG_TICKS, () => inRoofedHole(bot, surface.y), signal);
  const hurt = watchHealthLoss(bot);
  try {
    bot.chat(`/summon minecraft:zombie ${surface.x + 3} ${surface.y} ${surface.z} {NoAI:1b,PersistenceRequired:1b,Tags:["${TAG}"],ArmorItems:[{},{},{},{id:"minecraft:iron_helmet",count:1}]}`);
    await waitFor(bot, "the zombie stands by the hole", SETUP_TICKS, () => zombies(bot).length > 0, signal);
    await waitFor(bot, "the shelter step ends", SHELTER_TICKS, () => skillSteps(scene.events, "dig_shelter").length > 0, signal);
    const step = skillSteps(scene.events, "dig_shelter")[0]!;
    assert.equal(step.outcome, "done", `the shelter step ends done: ${step.detail}`);
    const at = flooredCell(bot.entity.position);
    assert.ok(at.y < surface.y - 1, `the step ends with the bot below ground, feet at y ${at.y} under surface ${surface.y}: ${step.detail}`);
    assert.ok(inRoofedHole(bot, surface.y), `the roof is still on at the step's end: ${step.detail}`);
    assert.ok(step.detail.includes("I did not open it: zombie"), `the step says the mob kept the hole shut: ${step.detail}`);
    assert.equal(hurt.lost(), 0, `the bot lost health ${hurt.lost()} time(s)`);
    assert.equal(bot.health, 20, "the bot ends at health 20");
    return step.detail;
  } finally {
    hurt.stop();
  }
}

/** With the mob gone, the bot walks out of the hole on a `go_to`. */
async function walkOut(scene: BedtimeScene, bot: Bot, surface: Cell, signal: AbortSignal): Promise<void> {
  bot.chat(`/kill @e[tag=${TAG}]`);
  await waitFor(bot, "the zombie is gone", SETUP_TICKS, () => zombies(bot).length === 0, signal);
  scene.action.reply({ step: { skill: "go_to", x: surface.x - OUT_BLOCKS, y: surface.y, z: surface.z } }, { done: "arrived" });
  scene.agent["take"]({ text: "walk out", requester: "Player", purpose: null });
  await waitFor(bot, "the walk out ends", WALK_TICKS, () => skillSteps(scene.events, "go_to").length > 0, signal);
  const walk = skillSteps(scene.events, "go_to")[0]!;
  assert.equal(walk.outcome, "done", `the walk out is done: ${walk.detail}`);
  assert.ok(bot.entity.position.y >= surface.y, `the bot is out of the hole, feet at y ${bot.entity.position.y}`);
}

/** Runs the real Agent through the shelter beside the mob and the walk out after it. */
export function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  return playOnBedtimeAgent(context, async (scene, surface, signal) => {
    void scene.start();
    const detail = await shelterBesideMob(scene, bot, surface, signal);
    await walkOut(scene, bot, surface, signal);
    return `kept in the hole, then out: ${detail}`;
  }, {
    record: (scene) => `steps=${JSON.stringify(scene.events.filter((event) => event.kind === "step"))}`,
    cleanup: () => bot.chat(`/kill @e[tag=${TAG}]`),
  });
}
