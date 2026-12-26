// Wild trade Task 14: an own objective's get_items or explore that falls short, and that trading may save, is named after with whom to ask; the step's own failure stays as it was.
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Step } from "../actions.ts";
import type { Agent, AgentOptions } from "../agent.ts";
import type { Activity } from "../activities.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { Persona, Preferences } from "../persona.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import type { TradeAsks } from "../relations/trading.ts";
import { wild, WHEAT_DROPS } from "../test-support/drop-fixtures.ts";
import type { FakeRuntime } from "../testing.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, talkOptions, type Scope } from "./agent-fixtures.test.ts";
import type { FailedSteps } from "./failed-steps.ts";
import { loopVerdict } from "../step-loop-rules.ts";
import { fellShort } from "./trade-step-hint.ts";
import type { StepRunner } from "./step-runner.ts";
import { acquaintanceNotes, ARMED, tradingRuntime } from "./trade-fixtures.test.ts";
import { newWork, type SituationState, type StepDecision, type Work } from "./work.ts";

const hates = (activity: Activity): Preferences => ({ loves: [], likes: [], dislikes: [], hates: [activity] });
const LOGS: Step = { skill: "get_items", items: [{ item: "oak_log", count: 3 }] };
const EXPLORE_LOGS: Step = { skill: "explore", toward: "east", chunks: 4, for: "oak_log" };
const ASK = "Theo (you have no strong feeling about Theo; 30 blocks away, talked 0 min ago; not known whether they have oak_log)";
const WAY_ON = 'To trade for it: {"skill": "trade", "player": "Theo"}.';

interface Trader {
  readonly agent: Agent;
  readonly runtime: FakeRuntime;
  readonly logs: string[];
  readonly runner: StepRunner;
  readonly relations: AgentRelations;
  readonly asks: TradeAsks;
  readonly failedSteps: FailedSteps;
  readonly mind: ReturnType<typeof agentFor>["mind"];
}

interface TraderSetup {
  readonly hated?: Activity;
  readonly preferences?: Preferences;
  readonly known?: boolean;
  readonly settings?: Persona["settings"];
  readonly options?: Partial<AgentOptions>;
  readonly runtime?: (runtime: FakeRuntime) => void;
}

/** A runtime where Theo, another bot of this brain, is 30 blocks away and oak logs come from oak trees. */
function woodRuntime(known: boolean): FakeRuntime {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.dropSources = { oak_log: [wild("oak_log")] };
  runtime.blockTags = { oak_log: ["logs"] };
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 30, y: 64, z: 0 } }] };
  if (known) runtime.notes = acquaintanceNotes("Theo");
  return runtime;
}

/** The oak logs cannot be got: their collect fails, so the fetch falls short and trading may be named after it. */
function unreachable(runtime: FakeRuntime): void {
  runtime.failures.collect_block = "[NAVIGATION_FAILED] no way to the oak logs";
}

/** Ayla with no goal of her own (only the steps a test hands the runner), her relations recalled when `known`. */
async function started(clock: FakeClock, t: Scope, runtime: FakeRuntime, setup: TraderSetup = {}): Promise<Trader> {
  const logs: string[] = [];
  const { agent, mind } = agentFor(t, runtime, { preferences: setup.preferences ?? hates(setup.hated ?? "woodcutting"), settings: setup.settings ?? noChanceTalkSettings() },
    talkOptions({ otherAgents: others("Theo"), log: (line) => logs.push(line), ...setup.options }));
  const inner = agent as unknown as { runner: StepRunner; relations: AgentRelations | null; asks: TradeAsks; failedSteps: FailedSteps };
  // Printed once the memory is recalled, so a known Theo is in the book by then.
  await clockUntil(clock, () => logs.some((line) => line.startsWith("listening as ")));
  return { agent, runtime, logs, runner: inner.runner, relations: inner.relations!, asks: inner.asks, failedSteps: inner.failedSteps, mind };
}

function trader(clock: FakeClock, t: Scope, setup: TraderSetup = {}): Promise<Trader> {
  const runtime = woodRuntime(setup.known !== false);
  setup.runtime?.(runtime);
  return started(clock, t, runtime, setup);
}

const ownWork = (): Work => newWork({ text: "get some oak logs", requester: null, purpose: null });

/** The agent's private parts one test reads or drives: its options, its stack, one pass of an objective and its kept reason. */
interface ExposedAgent {
  readonly options: AgentOptions;
  readonly stack: Work[];
  advance(work: Work): Promise<void>;
  readonly lastFailed: { readonly objective: string; readonly reason: string } | null;
}
const exposed = (agent: Agent): ExposedAgent => agent as unknown as ExposedAgent;

/** One step through the runner and into the journal, as `Agent.advance` does; the record it left. */
async function run(clock: FakeClock, bot: Trader, step: Step, work: Work = ownWork()) {
  const decision: StepDecision = { kind: "step", thought: "", step };
  const before = await bot.runtime.status();
  const done = await clock.settle(bot.runner.runChosenStep(work, decision, before), 120_000);
  await clock.settle(bot.runner.recordStep(work, decision, done, before), 120_000);
  return work.steps.at(-1)!;
}

const isHint = ({ hint }: { readonly hint?: string }) => hint?.includes("trading may get ") === true;
const hintsIn =(logs: readonly string[]) => logs.filter((line) => line.startsWith("trade: step hint "));
const collected = (runtime: FakeRuntime) => runtime.submitted.filter(({ tool }) => tool === "collect_block").length;

test("a hater's own fetch runs; when it fails, trading is named after it, and the same step again runs", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: unreachable });
  const work = ownWork();
  const failed = await run(clock, bot, LOGS, work);
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.told, undefined);
  assert.equal(collected(bot.runtime), 1);
  // The hint is the record's own field: the detail stays the step's own (what the loop rules, the failure text and the memory read).
  assert.equal(failed.detail.includes("trading may get"), false, failed.detail);
  assert.equal(failed.hint?.endsWith(`trading may get oak_log instead (you hate cutting wood): ${ASK}. ${WAY_ON}`), true, failed.hint ?? "no hint");
  assert.equal(bot.logs.includes(`  -> failed: ${failed.detail}; ${failed.hint}`), true, bot.logs.join("\n"));
  assert.deepEqual(hintsIn(bot.logs), ["trade: step hint oak_log"]);
  // The item and the count it wants to carry join the needs: the objective's own, and the trading ones.
  assert.equal(work.wanted.get("oak_log"), 3);
  assert.deepEqual(bot.asks.needs.wanted(monotonicNow(), []), [{ item: "oak_log", count: 3, reason: "you could not get it" }]);

  await run(clock, bot, LOGS, work);
  assert.equal(collected(bot.runtime), 2);
  assert.deepEqual(hintsIn(bot.logs), ["trade: step hint oak_log"]);
}));

/** The first collect of a block gets it; every later collect fails as `unreachable` does (a get_items of two items, the first got). */
function oneCollectGets(runtime: FakeRuntime): void {
  let collects = 0;
  runtime.failures = new Proxy({}, { get: (_, tool) => (tool === "collect_block" && (collects += 1) > 1 ? "[NAVIGATION_FAILED] no way to the birch logs" : undefined) }) as FakeRuntime["failures"];
}

test("the hint names the first item of the fetch that is still short, not one it already got", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: (runtime) => {
    runtime.dropSources = { oak_log: [wild("oak_log")], birch_log: [wild("birch_log")] };
    runtime.blockTags = { oak_log: ["logs"], birch_log: ["logs"] };
    oneCollectGets(runtime);
  } });
  const record = await run(clock, bot, { skill: "get_items", items: [{ item: "oak_log", count: 3 }, { item: "birch_log", count: 1 }] });
  assert.equal(record.outcome, "failed", record.detail);
  assert.equal(record.hint?.includes("trading may get birch_log instead"), true, record.hint ?? "no hint");
  assert.equal(record.hint?.includes("trading may get oak_log"), false, record.hint ?? "no hint");
  assert.deepEqual(hintsIn(bot.logs), ["trade: step hint birch_log"]);
}));

test("the hinted need asks for the count the step wanted, not what the failed fetch already gave", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: (runtime) => {
    unreachable(runtime);
    // The collect gets two of the three logs, then fails: two are carried when the hint is worked out.
    runtime.failNext.collect_block = { error: "[NAVIGATION_FAILED] no way to the oak logs", status: "partial", effect: () => {
      runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 2 }] };
    } };
  } });
  const work = ownWork();
  const record = await run(clock, bot, LOGS, work);
  assert.equal(record.outcome, "failed", record.detail);
  assert.equal(isHint(record), true, record.detail);
  assert.equal(work.wanted.get("oak_log"), 3);
  const inventory = (await bot.runtime.status()).inventory;
  assert.equal(bot.asks.needs.wanted(monotonicNow(), inventory)[0]?.count, 1);
}));

test("what falls short: a failed result, a done with partly, an explore that found none; a done, a told or a stopped one does not", () => {
  const found = { target: "oak_log", label: "oak_log", complete: true, known: true };
  assert.equal(fellShort(LOGS, { status: "failed", detail: "no way" }), true);
  assert.equal(fellShort(LOGS, { status: "done", partly: true, detail: "part done" }), true);
  assert.equal(fellShort(LOGS, { status: "done", detail: "collected 3 oak_log" }), false);
  assert.equal(fellShort(LOGS, { status: "done", told: true, detail: "already carry" }), false);
  assert.equal(fellShort(LOGS, { status: "stopped" }), false);
  assert.equal(fellShort(EXPLORE_LOGS, { status: "done", detail: "unseen land", explored: { ...found, found: false } }), true);
  assert.equal(fellShort(EXPLORE_LOGS, { status: "done", detail: "seen", explored: { ...found, found: true } }), false);
});

test("a stop during the fetch's run gives no hint: the step is set aside, and nothing is named", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: unreachable });
  const work = ownWork();
  // The order comes while the collect is answered: the abort lands before the fall-short result is read.
  bot.runtime.failNext.collect_block = { error: "[NAVIGATION_FAILED] no way to the oak logs", effect: () => work.step?.abort() };
  const record = await run(clock, bot, LOGS, work);
  assert.equal(record.outcome, "interrupted", record.detail);
  assert.deepEqual(hintsIn(bot.logs), []);
  assert.deepEqual(bot.asks.needs.wanted(monotonicNow(), []), []);
}));

test("a hater's own fetch that gets its logs has no hint and joins no needs", onClock(async (clock, t) => {
  const bot = await trader(clock, t);
  const got = await run(clock, bot, LOGS);
  assert.equal(got.outcome, "done");
  assert.equal(collected(bot.runtime), 1);
  assert.deepEqual(hintsIn(bot.logs), []);
  assert.deepEqual(bot.asks.needs.wanted(monotonicNow(), []), []);
}));

test("an explore for a block that finds none is hinted and its repeat walks; one that finds it, a creature's or a biome's is not", onClock(async (clock, t) => {
  // A chicken is a creature and, raw, an item of the same name.
  // The walk moves the bot, so an explore that sees none of its block completes (`done`, `explored.found` false).
  const bot = await trader(clock, t, { runtime: (runtime) => { runtime.walkOnNavigate = true; runtime.mobDrops = { chicken: [{ mob: "chicken", chance: 1, hostile: false }] }; } });
  for (const word of ["cow", "plains", "chicken"]) {
    const record = await run(clock, bot, { skill: "explore", toward: "east", chunks: 4, for: word });
    assert.equal(record.hint, undefined, word);
  }
  assert.deepEqual(bot.asks.needs.wanted(monotonicNow(), []), []);
  const work = ownWork();
  const hinted = await run(clock, bot, EXPLORE_LOGS, work);
  assert.equal(hinted.outcome, "done", hinted.detail);
  assert.equal(hinted.told, undefined);
  assert.equal(hinted.detail.includes("trading may get"), false, hinted.detail);
  assert.match(hinted.hint ?? "", /^trading may get oak_log instead \(you hate cutting wood\): Theo /u);
  assert.equal(work.wanted.get("oak_log"), 1);
  const repeated = await run(clock, bot, EXPLORE_LOGS, work);
  assert.equal(repeated.hint, undefined);
  // An explore that finds the block it seeks is done and not hinted.
  const seen = await trader(clock, t, { runtime: (runtime) => { runtime.walkOnNavigate = true; runtime.world.set("2,64,0", "oak_log"); } });
  assert.equal((await run(clock, seen, EXPLORE_LOGS)).hint, undefined, "found");
}));

const chestOf = (item: string, x: number, placedBy = "Ayla") => [{ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item, count: 30 }], placedBy }];

test("a fetch that falls short of what an own chest holds, near or far, is not hinted and spends no hint; another's chest is no such chest", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: (runtime) => { runtime.walkOnNavigate = true; } });
  for (const x of [20, 300]) {
    bot.runtime.containers = chestOf("oak_log", x);
    assert.equal((await run(clock, bot, EXPLORE_LOGS)).hint, undefined, `my chest ${x} blocks away`);
  }
  assert.deepEqual([hintsIn(bot.logs), bot.asks.needs.wanted(monotonicNow(), [])], [[], []]);
  bot.runtime.containers = chestOf("oak_log", 20, "Theo");
  assert.equal(isHint(await run(clock, bot, EXPLORE_LOGS)), true);
}));

test("with an empty bag trading is open on what an own near chest holds, as in the goal's draw; not on a far one", onClock(async (clock, t) => {
  for (const [x, hinted] of [[64, true], [65, false]] as const) {
    // She stays where she is: the chest is as far at the hint as at the start.
    const bot = await trader(clock, t, { runtime: (runtime) => { runtime.snapshot = { ...runtime.snapshot, inventory: [] }; runtime.containers = chestOf("dirt", x); unreachable(runtime); } });
    assert.equal(isHint(await run(clock, bot, EXPLORE_LOGS)), hinted, `${x} blocks away`);
  }
}));

test("a hinted explore, which names no count, keeps the larger count already wanted", onClock(async (clock, t) => {
  const bot = await trader(clock, t);
  const work = ownWork();
  work.wanted.set("oak_log", 25);
  bot.asks.needs.set([{ item: "oak_log", count: 30 }], monotonicNow());
  assert.equal(isHint(await run(clock, bot, EXPLORE_LOGS, work)), true);
  assert.equal(work.wanted.get("oak_log"), 25);
  assert.deepEqual(bot.asks.needs.wanted(monotonicNow(), []).map(({ item, count }) => ({ item, count })), [{ item: "oak_log", count: 30 }]);
}));

test("a village errand's fetch is never hinted: its need is the poster's (the join of main's trade hint and the collaboration track's errands)", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: unreachable });
  const errand = newWork({ text: "get logs for Theo", requester: null, purpose: null, needErrand: { needId: "n1", poster: "Theo", items: [{ item: "oak_log", count: 4 }] } });
  assert.equal(isHint(await run(clock, bot, LOGS, errand)), false);
  assert.deepEqual(hintsIn(bot.logs), []);
}));

test("an order's, a night's, a respawn's, a hungry question's or a hand-off's fetch is never hinted", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: unreachable });
  const situation = (kind: "night" | "respawn" | "hungry"): SituationState => ({ info: { kind, cause: kind, raisedAt: 0 }, order: null, told: false });
  const others = [
    ["an order", newWork({ text: "get logs", requester: "Steve", purpose: null })],
    ["the night", newWork({ text: "get logs", requester: null, purpose: null }, null, situation("night"))],
    ["a respawn", newWork({ text: "get logs", requester: null, purpose: null }, null, situation("respawn"))],
    ["hunger", newWork({ text: "get logs", requester: null, purpose: null }, null, situation("hungry"))],
    ["a hand-off", newWork({ text: "get logs", requester: null, purpose: null, handoff: { kind: "collect", tradeId: "Theo-Ayla-1", items: [] } })],
  ] as const;
  const bag = bot.runtime.snapshot.inventory;
  for (const [name, work] of others) assert.equal(isHint(await run(clock, bot, LOGS, work)), false, name);
  assert.deepEqual(hintsIn(bot.logs), []);
  // The logs those fetches got are taken out: a get_items the bag answers is never hinted.
  bot.runtime.snapshot = { ...bot.runtime.snapshot, inventory: bag };
  assert.equal(isHint(await run(clock, bot, LOGS)), true, "her own fetch still is");
}));

test("with no acquaintance online, trading closed or nothing worth a trade it is never hinted", onClock(async (clock, t) => {
  const settings = noChanceTalkSettings();
  const near = (runtime: FakeRuntime) => { runtime.world.set("2,64,0", "oak_log"); };
  const cases: readonly (readonly [string, TraderSetup, ((bot: Trader) => void)?])[] = [
    ["in view but never talked with", { known: false }],
    ["not listed online", { runtime: (runtime) => { runtime.snapshot = { ...runtime.snapshot, players: [] }; } }],
    ["the chat mod", { options: { localizedChat: { range: 64 } } }],
    ["relations off", { known: false, settings: { ...settings, relations: { ...settings.relations, enabled: false } } }],
    ["trading paused", {}, (bot) => { bot.asks.failedFast(monotonicNow()); bot.asks.failedFast(monotonicNow()); }],
    ["the item refused by every acquaintance", {}, (bot) => { bot.asks.refused.add("Theo", ["oak_log"], monotonicNow()); }],
    ["nothing to give", { runtime: (runtime) => { runtime.snapshot = { ...runtime.snapshot, inventory: [] }; } }],
    ["work she loves, a place known", { preferences: { loves: ["woodcutting"], likes: [], dislikes: [], hates: [] }, runtime: near }],
  ];
  for (const [name, setup, close] of cases) {
    const bot = await trader(clock, t, { ...setup, runtime: (runtime) => { unreachable(runtime); setup.runtime?.(runtime); } });
    close?.(bot);
    assert.equal(isHint(await run(clock, bot, LOGS)), false, name);
    assert.deepEqual(hintsIn(bot.logs), [], name);
  }
  assert.equal(isHint(await run(clock, await trader(clock, t, { runtime: unreachable }), LOGS)), true, "a hater with Theo known and trading open is hinted");
}));

test("a get_items of what she carries is answered by the skill; sent again, which fetches more, it is hinted", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: (runtime) => { unreachable(runtime); runtime.snapshot = { ...runtime.snapshot, inventory: [DIRT, { name: "oak_log", count: 3 }] }; } });
  const work = ownWork();
  assert.match((await run(clock, bot, LOGS, work)).detail, /^not fetched, you already carry 3 oak_log/u);
  assert.deepEqual(hintsIn(bot.logs), []);
  assert.equal(isHint(await run(clock, bot, LOGS, work)), true);
}));

test("a hinted item whose fetch ran and failed is one it could not get, after giving up too", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: unreachable });
  const work = ownWork();
  const reason = () => bot.asks.needs.wanted(monotonicNow(), []).map((need) => need.reason);
  await run(clock, bot, LOGS, work);
  assert.deepEqual(reason(), ["you could not get it"]);
  bot.asks.failed(work.wanted, [], monotonicNow());
  assert.deepEqual(reason(), ["you could not get it"]);
  assert.equal((await run(clock, bot, LOGS, work)).outcome, "failed");
  assert.deepEqual(reason(), ["you could not get it"]);
}));

test("a hint does not restart the time an older failed need is kept", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { options: { pollMs: 60_000 }, runtime: unreachable });
  bot.asks.failed(new Map([["iron_ingot", 3]]), [], monotonicNow());
  await clock.advance(9 * 60_000);
  assert.equal(isHint(await run(clock, bot, LOGS)), true);
  assert.deepEqual(bot.asks.needs.current(monotonicNow(), []), ["oak_log", "iron_ingot"]);
  await clock.advance(2 * 60_000);
  assert.deepEqual(bot.asks.needs.current(monotonicNow(), []), ["oak_log"]);
}));

test("an item is hinted once per 10 minutes; another item is hinted too", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { options: { pollMs: 60_000 }, runtime: unreachable });
  const bag = bot.runtime.snapshot.inventory;
  assert.equal(isHint(await run(clock, bot, LOGS)), true);
  assert.equal(isHint(await run(clock, bot, { skill: "get_items", items: [{ item: "birch_log", count: 1 }] })), true, "another item");
  await clock.advance(9 * 60_000 + 50_000);
  assert.equal(isHint(await run(clock, bot, LOGS)), false, "within 10 minutes");
  bot.runtime.snapshot = { ...bot.runtime.snapshot, inventory: bag };
  await clock.advance(20_000);
  assert.equal(isHint(await run(clock, bot, LOGS)), true, "after 10 minutes");
}));

test("after a restart an item is hinted at most once more", onClock(async (clock, t) => {
  const stops: (() => Promise<void>)[] = [];
  const runtime = woodRuntime(true);
  unreachable(runtime);
  const before = await started(clock, { after: (stop) => { stops.push(stop); } }, runtime);
  assert.equal(isHint(await run(clock, before, LOGS)), true);
  await clock.settle(stops[0]!(), 10_000);
  const after = await started(clock, t, runtime);
  assert.equal(isHint(await run(clock, after, LOGS)), true);
  assert.equal(isHint(await run(clock, after, LOGS)), false);
}));

test("a refused trade does not switch off the told carried answer: a get_items of what she carries is still answered", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: (runtime) => { unreachable(runtime); runtime.snapshot = { ...runtime.snapshot, inventory: [DIRT, { name: "oak_log", count: 3 }, { name: "birch_log", count: 1 }] }; } });
  const work = ownWork();
  const told = await run(clock, bot, LOGS, work);
  assert.match(told.detail, /^not fetched, you already carry 3 oak_log/u);
  // A trade the bot made and that was refused is a failed step of its own skill: `toldItems` keeps counting the carried answer,
  // so a carried item not told yet is still answered (a failed fetch would make it walk).
  work.steps.push({ ...told, skill: "trade", outcome: "failed" });
  const birch = await run(clock, bot, { skill: "get_items", items: [{ item: "birch_log", count: 1 }] }, work);
  assert.match(birch.detail, /^not fetched, you already carry 1 birch_log/u);
  assert.equal(collected(bot.runtime), 0, "no walk, no collect");
}));

test("a hinted failure is remembered without its words", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: unreachable });
  const work = ownWork();
  work.failing = { skill: "get_items", count: 2 };
  bot.failedSteps.remember(work.objective, "get 3 oak_log", '{"items":[{"count":3,"item":"oak_log"}],"skill":"get_items"}', "no oak_log near", null, { x: 0, y: 64, z: 0 }, { inWindow: false, nightRule: false });
  const hinted = await run(clock, bot, LOGS, work);
  assert.equal(hinted.outcome, "failed");
  assert.equal(isHint(hinted), true, hinted.detail);
  const remembered = bot.failedSteps.earlier(await bot.runtime.status()).map(({ detail }) => detail);
  assert.equal(remembered.some((detail) => detail === hinted.detail), true, remembered.join(" | "));
  assert.equal(remembered.some((detail) => detail.includes("trading may get")), false);
}));

test("a failed read while the hint is worked out keeps the step's failure and logs the read", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: unreachable });
  bot.runtime.itemFamily = async () => { throw new Error("no families"); };
  const record = await run(clock, bot, LOGS);
  assert.equal(record.outcome, "failed");
  assert.equal(record.hint, undefined, record.detail);
  assert.equal(collected(bot.runtime), 1);
  assert.ok(bot.logs.some((line) => /could not tell whether trading may get oak_log instead: Error: no families/u.test(line)));
}));

test("an order that comes while the hint is worked out leaves the step's failure as it is, with no hint, and the item can still be hinted", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: unreachable });
  const family = bot.runtime.itemFamily.bind(bot.runtime);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let asked = false;
  bot.runtime.itemFamily = async (name) => { asked = true; await held; return family(name); };
  const work = ownWork();
  const stopped = run(clock, bot, LOGS, work);
  await clockUntil(clock, () => asked);
  work.step!.abort();
  release();
  const record = await stopped;
  assert.equal(record.outcome, "failed", record.detail);
  assert.deepEqual(hintsIn(bot.logs), []);
  assert.equal(isHint(await run(clock, bot, LOGS, work)), true);
}));

/** Recipes and drops under a stone sword, a stone pickaxe, an iron chestplate and bread. */
function craftRuntime(runtime: FakeRuntime): void {
  runtime.recipes = {
    stone_sword: { makes: 1, needs: [{ item: "cobblestone", count: 2 }, { item: "stick", count: 1 }] },
    stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] },
    stick: { makes: 4, needs: [{ item: "oak_planks", count: 2 }] },
    oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] },
    iron_chestplate: { makes: 1, needs: [{ item: "iron_ingot", count: 8 }] },
    bread: { makes: 1, needs: [{ item: "wheat", count: 3 }] },
    stone_hoe: { makes: 1, needs: [{ item: "cobblestone", count: 2 }, { item: "stick", count: 2 }] },
  };
  runtime.smelting = { iron_ingot: ["raw_iron"] };
  runtime.dropSources = { oak_log: [wild("oak_log")], cobblestone: [wild("stone")], raw_iron: [wild("iron_ore")], ...WHEAT_DROPS };
  runtime.notDropped = new Set([...runtime.notDropped, "stone_sword", "stone_pickaxe", "stone_hoe", "stick", "oak_planks", "iron_chestplate", "iron_ingot", "bread"]);
  runtime.blockTags = { oak_log: ["logs"], stone: ["mineable/pickaxe"], iron_ore: ["mineable/pickaxe"] };
  runtime.itemFamilies = { sword: ["stone_sword", "iron_sword"], pickaxe: ["stone_pickaxe", "iron_pickaxe"], axe: ["iron_axe"], hoe: ["stone_hoe", "iron_hoe"], chestplate: ["iron_chestplate", "diamond_chestplate"], food: ["bread", "cooked_beef"] };
}

type Snapshot = FakeRuntime["snapshot"];
const DIRT = { name: "dirt", count: 10 };
const PICKAXE = { name: "iron_pickaxe", count: 1, families: ["pickaxe"] };
const AXE = { name: "iron_axe", count: 1, families: ["axe"] };

/** Whether a fetch of `item` (or of a list, in one step) by a bot that hates `hated` work, seeing `over`, is answered by the hint. */
async function fetchHinted(clock: FakeClock, t: Scope, item: string | string[], hated: Activity, over: Partial<Snapshot>, purpose: Activity | null = null): Promise<boolean> {
  const bot = await trader(clock, t, { hated, runtime: (runtime) => { craftRuntime(runtime); unreachable(runtime); runtime.snapshot = { ...runtime.snapshot, inventory: [DIRT], ...over }; } });
  const items = [item].flat().map((name) => ({ item: name, count: 1 }));
  return isHint(await run(clock, bot, { skill: "get_items", items }, newWork({ text: "get it", requester: null, purpose })));
}

const SWORD = { name: "iron_sword", count: 1, families: ["sword"] };

const FED: Snapshot["foods"] = [{ name: "cooked_beef", count: 4, points: 8, saturation: 12.8 }];
const torso = (item: string | null): Partial<Snapshot> => ({ armour: { worn: [{ slot: "torso", item }], carried: [] } });
const uses = (stack: typeof PICKAXE, remaining: number) => ({ ...stack, durability: { remaining, maximum: 250 } });
const HOE = { name: "iron_hoe", count: 1, families: ["hoe"] };
const tooled = (...more: Snapshot["inventory"]): Partial<Snapshot> => ({ inventory: [DIRT, AXE, ...more] });

const UNARMED: Partial<Snapshot> = { combat: { ...ARMED, melee: null } };

/** Per need: what is fetched, the work she hates, the bot while the need is open and with it closed. */
const NEEDS: readonly (readonly [string, string | string[], Activity, Partial<Snapshot>, Partial<Snapshot>])[] = [
  ["a weapon", "stone_sword", "mining", UNARMED, { inventory: [DIRT, SWORD] }],
  ["a weapon, second in the list", ["oak_log", "stone_sword"], "woodcutting", UNARMED, { inventory: [DIRT, SWORD] }],
  ["armour for an empty slot", "iron_chestplate", "mining", torso(null), torso("diamond_chestplate")],
  ["a tool she lacks", "stone_pickaxe", "mining", {}, tooled(PICKAXE)],
  ["a tool near its end", "stone_pickaxe", "mining", tooled(uses(PICKAXE, 3)), tooled(PICKAXE)],
  ["a worn hoe, no basic tool", "stone_hoe", "mining", tooled(PICKAXE, uses(HOE, 3)), tooled(PICKAXE, uses(HOE, 240))],
  ["food", "bread", "farming", {}, { foods: FED }],
];

test("a weapon, armour, a tool or food she needs now is fetched with no hint; with the need closed it is hinted", onClock(async (clock, t) => {
  for (const [name, item, hated, open, closed] of NEEDS) {
    assert.equal(await fetchHinted(clock, t, item, hated, open), false, name);
    assert.equal(await fetchHinted(clock, t, item, hated, closed), true, `${name}, closed`);
  }
}));

test("on a caring objective an ingredient of what she needs now is fetched with no hint", onClock(async (clock, t) => {
  assert.equal(await fetchHinted(clock, t, "wheat", "farming", {}, "caring"), false);
  assert.equal(await fetchHinted(clock, t, "wheat", "farming", { inventory: [DIRT, SWORD, PICKAXE, AXE], foods: FED }, "caring"), true, "nothing needed");
}));

test("after give_up the next goal is told to trade for what the hint named", onClock(async (clock, t) => {
  // Birch is no material of her small house: the count the line says is the step's own.
  // The fetch runs first and falls short: its collect fails, so the hint is named after it.
  const runtime = woodRuntime(true);
  runtime.dropSources = {};
  runtime.blockTags = { birch_log: ["logs"] };
  runtime.failures.collect_block = "[NAVIGATION_FAILED] no way to the birch logs";
  // Steve is a player in reach: the players' line sits beside the trade line; the birch fetch ran, so no line says why it is wanted.
  runtime.snapshot = { ...runtime.snapshot, players: [...runtime.snapshot.players, { username: "Steve", position: { x: 5, y: 64, z: 0 } }] };
  const { planner, action } = agentFor(t, runtime, { goal: "Gather wood.", preferences: hates("woodcutting"), settings: noChanceTalkSettings() }, talkOptions({ otherAgents: others("Theo"), random: () => 0 }));
  planner.reply({ objective: "get 3 birch_log" }, { objective: "gather stone" });
  action.reply({ step: { skill: "get_items", items: [{ item: "birch_log", count: 3 }] } }, { give_up: "Theo can get them" });
  await clockUntil(clock, () => planner.requests.length >= 2, 90_000);
  assert.match(JSON.stringify(action.requests[1]), /get 3 birch_log -> failed: \[NAVIGATION_FAILED\] no way to the birch logs; trading may get birch_log instead/u);
  // Its fetch ran and fell short: the trade line says it could not be got, not why it is worth a trade.
  assert.match(JSON.stringify(planner.requests[1]), /trade for 3 birch_log \(you could not get it\)[^:]*: ask Theo \(/u);
  assert.doesNotMatch(JSON.stringify(planner.requests[1]), /you hate cutting wood/u);
  assert.equal(collected(runtime), 1, "the fetch ran once and fell short");
}));

test("a fetch hinted on its first failure still ends the objective at the 3rd identical failure", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: unreachable });
  const work = ownWork();
  const hinted: boolean[] = [];
  const verdicts: (string | null)[] = [];
  for (let i = 0; i < 3; i += 1) {
    const record = await run(clock, bot, LOGS, work);
    hinted.push(isHint(record));
    verdicts.push(loopVerdict(work, record, "get_items", exposed(bot.agent).options.persona.settings)?.text ?? null);
  }
  // The hint comes once per 10 minutes (see "an item is hinted once per 10 minutes"): only the first failure carries it.
  assert.deepEqual(hinted, [true, false, false], hinted.join(" | "));
  assert.equal(verdicts[1], null, verdicts.join(" | "));
  assert.notEqual(verdicts[2], null, verdicts.join(" | "));
}));

test("a failed objective's kept reason names nobody who was near", onClock(async (clock, t) => {
  const bot = await trader(clock, t, { runtime: unreachable });
  const work = ownWork();
  const record = await run(clock, bot, LOGS, work);
  assert.equal(isHint(record), true, record.detail);
  const agent = exposed(bot.agent);
  agent.stack.push(work);
  // Two unusable replies after the hinted step: decide-step.ts ends the objective with what the last step ran into.
  bot.mind.next = async () => { throw new Error("bad reply"); };
  for (let i = 0; i < 2 && agent.stack.at(-1) === work; i += 1) await clock.settle(agent.advance(work), 120_000);
  assert.notEqual(agent.lastFailed, null, JSON.stringify(agent.lastFailed));
  assert.equal(agent.lastFailed!.reason.includes(`could not work out what to do next after this: ${record.step} failed: ${record.detail}`), true, agent.lastFailed!.reason);
  assert.equal(agent.lastFailed!.reason.includes("Theo"), false, agent.lastFailed!.reason);
}));
