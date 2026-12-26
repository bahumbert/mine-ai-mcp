// An evade out of a pocket whose only way out is one stone, under a zombie's blows: a knock must not restart the escape.
import assert from "node:assert/strict";
import type { ClientCompletion } from "mine-labs/client";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { z } from "zod";
import { DEFAULT_COMBAT_POLICY } from "../../../src/survival/policy/combat/contract.ts";
import { serverTickPace, type ServerTickPace, type TickMark } from "../../../src/world/server-tick-pace.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaCell, arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { observeDeaths } from "./deaths.ts";
import { flightEvents, setFlightPolicy } from "./evade-flight-policy.ts";
import { giveEffect } from "./fixture-effect.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** A zombie summoned in reach hits once it has picked its target; 10 s of game time is far past that. */
const FIRST_HIT_TICKS = 200;
/**
 * A zombie's next blow comes about 20 server ticks after the last. Allowing the flight this long after the first puts that
 * blow about 8 ticks into the escape: in the search at 20 tps, in the dig at 10 tps. Allowed at once, a 10 tps escape digs
 * out before any blow (6 of 15 runs, 2026-12-23).
 */
const RELEASE_TICKS = 12;
/** Resistance level 4: a hit does a fifth of its damage, so a bot held in the pocket lives past the bound and is measured. */
const RESISTANCE_AMPLIFIER = 3;
/**
 * Empty equipment keeps `finalizeSpawn` from changing the encounter. A zombie that cannot walk stays on its side of the bot,
 * so every knock goes the same way and it never follows the bot out.
 */
const ZOMBIE = `PersistenceRequired:1b,IsBaby:0b,HandItems:[{},{}],ArmorItems:[{},{},{},{}],attributes:[{id:"minecraft:movement_speed",base:0}]`;

export function paramsSchema(arena: ArenaFrame) {
  return z.strictObject({ zombie: arenaPoint(arena), plug: arenaCell(arena), withinTicks: z.number().int().positive() });
}

/** The hostile reflex's evades, for the detail only. */
async function evades(context: ScenarioContext) {
  const schema = z.object({ type: z.literal("survival_outcome"), payload: z.object({ source: z.literal("hostile_reflex"),
    evidence: z.object({ outcome: z.object({ outcome: z.string(), knocks: z.number().optional(), elapsedTicks: z.number().nullable().optional() }) }) }) });
  return (await flightEvents(context)).flatMap((event) => {
    const parsed = schema.safeParse(event);
    return parsed.success ? [parsed.data.payload.evidence.outcome] : [];
  });
}

/** The first blow's mark, and the zombie's blows on a bot still behind the stone once its escape was allowed. */
function watchBlows(bot: Bot, plug: Vec3, pace: ServerTickPace) {
  let health = bot.health;
  let firstHit: TickMark | null = null;
  let escaping = false;
  let duringEscape = 0;
  const onHealth = () => {
    if (bot.health < health) {
      firstHit ??= pace.mark();
      // The magma behind the bot burns it too; only a loss of health off it is the zombie's.
      const floor = bot.blockAt(bot.entity.position.offset(0, -0.5, 0))?.name;
      if (escaping && floor !== "magma_block" && bot.blockAt(plug)?.name === "stone") duringEscape++;
    }
    health = bot.health;
  };
  bot.on("health", onHealth);
  return {
    firstHit: () => firstHit,
    duringEscape: () => duringEscape,
    escapeStarts: () => { escaping = true; },
    stop: () => { bot.off("health", onHealth); },
  };
}

/**
 * Summon the zombie into the pocket, allow the flight a little after it has hit (a bot that sees it first can be out before
 * any blow), and wait until the bot stands where a stopped melee threat counts as unable to reach it (`evade_clear_range`).
 * The bound runs from the first hit, in server ticks; a run with no blow during the escape proves nothing.
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = paramsSchema(context.arena).parse(context.scenario.params);
  const { bot, signal } = context;
  const plug = new Vec3(params.plug.x, params.plug.y, params.plug.z);
  const clear = DEFAULT_COMBAT_POLICY.evade_clear_range;
  assert.equal(bot.blockAt(plug)?.name, "stone", "the way out starts closed by one stone");
  // No swings and no bow: a blow of the bot's would knock the zombie back and give the dig the time the scene withholds.
  await setFlightPolicy(context, { melee: false, bow: false, retreat: false });
  await giveEffect(context, "resistance", RESISTANCE_AMPLIFIER);
  const deaths = observeDeaths(bot);
  const pace = serverTickPace(bot);
  const blows = watchBlows(bot, plug, pace);
  try {
    const zombie = () => Object.values(bot.entities).find((entity) => entity.name === "zombie");
    const separated = () => {
      const at = zombie()?.position;
      return at !== undefined && at.distanceTo(bot.entity.position) >= clear;
    };
    bot.chat(`/summon minecraft:zombie ${params.zombie.join(" ")} {${ZOMBIE}}`);
    const hit = await waitServerTicks(bot, FIRST_HIT_TICKS, { signal, until: () => blows.firstHit() !== null });
    assert.notEqual(hit, "stalled", "the server's clock stood still before the first blow");
    assert.equal(hit, "until", "the zombie never hit the actor");
    const firstHit = blows.firstHit()!;
    await waitServerTicks(bot, RELEASE_TICKS, { signal, until: () => pace.creditedSince(firstHit) >= RELEASE_TICKS });
    await setFlightPolicy(context, { retreat: true });
    blows.escapeStarts();
    const waited = await waitServerTicks(bot, params.withinTicks, { signal, until: () => separated() || deaths.deaths.length > 0 });
    assert.notEqual(waited, "stalled", "the server's clock stood still during the escape");
    const ticks = pace.creditedSince(firstHit);
    const out = separated();
    const hitsDuringEscape = blows.duringEscape();
    const detail = JSON.stringify({ separated: out, ticksFromFirstHit: ticks, hitsDuringEscape,
      plug: bot.blockAt(plug)?.name ?? null, distance: zombie()?.position.distanceTo(bot.entity.position) ?? null,
      health: bot.health, deaths: deaths.deaths.length, evades: await evades(context) });
    if (hitsDuringEscape === 0) return { status: "failed", detail: `not exercised: no blow during the escape: ${detail}` };
    const inTime = out && ticks <= params.withinTicks && deaths.deaths.length === 0;
    return { status: inTime ? "succeeded" : "failed", detail };
  } finally {
    blows.stop();
    deaths.dispose();
  }
}
