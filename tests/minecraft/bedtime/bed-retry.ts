// A bed refused for a mob is tried again once the mob is gone (plan 2027-01-01-p5-nights Task 0, spec D2): the real
// Agent runs `sleep` with a carried bed in the open, digs the bed shelter in the evening, a zombie is summoned by the
// hole before the bed window, the first `sleep` from the hole is refused, the zombie is killed, and the bot must sleep.
import assert from "node:assert/strict";
import type { ClientCompletion } from "mine-labs/client";
import { z } from "zod";
import { waitServerTicks } from "../drivers/server-ticks.ts";
import type { ScenarioContext } from "../scenario.ts";
import { playOnBedtimeAgent, skillSteps, waitFor, type BedtimeScene, type Cell } from "./scripted-scene.ts";

type Bot = ScenarioContext["bot"];

const TAG = "bed_retry";
/** The game's night starts at 12542; the scene starts in the evening, where the shelter is dug but no bed is used yet. */
const NIGHT_TIME = 13000;
/** The dusk question and the summon and kill commands' answers, in server ticks. */
const SETUP_TICKS = 400;
/** The shaft, its roof and the bed pocket by hand. */
const DIG_TICKS = 2400;
/** A shelter's wait slice is 15 s of wall time (300 ticks at 20 tps): three of them, for the sleep that follows one. */
const SLEEP_TICKS = 900;
/** The zombie stands this long after the refusal, two wait slices at 20 tps and four at 10: no sleep may be sent meanwhile. */
const HOLD_TICKS = 600;
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

const zombies = (bot: Bot) => Object.values(bot.entities).filter((entity) => entity.name === "zombie");

/** Whether the bot stands on the floor of a roofed shelter under `surfaceY` with a bed pocket (two cells, two high) dug beside it. */
function inRoofedPocketHole(bot: Bot, surfaceY: number): boolean {
  const feet = bot.entity.position.floored();
  if (feet.y > surfaceY - 3 || bot.blockAt(feet.offset(0, 2, 0))?.boundingBox !== "block") return false;
  return SIDES.some(([dx, dz]) => [1, 2].every((k) => [0, 1].every((up) => bot.blockAt(feet.offset(k * dx, up, k * dz))?.name === "air")));
}

/** The `sleep` calls the Agent sent, in order. */
const sleepCalls = (scene: BedtimeScene) => scene.calls.filter((call) => (call.request as { name?: unknown }).name === "sleep");

/**
 * A reply that carries a finished `sleep` action. A slow sleep's own call answers `pending` with no text, and a later
 * `wait_for_action` brings the end, so the replies are read by what they hold, not by which call got them.
 */
const sleepSettled = z.object({ structuredContent: z.object({ response: z.object({ data: z.object({
  state: z.literal("settled"),
  output: z.object({ action: z.literal("sleep"), result: z.object({ status: z.string(), error: z.string().optional() }) }),
}) }) }) });

/** How each `sleep` action ended, in order: its error, else its status. */
export const sleepAnswers = (calls: BedtimeScene["calls"]): string[] => calls.flatMap((call) => {
  const reply = sleepSettled.safeParse(call.response);
  if (!reply.success) return [];
  const { result } = reply.data.structuredContent.response.data.output;
  return [result.error ?? result.status];
});

/** Digs in at dusk on the `sleep` order, then summons the zombie, opens the bed window and removes the mob after the refusal. */
async function refusedThenClear(scene: BedtimeScene, bot: Bot, surface: Cell, signal: AbortSignal): Promise<string> {
  scene.action.reply({ done: "carry on" });
  void scene.start();
  await waitFor(bot, "the dusk question is answered", SETUP_TICKS,
    () => scene.events.some((event) => event.kind === "situation" && event.event === "decided" && event.situation === "night"), signal);
  scene.action.reply({ step: { skill: "sleep" } }, { done: "the sleep step ended" });
  scene.agent["take"]({ text: "sleep in your bed tonight", requester: "Player", purpose: null });
  await waitFor(bot, "the bot stands in a roofed hole with its bed pocket", DIG_TICKS, () => inRoofedPocketHole(bot, surface.y), signal);
  bot.chat(`/summon minecraft:zombie ${surface.x + 3} ${surface.y} ${surface.z} {NoAI:1b,PersistenceRequired:1b,Tags:["${TAG}"]}`);
  await waitFor(bot, "the zombie stands by the hole", SETUP_TICKS, () => zombies(bot).length > 0, signal);
  const sent = sleepCalls(scene).length;
  const ended = sleepAnswers(scene.calls).length;
  bot.chat(`/time set ${NIGHT_TIME}`);
  await waitFor(bot, "a sleep from the hole ends", SLEEP_TICKS, () => sleepAnswers(scene.calls).length > ended, signal);
  const first = sleepAnswers(scene.calls)[ended]!;
  assert.ok(first.includes("BED_HOSTILES_NEARBY"), `the first sleep from the hole is refused for the mob: ${first}`);
  const held = await waitServerTicks(bot, HOLD_TICKS, { signal });
  assert.equal(held, "moved", `the zombie stood its ticks: ${held}`);
  assert.equal(sleepCalls(scene).length, sent + 1,
    `no second sleep while the zombie stands: ${sleepAnswers(scene.calls).slice(ended).join(" | ")}`);
  bot.chat(`/kill @e[tag=${TAG}]`);
  await waitFor(bot, "the zombie is gone", SETUP_TICKS, () => zombies(bot).length === 0, signal);
  await waitFor(bot, `the bot sleeps within ${SLEEP_TICKS} server ticks once the mob is gone`, SLEEP_TICKS, () => bot.isSleeping, signal);
  return `refused for the mob, then asleep: ${sleepCalls(scene).length} sleep calls`;
}

/** Runs the real Agent through the refused bed; the scene succeeds only when the bot lies in it after the mob is gone. */
export function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  return playOnBedtimeAgent(context, (scene, surface, signal) => refusedThenClear(scene, bot, surface, signal), {
    record: (scene) => `steps=${JSON.stringify(skillSteps(scene.events, "sleep"))}; sleeps=${sleepAnswers(scene.calls).join(" | ")}`,
    cleanup: () => bot.chat(`/kill @e[tag=${TAG}]`),
  });
}
