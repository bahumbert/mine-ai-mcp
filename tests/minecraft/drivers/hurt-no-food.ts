// P4-26 observation lifetime, independent of the shared flight driver.
// Run .agent/scripts/scenario/p426-preflight.sh and apply .agent/scripts/scenario/p426-temporary-trace.patch before submitting.
import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { ClientCompletion } from "mine-labs/client";
import { SERVER_ANSWER_TICKS, waitForWorldAge } from "../../../src/world/world-age.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";
import { enclosedInPlace } from "../../../src/survival/responses/shelter-cells.ts";
import { protectionShell } from "../../../src/survival/positioning/combat/planner.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { trialParams, trialOutcome, qualifyKnock, qualifyArm, qualifySecondFlight, qualifyHold, trialStatus, type TrialParams, type TrialEvent, type TraceEvent } from "./hurt-no-food-judge.ts";
type ClockContext = { readonly bot: Bot; readonly signal?: AbortSignal };
/** Await the actual server clock. */
export async function trialWait(context: ClockContext, ticks: number, until?: () => boolean): Promise<string> {
  const result = await waitForWorldAge(context.bot, ticks, { wallMs: Infinity, stallMs: DRIVER_CLOCK_STOPPED_MS, signal: context.signal, until });
  assert.notEqual(result, "stalled", "P4-26 server clock stalled");
  return result;
}
let commandOrdinal = 0;
/** A command requires an acknowledged server reply. */
export async function trialCommand(context: ClockContext, commands: readonly string[], query = "if entity @s"): Promise<boolean> {
  context.signal?.throwIfAborted();
  const prefix = `p426:${++commandOrdinal}:`;
  const key = `v_${context.bot.username}`;
  let answer: string | undefined;
  const onMessage = (text: string) => { if (text.startsWith(prefix)) answer = text.slice(prefix.length); };
  context.bot.on("messagestr", onMessage);
  try {
    for (const command of commands) context.bot.chat(`/${command}`);
    context.bot.chat(`/execute store success storage mine_ai:p426 ${key} int 1 ${query}`);
    context.bot.chat(`/tellraw @s ${JSON.stringify([{ text: prefix }, { nbt: key, storage: "mine_ai:p426" }])}`);
    assert.equal(await trialWait(context, SERVER_ANSWER_TICKS, () => answer !== undefined), "until", "command reply missing");
    assert.match(answer!, /^[01]$/u, "malformed command reply");
    return answer === "1";
  } finally { context.bot.off("messagestr", onMessage); }
}
// Full body to food 4 under hunger 255, measured 2026-12-06: 87-149 server ticks at 20 tps (n=118), 111-119 at 10 tps
// (n=34); 2.7 times the worst.
const DRAIN_TICKS = 400;
// Saturation drains without a packet; the shortest still-goal bound of these scenes is 100 ticks.
const DRAIN_REPORT_TICKS = 20;
/** Drain hunger from the client, which sees each food change as the server makes it: a harness poll can overshoot to zero. */
export async function drainFood(context: ClockContext & Partial<Pick<ScenarioContext, "progress">>, target: number): Promise<void> {
  const { bot } = context;
  if (bot.food <= target) return;
  let released = false;
  const release = () => { released = true; bot.chat("/effect clear @s minecraft:hunger"); };
  const changed = () => { if (!released && bot.food <= target) release(); };
  bot.on("health", changed);
  try {
    bot.chat("/effect give @s minecraft:hunger infinite 255 true");
    for (let waited = 0; !released && waited < DRAIN_TICKS; waited += DRAIN_REPORT_TICKS) {
      await trialWait(context, DRAIN_REPORT_TICKS, () => released);
      context.progress?.(`P4-26 draining hunger: food ${bot.food}`);
    }
    assert.ok(released, `P4-26 hunger did not drain to ${target}`);
  } finally {
    bot.off("health", changed);
    if (!released) release();
  }
  assert.ok(await trialCommand(context, [], 'unless entity @s[nbt={active_effects:[{id:"minecraft:hunger"}]}]'), "hunger release unconfirmed");
}
/** Keep action settlement owned until cancellation has actually released it. */
function navigate(context: ScenarioContext, [x, y, z]: readonly number[]) {
  const action: { ended: boolean; result?: ScenarioCall; promise: Promise<void> } = { ended: false, promise: Promise.resolve() };
  action.promise = context.call("navigate", { x, y, z, range: 1, dig: true, scaffold: true })
    .then(result => { action.result = result; }).finally(() => { action.ended = true; });
  void action.promise.catch(() => {});
  return action;
}
/** Read the actual shell throughout the registered hold clock; absence is an honest old-code red. */
async function witnessHold(context: ScenarioContext, p: TrialParams, tag: string, done: () => boolean) {
  const { bot } = context;
  const readings: { tick: number; closed: boolean; near: boolean }[] = [];
  let began: number | undefined;
  let removedAt: number | undefined;
  let broken = false;
  const changed = () => { if (began !== undefined && !enclosedInPlace(bot)) broken = true; };
  bot.on("blockUpdate", changed);
  try {
    const deadline = bot.time.age + p.observe_ticks;
    while (!done() && bot.time.age < deadline) {
      const status = (await context.call("view_status", {})).survival;
      const budget = status?.budgets.find(b => b.name === "covered_recovery");
      began ??= budget && bot.time.age - budget.spent;
      changed();
      if (budget && enclosedInPlace(bot)) {
        const feet = bot.entity.position.floored();
        const query = protectionShell(feet, [feet]).map(cell => {
          const block = bot.blockAt(cell)!;
          const properties = Object.entries(block.getProperties()).map(([key, value]) => `${key}=${value}`).join(",");
          return `if block ${cell.x} ${cell.y} ${cell.z} minecraft:${block.name}${properties ? `[${properties}]` : ""}`;
        }).join(" ");
        const closed = await trialCommand(context, [], query);
        readings.push({ tick: bot.time.age, closed, near: await trialCommand(context, [], `if entity @e[tag=${tag},distance=..${status!.policy.effective.combat.evade_safe_range}]`) });
        if (p.remove_threat_ticks && removedAt === undefined && bot.time.age - began! >= p.remove_threat_ticks) {
          assert.ok(await trialCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "threat removal unconfirmed"); removedAt = bot.time.age;
        }
      }
      await trialWait(context, Math.min(20, deadline - bot.time.age), done);
    }
  } finally { bot.off("blockUpdate", changed); }
  return { began, removedAt, broken, readings };
}
/** Drain the actor's food when the scene asks, validate the declared actor and read back the requested policy. */
async function prepareTrial(context: ScenarioContext) {
  const p = trialParams(context.arena).parse(context.scenario.params);
  const { bot } = context;
  if (p.drain_food !== undefined) await drainFood(context, p.drain_food);
  const food = bot.food;
  assert.ok(bot.health === 6 && food >= 1 && food <= 4, `P4-26 requires health 6 and food 1-4 (got [${bot.health}, ${food}])`);
  assert.ok(bot.inventory.items().every(item => !bot.registry.foodsByName[item.name]), "P4-26 actor carries food");
  const before = await context.call("view_status", {});
  assert.ok(before.survivalPolicy?.revision, "policy revision unavailable");
  const combat = { hide: p.hide_policy, ...(p.evade_timeout_ms ? { evade_timeout_ms: p.evade_timeout_ms } : {}),
    ...(p.recovery_timeout_ms ? { recovery_timeout_ms: p.recovery_timeout_ms } : {}) };
  const policy = await context.call("set_survival_policy", { operation: "set", expected_revision: before.survivalPolicy?.revision,
    changes: { combat }, lifetime: { kind: "session" }, reason: "P4-26 independent acceptance collection" });
  assert.equal(policy.result.status, "succeeded");
  const stored = (await context.call("view_status", {})).survivalPolicy;
  for (const [key, value] of Object.entries(combat)) assert.equal(Reflect.get(stored!.effective.combat, key), value);
  return { p, bot, food, stored: stored! };
}
/** Authoritative arrival, including its answer, must fit the same successor budget. */
async function observeSuccessor(context: ScenarioContext, p: TrialParams, active: ReturnType<typeof navigate>, began: number) {
  await trialWait(context, p.successor_ticks, () => active.ended);
  let observationError: string | null = null;
  const observed = active.ended ? await readResumeObservation(context, "entity @s", `p426_${++commandOrdinal}`)
    .catch(error => { context.signal?.throwIfAborted(); observationError = String(error); return null; }) : null;
  return { ticks: context.bot.time.age - began, late: context.bot.time.age - began > p.successor_ticks, result: active.result?.result, observed, observationError,
    arrived: context.bot.time.age - began <= p.successor_ticks && active.result?.result.status === "succeeded" && !!observed?.matched && observed.position.floored().distanceTo(new Vec3(...p.next_target)) <= 1 };
}
/** Collect first, clean lane threats, then prove a separate foreground request. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { p, bot, food, stored } = await prepareTrial(context);
  await using life = new AsyncDisposableStack();
  const events: TrialEvent[] = [];
  const trace: TraceEvent[] = [];
  let ordinal = 0;
  let admission: number | undefined;
  let deathTick: number | undefined;
  let windowOpen = true;
  let lateDeath = false;
  const died = () => { if (windowOpen) deathTick ??= bot.time.age; else lateDeath = true; };
  bot.on("death", died);
  life.defer(() => { bot.off("death", died); });
  assert.ok(context.onSurvivalReceipt, "P4-26 requires receipt observation");
  life.defer(context.onSurvivalReceipt(receipt => {
    events.push({ ordinal: ++ordinal, worldAge: bot.time.age, receipt, position: bot.entity.position.clone() });
    if (receipt.source === "hostile_reflex" && receipt.kind === "claim") admission ??= bot.time.age;
    if (receipt.kind === "outcome") context.progress("P4-26 response settled");
  }));
  const origin = bot.entity.position.clone();
  const tag = `p426_${bot.username}`;
  let struck = false;
  const previousTrace = globalThis.__p426Trace;
  globalThis.__p426Trace = sample => {
    trace.push({ ordinal: ++ordinal, sample });
    if (p.mode !== "knock" || struck || sample.session.owner !== "takeover" || sample.session.activeAction?.action !== "hostile_reflex" ||
      (p.hide_policy !== "never" && sample.phase !== "center" && sample.phase !== "shaft_dig")) return;
    struck = true;
    const contact = p.mobs.at(-1)!;
    const at = bot.entity.position.plus(new Vec3(...contact.at).minus(origin));
    bot.chat(`/summon minecraft:${contact.type} ${at.x} ${at.y} ${at.z} {PersistenceRequired:1b,Tags:["${tag}"]}`);
    bot.chat(`/damage @s 1 minecraft:mob_attack by @e[tag=${tag},type=minecraft:${contact.type},sort=nearest,limit=1]`);
  };
  life.defer(() => { globalThis.__p426Trace = previousTrace; });
  let active = navigate(context, p.target);
  life.defer(async () => {
    if (!active.ended) {
      await context.call("cancel_foreground_action", { reason: "P4-26 observation ended" });
      await trialWait({ bot }, p.foreground_ticks, () => active.ended);
      assert.ok(active.ended, "foreground did not settle after cancellation");
    }
  });
  let cleared = false;
  life.defer(async () => { if (!cleared) assert.ok(await trialCommand({ bot }, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "threat cleanup unconfirmed"); });
  await trialWait(context, p.observe_ticks, () => bot.entity.position.distanceTo(origin) > 0 || active.ended);
  assert.ok(bot.entity.position.distanceTo(origin) > 0, "foreground never moved");
  for (const mob of p.mode === "knock" ? p.mobs.slice(0, 1) : p.mobs) bot.chat(`/summon minecraft:${mob.type} ${mob.at.join(" ")} {PersistenceRequired:1b,Tags:["${tag}"]${mob.type === "skeleton" ? ',HandItems:[{id:"minecraft:bow",count:1},{}]' : ""}}`);
  await trialWait(context, p.observe_ticks, () => admission !== undefined || deathTick !== undefined);
  const ended = () => deathTick !== undefined || events.some(e => e.receipt.source === "hostile_reflex" && e.receipt.kind === "outcome");
  const hold = admission !== undefined && p.mode === "hold" ? await witnessHold(context, p, tag, ended) : undefined;
  if (admission !== undefined && p.mode !== "hold") await trialWait(context, Math.max(0, admission + p.observe_ticks - bot.time.age),
    () => deathTick !== undefined || (p.mode === "knock" && ended()));
  windowOpen = false;
  const horizon = { tick: bot.time.age, ordinal, health: bot.health, died: deathTick !== undefined, deathTick };
  assert.ok(await trialCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "threat cleanup unconfirmed");
  cleared = true;
  await trialWait(context, p.foreground_ticks, () => active.ended);
  if (!active.ended) await context.call("cancel_foreground_action", { reason: "P4-26 foreground observation budget spent" });
  await trialWait(context, p.foreground_ticks, () => active.ended);
  assert.ok(active.ended, "foreground is still active");
  const cleanupOrdinal = ordinal;
  const released = await trialWait(context, p.foreground_ticks, () => horizon.died || lateDeath || (trace.at(-1)?.ordinal ?? 0) > cleanupOrdinal && trace.at(-1)?.sample.session.busy === false);
  assert.equal(released, "until", trace.length === 0 ? "P4-26 trace seam absent: run .agent/scripts/scenario/p426-preflight.sh"
    : "body ownership did not settle after threat cleanup");
  const foreground = active.result?.result;
  let successor: Awaited<ReturnType<typeof observeSuccessor>> | null = null;
  if (!horizon.died && !lateDeath) {
    active = navigate(context, p.next_target);
    successor = await observeSuccessor(context, p, active, bot.time.age);
  }
  const responseProof = p.mode === "knock" ? qualifyKnock(events, trace, p.hide_policy === "never" ? "evade" : "hide")
    : p.mode === "arm" ? qualifyArm(events, stored!.effective.combat) : p.mode === "second_flight" ? qualifySecondFlight(events) : qualifyHold(events, p, hold);
  const verdict = trialStatus(p.mode, responseProof, horizon, lateDeath, successor);
  return { status: verdict.status, detail: JSON.stringify({ mode: p.mode, food, arm: `${p.mobs[0]!.type}/${p.hide_policy}`,
    policy: stored, admission, horizon, foreground, successor, events, trace, hold, lateDeath, responseProof,
    outcomes: events.filter(e => e.receipt.source === "hostile_reflex" && e.receipt.kind === "outcome").map(e => ({ ...trialOutcome(e.receipt), tick: e.worldAge, inWindow: e.ordinal <= horizon.ordinal })),
    proof: verdict.proof, ...(verdict.cause !== undefined ? { cause: verdict.cause } : {}) }) };
}
