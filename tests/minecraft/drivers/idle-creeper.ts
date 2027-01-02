// A creeper walks to a bot with no order: what the survival reflexes do about it, on the server's clock.
// Passes when the bot is alive once the creeper is dead (killed or blown up) or 36 blocks away.
import assert from "node:assert/strict";
import type { ClientCompletion } from "mine-labs/client";
import type { Entity } from "prismarine-entity";
import { z } from "zod";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioRun } from "../scenario.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { SERVER_ANSWER_TICKS } from "../../../src/world/world-age.ts";
import { observeDeaths } from "./deaths.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";

const GONE_BLOCKS = 36;

/** One change of body owner or survival response, as the runtime published it. */
interface Transition {
  /** Server ticks since the creeper was on the client. */
  readonly tick: number;
  readonly kind: string;
  readonly source: string;
  readonly owner: string | null;
  readonly response: string | null;
  /** Bot to creeper, `null` once the creeper is gone. */
  readonly distance: number | null;
  readonly health: number;
}

export const run: ScenarioRun = async (context): Promise<ClientCompletion> => {
  const { bot } = context;
  assert.ok(context.onSurvivalReceipt, "this driver needs the runtime's survival receipts");
  const params = z.object({ creeper: arenaPoint(context.arena), observeTicks: z.number().int().positive() }).parse(context.scenario.params);
  const tag = `idle_creeper_${bot.username}`;
  const deaths = observeDeaths(bot);
  const transitions: Transition[] = [];
  let creeper: Entity | undefined;
  let spawnAge = bot.time.age;
  let closest = Infinity;
  let lastDistance = Infinity;
  let blastDistance: number | null = null;
  let gone = false;

  const measure = (): number | null => {
    if (!creeper || gone) return null;
    lastDistance = bot.entity.position.distanceTo(creeper.position);
    closest = Math.min(closest, lastDistance);
    return Number(lastDistance.toFixed(1));
  };
  const onReceipt = (receipt: SurvivalReceipt) => {
    if (!creeper) return;
    const row = { tick: bot.time.age - spawnAge, kind: receipt.kind, source: receipt.source, owner: receipt.status.owner.current,
      response: receipt.status.response?.kind ?? null, distance: measure(), health: bot.health };
    const previous = transitions.at(-1);
    if (previous && previous.owner === row.owner && previous.response === row.response) return;
    transitions.push(row);
  };
  const onTick = () => { measure(); };
  const onGone = (entity: Entity) => { if (entity.id === creeper?.id) { measure(); gone = true; } };
  const onExplosion = () => { if (creeper && blastDistance === null) blastDistance = Number(lastDistance.toFixed(1)); };
  const unsubscribe = context.onSurvivalReceipt(onReceipt);
  bot.on("entityGone", onGone);
  bot.on("entityDead", onGone);
  bot.on("physicsTick", onTick);
  bot._client.on("explosion", onExplosion);
  let completion: ClientCompletion = { status: "failed", detail: "the run ended without a result" };
  let cleared = false;
  let failure: unknown;
  try {
    assert.equal(bot.health, 20, "the actor does not start at health 20");
    assert.ok(await acknowledgedCommand(context, [`summon creeper ${params.creeper.join(" ")} {PersistenceRequired:1b,Tags:["${tag}"]}`],
      `if entity @e[type=creeper,tag=${tag}]`), "creeper summon not confirmed");
    await waitServerTicksOrStall(context, SERVER_ANSWER_TICKS,
      () => (creeper = Object.values(bot.entities).find((entity) => entity.name === "creeper")) !== undefined);
    assert.ok(creeper, "the summoned creeper was never seen");
    spawnAge = bot.time.age;
    measure();
    const over = () => bot.health <= 0 || deaths.deaths.length > 0 || gone || lastDistance >= GONE_BLOCKS;
    await waitServerTicksOrStall(context, params.observeTicks, over);
    // A blast's damage follows the creeper's removal: read health one answer later.
    await waitServerTicksOrStall(context, SERVER_ANSWER_TICKS);
    const alive = bot.health > 0 && deaths.deaths.length === 0;
    const settled = gone || lastDistance >= GONE_BLOCKS;
    const detail = JSON.stringify({ alive, creeperGone: gone, blastDistance, lastDistance: Number(lastDistance.toFixed(1)),
      // After a death the client reads the respawned 20: report 0.
      closest: Number(closest.toFixed(1)), health: alive ? bot.health : 0,
      firstResponse: transitions.find((row) => row.response !== null) ?? null,
      transitions: transitions.slice(0, 30), death: deaths.deaths[0]?.cause ?? null });
    context.log?.(detail);
    completion = { status: alive && settled ? "succeeded" : "failed", detail };
  } catch (error) {
    failure = error;
  } finally {
    unsubscribe();
    bot.off("entityGone", onGone);
    bot.off("entityDead", onGone);
    bot.off("physicsTick", onTick);
    bot._client.off("explosion", onExplosion);
    deaths.dispose();
    // The kill runs without the run's signal: an aborted run still removes its creeper. Its answer says whether one is left.
    cleared = await acknowledgedCommand({ ...context, signal: undefined }, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`);
  }
  // A left creeper fails the scene by name, also when the run threw (the throw is then in the detail).
  if (!cleared) return { status: "failed", detail: `creeper left behind: kill @e[tag=${tag}] was not confirmed${failure === undefined ? "" : `; the run threw: ${String(failure)}`}` };
  if (failure !== undefined) throw failure;
  return completion;
};
