// A hunt whose quarry stands behind a zombie: the reflex flees, the order walks back, and again. The trial passes when
// the order is returned as stalled within the flight limit and the next request runs. An order that, under the limit,
// ended some other way or was still running at its tick budget never reached the situation: its failure says NOT
// EXERCISED, which a count reports beside its passes and reds, never silently drops.
import assert from "node:assert/strict";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { STALLED_CODE } from "../../../src/survival/state/request-stall.ts";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { drainFood } from "./fixture-food.ts";
import { trialOutcome } from "./receipt-trials.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";

const requestSchema = z.strictObject({
  action: z.string().trim().min(1),
  input: z.record(z.string(), z.unknown()),
  drain_food: z.number().int().min(1).max(20),
  max_flights: z.number().int().positive(),
  order_ticks: z.number().int().positive(),
  successor_blocks: z.number().int().positive(),
});
type Request = z.infer<typeof requestSchema>;

/**
 * Server ticks a cancelled order or the successor's walk may take to settle. A cancelled order waits at most for a flight
 * under way, bounded by the policy's 300-tick evade budget; the successor's walk measured 828-1032 ms at 20 and 10 tps
 * (at most 21 ticks, 30 runs, 2026-12-27). Under Mine Labs' 520-tick still window, so this bound reports its own failure first.
 */
const SETTLE_TICKS = 400;
// Every zombie near the actor: the lane's own one, never another lane's (they stand 512 blocks apart).
const ZOMBIES = "@e[type=minecraft:zombie,distance=..80]";

/** A call whose settlement the driver waits for in server ticks. */
function watched(call: Promise<ScenarioCall>) {
  const state: { ended: boolean; call?: ScenarioCall; settled: Promise<void> } = { ended: false, settled: Promise.resolve() };
  state.settled = call.then((answer) => { state.call = answer; }).finally(() => { state.ended = true; });
  void state.settled.catch(() => {});
  return state;
}

/** Kill the lane's zombie and have the server confirm that none is left. */
async function removeZombie(context: ScenarioContext): Promise<void> {
  assert.ok(await acknowledgedCommand({ bot: context.bot }, [`kill ${ZOMBIES}`], `unless entity ${ZOMBIES}`), "zombie removal unconfirmed");
}

/** Run the order until it ends, the bot dies, or it has fled more often than the limit or for longer than its budget. */
async function runOrder(context: ScenarioContext, request: Request) {
  const { bot } = context;
  assert.ok(context.onSurvivalReceipt, "the flight count requires receipt observation");
  let flights = 0;
  let died = false;
  const onDeath = () => { died = true; };
  const stopReceipts = context.onSurvivalReceipt((receipt) => {
    if (receipt.source !== "hostile_reflex" || receipt.kind !== "outcome" || trialOutcome(receipt).response !== "evade") return;
    flights++;
    context.progress(`flight ${flights}`);
  });
  bot.on("death", onDeath);
  const cancel = new AbortController();
  const order = watched(context.call(request.action, arenaActionInput(request.input, context.arena), { signal: cancel.signal }));
  try {
    await waitServerTicksOrStall(context, request.order_ticks, () => order.ended || died || flights > request.max_flights);
    const own = order.ended;
    const seen = flights;
    if (!own) {
      cancel.abort(new Error("the trial is judged"));
      // The zombie goes first: a flight under way has nothing left to flee, so the reflex lets the body go.
      await removeZombie(context);
      await waitServerTicksOrStall(context, SETTLE_TICKS, () => order.ended);
      assert.ok(order.ended, "the cancelled order did not settle");
    }
    await order.settled;
    return { own, flights: seen, died, call: order.call! };
  } finally {
    bot.off("death", onDeath);
    stopReceipts();
    cancel.abort();
  }
}

/** Why the order's end is not the pass, or null when it was returned as stalled within the limit. */
function refusalOf(request: Request, order: Awaited<ReturnType<typeof runOrder>>): string | null {
  const { own, flights, died, call } = order;
  if (died) return `the bot died after ${flights} flights: ${call.summary}`;
  if (flights > request.max_flights) return `${flights} flights and the order had not ended: ${call.summary}`;
  // The error, not the summary: it is what the brain reads of a returned hunt (the interruptions are not).
  const error = "error" in call.result ? String(call.result.error) : "";
  if (own && call.result.status !== "succeeded" && error.includes(STALLED_CODE)) return null;
  const what = own ? `ended without ${STALLED_CODE}` : "was still running at its tick budget";
  return flights < request.max_flights
    ? `NOT EXERCISED: after ${flights} flights the order ${what}: ${call.summary}`
    : `after ${flights} flights the order ${what}: ${call.summary}`;
}

/** Drain to the scene's food, run the order, and on a stalled return walk on to where the zombie stood. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const request = requestSchema.parse(context.scenario.params);
  const { bot } = context;
  await drainFood(context, request.drain_food);
  const order = await runOrder(context, request);
  const refusal = refusalOf(request, order);
  if (refusal !== null) return { status: "failed", detail: refusal };
  await removeZombie(context);
  const from = bot.entity.position.floored();
  const target = from.x + request.successor_blocks;
  const next = watched(context.call("navigate", { x: target, y: from.y, z: from.z, range: 1 }));
  await waitServerTicksOrStall(context, SETTLE_TICKS, () => next.ended);
  assert.ok(next.ended, "the successor navigate did not settle");
  await next.settled;
  // The server's word on the arrival, never the client's own position: within the walk's range of the target block's middle.
  const arrived = await acknowledgedCommand(context, [], `if entity @s[x=${target + 0.5},y=${from.y},z=${from.z + 0.5},distance=..2]`);
  const passed = next.call!.result.status === "succeeded" && arrived && bot.health > 0;
  return {
    status: passed ? "succeeded" : "failed",
    detail: `${order.flights} flights, ${order.call.summary}; then, ${arrived ? "arrived" : "not arrived"} by the server: ${next.call!.summary}`,
  };
}
