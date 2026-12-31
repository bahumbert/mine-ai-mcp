// Combat a3 T3s: a hurt actor's first evade runs out of clock under an out-of-reach bow shooter. The cover arm must take
// cover; the fallback arm (hide never) must admit exactly one second flight, and a spent second flight gets no third; the
// return arm puts the actor back in the first flight's start cell and must see no second first flight there.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { arenaPoint } from "../arena/params.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";
import { objectOf, trialOutcome } from "./receipt-trials.ts";
import { drainFood } from "./fixture-food.ts";
import { enclosedInPlace } from "../../../src/survival/responses/shelter-cells.ts";
import { shellHoldsOnServer } from "./shell-witness.ts";

/** Longer than the longest observed run of any arm (both flights, the wait and the cover), cleared when the chain ends. */
const EFFECT_SECONDS = 600;
/** The return arm parks the body this far short of the start cell: past evade_safe_range (36) of the shooter's post. */
const RETURN_PARK_BLOCKS = 40;
/** The return arm teleports back only after this many server ticks with no claim: the next claim follows an outcome at once. */
const RETURN_QUIET_TICKS = 40;
/** A busy successor navigate is tried again after this many server ticks. */
const SUCCESSOR_POLL_TICKS = 20;

/** A receipt, the world age it arrived at and the cell the body stood in then (an answered scope is keyed by its cell). */
type Event = { readonly ordinal: number; readonly receipt: SurvivalReceipt; readonly age: number; readonly cell: string };

/** A foreground navigate whose settlement stays owned until it has actually ended. */
function navigate(context: ScenarioContext, [x, y, z]: readonly number[]) {
  const action: { ended: boolean; result?: ScenarioCall; promise: Promise<void> } = { ended: false, promise: Promise.resolve() };
  action.promise = context.call("navigate", { x, y, z, range: 1, dig: true, scaffold: true })
    .then(result => { action.result = result; }).finally(() => { action.ended = true; });
  void action.promise.catch(() => {});
  return action;
}

/** The hostile reflex's outcomes, in receipt order. */
const reflexRows = (events: readonly Event[], kind: "outcome") =>
  events.filter(event => event.receipt.source === "hostile_reflex" && event.receipt.kind === kind);

/**
 * The hostile reflex's claims, in receipt order: the claim's response (`evidence.response`) and the reason of the
 * decision received just before it (`evidence.decision` of the decision receipt: kind `respond`, response, reason).
 */
export function claimsOf(events: readonly Event[]): { readonly response: unknown; readonly reason: unknown }[] {
  const claims: { response: unknown; reason: unknown }[] = [];
  let decision: Record<string, unknown> = {};
  for (const { receipt } of events) {
    if (receipt.source !== "hostile_reflex") continue;
    if (receipt.kind === "decision") decision = objectOf(objectOf(receipt.evidence).decision);
    if (receipt.kind === "claim") claims.push({ response: objectOf(receipt.evidence).response, reason: decision.reason });
  }
  return claims;
}

/** A flight that ran out of game time or route, not one ended by a wall backstop (the settlement's `flight_ran_out`). */
function ranOut(event: Event | undefined): boolean {
  const outcome = event ? trialOutcome(event.receipt) : {};
  const result = objectOf(objectOf(outcome.physical).result);
  return outcome.response === "evade" && result.kind === "exhausted" &&
    (result.endedBy === "clock" || result.endedBy === "route_completed") && result.clockEnd !== "wall";
}

/** The proof of the arm's chain: each row is one claim and its outcome, nothing after the arm's last expected row. */
export function chainProof(events: readonly Event[], arm: "cover" | "fallback" | "return", sealed = false): string {
  const claims = claimsOf(events);
  if (claims.length < 1 || claims[0]!.response !== "evade" || !flightsOf(events)[0]?.spent) return "red";
  if (arm === "cover") {
    // The no-recovery cover (reason "cover: ...") after the spent flight, and the shell actually closed round the body.
    // A later claim is another cell's response once the foreground navigate walks on, so the second claim is the judged one.
    return claims.length >= 2 && claims[1]!.response === "hide" && /\(cover:/u.test(String(claims[1]!.reason ?? "")) && sealed ? "green" : "red";
  }
  return arm === "return" ? returnProof(events) : fallbackProof(events);
}

/**
 * The return arm: the fallback chain, and from the start cell (where the first flight was claimed) exactly one first and
 * one second flight, then a decision there that is no flight (a stand-down, or contact defence against a shooter in
 * reach). The second flight and that decision are the witness that the body was back there while the shooter lived.
 */
function returnProof(events: readonly Event[]): string {
  const flights = flightsOf(events);
  const start = flights[0]!.claimCell;
  const [first, second, ...more] = flights.filter(flight => flight.claimCell === start);
  if (!first || first.second || !second?.second || !second.outcome || more.length) return "red";
  const held = events.some(event => event.ordinal > second.outcome!.ordinal && event.cell === start && decidesNoFlight(event));
  return held ? fallbackProof(events) : "red";
}

/** A hostile decision receipt that claims no flight: a stand-down, or a response other than an evade. */
function decidesNoFlight({ receipt }: Event): boolean {
  if (receipt.source !== "hostile_reflex" || receipt.kind !== "decision") return false;
  const decision = objectOf(objectOf(receipt.evidence).decision);
  return decision.kind === "stand_down" || (decision.kind === "respond" && decision.response !== "evade");
}

/**
 * One evade of the hostile reflex: its claim, the cell it was claimed in and the outcome that ended it. `spent` is a flight
 * that ran out of its clock or route and moved the body to another cell (the plan's real A to B movement).
 */
type Flight = { readonly second: boolean; readonly claimCell: string; readonly outcome: Event | undefined; readonly spent: boolean };

/** The evade claims in receipt order, each with the next outcome before the following claim. */
function flightsOf(events: readonly Event[]): Flight[] {
  const claims = events.filter(({ receipt }) => receipt.source === "hostile_reflex" && receipt.kind === "claim" &&
    objectOf(receipt.evidence).response === "evade");
  return claims.map((claim, index) => {
    const decision = events.findLast(({ ordinal, receipt }) => ordinal < claim.ordinal && receipt.source === "hostile_reflex" && receipt.kind === "decision");
    const reason = String(objectOf(objectOf(decision?.receipt.evidence).decision).reason ?? "");
    const outcome = events.find(({ ordinal, receipt }) => ordinal > claim.ordinal && ordinal < (claims[index + 1]?.ordinal ?? Infinity) &&
      receipt.source === "hostile_reflex" && receipt.kind === "outcome");
    const moved = outcome !== undefined && outcome.cell !== claim.cell;
    return { second: /\(second_flight:/u.test(reason), claimCell: claim.cell, outcome, spent: ranOut(outcome) && moved };
  });
}

/**
 * The first hostile decision after the latest spent second flight, when it is no evade: the stand-down of that flight's
 * cell. A later flight claimed in another cell is a fresh cell's first flight (an answered flight is keyed by the cell the
 * body stood in when it settled, and a flight that ends running still carries the body into the next cell), so the chain
 * goes on until a spent second flight is followed by a stand-down.
 */
function standDownAfterSpentSecond(events: readonly Event[]): { readonly kind: unknown; readonly response: unknown } | undefined {
  const spentSecond = flightsOf(events).filter(flight => flight.second && flight.spent).at(-1);
  const after = decisionAfter(events, spentSecond?.outcome);
  return after && after.response !== "evade" ? after : undefined;
}

/**
 * The fallback arm: a spent first flight, then exactly one second flight that is spent as well, then a stand-down, and no
 * evade claimed in the cell where a second flight settled, and no second flight directly after a spent one (the "third
 * flight"): a first flight claimed in another cell is that cell's own. So is one second flight from the chain's start cell,
 * which is answered for its first flight and not yet for its second.
 */
function fallbackProof(events: readonly Event[]): string {
  const flights = flightsOf(events);
  // A spent first flight may coast into the next cell and be followed by that cell's own first flight: the chain is the
  // first spent first flight directly followed by a spent second flight.
  const at = flights.findIndex((flight, index) => !flight.second && flight.spent && flights[index + 1]?.second && flights[index + 1]!.spent);
  if (at < 0) return "red";
  // The scene's start cell: where the very first flight was claimed (the chain found above may begin a cell further on).
  const start = flights[0]!.claimCell;
  const startSeconds = flights.filter(flight => flight.second && flight.claimCell === start);
  const thirdFlight = startSeconds.length > 1 || flights.some((flight, index) => flight.second && flight.spent &&
    ((flights[index + 1]?.second === true && flights[index + 1]!.claimCell !== start) ||
      flights.slice(index + 1).some(later => later.claimCell === flight.outcome?.cell)));
  return !thirdFlight && standDownAfterSpentSecond(events) ? "green" : "red";
}

/** The first hostile decision received after `event`: its kind and, for a response, the response (undefined: none came). */
function decisionAfter(events: readonly Event[], event: Event | undefined): { readonly kind: unknown; readonly response: unknown } | undefined {
  if (!event) return undefined;
  const next = events.find(({ ordinal, receipt }) => ordinal > event.ordinal && receipt.source === "hostile_reflex" &&
    receipt.kind === "decision" && objectOf(objectOf(receipt.evidence).decision).kind !== undefined);
  const decision = next ? objectOf(objectOf(next.receipt.evidence).decision) : undefined;
  return decision && { kind: decision.kind, response: decision.response };
}

/** The scene's params; the shooter and the foreground target are framed by the lane's arena. */
function readParams(context: ScenarioContext) {
  return z.strictObject({
    arm: z.enum(["cover", "fallback", "return"]),
    shooter: arenaPoint(context.arena),
    target: arenaPoint(context.arena),
    // x and z are a step from the actor's cell when the successor starts, y is the arena's floor level.
    next_step: z.tuple([z.number().int(), z.number().int(), z.number().int()]),
    shooter_speed: z.number().positive(),
    shooter_follow_range: z.number().positive(),
    drain_food: z.number().int().min(0).max(20),
    evade_timeout_ms: z.number().int().positive().optional(),
    evade_clear_range: z.number().positive().optional(),
    damage_in_flight: z.number().int().nonnegative(),
    observe_ticks: z.number().int().positive(),
    foreground_ticks: z.number().int().positive(),
    successor_ticks: z.number().int().positive(),
    release_ticks: z.number().int().nonnegative(),
  }).parse(context.scenario.params);
}

/**
 * The successor: a distinct navigate a short step from where the actor stands, started again while the reflex's hold (the
 * cover arm's shell) still owns the body (the first answer other than ACTION_BUSY is the successor's), the wait counted
 * and bounded. The chain walks the actor a long way from its start, so the step is taken from its cell now.
 */
async function walkSuccessor(context: ScenarioContext, p: ReturnType<typeof readParams>) {
  const { bot } = context;
  const releaseBy = bot.time.age + p.release_ticks;
  const busyAt = bot.time.age;
  const [stepX, floorY, stepZ] = p.next_step;
  const here = bot.entity.position.floored();
  const target: [number, number, number] = [here.x + stepX, floorY, here.z + stepZ];
  let action = navigate(context, target);
  for (;;) {
    await waitServerTicksOrStall(context, SUCCESSOR_POLL_TICKS, () => action.ended);
    if (!action.ended || !String(action.result?.summary).includes("[ACTION_BUSY]") || bot.time.age >= releaseBy) break;
    context.progress?.("spent-ranged-flight: waiting for the reflex's hold to release the body");
    action = navigate(context, target);
  }
  const busyTicks = bot.time.age - busyAt;
  const start = bot.time.age;
  await waitServerTicksOrStall(context, p.successor_ticks, () => action.ended);
  const successorTicks = bot.time.age - start;
  // A walk still running at its bound is no arrival, and it does not outlive the driver.
  if (!action.ended) {
    await context.call("cancel_foreground_action", { reason: "spent-ranged-flight successor bound reached" });
    await waitServerTicksOrStall({ bot }, p.foreground_ticks, () => action.ended);
  }
  const arrived = action.result?.result.status === "succeeded" && bot.entity.position.floored().distanceTo(new Vec3(...target)) <= 1;
  return { arrived, successorTicks, busyTicks, summary: action.result?.summary };
}

/** What the observation of a chain reads of the running scene. */
type Scene = {
  /** Where the body stood when the first evade was claimed. */
  readonly start: () => Vec3 | undefined;
  readonly shooterOffset: Vec3;
  readonly tag: string;
  readonly dead: () => boolean;
};

/**
 * Freeze the shooter at its post beside the start cell and park the body past the safe range short of that cell, and wait
 * until the client holds the start column and the shooter at its post and no flight has been claimed for a while: a body
 * dropped straight onto the start cell from afar reads it before its chunk and the shooter have arrived, which a walk never
 * does, and a client still holding the shooter's old place draws a flight from the parking spot.
 */
async function standShooterBeside(context: ScenarioContext, p: ReturnType<typeof readParams>, events: readonly Event[],
  start: Vec3, scene: Scene) {
  const post = start.plus(scene.shooterOffset);
  const park = start.offset(-RETURN_PARK_BLOCKS, 0, 0);
  const skeleton = `@e[type=minecraft:skeleton,tag=${scene.tag},limit=1]`;
  assert.ok(await acknowledgedCommand(context, [`data merge entity ${skeleton} {NoAI:1b}`,
    `tp ${skeleton} ${post.x} ${post.y} ${post.z}`, `tp @s ${park.x} ${park.y} ${park.z}`], `if entity ${skeleton}`), "shooter not moved back");
  const quiet = () => flightsOf(events).every(flight => flight.outcome !== undefined) &&
    events.every(event => event.receipt.kind !== "claim" || context.bot.time.age - event.age >= RETURN_QUIET_TICKS);
  const seen = () => context.bot.blockAt(start.offset(0, -1, 0)) !== null &&
    Object.values(context.bot.entities).some(entity => entity.name === "skeleton" && entity.position.distanceTo(post) < 2);
  await waitServerTicksOrStall(context, p.foreground_ticks, () => scene.dead() || (seen() && quiet()));
  assert.ok(scene.dead() || (seen() && quiet()), "the start cell and the shooter did not arrive");
}

/** The chunk columns of the start cell and the shooter's post stay loaded on the server while the chain walks far off. */
async function holdStartLoaded(context: ScenarioContext, start: Vec3, offset: Vec3) {
  const post = start.plus(offset);
  const command = (verb: "add" | "remove") => `forceload ${verb} ${Math.floor(start.x)} ${Math.floor(start.z)} ${Math.floor(post.x)} ${Math.floor(post.z)}`;
  assert.ok(await acknowledgedCommand(context, [command("add")]), "the start area was not held loaded");
  return () => acknowledgedCommand({ bot: context.bot }, [command("remove")]);
}

/**
 * The return arm's walk back, made by teleport: a resumed walk never gets back, since each new cell it steps into gets its
 * own first flight and is carried away again (so the arm's walk is cancelled before the shooter exists). After the first
 * chain's stand-down the shooter and the body are put back where they stood when the first flight was claimed, twice: the
 * first return is the start cell's one second flight, the second its stand-down.
 */
async function returnToStart(context: ScenarioContext, p: ReturnType<typeof readParams>, events: readonly Event[], scene: Scene) {
  const waitFor = (done: () => boolean) => waitServerTicksOrStall(context, p.observe_ticks, () => scene.dead() || done());
  await waitFor(() => scene.start() !== undefined);
  const start = scene.start();
  if (!start || scene.dead()) return;
  const startCell = start.floored().toString();
  const release = await holdStartLoaded(context, start, scene.shooterOffset);
  try {
    await waitFor(() => standDownAfterSpentSecond(events) !== undefined);
    for (let back = 1; back <= 2 && !scene.dead(); back++) {
      await standShooterBeside(context, p, events, start, scene);
      const mark = events.length;
      // The hit makes the released shooter target the actor at once, as at the summon.
      const skeleton = `@e[type=minecraft:skeleton,tag=${scene.tag},limit=1]`;
      assert.ok(await acknowledgedCommand(context, [`tp @s ${start.x} ${start.y} ${start.z}`,
        `data merge entity ${skeleton} {NoAI:0b}`, `damage ${skeleton} 1 minecraft:player_attack by @s`]),
      "return to the start cell not confirmed");
      const since = () => events.slice(mark);
      // The first return ends with the start cell's flight chain spent; the second with the decision made there.
      await waitFor(() => back === 1 ? standDownAfterSpentSecond(since()) !== undefined
        : since().some(event => event.cell === startCell && (decidesNoFlight(event) || event.receipt.kind === "claim")));
    }
  } finally {
    await release();
  }
}

/** End the return arm's foreground walk before any flight exists: a cancel during a flight ends the flight too. */
async function cancelWalk(context: ScenarioContext, p: ReturnType<typeof readParams>, walk: ReturnType<typeof navigate>) {
  await context.call("cancel_foreground_action", { reason: "spent-ranged-flight return: the driver walks the body back" });
  await waitServerTicksOrStall(context, p.foreground_ticks, () => walk.ended);
}

/**
 * Watch the arm's chain to its witness, and say whether the cover arm saw its shell. The cover arm's hide holds for its
 * recovery budget (90 s): its witness is the closed shell, seen by the client and then confirmed block by block by the server.
 */
async function watchChain(context: ScenarioContext, p: ReturnType<typeof readParams>, events: readonly Event[], scene: Scene): Promise<boolean> {
  let shellSeen = false;
  if (p.arm === "return") {
    await returnToStart(context, p, events, scene);
    return shellSeen;
  }
  await waitServerTicksOrStall(context, p.observe_ticks, () => {
    shellSeen ||= p.arm === "cover" && claimsOf(events).some(claim => claim.response === "hide") && enclosedInPlace(context.bot);
    // A flight that separated broke the chain (no witness): nothing later can make it green, so the wait ends there.
    const separated = reflexRows(events, "outcome").some(row => trialOutcome(row.receipt).outcome === "safe_separation");
    return scene.dead() || separated || (p.arm === "cover" ? shellSeen : standDownAfterSpentSecond(events) !== undefined);
  });
  return shellSeen;
}

/** Collect the first chain, clear the shooter, then prove the next action arrives from the bot's new state. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const p = readParams(context);
  const hide = p.arm === "cover" ? "when_exposed" : "never";
  const before = await context.call("view_status", {});
  assert.ok(before.survivalPolicy?.revision, "policy revision unavailable");
  const policy = await context.call("set_survival_policy", { operation: "set", expected_revision: before.survivalPolicy.revision,
    changes: { combat: { hide, ...(p.evade_timeout_ms && { evade_timeout_ms: p.evade_timeout_ms }),
      ...(p.evade_clear_range && { evade_clear_range: p.evade_clear_range }) } },
    lifetime: { kind: "session" }, reason: "combat a3 T3s spent ranged flight" });
  assert.equal(policy.result.status, "succeeded", policy.summary);
  assert.equal((await context.call("view_status", {})).survivalPolicy?.effective.combat.hide, hide, "hide policy not stored");

  await drainFood(context, p.drain_food);
  const events: Event[] = [];
  let deathTick: number | undefined;
  const died = () => { deathTick ??= bot.time.age; };
  assert.ok(context.onSurvivalReceipt, "receipt observation required");
  bot.on("death", died);
  let start: Vec3 | undefined;
  const stopReceipts = context.onSurvivalReceipt(receipt => {
    events.push({ ordinal: events.length + 1, receipt, age: bot.time.age, cell: bot.entity.position.floored().toString() });
    if (receipt.source === "hostile_reflex" && receipt.kind === "claim") start ??= bot.entity.position.clone();
  });
  const origin = bot.entity.position.clone();
  const tag = `spent_a3_${bot.username}`;
  let cleared = false;
  let sealed = false;
  const active = navigate(context, p.target);
  try {
    await waitServerTicksOrStall(context, p.observe_ticks, () => bot.entity.position.distanceTo(origin) > 0 || active.ended);
    assert.ok(bot.entity.position.distanceTo(origin) > 0, "foreground never moved");
    if (p.arm === "return") await cancelWalk(context, p, active);
    // Resistance V takes every arrow's damage, so the shooter keeps shooting for both flights and health changes only by the fixture.
    assert.ok(await acknowledgedCommand(context, [`effect give @s minecraft:resistance ${EFFECT_SECONDS} 4 true`],
      "if entity @s[nbt={active_effects:[{id:\"minecraft:resistance\"}]}]"), "resistance not applied");
    // A shooter faster than the actor keeps the flight inside evade_safe_range (36): the route completes without separation.
    // One hit by the actor makes it target the actor at once: a skeleton left to find its own target often waits tens of
    // ticks, shoots and follows nothing, and the flight then separates by the clear range instead of running out.
    assert.ok(await acknowledgedCommand(context, [`summon minecraft:skeleton ${p.shooter.join(" ")} {PersistenceRequired:1b,attributes:[{id:"minecraft:movement_speed",base:${p.shooter_speed}d},{id:"minecraft:follow_range",base:${p.shooter_follow_range}d}],HandItems:[{id:"minecraft:bow",count:1},{}],Tags:["${tag}"]}`,
      `damage @e[type=minecraft:skeleton,tag=${tag}] 1 minecraft:player_attack by @s`],
      `if entity @e[type=minecraft:skeleton,tag=${tag}]`), "shooter not confirmed");
    if (p.damage_in_flight > 0) {
      // The cover arm starts above engage health (the first flight is an "outmatched" evade); the fixture takes the health
      // under it once the first flight's claim is received, as a real arrow would.
      await waitServerTicksOrStall(context, p.observe_ticks, () => deathTick !== undefined || claimsOf(events).some(claim => claim.response === "evade"));
      assert.ok(await acknowledgedCommand(context, [`damage @s ${p.damage_in_flight} minecraft:generic_kill`], "if entity @s"), "damage not applied");
    }
    const shellSeen = await watchChain(context, p, events,
      { start: () => start, shooterOffset: new Vec3(...p.shooter).minus(origin), tag, dead: () => deathTick !== undefined });
    sealed = shellSeen && deathTick === undefined && await shellHoldsOnServer(context);
    assert.ok(await acknowledgedCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "shooter cleanup unconfirmed");
    cleared = true;
  } finally {
    // The observer and the listener go whatever a cleanup step does (a rejected cancel, a stopped clock).
    try {
      if (!cleared) await acknowledgedCommand({ bot }, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`).catch(() => false);
      await acknowledgedCommand({ bot }, ["effect clear @s"]).catch(() => false);
      if (!active.ended) await context.call("cancel_foreground_action", { reason: "spent-ranged-flight observation ended" });
      await waitServerTicksOrStall({ bot }, p.foreground_ticks, () => active.ended);
    } finally {
      stopReceipts();
      bot.off("death", died);
    }
  }
  assert.ok(active.ended, "foreground did not settle after cancellation");
  const proof = deathTick !== undefined ? "died" : chainProof(events, p.arm, sealed);
  const successor = deathTick === undefined ? await walkSuccessor(context, p)
    : { arrived: false, successorTicks: 0, busyTicks: 0, summary: undefined };
  const { arrived, successorTicks, busyTicks } = successor;
  const green = proof === "green" && arrived;
  return { status: green ? "succeeded" : "failed", detail: JSON.stringify({ arm: p.arm, hide, proof, arrived, successorTicks, busyTicks,
    deathTick, cleared, sealed, successor: successor.summary, claims: claimsOf(events),
    events: events.map(event => ({ ordinal: event.ordinal, age: event.age, cell: event.cell, source: event.receipt.source, kind: event.receipt.kind,
      outcome: event.receipt.kind === "outcome" && event.receipt.source === "hostile_reflex" ? trialOutcome(event.receipt) : undefined,
      decision: event.receipt.kind === "decision" && event.receipt.source === "hostile_reflex" ? objectOf(event.receipt.evidence).decision : undefined })) }) };
}
