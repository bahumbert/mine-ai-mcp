import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Body } from "../body.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { partialDeposits } from "../testing-containers.ts";
import type { Clock } from "../conversation/socialise.ts";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { AgentRelations } from "./agent-relations.ts";
import { TradeBoard } from "./board.ts";
import type { OwedItem } from "./items.ts";
import type { ItemCount, RelationEvent, TradeEvent } from "./types.ts";
import { awaitTheirSide, describeHandoff, handoffKey, handoffOutcome, PICK_BACK_RADIUS, runHandoff, thrownEnd, UNCONFIRMED_WAIT_MS, type AwaitOptions, type Handoff, type PartnerWitness } from "./handoff.ts";
import type { Position } from "../runtime-client.ts";

function contextFor(runtime: FakeRuntime): SkillContext {
  return { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal };
}

const near = (runtime: FakeRuntime): void => {
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }], inventory: [{ name: "bread", count: 5 }, { name: "oak_log", count: 4 }] };
};

test("a give hands each entry of my side to the partner and ends done", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const result = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 5 }, { item: "oak_log", count: 2 }] });
  assert.equal(handoffOutcome(result).outcome, "done");
  const drops = runtime.submitted.filter((call) => call.tool === "drop_item").map((call) => call.input);
  assert.deepEqual(drops.map((d) => [(d.items as { item_name: string; count: number }[])[0], d.to_player]), [[{ item_name: "bread", count: 5 }, "Theo"], [{ item_name: "oak_log", count: 2 }, "Theo"]]);
});

test("a give with items missing ends items_gone and hands over nothing", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const result = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 2 }, { item: "bread", count: 9 }] });
  const ended = handoffOutcome(result);
  assert.equal(ended.outcome, "items_gone");
  assert.match(ended.detail, /bread/u);
  assert.equal(runtime.submitted.some((call) => call.tool === "drop_item"), false);
});

test("a give that fails for another reason ends failed with the reason", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.failures.drop_item = "[PLAYER_UNREACHABLE] cannot reach Theo";
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 1 }] }));
  assert.equal(ended.outcome, "failed");
  assert.match(ended.detail, /PLAYER_UNREACHABLE/u);
});

test("a stopped hand-off is dropped, not failed", () => {
  assert.equal(handoffOutcome({ status: "stopped" }).outcome, "dropped");
});

test("a collect picks up each item of their side within 6 blocks", async () => {
  const runtime = new FakeRuntime();
  const result = await runHandoff(contextFor(runtime), { kind: "collect", tradeId: "t", items: [{ item: "iron_ingot", count: 5 }, { item: "bread", count: 1 }] });
  assert.equal(handoffOutcome(result).outcome, "done");
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "pick_up_items").map((call) => call.input), [{ item: "iron_ingot", radius: 6 }, { item: "bread", radius: 6 }]);
});

test("a collect after a give left items on the ground picks them up", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.groundItems = [{ item: "iron_ingot", count: 5 }, { item: "stick", count: 3 }];
  const result = await runHandoff(contextFor(runtime), { kind: "collect", tradeId: "t", items: [{ item: "iron_ingot", count: 5 }] });
  assert.equal(handoffOutcome(result).outcome, "done");
  assert.deepEqual(runtime.snapshot.inventory.map((s) => [s.name, s.count]), [["iron_ingot", 5]]);
  assert.deepEqual(runtime.groundItems, [{ item: "stick", count: 3 }]);
});

/** A runtime whose bag gains iron once a pick-up was submitted: the partner's items walked over while the pick-up reported a failure. */
class WalkedOver extends FakeRuntime {
  constructor(private readonly gained = 5) { super(); }
  override async status() {
    const walked = this.submitted.some((call) => call.tool === "pick_up_items");
    return walked ? { ...this.snapshot, inventory: [...this.snapshot.inventory, { name: "iron_ingot", count: this.gained }] } : this.snapshot;
  }
}

test("a collect that picks one of two items reports the other failed", async () => {
  const runtime = new WalkedOver();
  runtime.failures.pick_up_items = "[NO_ITEMS] nothing to pick up";
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "collect", tradeId: "t", items: [{ item: "iron_ingot", count: 5 }, { item: "bread", count: 1 }] }));
  assert.equal(ended.outcome, "failed");
  assert.match(ended.detail, /bread/u);
  assert.match(ended.detail, /but not bread/u);
});

test("a collect whose pick-up failed but whose bag gained the item is done", async () => {
  const runtime = new WalkedOver();
  runtime.failures.pick_up_items = "[NO_ITEMS] nothing to pick up";
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "collect", tradeId: "t", items: [{ item: "iron_ingot", count: 5 }] }));
  assert.equal(ended.outcome, "done");
  assert.match(ended.detail, /iron_ingot/u);
});

test("a collect whose bag gained part of an item reports what it picked by count", async () => {
  const runtime = new WalkedOver(2);
  runtime.failures.pick_up_items = "[NO_ITEMS] nothing to pick up";
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "collect", tradeId: "t", items: [{ item: "iron_ingot", count: 5 }] }));
  assert.match(ended.detail, /2 iron_ingot/u);
  assert.doesNotMatch(ended.detail, /5 iron_ingot/u);
});

test("a collect that fails reports it", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.pick_up_items = "[NO_ITEMS] nothing to pick up";
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "collect", tradeId: "t", items: [{ item: "bread", count: 1 }] }));
  assert.equal(ended.outcome, "failed");
});

test("a collect the reflex cuts before anything came in is dropped as cut, no failure", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.pick_up_items = { status: "cancelled", error: "[HOSTILE_CONTACT] fight response for skeleton#9487 at 1,64,0 (6 blocks)." };
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "collect", tradeId: "t", items: [{ item: "iron_ingot", count: 5 }] }));
  assert.equal(ended.outcome, "dropped");
  assert.equal(ended.cut, true);
  assert.match(ended.detail, /^the pick-up of iron_ingot was cut: \[HOSTILE_CONTACT\]/u);
});

test("a collect the reflex refuses through its whole wait is dropped as cut, no failure", async () => {
  // The body waits REFLEX_WAIT_MS on ACTION_BUSY before it returns the refusal: the refusal lasts, so the wait runs out.
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.refuseNext = { state: "refused", code: "ACTION_BUSY", error: "[ACTION_BUSY] body owner: hostile_reflex", activeActionId: null, unretrievedActionId: null, lasting: true };
  const ended = handoffOutcome(await clock.settle(runHandoff(contextFor(runtime), { kind: "collect", tradeId: "t", items: [{ item: "iron_ingot", count: 5 }] }), 60_000));
  assert.equal(ended.outcome, "dropped", ended.detail);
  assert.equal(ended.cut, true);
  assert.match(ended.detail, /^the pick-up of iron_ingot was cut: ACTION_BUSY/u);
});

test("a collect a lost connection cuts is dropped as cut, with no failure", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.pick_up_items = { error: "[MINECRAFT_DISCONNECTED] Minecraft connection ended: socketClosed" };
  // The runner's own catch (`HandoffRunner.run`): a thrown restart is the end, not an error out of the hand-off.
  const ended = await runHandoff(contextFor(runtime), { kind: "collect", tradeId: "t", items: [{ item: "iron_ingot", count: 5 }] }).then(handoffOutcome, thrownEnd);
  assert.equal(ended.outcome, "dropped", ended.detail);
  assert.equal(ended.cut, true);
  assert.equal(ended.detail, "[BODY_RESTARTED] the body restarted: pick_up_items was not done");
});

test("a collect the reflex cuts after part of an item came in is done with what it picked", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.pick_up_items = { status: "cancelled", error: "[HOSTILE_CONTACT] fight response for skeleton#9487 at 1,64,0 (6 blocks).", effect: () => runtime.addItem("iron_ingot", 3) };
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "collect", tradeId: "t", items: [{ item: "iron_ingot", count: 5 }] }));
  assert.equal(ended.outcome, "done", ended.detail);
  assert.equal(ended.cut, undefined);
  assert.match(ended.detail, /picked up 3 iron_ingot/u);
});

const MIN = 60_000;
const awaitTheo = { kind: "await", tradeId: "t", partner: "Theo" } as const;

/** A fake clock that jumps as the game does (1 s polls), and a payment that arrives after `paidAfter` polls (never when null). */
function waiting(runtime: FakeRuntime, paidAfter: number | null, over: Partial<AwaitOptions> = {}) {
  let now = 0;
  const state = { polls: 0, paid: false };
  const clock: Clock = { now: () => now, sleep: async (ms) => { now += ms; state.polls += 1; if (state.polls === paidAfter) state.paid = true; } };
  const options: AwaitOptions = { stillAwaiting: () => !state.paid, endedAs: () => null, clock, maxMs: 3 * MIN, openingDistance: 16, ...over };
  return { state, options, now: () => now, run: (context = contextFor(runtime)) => awaitTheirSide(context, "Theo", options) };
}

const navigates = (runtime: FakeRuntime): number => runtime.submitted.filter((call) => call.tool === "navigate").length;

test("an await names the partner whose side is awaited", () => {
  assert.equal(describeHandoff(awaitTheo), "wait for Theo to give their side (trade)");
  assert.equal(handoffKey(awaitTheo), "await:t");
  assert.equal(handoffKey({ kind: "collect", tradeId: "t", items: [] }), "t");
});

test("an await near the partner stays put and ends done when the payment is credited", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const w = waiting(runtime, 4);
  const result = await w.run();
  assert.deepEqual(result, { status: "done", detail: "they gave" });
  assert.equal(navigates(runtime), 0, "within the opening distance: no walk");
  assert.equal(w.now(), 4_000, "polled every second");
});

test("an await far from the partner walks to them once, then waits", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 40, y: 64, z: 0 } }] };
  const w = waiting(runtime, 3);
  assert.equal((await w.run()).status, "done");
  assert.equal(navigates(runtime), 1);
});

test("an await a lost connection cuts is dropped as cut, not failed", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 40, y: 64, z: 0 } }] };
  runtime.failNext.navigate = { error: "[MINECRAFT_DISCONNECTED] Minecraft connection ended: socketClosed" };
  // The wait's own catch (`awaitPayment`): a thrown restart is the end, not an error out of the hand-off.
  const ended = await waiting(runtime, 3).run().then(handoffOutcome, thrownEnd);
  assert.equal(ended.outcome, "dropped", ended.detail);
  assert.equal(ended.cut, true);
});

test("an await with the payment already credited ends done at once and walks nowhere", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 40, y: 64, z: 0 } }] };
  const w = waiting(runtime, null, { stillAwaiting: () => false });
  assert.deepEqual(await w.run(), { status: "done", detail: "they gave" });
  assert.equal(navigates(runtime), 0);
  assert.equal(w.now(), 0);
});

test("no payment: the await fails after the bound on the clock alone, naming the minutes", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const w = waiting(runtime, null);
  const result = await w.run();
  assert.deepEqual(result, { status: "failed", detail: "Theo did not give within 3 min" });
  assert.equal(handoffOutcome(result).outcome, "failed");
  assert.equal(w.now(), 3 * MIN, "no tick or game event is needed to end the wait");
});

test("a partner out of sight: go_to_player fails once, the wait still runs where it is and ends on the payment", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [] };
  const paid = waiting(runtime, 5);
  assert.equal((await paid.run()).status, "done");
  assert.equal(navigates(runtime), 0, "nothing to walk to");
  const unpaid = waiting(runtime, null);
  assert.equal((await unpaid.run()).status, "failed");
});

test("a walk that fails does not end the wait", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 40, y: 64, z: 0 } }] };
  runtime.failures.navigate = "[NO_PATH] no path";
  const w = waiting(runtime, 6);
  assert.deepEqual(await w.run(), { status: "done", detail: "they gave" });
  assert.equal(navigates(runtime), 1, "one try");
});

test("an await stopped mid-wait is dropped, not failed", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const abort = new AbortController();
  const w = waiting(runtime, null);
  const clock: Clock = { now: w.options.clock.now, sleep: async (ms, signal) => { await w.options.clock.sleep(ms, signal); if (w.state.polls === 3) abort.abort(); } };
  const result = await awaitTheirSide({ ...contextFor(runtime), signal: abort.signal }, "Theo", { ...w.options, clock });
  assert.equal(handoffOutcome(result).outcome, "dropped");
  assert.equal(w.state.polls, 3, "no poll after the stop");
});

const tossed = (item: string, dropped: number, collectedCount: number) =>
  ({ status: "succeeded", error: null, dropped: [{ item, dropped }], recipient: { collected: collectedCount >= dropped, collectedCount } }) as const;
/** The toss lies on the ground (the fake's pick-up takes it back into the inventory). */
const onGround = (runtime: FakeRuntime, item: string, count: number): void => {
  runtime.simulateInventory = true;
  runtime.groundItems = [{ item, count }];
};
/** The fake's toss spot when a drop outcome names none. */
const TOSS_SPOT = { x: 0, y: 64, z: 0 };
const picksUp = (runtime: FakeRuntime): unknown[] => runtime.submitted.filter((call) => call.tool === "pick_up_items").map((call) => call.input);

test("a toss the partner did not take is picked back up and the hand-off ends not_taken, naming what was not taken (s1d, bug A)", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  onGround(runtime, "oak_log", 4);
  runtime.dropOutcomes.push(tossed("oak_log", 4, 0));
  const taken: ItemCount[] = [];
  const result = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] }, (credit) => taken.push(credit));
  const ended = handoffOutcome(result);
  assert.equal(ended.outcome, "not_taken");
  assert.equal(ended.detail, "Theo did not take 4 oak_log");
  assert.deepEqual(picksUp(runtime), [{ item: "oak_log", ...TOSS_SPOT, radius: PICK_BACK_RADIUS }]);
  assert.deepEqual(taken, [], "nothing taken, nothing credited");
});

test("the pick-back radius is within the tool's limit and is the one the Mine Labs guard scenario picks back with", () => {
  assert.ok(PICK_BACK_RADIUS >= 8 && PICK_BACK_RADIUS <= 32, `pick_up_items takes a radius of at most 32, got ${PICK_BACK_RADIUS}`);
  const guard = readFileSync(new URL("../../../tests/minecraft/scenarios/barter/toss-guard-full-reach.yaml", import.meta.url), "utf8");
  assert.match(guard, new RegExp(`pick_up_radius: ${PICK_BACK_RADIUS}\\b`), "toss-guard-full-reach.yaml keeps the radius of PICK_BACK_RADIUS");
});

test("a partial take credits what was taken and picks the rest back up", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  onGround(runtime, "bread", 2);
  runtime.dropOutcomes.push(tossed("bread", 5, 3));
  const taken: ItemCount[] = [];
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 5 }] }, (credit) => taken.push(credit)));
  assert.equal(ended.outcome, "not_taken");
  assert.equal(ended.detail, "Theo did not take 2 bread");
  assert.deepEqual(taken, [{ item: "bread", count: 3 }]);
  assert.equal(picksUp(runtime).length, 1);
});

test("a hand-off with a second entry still gives it after a first that was taken, and stops at the first not taken", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  onGround(runtime, "oak_log", 2);
  runtime.dropOutcomes.push(tossed("bread", 5, 5), tossed("oak_log", 2, 0));
  const taken: ItemCount[] = [];
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 5 }, { item: "oak_log", count: 2 }] }, (credit) => taken.push(credit)));
  assert.equal(ended.outcome, "not_taken");
  assert.deepEqual(taken, [{ item: "bread", count: 5 }]);
  assert.deepEqual(picksUp(runtime), [{ item: "oak_log", ...TOSS_SPOT, radius: PICK_BACK_RADIUS }], "only the untaken item is picked up");
});

test("a toss lying at the feet is not 'taken' even when someone else took it: only the recipient's count counts", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  onGround(runtime, "oak_log", 4);
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "oak_log", dropped: 4 }], recipient: { collected: false, collectedCount: 0 } });
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] }));
  assert.equal(ended.outcome, "not_taken");
});

/** A pick-back that gained nothing, with the runtime's evidence of what it saw (`pickup.sightings`). */
const pickBackFails = (runtime: FakeRuntime, error: string, sightings: readonly string[] | null): void => {
  runtime.failures.pick_up_items = error;
  if (sightings !== null) runtime.failureResults.pick_up_items = { pickup: { observed: sightings.length, sightings: sightings.map((outcome, id) => ({ id, item: "oak_log", observedCount: 4, outcome })) } };
};
const giveFourLogs = async (runtime: FakeRuntime, taken: ItemCount[]) =>
  handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] }, (credit) => taken.push(credit)));

for (const [why, error, sightings] of [
  ["sees nothing", "[NO_MATCHING_ITEMS] No matching loaded dropped items were observed in the area.", []],
  ["sees the toss vanish before it gets there (someone took it)", "[NO_CONFIRMED_PICKUP] No inventory gain confirmed a pickup.", ["gone_unconfirmed"]],
] as const) {
  test(`a pick-back that ${why} reads the items as gone: credited as given, not confirmed, never given twice`, async () => {
    const runtime = new FakeRuntime();
    near(runtime);
    runtime.dropOutcomes.push(tossed("oak_log", 4, 0));
    pickBackFails(runtime, error, sightings);
    const taken: ItemCount[] = [];
    const ended = await giveFourLogs(runtime, taken);
    assert.equal(ended.outcome, "done");
    assert.match(ended.detail, /4 oak_log not confirmed taken/u);
    assert.deepEqual(taken, [{ item: "oak_log", count: 4 }]);
    assert.equal(dropCalls(runtime), 1);
  });
}

for (const [why, sightings] of [["could not reach the toss", ["unreachable"]], ["had no room", ["inventory_full"]], ["names no evidence", null]] as const) {
  test(`a pick-back that ${why} says nothing about the partner: nothing credited, the give fails and stays due`, async () => {
    const runtime = new FakeRuntime();
    near(runtime);
    runtime.dropOutcomes.push(tossed("oak_log", 4, 0));
    pickBackFails(runtime, "[NO_CONFIRMED_PICKUP] No inventory gain confirmed a pickup.", sightings);
    const taken: ItemCount[] = [];
    const ended = await giveFourLogs(runtime, taken);
    assert.equal(ended.outcome, "failed");
    assert.match(ended.detail, /could not pick back the oak_log Theo may not have taken/u);
    assert.deepEqual(taken, []);
    assert.equal(dropCalls(runtime), 1);
  });
}

test("a pick-back the runtime refuses (the body taken by another owner) is an interruption: dropped, nothing credited, no give failure", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.dropOutcomes.push({ ...tossed("oak_log", 4, 0), effect: () => { runtime.refuseNext = { state: "refused", code: "NOT_CONNECTED", error: "offline", activeActionId: null, unretrievedActionId: null }; } });
  const taken: ItemCount[] = [];
  const ended = await giveFourLogs(runtime, taken);
  assert.equal(ended.outcome, "dropped");
  assert.deepEqual(taken, []);
});

test("the pick-back searches around where the toss was made, not around the giver who walked off after it", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  onGround(runtime, "oak_log", 4);
  runtime.dropOutcomes.push({ ...tossed("oak_log", 4, 0), droppedAt: { x: 12.5, y: 70, z: -3.5 } });
  await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] });
  assert.deepEqual(picksUp(runtime), [{ item: "oak_log", x: 12.5, y: 70, z: -3.5, radius: PICK_BACK_RADIUS }]);
});

test("a toss result naming no spot credits nothing: a search around the giver could miss the items and read them as taken", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  onGround(runtime, "oak_log", 4);
  runtime.dropOutcomes.push({ ...tossed("oak_log", 4, 0), droppedAt: null });
  const taken: ItemCount[] = [];
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] }, (credit) => taken.push(credit)));
  assert.equal(ended.outcome, "failed");
  assert.deepEqual(taken, []);
  assert.deepEqual(picksUp(runtime), []);
});

test("a settled toss with no packet (collectedCount 0) whose pick-back returns 2 of 4 credits 2 and ends not_taken for the 2 (the server sends no packet for a partial pickup)", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  onGround(runtime, "oak_log", 2);
  runtime.dropOutcomes.push({ ...tossed("oak_log", 4, 0), recipient: { collected: false, collectedCount: 0, settled: true } });
  const taken: ItemCount[] = [];
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] }, (credit) => taken.push(credit)));
  assert.equal(ended.outcome, "not_taken");
  assert.equal(ended.detail, "Theo did not take 2 oak_log");
  assert.deepEqual(taken, [{ item: "oak_log", count: 2 }]);
});

test("a cancel during the toss is stopped, nothing is picked up or credited", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const abort = new AbortController();
  runtime.dropOutcomes.push({ ...tossed("oak_log", 4, 0), effect: () => abort.abort() });
  const taken: ItemCount[] = [];
  const result = await runHandoff({ ...contextFor(runtime), signal: abort.signal }, { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] }, (credit) => taken.push(credit));
  assert.equal(handoffOutcome(result).outcome, "dropped");
  assert.equal(handoffOutcome(result).detail, "stopped");
  assert.deepEqual(picksUp(runtime), []);
  assert.deepEqual(taken, []);
});

test("a runtime that reports no recipient counts the give as taken, as before", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "oak_log", dropped: 4 }] });
  const taken: ItemCount[] = [];
  const result = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] }, (credit) => taken.push(credit));
  assert.equal(handoffOutcome(result).outcome, "done");
  assert.deepEqual(taken, [{ item: "oak_log", count: 4 }]);
});

test("handoffOutcome reads the reason of a failed result, not its text", () => {
  assert.equal(handoffOutcome({ status: "failed", detail: "I no longer carry 2 bread", reason: "items_gone" }).outcome, "items_gone");
  assert.equal(handoffOutcome({ status: "failed", detail: "Theo did not take 2 bread", reason: "not_taken" }).outcome, "not_taken");
  assert.equal(handoffOutcome({ status: "failed", detail: "[items gone] [not taken] looks like a tag but has no reason" }).outcome, "failed");
  assert.equal(handoffOutcome({ status: "failed", detail: "x", reason: "did_not_come" }).outcome, "failed");
});

test("a give with items missing carries the reason items_gone and no tag in the detail", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const result = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 9 }] });
  assert.deepEqual(result, { status: "failed", detail: "I no longer carry 9 bread", reason: "items_gone" });
});

/** A toss whose answer is not settled (the server was late): the items left the giver, the recipient may or may not have them. */
function unsettled(runtime: FakeRuntime, item: string, dropped: number, seenTaken: number) {
  return { status: "succeeded", error: null, dropped: [{ item, dropped }], recipient: { collected: seenTaken >= dropped, collectedCount: seenTaken, settled: false },
    effect: () => { runtime.snapshot = { ...runtime.snapshot, inventory: runtime.snapshot.inventory.filter((s) => s.name !== item) }; } } as const;
}
const dropCalls = (runtime: FakeRuntime): number => runtime.submitted.filter((call) => call.tool === "drop_item").length;

test("a settled partial take credits the taken part and ends not_taken (the rest is picked back up)", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  onGround(runtime, "bread", 2);
  runtime.dropOutcomes.push({ ...tossed("bread", 5, 3), recipient: { collected: false, collectedCount: 3, settled: true } });
  const taken: ItemCount[] = [];
  const result = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 5 }] }, (credit) => taken.push(credit));
  assert.equal(result.status === "failed" ? result.reason : undefined, "not_taken");
  assert.deepEqual(taken, [{ item: "bread", count: 3 }]);
});

test("an unsettled toss with nothing back is credited in full and never given a second time", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.simulateInventory = true;
  runtime.dropOutcomes.push(unsettled(runtime, "oak_log", 4, 0));
  const taken: ItemCount[] = [];
  const result = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] }, (credit) => taken.push(credit));
  assert.equal(handoffOutcome(result).outcome, "done");
  assert.match(handoffOutcome(result).detail, /4 oak_log not confirmed taken/u);
  assert.deepEqual(taken, [{ item: "oak_log", count: 4 }]);
  assert.equal(dropCalls(runtime), 1);
  assert.deepEqual(picksUp(runtime), [{ item: "oak_log", ...TOSS_SPOT, radius: PICK_BACK_RADIUS }], "what is on the ground is picked back first");
});

test("an unsettled toss that all came back ends not_taken and credits nothing", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.simulateInventory = true;
  runtime.groundItems = [{ item: "oak_log", count: 4 }];
  runtime.dropOutcomes.push(unsettled(runtime, "oak_log", 4, 0));
  const taken: ItemCount[] = [];
  const result = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] }, (credit) => taken.push(credit));
  assert.equal(handoffOutcome(result).outcome, "not_taken");
  assert.deepEqual(taken, []);
});

test("an unsettled toss with part back credits the difference and ends not_taken for the rest", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.simulateInventory = true;
  runtime.groundItems = [{ item: "oak_log", count: 1 }];
  runtime.dropOutcomes.push(unsettled(runtime, "oak_log", 4, 0));
  const taken: ItemCount[] = [];
  const result = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] }, (credit) => taken.push(credit));
  const ended = handoffOutcome(result);
  assert.equal(ended.outcome, "not_taken");
  assert.match(ended.detail, /1 oak_log/u);
  assert.deepEqual(taken, [{ item: "oak_log", count: 3 }], "the retake gives only the 1 that came back");
});

test("an unsettled first entry with nothing back goes on to the next entry", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.simulateInventory = true;
  runtime.dropOutcomes.push(unsettled(runtime, "bread", 5, 0), tossed("oak_log", 2, 2));
  const taken: ItemCount[] = [];
  const result = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 5 }, { item: "oak_log", count: 2 }] }, (credit) => taken.push(credit));
  assert.equal(handoffOutcome(result).outcome, "done");
  assert.deepEqual(taken, [{ item: "bread", count: 5 }, { item: "oak_log", count: 2 }]);
  assert.equal(dropCalls(runtime), 2);
});

test("a stop during the pick-back of an unsettled toss is stopped and credits nothing it did not see", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.simulateInventory = true;
  const abort = new AbortController();
  runtime.dropOutcomes.push({ ...unsettled(runtime, "oak_log", 4, 0), effect: () => abort.abort() });
  const result = await runHandoff({ ...contextFor(runtime), signal: abort.signal }, { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "oak_log", count: 4 }] });
  assert.equal(result.status, "stopped");
});

// The get-back of an owed item that is gone (live s3i 2026-10-31: the crafting_table owed was spent on a craft).
const TABLE_RECIPE = { crafting_table: { makes: 1, needs: [{ item: "oak_planks", count: 4 }] } };
const tableGone = (planks = 8): FakeRuntime => {
  // With no planks the table cannot be made, and the fake world has no table block to dig (`collect_block` fails).
  const runtime = new FakeRuntime();
  runtime.recipes = TABLE_RECIPE;
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  if (planks === 0) runtime.failures.collect_block = "[NOT_FOUND] no crafting_table block within reach";
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Ayla", position: { x: 2, y: 64, z: 0 } }], inventory: [{ name: "oak_planks", count: planks }] };
  return runtime;
};
const giveTable = (count = 1) => ({ kind: "give", tradeId: "t", partner: "Ayla", items: [{ item: "crafting_table", count }] }) as const;
const alwaysDue = { getBackMs: 60 * MIN, stillDue: () => true };
const crafts = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "craft_item");
const drops = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "drop_item");

test("a give short of an item gets it back once, then hands it over, and leaves no deadline timer", async () => {
  const fakeClock = createFakeClock({ mode: "mocked" });
  using _timers = fakeClock.install();
  const runtime = tableGone();
  const ended = handoffOutcome(await fakeClock.settle(runHandoff(contextFor(runtime), giveTable(), undefined, alwaysDue), 120_000));
  assert.equal(ended.outcome, "done");
  assert.equal(crafts(runtime).length, 1);
  assert.equal(drops(runtime).length, 1);
  assert.equal(fakeClock.pendingGlobalTimers(), 0, "the get-back's deadline timer is still armed");
});

test("a give whose get-back fails ends items_gone with what the get-back said", async () => {
  const runtime = tableGone(0);
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), giveTable(), undefined, alwaysDue));
  assert.equal(ended.outcome, "items_gone");
  assert.match(ended.detail, /I no longer carry 1 crafting_table/u);
  assert.match(ended.detail, /getting it back/u);
  assert.equal(drops(runtime).length, 0);
});

test("a give with only the rest left fetches only the rest", async () => {
  const runtime = tableGone();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "crafting_table", count: 1 }] };
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), giveTable(2), undefined, alwaysDue));
  assert.equal(ended.outcome, "done");
  assert.deepEqual(crafts(runtime).map((call) => call.input.items), [[{ item_name: "crafting_table", count: 1 }]], "one table crafted, not two");
});

test("a give that is not short makes no get-back", async () => {
  const runtime = tableGone();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }] };
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), giveTable(), undefined, alwaysDue));
  assert.equal(ended.outcome, "done");
  assert.deepEqual(runtime.submitted.filter((call) => call.tool !== "drop_item" && call.tool !== "navigate"), []);
});

test("a give stopped during its get-back is stopped, so the trade stays due", async () => {
  const fakeClock = createFakeClock({ mode: "mocked" });
  using _timers = fakeClock.install();
  const runtime = tableGone();
  const controller = new AbortController();
  const context = { ...contextFor(runtime), signal: controller.signal };
  runtime.failNext.craft_item = { error: "stopped", effect: () => controller.abort() };
  const result = await fakeClock.settle(runHandoff(context, giveTable(), undefined, alwaysDue), 120_000);
  assert.equal(handoffOutcome(result).outcome, "dropped");
  assert.equal(drops(runtime).length, 0);
  assert.equal(fakeClock.pendingGlobalTimers(), 0, "the stopped get-back left its deadline timer armed");
});

test("a give whose trade ended during the get-back tosses nothing", async () => {
  const runtime = tableGone();
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), giveTable(), undefined, { getBackMs: 60 * MIN, stillDue: () => false }));
  assert.equal(ended.outcome, "failed");
  assert.match(ended.detail, /the trade is over: nothing given/u);
  assert.equal(drops(runtime).length, 0);
});

test("a get-back that outlasts the pay-back time left is cut on the wall clock and ends items_gone", async () => {
  const runtime = tableGone();
  runtime.durations.craft_item = 10_000;
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), giveTable(), undefined, { getBackMs: 1, stillDue: () => true }));
  assert.equal(ended.outcome, "items_gone");
  assert.match(ended.detail, /clock ran out/u);
  assert.equal(drops(runtime).length, 0);
});

test("a give does not take the count another agreed trade owes: it fetches the difference", async () => {
  const runtime = tableGone();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "crafting_table", count: 1 }] };
  const owed = () => [{ item: "crafting_table", count: 1, partner: "Ayla", tradeId: "t" }, { item: "crafting_table", count: 1, partner: "Bruno", tradeId: "u" }];
  const ended = handoffOutcome(await runHandoff({ ...contextFor(runtime), owed }, giveTable(), undefined, alwaysDue));
  assert.equal(ended.outcome, "done");
  assert.deepEqual(crafts(runtime).map((call) => call.input.items), [[{ item_name: "crafting_table", count: 1 }]], "Bruno's table is not given to Ayla: one more is made");

  const noRecipe = tableGone(0);
  noRecipe.snapshot = { ...noRecipe.snapshot, inventory: [{ name: "crafting_table", count: 1 }] };
  const gone = handoffOutcome(await runHandoff({ ...contextFor(noRecipe), owed }, giveTable(), undefined, alwaysDue));
  assert.equal(gone.outcome, "items_gone");
  assert.equal(drops(noRecipe).length, 0);
});

test("a fetch absorbed by a held payment says so, not that another agreed trade owes it", async () => {
  // The fetch crafts the table, and a trade of Bruno's ends meanwhile with a table of his in my bag: the new table is held back, so the give is still short.
  const heldAfterCraft = async (entries: () => OwedItem[]) => {
    const runtime = tableGone();
    return handoffOutcome(await runHandoff({ ...contextFor(runtime), owed: () => (crafts(runtime).length > 0 ? entries() : []) }, giveTable(), undefined, alwaysDue));
  };
  const heldOnly = (): OwedItem[] => [{ item: "crafting_table", count: 1, partner: "Bruno", tradeId: "u", held: true }];
  const held = await heldAfterCraft(heldOnly);
  assert.equal(held.outcome, "items_gone");
  assert.match(held.detail, /what it fetched is held for a trade that ended \(handed over to me, not given back\)/u);
  assert.doesNotMatch(held.detail, /owed to another agreed trade/u);
  const both = await heldAfterCraft(() => [...heldOnly(), { item: "crafting_table", count: 1, partner: "Cleo", tradeId: "v" }]);
  assert.match(both.detail, /owed to another agreed trade and held for a trade that ended/u);
  const plain = await heldAfterCraft(() => [{ item: "crafting_table", count: 1, partner: "Bruno", tradeId: "u" }]);
  assert.match(plain.detail, /what it fetched is owed to another agreed trade$/u, "an agreed entry keeps its wording");
});

/** Partners positions by poll: the clock moves the partner as the game does. */
function partnerWalks(runtime: FakeRuntime, at: (poll: number) => number, paidAfter: number) {
  const w = waiting(runtime, paidAfter);
  const clock: Clock = { now: w.options.clock.now, sleep: async (ms, signal) => { await w.options.clock.sleep(ms, signal); runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: at(w.state.polls), y: 64, z: 0 } }] }; } };
  return { w, run: () => awaitTheirSide(contextFor(runtime), "Theo", { ...w.options, clock }) };
}

test("T3: a partner who walks off mid-wait is walked to again, once for each new spot", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const { w, run } = partnerWalks(runtime, (poll) => (poll < 3 ? 2 : poll < 8 ? 40 : 90), 15);
  assert.equal((await run()).status, "done");
  assert.equal(navigates(runtime), 2, "one walk to (40), one to (90); none while they stand still");
  assert.equal(w.now(), 15_000);
});

test("T3: a status read that fails mid-wait does not end the wait", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const status = runtime.status.bind(runtime);
  let reads = 0;
  runtime.status = () => (++reads === 2 ? Promise.reject(new Error("runtime restarting")) : status());
  const w = waiting(runtime, 5);
  assert.deepEqual(await w.run(), { status: "done", detail: "they gave" });
});

test("a drop refused because the recipient is moving ends busy, not failed", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.failures.drop_item = "[DROP_RECIPIENT_MOVING] Theo did not stand still within 2 blocks for 10 s; nothing was tossed. Hand over again once they stop.";
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 1 }] }));
  assert.equal(ended.outcome, "busy");
  assert.match(ended.detail, /DROP_RECIPIENT_MOVING/u);
});

test("a drop refused because other players crowd the recipient ends busy: nothing was tossed, no try is counted", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.failures.drop_item = "[DROP_RECIPIENT_CROWDED] Lena stands so close to Theo that they could pick the items up first, and I reached no side where only Theo could; nothing was tossed. Hand over again once there is room around Theo.";
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 1 }] }));
  assert.equal(ended.outcome, "busy");
  assert.match(ended.detail, /DROP_RECIPIENT_CROWDED\] Lena/u);
});

test("a plain give_item step to a moving recipient returns the failed detail unchanged", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const error = "[DROP_RECIPIENT_MOVING] Theo did not stand still within 2 blocks for 10 s; nothing was tossed. Hand over again once they stop.";
  runtime.failures.drop_item = error;
  const result = await runStep({ skill: "give_item", player: "Theo", item: "bread", count: 1 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.equal(result.status === "failed" ? result.detail : "", error);
});

test("B2: a give whose trade ended after its first item tosses no second item", async () => {
  const runtime = tableGone();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }, { name: "bread", count: 3 }] };
  const credited: unknown[] = [];
  const items = [{ item: "crafting_table", count: 1 }, { item: "bread", count: 3 }];
  const back = { getBackMs: 60 * MIN, stillDue: () => drops(runtime).length < 1 };
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Ayla", items }, (c) => credited.push(c), back));
  assert.equal(ended.outcome, "failed");
  assert.match(ended.detail, /the trade is over: nothing more given/u);
  assert.equal(drops(runtime).length, 1, "only the first item was tossed");
  assert.deepEqual(credited, [{ item: "crafting_table", count: 1 }], "what was taken is still reported");
});

test("B3: a wait that ends because the trade ended says how, failed; one that ends on the payment is done", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const ended = waiting(runtime, null, { stillAwaiting: () => false, endedAs: () => "cancelled: Finn cancelled" });
  assert.deepEqual(await ended.run(), { status: "failed", detail: "the trade ended (cancelled: Finn cancelled) before Theo gave" });
  const paid = waiting(runtime, 3);
  assert.deepEqual(await paid.run(), { status: "done", detail: "they gave" });
});

test("B3: an abort during the wait is stopped even when the trade has ended", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  const abort = new AbortController();
  abort.abort();
  const w = waiting(runtime, null, { endedAs: () => "cancelled: x" });
  assert.deepEqual(await w.run({ ...contextFor(runtime), signal: abort.signal }), { status: "stopped" });
});

test("a get-back is cut at the pay-back time left on the clock: running at one ms less, items_gone at it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = tableGone();
  runtime.durations.craft_item = 10_000; // polls of one ms each: the craft outlasts the bound
  const getBackMs = 5_000;
  const result = { ended: null as ReturnType<typeof handoffOutcome> | null };
  const running = runHandoff(contextFor(runtime), giveTable(), undefined, { getBackMs, stillDue: () => true }).then((r) => void (result.ended = handoffOutcome(r)));
  const endedNow = () => result.ended; // read through a function: an assert on the field would narrow it for the lines below
  await clock.advance(getBackMs - 1);
  assert.equal(endedNow(), null, "1 ms before the pay-back time left: the get-back still runs");
  await clock.advance(1);
  await clock.settle(running, 1_000);
  assert.equal(endedNow()?.outcome, "items_gone");
  assert.match(endedNow()?.detail ?? "", /the trade's clock ran out after 5 s/u);
  assert.equal(drops(runtime).length, 0);
});

/** Ayla owes Theo a crafting_table, her toss is not seen taken, and Theo (a stub of this brain's characters) shows nothing received: the wait for his record runs on the default clock. */
function tossNobodySawTaken() {
  const board = new TradeBoard();
  const table = [{ item: "crafting_table", count: 1 }];
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.failures.pick_up_items = "[NO_MATCHING_ITEMS] No matching loaded dropped items were observed in the area.";
  runtime.failureResults.pick_up_items = { pickup: { observed: 0, sightings: [] } };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory: [{ name: "crafting_table", count: 1 }], players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "crafting_table", dropped: 1 }], recipient: { collected: false, collectedCount: 0, settled: true } });
  board.join("Theo", { offerAccepted: async () => undefined, offerDeclined: async () => undefined, partnerEnded: async () => undefined, cannotReach: async () => undefined, waitsAt: async () => undefined, onItsWay: async () => undefined, receivedFor: () => [], askAnswered: async () => undefined, ownChest: async () => null, leftInChest: async () => undefined });
  board.post({ id: "t1", proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 1 }], get: table, first: "them", postedAt: 0 });
  const relations = new AgentRelations({
    persona: testPersona(), mind: scriptedMind().mind, runtime, body: new Body(runtime, () => undefined), takeHandoff: () => undefined, isAgent: () => true, lacks: () => [], shortOfObjective: () => [],
    journal: () => undefined, log: () => undefined, board, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0,
  });
  return { relations, runtime, table, give: { kind: "give", tradeId: "t1", partner: "Theo", items: table } as const };
}

test("the wait for a partner's record after an unseen toss ends at UNCONFIRMED_WAIT_MS of clock whatever the wall clock does", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = tossNobodySawTaken();
  await h.relations.trades.onDecision({ action: "accept", give: h.table, get: [{ item: "iron_ingot", count: 1 }], first: "me" }, "Theo", h.runtime.snapshot);
  const startedAt = clock.now();
  clock.after(1_500, () => clock.stepWallClock(-2_000)); // WSL steps its wall clock back about 2 s, inside the wait
  const context = { runtime: h.runtime, body: new Body(h.runtime, () => undefined), signal: new AbortController().signal };
  const ended = await clock.settle(h.relations.runHandoff(h.give, context), 20_000);
  assert.equal(ended.outcome, "not_taken", ended.detail);
  const waited = clock.now() - startedAt;
  assert.ok(waited >= UNCONFIRMED_WAIT_MS && waited < UNCONFIRMED_WAIT_MS + 1_000, `ended after ${waited} ms of clock, not ${UNCONFIRMED_WAIT_MS} ms`);
});

// Task 9 (plan 2026-12-24-wild-trade): only the giver walks, to where the other waits. Two characters of one brain on one board.

/** Blocks within which the two see each other in these tests (they stand on one line). */
const VIEW = 64;
const WALK_MAX_MS = 20 * MIN;
const spotAt = (x: number): Position => ({ x, y: 64, z: 0 });

/** A runtime whose pending calls are looked at once a second of `clock`, so a call `durations` polls long takes that many seconds. */
class SlowRuntime extends FakeRuntime {
  /** A reflex takes the body: the next pending call settles cancelled, as the runtime answers a preempted action. */
  reflex = false;
  constructor(private readonly clock: FakeClock) { super(); }
  override async wait(actionId: string) {
    await this.clock.sleep(1_000);
    if (this.reflex) { this.reflex = false; await this.cancel(actionId); }
    return super.wait(actionId);
  }
}

interface Walker {
  readonly name: string;
  readonly runtime: SlowRuntime;
  readonly relations: AgentRelations;
  readonly handoffs: Handoff[];
  readonly journal: (TradeEvent | RelationEvent)[];
}

interface Pair {
  /** Gives first, so it walks. */
  readonly ayla: Walker;
  /** Is paid first: it waits. */
  readonly theo: Walker;
  /** Moves a character there; each sees the other within {@link VIEW}. */
  move(who: Walker, x: number): void;
}

const tossesOf = (w: Walker) => w.runtime.submitted.filter((call) => call.tool === "drop_item");
const walkedTo = (w: Walker): number[] => w.runtime.submitted.filter((call) => call.tool === "navigate").map((call) => Number(call.input.x));
const tradeOf = (w: Walker) => w.relations.book.records().flatMap((r) => r.trades).at(-1)!;
const contextOf = (w: Walker, signal = new AbortController().signal): SkillContext => ({ runtime: w.runtime, body: new Body(w.runtime, () => undefined), signal });
const run = (w: Walker, kind: Handoff["kind"], signal?: AbortSignal) => w.relations.runHandoff(w.handoffs.findLast((h) => h.kind === kind)!, contextOf(w, signal));
const look = (w: Walker) => w.relations.trades.tick(w.runtime.snapshot, new Set(), new AbortController().signal);

/**
 * Ayla at 0 owes Theo 5 bread and gets 5 iron ingots; Theo stands at 300. `told`: the place Theo's trade line gave
 * Ayla (null: none). `localized`: the server has the chat mod.
 */
async function agreedPair(clock: FakeClock, o: { readonly told?: number | null; readonly localized?: boolean } = {}): Promise<Pair> {
  const board = new TradeBoard();
  const told = o.told === undefined ? 300 : o.told;
  const make = (name: string, inventory: { name: string; count: number }[], toldOf: () => Position | null): Walker => {
    const runtime = new SlowRuntime(clock);
    runtime.walkOnNavigate = true;
    runtime.snapshot = { ...runtime.snapshot, inventory };
    const handoffs: Handoff[] = [];
    const journal: (TradeEvent | RelationEvent)[] = [];
    const relations = new AgentRelations({
      persona: testPersona({ username: name }), mind: scriptedMind().mind, runtime, body: new Body(runtime, () => undefined), takeHandoff: (h) => handoffs.push(h),
      isAgent: () => true, lacks: () => [], shortOfObjective: () => [], journal: (e) => journal.push(e), log: () => undefined, board, hearingRange: 32,
      localized: o.localized === true, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, told: toldOf,
    });
    return { name, runtime, relations, handoffs, journal };
  };
  const ayla = make("Ayla", [{ name: "bread", count: 5 }], () => (told === null ? null : spotAt(told)));
  const theo = make("Theo", [{ name: "iron_ingot", count: 5 }], () => spotAt(0));
  const see = (who: Walker, other: Walker, at: Position, otherAt: Position): void => {
    who.runtime.snapshot = { ...who.runtime.snapshot, players: [{ username: other.name, position: Math.abs(at.x - otherAt.x) <= VIEW ? otherAt : null }] };
  };
  const sync = (aylaAt = ayla.runtime.snapshot.position, theoAt = theo.runtime.snapshot.position): void => {
    see(ayla, theo, aylaAt, theoAt);
    see(theo, ayla, theoAt, aylaAt);
  };
  const move = (who: Walker, x: number): void => {
    who.runtime.snapshot = { ...who.runtime.snapshot, position: spotAt(x) };
    sync();
  };
  // A finished walk shows the players around where it ends.
  ayla.runtime.succeedEffects.navigate = (input) => sync(spotAt(Number(input.x)), undefined);
  theo.runtime.succeedEffects.navigate = (input) => sync(undefined, spotAt(Number(input.x)));
  move(theo, 300);
  // The toss Theo takes: the items change bags.
  ayla.runtime.dropOutcomes.push({ ...tossed("bread", 5, 5), effect: () => { ayla.runtime.addItem("bread", -5); theo.runtime.addItem("bread", 5); } });
  const bread = [{ item: "bread", count: 5 }];
  const iron = [{ item: "iron_ingot", count: 5 }];
  await theo.relations.trades.onDecision({ action: "propose", give: iron, get: bread, first: "them" }, "Ayla", theo.runtime.snapshot);
  await ayla.relations.trades.onDecision({ action: "accept", give: bread, get: iron, first: "me" }, "Theo", ayla.runtime.snapshot);
  await theo.relations.trades.settled();
  await look(theo);
  return { ayla, theo, move };
}

/** A promise watched: `over()` says whether it settled. */
function watched<T>(promise: Promise<T>) {
  let over = false;
  return { promise: promise.finally(() => { over = true; }), over: () => over };
}

test("T9: 300 apart, only the giver walks and hands over, and the waiter waits past its 3 minutes for a 4-minute walk, with no 'nobody has given yet' line", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.ayla.runtime.durations.navigate = 240;
  const waiting = watched(run(t.theo, "await"));
  await clock.advance(2_000);
  const giving = run(t.ayla, "give");
  await clock.advance(200_000);
  await look(t.theo);
  assert.equal(waiting.over(), false, "3 minutes are over: the wait goes on");
  assert.doesNotMatch(t.theo.relations.trades.block(["Ayla"], []), /Nobody has given yet/u);
  assert.equal((await clock.settle(giving, WALK_MAX_MS)).outcome, "done");
  assert.equal(walkedTo(t.ayla)[0], 300);
  assert.equal(tossesOf(t.ayla).length, 1);
  await look(t.theo);
  assert.equal((await clock.settle(waiting.promise, 5_000)).outcome, "done");
  assert.deepEqual(walkedTo(t.theo), [], "the waiter never walked");
});

test("T9: a wait that begins while the giver is already walking: the giver goes on to the new spot", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock, { told: 150 });
  t.ayla.runtime.durations.navigate = 30;
  const giving = run(t.ayla, "give");
  await clock.advance(5_000);
  const stop = new AbortController();
  const waiting = run(t.theo, "await", stop.signal);
  const given = await clock.settle(giving, WALK_MAX_MS);
  assert.equal(given.outcome, "done", given.detail);
  assert.deepEqual(walkedTo(t.ayla).slice(0, 2), [150, 300]);
  stop.abort();
  await clock.settle(waiting, 5_000);
});

test("T9: the trade cancelled mid-walk aborts the walk, and nothing is tossed", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.ayla.runtime.durations.navigate = 100;
  const giving = run(t.ayla, "give");
  await clock.advance(10_000);
  await t.theo.relations.trades.onDecision({ action: "cancel", give: [], get: [], first: "me" }, "Ayla", t.theo.runtime.snapshot);
  const ended = await clock.settle(giving, 5_000);
  assert.equal(ended.outcome, "failed");
  assert.equal(ended.detail, "the trade is over: nothing given");
  assert.equal(t.ayla.runtime.cancelled.length, 1, "the walk was cancelled");
  assert.equal(tossesOf(t.ayla).length, 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("T9 next action: a walk that outlasts the pay-back time ends both routines, and neither bot has a hand-off left", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.ayla.runtime.durations.navigate = 900; // 15 minutes of walk, past the 10 to pay back
  const waiting = run(t.theo, "await");
  await clock.advance(2_000);
  const giving = run(t.ayla, "give");
  await clock.advance(10 * MIN);
  await look(t.ayla);
  const ended = await clock.settle(giving, 5_000);
  assert.equal(ended.detail, "the trade is over: nothing given");
  await look(t.theo);
  assert.equal((await clock.settle(waiting, 5_000)).outcome, "failed");
  const taken = [t.ayla.handoffs.length, t.theo.handoffs.length];
  await clock.advance(31_000);
  await look(t.ayla);
  await look(t.theo);
  assert.deepEqual([t.ayla.handoffs.length, t.theo.handoffs.length], taken);
  assert.equal(t.ayla.relations.trades.busy() || t.theo.relations.trades.busy(), false);
});

test("T9: nobody where the partner said, nothing given by either: the trade ends cancelled on both sides, with no score", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.move(t.theo, 600);
  const ended = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
  assert.equal(ended.outcome, "not_there", ended.detail);
  assert.equal(ended.detail, "Theo is not where they said (300 0). The trade is over (cancelled): nothing more to do for it.");
  await t.theo.relations.trades.settled();
  assert.equal(tradeOf(t.ayla).state, "cancelled");
  assert.equal(tradeOf(t.theo).state, "cancelled");
  assert.deepEqual([...t.ayla.journal, ...t.theo.journal].filter((e) => e.kind !== "trade"), [], "no score");
  assert.equal(tossesOf(t.ayla).length, 0);
  // Next action: the same two agree a new trade, and its give is taken and made.
  t.move(t.theo, 310); // beside the giver, which now stands at the empty place
  const [bread, iron] = [[{ item: "bread", count: 5 }], [{ item: "iron_ingot", count: 5 }]];
  await t.theo.relations.trades.onDecision({ action: "propose", give: iron, get: bread, first: "them" }, "Ayla", t.theo.runtime.snapshot);
  await t.ayla.relations.trades.onDecision({ action: "accept", give: bread, get: iron, first: "me" }, "Theo", t.ayla.runtime.snapshot);
  await t.theo.relations.trades.settled();
  const next = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
  assert.equal(next.outcome, "done", next.detail);
});

// A walk to the waiting partner that ends with nobody, or does not arrive, still has the partner's own chest.
for (const { name, told, theoAt, chestAt, walkFails } of [
  { name: "nobody is where the partner said", told: 200, theoAt: 300, chestAt: 250, walkFails: false },
  { name: "the walk to where the partner said fails", told: 40, theoAt: 100, chestAt: 60, walkFails: true },
]) {
  test(`${name}: my side goes into the partner's own chest and the partner's record counts it`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const t = await agreedPair(clock, { told });
    t.move(t.theo, theoAt);
    t.theo.runtime.containers = [{ x: chestAt, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
    if (walkFails) t.ayla.runtime.failures.navigate = "no path";
    t.ayla.runtime.succeedEffects.use_container = () => t.ayla.runtime.addItem("bread", -5);
    const ended = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
    assert.equal(ended.outcome, "done", ended.detail);
    assert.match(ended.detail, new RegExp(`left 5 bread in Theo's chest at ${chestAt} 64 0`, "u"));
    assert.equal(tossesOf(t.ayla).length, 0);
    await t.theo.relations.trades.settled();
    assert.deepEqual([tradeOf(t.theo).state, tradeOf(t.theo).received], ["they_gave", [{ item: "bread", count: 5 }]]);
  });
}

// A chest that takes nothing changes nothing about how the walk ended: no try is counted for a partner that is not there.
for (const { name, told, theoAt, chestAt, walkFails, outcome, state, detail } of [
  { name: "nobody is where the partner said", told: 200, theoAt: 300, chestAt: 250, walkFails: false, outcome: "not_there", state: "cancelled", detail: /^Theo is not where they said \(200 0\); could not leave my side in Theo's chest at 250 64 0: \[CONTAINER_UNREACHABLE\] no path\. /u },
  { name: "the walk to where the partner said fails", told: 40, theoAt: 100, chestAt: 60, walkFails: true, outcome: "failed", state: "agreed", detail: /^could not walk to where Theo said they are \(40 0\): no path; could not leave my side in Theo's chest at 60 64 0: \[CONTAINER_UNREACHABLE\] no path\. /u },
]) {
  test(`${name} and the partner's chest takes nothing: the give ends as the walk did, with the chest's reason`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const t = await agreedPair(clock, { told });
    t.move(t.theo, theoAt);
    t.theo.runtime.containers = [{ x: chestAt, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
    if (walkFails) t.ayla.runtime.failures.navigate = "no path";
    t.ayla.runtime.failures.use_container = "[CONTAINER_UNREACHABLE] no path";
    const ended = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
    assert.equal(ended.outcome, outcome, ended.detail);
    assert.match(ended.detail, detail);
    assert.equal(tradeOf(t.ayla).state, state);
    assert.deepEqual(t.ayla.journal.filter((e) => e.kind !== "trade"), [], "no score");
  });
}

// The owner's rule of 2026-12-26: the closer of the spot the partner told and its chest first, the other when that one misses.
// A chest is looked into first (`inspect`), then the deposit goes in: each is a `use_container` in `goes`.
const goesTo = (w: Walker): string[] => w.runtime.submitted.filter((call) => call.tool === "navigate" || call.tool === "use_container").map((call) => `${call.tool} ${Number(call.input.x)}`);
/** Advances the fake clock until `tool` has been submitted `count` times: the call a test cuts is running then. */
async function advanceUntilSubmitted(clock: FakeClock, runtime: FakeRuntime, tool: string, count: number): Promise<void> {
  const submitted = (): number => runtime.submitted.filter((call) => call.tool === tool).length;
  for (let step = 0; step < 20_000 && submitted() < count; step++) await clock.advance(10);
  assert.equal(submitted(), count, `${tool} submitted ${count} times`);
}
const NOBODY_AND_NO_WAY = (spot: number, chest: number): string => `Theo is not where they said (${spot} 0); could not leave my side in Theo's chest at ${chest} 64 0: [CONTAINER_UNREACHABLE] no path. The trade is over (cancelled): nothing more to do for it.`;
for (const { name, told, theoAt, chestAt, chestFails, goes, outcome, detail } of [
  { name: "the chest is closer: my side goes into it, no walk to the spot", told: 100, theoAt: 100, chestAt: 50, goes: ["use_container 50", "use_container 50"], outcome: "done", detail: "left 5 bread in Theo's chest at 50 64 0" },
  { name: "the chest is closer and out of reach: on to the spot, handed over there", told: 100, theoAt: 100, chestAt: 50, chestFails: true, goes: ["use_container 50", "navigate 100", "navigate 100"], outcome: "done", detail: /^gave 5 bread to Theo$/u },
  { name: "the chest is closer and out of reach, nobody at the spot: both reasons, nobody blamed", told: 200, theoAt: 110, chestAt: 50, chestFails: true, goes: ["use_container 50", "navigate 200"], outcome: "not_there", detail: NOBODY_AND_NO_WAY(200, 50) },
  { name: "the spot is closer and nobody there: into the chest", told: 40, theoAt: 110, chestAt: 60, goes: ["navigate 40", "use_container 60", "use_container 60"], outcome: "done", detail: /^left 5 bread in Theo's chest at 60 64 0/u },
  { name: "the spot is as close as the chest: the spot first, then the chest, though it lies 100 blocks behind by then", told: 50, theoAt: -110, chestAt: -50, goes: ["navigate 50", "use_container -50", "use_container -50"], outcome: "done", detail: /^left 5 bread in Theo's chest at -50 64 0/u },
  { name: "the spot is closer, nobody there and the chest out of reach: both reasons, nobody blamed", told: 40, theoAt: 110, chestAt: 60, chestFails: true, goes: ["navigate 40", "use_container 60"], outcome: "not_there", detail: NOBODY_AND_NO_WAY(40, 60) },
]) {
  test(`a give to a partner out of sight, ${name}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const t = await agreedPair(clock, { told });
    t.move(t.theo, theoAt);
    t.theo.runtime.containers = [{ x: chestAt, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
    t.ayla.runtime.succeedEffects.use_container = () => t.ayla.runtime.addItem("bread", -5);
    if (chestFails === true) t.ayla.runtime.failures.use_container = "[CONTAINER_UNREACHABLE] no path";
    const ended = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
    assert.deepEqual(goesTo(t.ayla), goes);
    assert.equal(ended.outcome, outcome, ended.detail);
    if (typeof detail === "string") assert.equal(ended.detail, detail);
    else assert.match(ended.detail, detail);
    assert.deepEqual(t.ayla.journal.filter((e) => e.kind !== "trade"), [], "no score");
  });
}

test("on my way is told for the walk to the spot, not for the way to a closer chest", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock, { told: 100 });
  t.move(t.theo, 100);
  t.theo.runtime.containers = [{ x: 50, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
  t.ayla.runtime.durations.use_container = 30;
  t.ayla.runtime.durations.navigate = 30;
  t.ayla.runtime.failures.use_container = "[CONTAINER_UNREACHABLE] no path";
  const giving = run(t.ayla, "give");
  const coming = () => t.theo.relations.trades.comingLeftMs(tradeOf(t.theo).id) !== null;
  await clock.advance(10_000);
  assert.deepEqual([goesTo(t.ayla), coming()], [["use_container 50"], false]);
  await clock.advance(30_000);
  assert.deepEqual([goesTo(t.ayla), coming()], [["use_container 50", "navigate 100"], true]);
  assert.equal((await clock.settle(giving, WALK_MAX_MS)).outcome, "done");
});

for (const { name, told, theoAt, chestAt, goes } of [
  { name: "the closer chest", told: 100, theoAt: 100, chestAt: 50, goes: "use_container 50" },
  { name: "the chest, nobody being at the spot", told: 40, theoAt: 110, chestAt: 60, goes: "use_container 60" },
]) {
  test(`the partner comes into view on my way to ${name}: the way ends with nothing left there, and my side is handed over`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const t = await agreedPair(clock, { told });
    t.move(t.theo, theoAt);
    t.theo.runtime.containers = [{ x: chestAt, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
    t.ayla.runtime.durations.use_container = 60;
    const giving = run(t.ayla, "give");
    await clock.advance(10_000);
    assert.equal(goesTo(t.ayla).at(-1), goes);
    t.move(t.theo, t.ayla.runtime.snapshot.position.x + 15);
    const ended = await clock.settle(giving, 20_000);
    assert.deepEqual([ended.outcome, ended.detail], ["done", "gave 5 bread to Theo"]);
    assert.equal(tossesOf(t.ayla).length, 1);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

test("the partner comes into view when a part of my side lies in its chest already: that part counts, and the next give hands over the rest", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock, { told: 100 });
  t.move(t.theo, 100);
  t.theo.runtime.containers = [{ x: 50, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
  t.ayla.runtime.durations.use_container = 60;
  const giving = run(t.ayla, "give");
  // The look is done and the deposit runs: a part of my side is in the chest, then the partner comes into view.
  await advanceUntilSubmitted(clock, t.ayla.runtime, "use_container", 2);
  t.ayla.runtime.addItem("bread", -3);
  // The runtime sees the chest again before a cut deposit's window closes.
  t.ayla.runtime.observedChests = [{ x: 50, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "bread", count: 3 }] }];
  t.move(t.theo, 15);
  const cut = await clock.settle(giving, 20_000);
  assert.equal(cut.outcome, "dropped", cut.detail);
  assert.deepEqual(t.ayla.relations.trades.leftToGive(tradeOf(t.ayla).id), [{ item: "bread", count: 2 }]);
  t.ayla.runtime.dropOutcomes.length = 0;
  t.ayla.runtime.dropOutcomes.push(tossed("bread", 2, 2));
  await clock.advance(31_000);
  await look(t.ayla);
  assert.equal((await clock.settle(run(t.ayla, "give"), WALK_MAX_MS)).outcome, "done");
  assert.equal(tradeOf(t.ayla).gaveAt !== null, true);
});

test("a reflex on the way to a closer chest drops the give, which is taken again and goes there", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock, { told: 100 });
  t.move(t.theo, 100);
  t.theo.runtime.containers = [{ x: 50, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
  t.ayla.runtime.succeedEffects.use_container = () => t.ayla.runtime.addItem("bread", -5);
  t.ayla.runtime.failNext.use_container = { error: "preempted by the combat reflex", status: "cancelled" };
  assert.equal((await clock.settle(run(t.ayla, "give"), WALK_MAX_MS)).outcome, "dropped");
  assert.deepEqual(goesTo(t.ayla), ["use_container 50"], "no walk on under the reflex");
  await clock.advance(31_000);
  await look(t.ayla);
  assert.equal((await clock.settle(run(t.ayla, "give"), WALK_MAX_MS)).outcome, "done");
  assert.deepEqual(goesTo(t.ayla), ["use_container 50", "use_container 50", "use_container 50"], "the look the reflex cut, then the look and the deposit");
});

// The approach to a partner in view ends with the trade: nothing is tossed for a trade that is over.
for (const who of ["ayla", "theo"] as const) {
  test(`a trade ${who === "ayla" ? "the giver" : "the partner"} cancels while the giver walks up to a partner in view: the walk stops, nothing is tossed`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const t = await agreedPair(clock);
    t.move(t.theo, 30);
    t.ayla.runtime.durations.navigate = 100;
    const giving = run(t.ayla, "give");
    await clock.advance(10_000);
    assert.deepEqual(walkedTo(t.ayla), [30]);
    await t[who].relations.trades.onDecision({ action: "cancel", give: [], get: [], first: "me" }, who === "ayla" ? "Theo" : "Ayla", t[who].runtime.snapshot);
    const ended = await clock.settle(giving, 5_000);
    assert.deepEqual([ended.outcome, ended.detail], ["failed", "the trade is over: nothing given"]);
    assert.equal(t.ayla.runtime.cancelled.length, 1, "the walk was cancelled");
    assert.equal(tossesOf(t.ayla).length, 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

test("a trade that ends as the giver arrives beside a player: nothing is tossed", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  let due = true;
  runtime.succeedEffects.navigate = () => { due = false; };
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: spotAt(20) }] };
  const ended = await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 5 }] }, undefined, { getBackMs: MIN, stillDue: () => due });
  assert.deepEqual(ended, { status: "failed", detail: "the trade is over: nothing given" });
  assert.equal(navigates(runtime), 1);
  assert.equal(runtime.submitted.some((call) => call.tool === "drop_item"), false);
});

test("a busy partner that walks out of sight and a chest that takes nothing: still busy, no try counted", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.ayla.runtime.dropOutcomes.length = 0;
  t.ayla.runtime.dropOutcomes.push({ status: "failed", error: "[DROP_RECIPIENT_MOVING] Theo keeps moving", dropped: [], effect: () => t.move(t.theo, 400) });
  t.theo.runtime.containers = [{ x: 350, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
  t.ayla.runtime.failures.use_container = "[CONTAINER_UNREACHABLE] no path";
  const ended = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
  assert.equal(ended.outcome, "busy", ended.detail);
  assert.equal(ended.detail, "[DROP_RECIPIENT_MOVING] Theo keeps moving; could not leave my side in Theo's chest at 350 64 0: [CONTAINER_UNREACHABLE] no path");
});

test("nobody is where the partner said and the partner's chest takes a part: the give fails with what is left", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock, { told: 200 });
  t.move(t.theo, 300);
  t.theo.runtime.containers = [{ x: 250, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
  // The look answers as usual; the deposit takes 3 of the 5 and settles as the game answers a part.
  partialDeposits(t.ayla.runtime, 3);
  const ended = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
  assert.equal(ended.outcome, "failed", ended.detail);
  assert.match(ended.detail, /^left only 3 bread in Theo's chest at 250 64 0: \[CONTAINER_BATCH_INCOMPLETE\] Observed item transfers: bread 3\/5 \(\[CONTAINER_TRANSFER_INCOMPLETE\] Observed deposit transfer 3\/5\.\)\.$/u);
});

test("after the chest took 3 of my 5, the give is taken again once I see the partner: only the 2 left are owed and given", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock, { told: 200 });
  t.move(t.theo, 300);
  t.theo.runtime.containers = [{ x: 250, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
  partialDeposits(t.ayla.runtime, 3);
  assert.equal((await clock.settle(run(t.ayla, "give"), WALK_MAX_MS)).outcome, "failed");
  assert.deepEqual(t.ayla.relations.trades.leftToGive(tradeOf(t.ayla).id), [{ item: "bread", count: 2 }]);
  t.ayla.runtime.dropOutcomes.length = 0;
  t.ayla.runtime.dropOutcomes.push({ ...tossed("bread", 2, 2), effect: () => t.ayla.runtime.addItem("bread", -2) });
  t.move(t.theo, t.ayla.runtime.snapshot.position.x + 15);
  await clock.advance(31_000);
  await look(t.ayla);
  assert.equal(t.ayla.handoffs.filter((h) => h.kind === "give").length, 2, "taken again");
  assert.equal((await clock.settle(run(t.ayla, "give"), WALK_MAX_MS)).outcome, "done");
  assert.deepEqual(tossesOf(t.ayla).map((call) => call.input.items), [[{ item_name: "bread", count: 2 }]]);
  assert.equal(tradeOf(t.ayla).gaveAt !== null, true);
});

// A trade that ends while the deposit runs cuts it: with a walk (words carry) and without one (the chat mod).
for (const { how, options, near: standsNear, inFirst, detail } of [
  { how: "after its walk", options: { told: 300 }, near: false, inFirst: 0, detail: "the trade is over: nothing given" },
  { how: "with the chat mod", options: { localized: true }, near: true, inFirst: 0, detail: "the trade is over: nothing given" },
  { how: "that is closer than the spot", options: { told: 500 }, near: true, inFirst: 0, detail: "the trade is over: nothing given" },
  { how: "with a part already in", options: { told: 300 }, near: false, inFirst: 3, detail: "the trade is over: nothing more given (3 bread had gone into Theo's chest at 350 64 0)" },
]) {
  test(`a trade cancelled while my side goes into the partner's chest ${how} cuts the deposit`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const t = await agreedPair(clock, options);
    // The chest is near both: where no walk brings me there first, I stand near it already.
    if (standsNear) t.move(t.ayla, 300);
    t.move(t.theo, 400);
    t.theo.runtime.containers = [{ x: 350, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] }];
    // The look takes no time; the deposit takes 400 slices, and the cut comes while it runs.
    const submitted = t.ayla.runtime.submit.bind(t.ayla.runtime);
    t.ayla.runtime.submit = async (tool, input) => {
      if (tool === "use_container" && input.operation === "deposit") t.ayla.runtime.durations.use_container = 400;
      return submitted(tool, input);
    };
    t.ayla.runtime.succeedEffects.use_container = () => t.ayla.runtime.addItem("bread", -5);
    const giving = run(t.ayla, "give");
    await advanceUntilSubmitted(clock, t.ayla.runtime, "use_container", 2); // the look, then the deposit runs
    if (inFirst > 0) {
      t.ayla.runtime.addItem("bread", -inFirst);
      t.ayla.runtime.observedChests = [{ x: 350, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "bread", count: inFirst }] }];
    }
    await t.theo.relations.trades.onDecision({ action: "cancel", give: [], get: [], first: "me" }, "Ayla", t.theo.runtime.snapshot);
    const ended = await clock.settle(giving, WALK_MAX_MS);
    assert.equal(ended.detail, detail);
    assert.equal(t.ayla.runtime.cancelled.length, 1, "the deposit was cancelled");
    assert.deepEqual(t.ayla.runtime.snapshot.inventory, [{ name: "bread", count: 5 - inFirst }]);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

test("a give short of its items walks from my own chest on to the waiting partner, not back first", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.ayla.runtime.snapshot = { ...t.ayla.runtime.snapshot, inventory: [] };
  t.ayla.runtime.containers = [{ x: 60, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "bread", count: 5 }] }];
  t.ayla.runtime.succeedEffects.use_container = () => {
    t.ayla.runtime.addItem("bread", 5);
    t.move(t.ayla, 60);
  };
  const ended = await clock.settle(t.ayla.relations.runHandoff(t.ayla.handoffs.findLast((h) => h.kind === "give")!, { ...contextOf(t.ayla), self: "Ayla" }), WALK_MAX_MS);
  assert.equal(ended.outcome, "done", ended.detail);
  assert.deepEqual([...new Set(walkedTo(t.ayla))], [300], "every walk is to the partner");
});

test("T9: a partner that left the game is not walked to: the trade ends cancelled with nothing given", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.ayla.runtime.snapshot = { ...t.ayla.runtime.snapshot, players: [] };
  const ended = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
  assert.equal(ended.outcome, "not_there", ended.detail);
  assert.equal(ended.detail, "Theo is not in the world now. The trade is over (cancelled): nothing more to do for it.");
  assert.deepEqual(walkedTo(t.ayla), []);
  assert.equal(tradeOf(t.ayla).state, "cancelled");
});

test("T9: a partner that comes into view mid-walk is gone to and given to", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.ayla.runtime.durations.navigate = 100;
  const giving = run(t.ayla, "give");
  await clock.advance(10_000);
  t.move(t.theo, 30);
  const given = await clock.settle(giving, WALK_MAX_MS);
  assert.equal(given.outcome, "done", given.detail);
  assert.deepEqual(walkedTo(t.ayla), [300, 30]);
  assert.equal(t.ayla.runtime.cancelled.length, 1, "the walk to the old spot stopped at once");
});

for (const [how, cut] of [
  ["a night interrupt", (_t: Pair, stop: AbortController) => stop.abort()],
  ["a reflex taking the body", (t: Pair) => { t.ayla.runtime.reflex = true; }],
] as const) {
  test(`T9 next action: ${how} during the walk drops the hand-off, which is taken again and gives`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const t = await agreedPair(clock);
    t.ayla.runtime.durations.navigate = 100;
    const stop = new AbortController();
    const giving = run(t.ayla, "give", stop.signal);
    await clock.advance(10_000);
    cut(t, stop);
    assert.equal((await clock.settle(giving, 5_000)).outcome, "dropped");
    assert.equal(tradeOf(t.ayla).state, "agreed");
    await clock.advance(31_000);
    await look(t.ayla);
    assert.equal(t.ayla.handoffs.filter((h) => h.kind === "give").length, 2, "taken again");
    const given = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
    assert.equal(given.outcome, "done", given.detail);
    assert.equal(tossesOf(t.ayla).length, 1);
  });
}

// `partial`: the walk stopped short, so it did not arrive either.
for (const [how, navigate] of [
  ["the pathfinder cannot make", { error: "[NAVIGATION_STOPPED] no path" }],
  ["that stopped part way", { error: "[TOOL_TIER_LOST] the pickaxe broke in a portal", status: "partial" }],
] as const) {
  test(`T9: a walk ${how} fails the give with where it was going; the trade stays due`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const t = await agreedPair(clock);
    t.ayla.runtime.failNext.navigate = navigate;
    t.ayla.runtime.walkOnNavigate = false;
    t.ayla.runtime.succeedEffects.navigate = undefined;
    const ended = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
    assert.equal(ended.outcome, "failed", ended.detail);
    assert.equal(ended.detail, `could not walk to where Theo said they are (300 0): ${navigate.error}. The trade stays: your give is tried again by itself.`);
    assert.equal(tradeOf(t.ayla).state, "agreed");
    assert.equal(tossesOf(t.ayla).length, 0);
  });
}

const givesTaken = (w: Walker): number => w.handoffs.filter((h) => h.kind === "give").length;

for (const [where, x] of [["in view at 40", 40], ["out of view at 300", 300]] as const) {
  test(`T9: one failed walk, the partner ${where}: the give is taken again after the retake wait`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const t = await agreedPair(clock);
    t.move(t.theo, x);
    t.ayla.runtime.failNext.navigate = { error: "[NAVIGATION_STOPPED] no path" };
    assert.equal((await clock.settle(run(t.ayla, "give"), WALK_MAX_MS)).outcome, "failed");
    await look(t.ayla);
    assert.equal(givesTaken(t.ayla), 1, "not at once");
    await clock.advance(31_000);
    await look(t.ayla);
    assert.equal(givesTaken(t.ayla), 2);
  });
}

test("T9: a second failed walk ends the trade, and its text says so", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.ayla.runtime.failures.navigate = "[NAVIGATION_STOPPED] no path";
  await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
  await clock.advance(31_000);
  await look(t.ayla);
  const second = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
  assert.match(second.detail, /no path\. The trade is over \(broken\): nothing more to do for it\.$/u);
  assert.equal(tradeOf(t.ayla).state, "broken");
});

test("T9: nobody there after part of my give was taken: the trade stays, said with when the give is tried again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.move(t.theo, 600);
  await t.ayla.relations.trades.tookInHandoff(tradeOf(t.ayla).id, [{ item: "bread", count: 2 }]);
  const ended = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
  assert.equal(ended.detail, "Theo is not where they said (300 0). The trade stays: your give is tried again by itself once you see Theo.");
});

test("T9: a walk the runtime refuses drops the hand-off, and the give is taken again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  await clock.advance(1_000); // the queued relation notes are submitted first
  t.ayla.runtime.refuseNext = { state: "refused", code: "NOT_CONNECTED", error: "offline", activeActionId: null, unretrievedActionId: null };
  assert.equal((await clock.settle(run(t.ayla, "give"), WALK_MAX_MS)).outcome, "dropped");
  await clock.advance(31_000);
  await look(t.ayla);
  assert.equal(givesTaken(t.ayla), 2);
});

test("T9: a waiter set aside and resumed while the giver walks still waits past its 3 minutes", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock);
  t.ayla.runtime.durations.navigate = 250; // the walk there, then the toss's own approach: 500 s of the 10 min
  const stop = new AbortController();
  const first = run(t.theo, "await", stop.signal);
  await clock.advance(2_000);
  const giving = run(t.ayla, "give");
  await clock.advance(10_000);
  stop.abort();
  assert.equal((await clock.settle(first, 5_000)).outcome, "dropped");
  t.theo.relations.trades.reconcileHandoffs(new Set()); // the agent's look: the wait is off its stack, so it is set aside
  const again = watched(run(t.theo, "await"));
  await clock.advance(200_000);
  assert.equal(again.over(), false);
  assert.equal((await clock.settle(giving, WALK_MAX_MS)).outcome, "done");
  await look(t.theo);
  const last = await clock.settle(again.promise, 5_000);
  assert.equal(last.outcome, "done", last.detail);
});

test("T9: no place held for an unseen partner: no walk, the give fails as before", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = await agreedPair(clock, { told: null });
  const ended = await clock.settle(run(t.ayla, "give"), WALK_MAX_MS);
  assert.equal(ended.outcome, "failed");
  assert.match(ended.detail, /^cannot see Theo/u);
  assert.deepEqual(walkedTo(t.ayla), []);
});

test("T9: with the chat mod the giver does not walk to a told place, and the waiter walks up to the partner as before", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const far = await agreedPair(clock, { localized: true });
  const ended = await clock.settle(run(far.ayla, "give"), WALK_MAX_MS);
  assert.match(ended.detail, /^cannot see Theo/u);
  assert.deepEqual(walkedTo(far.ayla), []);
  const near = await agreedPair(clock, { localized: true });
  near.move(near.theo, 40);
  const stop = new AbortController();
  const waiting = run(near.theo, "await", stop.signal);
  await clock.advance(5_000);
  stop.abort();
  await clock.settle(waiting, 5_000);
  assert.deepEqual(walkedTo(near.theo), [0]);
});

test("T9: a wait that tells its spot walks nowhere on its own, and tells the new spot after walking to a giver that cannot reach it", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: spotAt(40) }] };
  const spots: number[] = [];
  let looks = 0;
  const w = waiting(runtime, 6, { tellSpot: (at) => spots.push(at.x), askedToCome: () => (looks += 1) === 3 });
  assert.equal((await w.run()).status, "done");
  assert.equal(navigates(runtime), 1, "the one walk it was asked for");
  assert.deepEqual(spots, [0, 40]);
});

test("T9 B3: a waiter tells its spot at each look, once per retake wait, and a new one once it moved 3 blocks", async () => {
  const runtime = new FakeRuntime();
  let reads = 0;
  const status = runtime.status.bind(runtime);
  runtime.status = () => { reads += 1; return status(); };
  // Where it stands from each second on: 2 blocks off, then 3, then 10.
  const moves = new Map([[5, 2], [40, 3], [61, 10]]);
  const spots: [number, number][] = [];
  const fake = createFakeClock({ mode: "manual" });
  const clock: Clock = {
    now: fake.now,
    sleep: async (ms, signal) => {
      await fake.sleep(ms, signal);
      const x = moves.get(fake.now() / 1_000);
      if (x !== undefined) runtime.snapshot = { ...runtime.snapshot, position: spotAt(x) };
    },
  };
  const w = waiting(runtime, null, { clock, maxMs: 2 * MIN, tellSpot: (at) => spots.push([fake.now() / 1_000, at.x]) });
  assert.equal((await fake.settle(w.run(), 3 * MIN, 1_000)).status, "failed");
  assert.deepEqual(spots, [[0, 0], [30, 0], [60, 3], [90, 10]], "2 blocks off it still stands where it said");
  assert.equal(reads, 4, "one read for the first tell, then one each 30 s");
});

test("T9: a giver on its way moves the end of the wait to the pay-back time left", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  let looks = 0;
  const w: ReturnType<typeof waiting> = waiting(runtime, null, { comingMs: () => (++looks < 60 ? null : 8 * MIN - w.now()) });
  assert.deepEqual(await w.run(), { status: "failed", detail: "Theo did not give within 8 min" });
  assert.equal(w.now(), 8 * MIN);
});

/** A partner of this brain that says `why()` when asked whether it can take goods; its record shows nothing. */
const askedIfShut = (why: () => string | null): PartnerWitness => ({ unclaimed: () => [], cannotReach: () => {}, clock: { now: () => 0, sleep: async () => {} }, blocked: why });
const SHELTERING = "is sheltering until day";
const breadAndLogs: Handoff = { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 5 }, { item: "oak_log", count: 2 }] };

test("a partner that shuts itself in during the walk up gets no toss", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  let why: string | null = null;
  runtime.succeedEffects.navigate = () => { why = SHELTERING; };
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), breadAndLogs, undefined, undefined, askedIfShut(() => why)));
  assert.deepEqual([ended.outcome, ended.detail], ["busy", "Theo is sheltering until day: nothing given"]);
  assert.equal(dropCalls(runtime), 0);
});

test("a partner that shuts itself in after the first of two items keeps the first credited and gets no more", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  let why: string | null = null;
  runtime.dropOutcomes.push({ ...tossed("bread", 5, 5), effect: () => { why = SHELTERING; } });
  const taken: ItemCount[] = [];
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), breadAndLogs, (credit) => taken.push(credit), undefined, askedIfShut(() => why)));
  assert.deepEqual([ended.outcome, ended.detail], ["busy", "Theo is sheltering until day: nothing more given"]);
  assert.deepEqual(taken, [{ item: "bread", count: 5 }]);
  assert.equal(dropCalls(runtime), 1);
});

test("a drop refused for its height at a shut-in partner tells it nothing and counts no try", async () => {
  const runtime = new FakeRuntime();
  near(runtime);
  let why: string | null = null;
  runtime.dropOutcomes.push({ status: "failed", error: "[DROP_RECIPIENT_OUT_OF_REACH] Theo stands still 3 blocks below me; nothing was tossed.", dropped: [], effect: () => { why = SHELTERING; } });
  let told = 0;
  const witness: PartnerWitness = { ...askedIfShut(() => why), cannotReach: () => { told += 1; } };
  const ended = handoffOutcome(await runHandoff(contextFor(runtime), breadAndLogs, undefined, undefined, witness));
  assert.equal(ended.outcome, "busy");
  assert.equal(told, 0);
});

// Two hand-off edges (plan 2026-12-26-l7-trade-count T3).

const LEFT_DROP = "[DROP_PLAYER_LEFT] Theo stopped being observed before the items were tossed.";

/** A partner of this brain the give walks to (it told x 30); its record shows nothing. */
const walkable: PartnerWitness = { unclaimed: () => [], cannotReach: () => {}, clock: { now: () => 0, sleep: async () => {} }, walk: { spot: () => ({ x: 30, y: 64, z: 0 }), onMyWay: () => {} } };
const leavesView = (runtime: FakeRuntime): void => { runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: null }] }; };

/** 5 bread tossed to Theo, the drop refused; `left`: Theo is out of view by then. */
async function refusedToss(witness: PartnerWitness | undefined, left: boolean, setUp: (runtime: FakeRuntime) => void = () => {}) {
  const runtime = new FakeRuntime();
  near(runtime);
  runtime.dropOutcomes.push({ status: "failed", error: LEFT_DROP, dropped: [], ...(left && { effect: () => leavesView(runtime) }) });
  setUp(runtime);
  return handoffOutcome(await runHandoff(contextFor(runtime), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 5 }] }, undefined, undefined, witness));
}

test("a miss at a partner in view, at a player, or at a partner no give walks to is a failed try", async () => {
  const { walk: _walk, ...standing } = walkable;
  assert.equal((await refusedToss(walkable, false)).outcome, "failed");
  assert.equal((await refusedToss(undefined, true)).outcome, "failed", "a player");
  assert.equal((await refusedToss(standing, true)).outcome, "failed", "no walk to it");
});

test("a miss whose look for the partner fails stays a failed try", async () => {
  const ended = await refusedToss(walkable, true, (runtime) => {
    const status = runtime.status.bind(runtime);
    runtime.status = async () => {
      if (runtime.submitted.some((call) => call.tool === "drop_item")) throw new Error("the runtime is restarting");
      return status();
    };
  });
  assert.deepEqual([ended.outcome, ended.detail], ["failed", LEFT_DROP]);
});
