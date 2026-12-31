// A fetch under a skeleton, hurt with no food: a hide that runs out must end get_items (plan 2026-12-28-fix-repeated-holds Task 3).
// The driver owns the only runtime of its bot (`--without-runtime`): the MCP server, the brain's client over it and `getItems`.
import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Bot } from "mineflayer";
import type { ClientCompletion } from "mine-labs/client";
import { z } from "zod";
import { Body, INSTANT_TYPING, type ActOutcome } from "../../../brain/src/body.ts";
import { McpBotRuntime, newToolClient, type ForegroundTool } from "../../../brain/src/runtime-client.ts";
import type { SkillResult } from "../../../brain/src/skills.ts";
import { getItems } from "../../../brain/src/skills/get-items.ts";
import { createMinecraftRuntime } from "../../../src/runtime/minecraft-runtime.ts";
import { createMinecraftMcpServer } from "../../../src/server/mcp.ts";
import { SERVER_ANSWER_TICKS } from "../../../src/world/world-age.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { drainFood } from "./fixture-food.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";

/** How `recover.ts` ends a hold that ran out with the threat still near. */
const HELD_WORDS = "the threat still prevents leaving cover";
const isSpentHold = (text: string | null | undefined): boolean => text?.includes(HELD_WORDS) === true;
/** How far east of the cover the walk after the fetch goes. */
const WALK_BLOCKS = 5;

/** What the scene saw: the error of each hunt the fetch sent (null: it succeeded), the fetch's own end and the walk after it. */
export interface SpentHoldRun {
  readonly hunts: readonly (string | null)[];
  /** A further hunt was asked for after a hunt ended by a spent hold. */
  readonly sentAgain: boolean;
  readonly step: { readonly status: string; readonly detail?: string } | null;
  readonly alive: boolean;
  /** `arrived`, why the walk did not arrive, or null when none was sent. */
  readonly successor: string | null;
}

/** Green or red only when the first hunt ended on a spent hold; any other run says nothing about the stop and is invalid. */
export function judgeSpentHold(run: SpentHoldRun): ClientCompletion {
  const failed = (why: string): ClientCompletion => ({ status: "failed", detail: `${why}; ${JSON.stringify(run)}` });
  if (!isSpentHold(run.hunts[0])) return failed("invalid: no hold ran out on the first collect_mob_drop");
  // The fetch ends done only when the chicken is carried: the hold came too late to say anything about the stop.
  if (!run.sentAgain && run.step?.status === "done") return failed("invalid: the chicken was got");
  if (run.sentAgain) return failed("red: a second collect_mob_drop was sent after the hold ran out");
  if (!run.alive) return failed("red: the bot died after the hold ran out");
  if (run.step?.status !== "failed" || !isSpentHold(run.step.detail)) return failed("red: the step did not end failed with the hold's words");
  if (run.successor !== "arrived") return failed(`red: the walk after the hold did not arrive: ${run.successor}`);
  return { status: "succeeded", detail: `green: ${JSON.stringify(run)}` };
}

/**
 * Records each hunt `body` sends. A hunt asked after a spent hold is the fault itself: it is not sent (the bot stays in
 * cover), and `stop` ends the fetch.
 */
export function watchHunts(body: Body, stop: () => void, ended: (tool: ForegroundTool, outcome: ActOutcome | null) => void = () => {}) {
  const hunts: (string | null)[] = [];
  let sentAgain = false;
  body.beforeSubmit = async (tool) => {
    if (tool !== "collect_mob_drop" || !hunts.some(isSpentHold)) return false;
    sentAgain = true;
    stop();
    return true;
  };
  body.onAction = (tool, _input, _ms, outcome) => {
    ended(tool, outcome);
    if (tool === "collect_mob_drop" && outcome?.unsent !== true) hunts.push(outcome === null ? "the hunt threw" : outcome.error);
  };
  return { hunts: (): readonly (string | null)[] => hunts, sentAgain: () => sentAgain };
}

export function spentHoldParams(frame: ArenaFrame) {
  const ticks = z.number().int().positive();
  return z.strictObject({
    drain_food: z.number().int().min(1).max(4),
    recovery_timeout_ms: z.number().int().positive(),
    chicken: arenaPoint(frame),
    skeleton: arenaPoint(frame),
    start_ticks: ticks,
    fetch_ticks: ticks,
    successor_ticks: ticks,
  });
}
type Params = z.infer<ReturnType<typeof spentHoldParams>>;

/** The real runtime, its MCP server and the brain's client of it, in one process; `close` ends the three. */
export async function connectBrainRuntime(bot: Bot, incidents: string): Promise<{ runtime: McpBotRuntime; close(): Promise<void> }> {
  const life = new AsyncDisposableStack();
  try {
    const minecraft = await createMinecraftRuntime(bot, {
      incidents: { directory: incidents },
      botData: { storage: { kind: "temporary" }, identity: { worldId: "gather-spent-hold", scope: { kind: "bot", botId: bot.username } } },
    });
    life.defer(() => minecraft.close());
    const server = createMinecraftMcpServer(minecraft, bot.username);
    life.defer(() => server.close());
    const client = newToolClient("gather-spent-hold");
    life.defer(() => client.close());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return { runtime: McpBotRuntime.over(client, bot.username), close: () => life.disposeAsync() };
  } catch (error) {
    await life.disposeAsync();
    throw error;
  }
}

/** Hide when exposed, for a hold of `recoveryTimeoutMs` of game time. */
export async function setHidePolicy(runtime: McpBotRuntime, recoveryTimeoutMs: number): Promise<void> {
  const { policy } = await runtime.status();
  assert.ok(policy, "policy revision unavailable");
  const edit = await runtime.setCombatPolicy({ hide: "when_exposed", recovery_timeout_ms: recoveryTimeoutMs }, policy.revision, "Hide from the skeleton for a short hold.");
  assert.ok(edit.ok, `the hide policy was refused: ${JSON.stringify(edit)}`);
}

/** Hurt, hungry and with nothing to eat: the state in which a hide is a protective hold. */
async function prepareActor(context: ScenarioContext, p: Params): Promise<void> {
  const { bot } = context;
  await drainFood(context, p.drain_food);
  assert.ok(bot.health === 6 && bot.food >= 1 && bot.food <= p.drain_food, `the scene needs health 6 and food 1-${p.drain_food} (got ${bot.health}, ${bot.food})`);
  assert.ok(bot.inventory.items().every((item) => !bot.registry.foodsByName[item.name]), "the actor carries food");
}

/** `/summon` of one of the scene's mobs, confirmed by the server. */
async function summon(context: ScenarioContext, mob: string, [x, y, z]: readonly number[], tag: string, data: string): Promise<void> {
  assert.ok(await acknowledgedCommand(context, [`summon minecraft:${mob} ${x} ${y} ${z} {PersistenceRequired:1b,Tags:["${tag}"],${data}}`],
    `if entity @e[type=minecraft:${mob},tag=${tag}]`), `the ${mob} was not summoned`);
}

/**
 * The fetch with a skeleton let loose once the hunt has set off: a skeleton there at the start would take the body before
 * any hunt is sent. Ends when the fetch does, or is stopped after `fetch_ticks`.
 */
async function fetchUnderFire(context: ScenarioContext, p: Params, body: Body, runtime: McpBotRuntime, stop: AbortController, tag: string): Promise<SkillResult | null> {
  const { bot } = context;
  const signal = context.signal ? AbortSignal.any([context.signal, stop.signal]) : stop.signal;
  const origin = bot.entity.position.clone();
  const fetch: { ended: boolean; result: SkillResult | null } = { ended: false, result: null };
  const fetching = getItems({ runtime, body, signal }, [{ item: "chicken", count: 1 }])
    .then((result) => { fetch.result = result; })
    .catch((error: unknown) => { fetch.result = { status: "failed", detail: `get_items threw: ${String(error)}` }; })
    .finally(() => { fetch.ended = true; });
  try {
    await waitServerTicksOrStall(context, p.start_ticks, () => fetch.ended || bot.entity.position.distanceTo(origin) > 1);
    assert.ok(fetch.ended || bot.entity.position.distanceTo(origin) > 1, "the hunt never set off");
    await summon(context, "skeleton", p.skeleton, tag, `HandItems:[{id:"minecraft:bow",count:1},{}]`);
    await waitServerTicksOrStall(context, p.fetch_ticks, () => fetch.ended);
  } finally {
    if (!fetch.ended) stop.abort();
    await fetching;
  }
  return fetch.result;
}

/** A walk a few blocks from where the fetch left the bot, on the server's word: what the model can still do after the hold. */
async function walkAway(context: ScenarioContext, p: Params, body: Body): Promise<string> {
  const feet = context.bot.entity.position.floored();
  const target = { x: feet.x + WALK_BLOCKS, y: Math.floor(p.chicken[1]), z: feet.z };
  const stop = new AbortController();
  let ended = false;
  let late = false;
  const walking = body.act("navigate", { ...target, range: 1, dig: true, scaffold: true }, "Walk on after the hold.", { signal: stop.signal })
    .finally(() => { ended = true; });
  void walking.catch(() => {});
  try {
    await waitServerTicksOrStall(context, p.successor_ticks, () => ended);
  } finally {
    late = !ended;
    if (late) stop.abort();
    await walking.catch(() => {});
  }
  const outcome = await walking;
  if (late) return `navigate did not end within ${p.successor_ticks} server ticks`;
  if (outcome.status !== "succeeded") return `navigate ${outcome.status}: ${outcome.error}`;
  const there = await acknowledgedCommand(context, [], `if entity @s[x=${target.x},y=${target.y},z=${target.z},distance=..3]`);
  return there ? "arrived" : "navigate succeeded but the server places the bot elsewhere";
}

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const p = spentHoldParams(context.arena).parse(context.scenario.params);
  await prepareActor(context, p);
  await using life = new AsyncDisposableStack();
  let died = false;
  const onDeath = () => { died = true; };
  bot.on("death", onDeath);
  life.defer(() => { bot.off("death", onDeath); });
  const tag = `spent_hold_${bot.username}`;
  const removeMobs = async () => assert.ok(await acknowledgedCommand({ bot }, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "mob cleanup unconfirmed");
  life.defer(removeMobs);
  await summon(context, "chicken", p.chicken, tag, "NoAI:1b");
  assert.equal(await waitServerTicksOrStall(context, SERVER_ANSWER_TICKS, () => bot.nearestEntity((entity) => entity.name === "chicken") !== null),
    "until", "the chicken never reached the client");
  const artifacts = process.env.MINE_LABS_ARTIFACTS_DIR;
  const scratch = life.use(artifacts ? undefined : await mkdtempDisposable(path.join(tmpdir(), "gather-spent-hold-")));
  const connected = await connectBrainRuntime(bot, path.join(artifacts ?? scratch!.path, "incidents"));
  life.defer(() => connected.close());
  await setHidePolicy(connected.runtime, p.recovery_timeout_ms);
  const stop = new AbortController();
  const body = new Body(connected.runtime, (line) => context.log?.(line), INSTANT_TYPING);
  const watch = watchHunts(body, () => stop.abort(), (tool, outcome) => {
    context.log?.(`${tool} ${outcome?.status ?? "threw"} at world age ${bot.time.age}: ${outcome?.error ?? ""}`);
    context.progress(`${tool} ended`);
  });
  const step = await fetchUnderFire(context, p, body, connected.runtime, stop, tag);
  const hunts = [...watch.hunts()], sentAgain = watch.sentAgain();
  await removeMobs();
  const successor = !sentAgain && !died && isSpentHold(hunts[0]) ? await walkAway(context, p, body) : null;
  return judgeSpentHold({ hunts, sentAgain, step, alive: !died, successor });
}
