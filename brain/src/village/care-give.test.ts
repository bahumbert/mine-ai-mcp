// The care given (collaboration S3 D8): a give_item of the bot's own goal to a member offered the item's family takes the
// care hold, counts first to an open trade, and the rest is a care: journalled, hidden from its carer, at no cost of the
// member's score, and a payment of no trade on either side. Two bots on one trade board and one village board.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { stepRunnerFor } from "../agent/agent-fixtures.test.ts";
import { newWork } from "../agent/work.ts";
import { BodyDown } from "../body-down.ts";
import { untrustingPersona } from "../testing.ts";
import { look, pair, tradeOf } from "../relations/trade-pair-fixtures.test.ts";
import { VillageBoard } from "./board.ts";
import { memberNeedsFor, type CareView } from "./care.ts";
import type { NeedTold } from "./needs-told.ts";
import { cardOf } from "./village-fixtures.test.ts";

const FOOD: NeedTold = { kind: "food", families: ["food"] };
const WEAPON: NeedTold = { kind: "weapon", families: ["sword"] };
const IRON = [{ item: "iron_ingot", count: 1 }];
const bread = (count: number) => [{ item: "bread", count }];

/**
 * Ayla with 5 bread and Theo, a member of her village whose card tells `need`; Ayla's own step runner over her relations.
 * Both trust nobody, so a stock gift that is no care costs its receiver score, and a rating above the floor shows it.
 */
function rig(clock: FakeClock, need: NeedTold = FOOD) {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => {} });
  const t = pair({ village: board, persona: untrustingPersona });
  const view: CareView = { care: board.care, membersOf: () => ["Ayla", "Theo"], cardOf: (_reader, owner) => (owner === "Theo" ? cardOf("Theo", { needs: [need] }) : null), present: () => true, postedBy: () => false, takingFor: () => false };
  const village = { tellIfPlotsChanged: () => {}, told: () => {}, memberNeeds: () => memberNeedsFor(view, "Ayla") };
  const { runner, events } = stepRunnerFor(t.ayla.runtime, { username: "Ayla" }, undefined, undefined, { relations: t.ayla.relations, village }, { villageBoard: board });
  const settled = async (): Promise<void> => {
    await clock.settle(t.ayla.relations.trades.settled(), 1_000);
    await clock.settle(t.theo.relations.trades.settled(), 1_000);
  };
  /** The step `give_item count item` to Theo, of an own goal unless `requester` ordered it. */
  const give = async (count: number, requester: string | null = null, item = "bread") => {
    const work = newWork({ text: "look after the village", requester, purpose: null });
    const decision = { kind: "step", thought: "", step: { skill: "give_item", player: "Theo", item, count } } as const;
    const snapshot = await t.ayla.runtime.status();
    const sent = (async () => {
      const run = await runner.runChosenStep(work, decision, snapshot);
      await runner.recordStep(work, decision, run, snapshot);
      return run;
    })();
    onWork = work;
    const run = await clock.settle(sent, 60_000);
    await settled();
    return { work, run };
  };
  let onWork: ReturnType<typeof newWork> | null = null;
  /** The next drop answers: `count` bread leaves Ayla, of which Theo takes `took` at once. */
  const tossNext = (count: number, took = count, during: () => void = () => {}): void => {
    t.ayla.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: count }], recipient: { collected: took > 0, collectedCount: took },
      effect: () => { during(); t.ayla.runtime.addItem("bread", -count); t.theo.runtime.addItem("bread", took); } });
  };
  // A real stack of bread carries the `food` family (the registry's foods); the fake's shipped tags name none.
  t.ayla.runtime.snapshot = { ...t.ayla.runtime.snapshot, inventory: [{ name: "bread", count: 5, families: ["food"] }] };
  const cared = () => events.filter((event) => event.kind === "village" && event.event === "cared");
  const holder = () => board.care.holderOf("Theo", "food");
  const offered = () => board.care.offeredTo("Ayla", "Theo", "food");
  /** Ayla's score of Theo, raised above the floor by a help of his. */
  const scored = async (): Promise<number> => {
    await clock.settle(t.ayla.relations.helped("Theo", "helped before"), 1_000);
    const score = t.ayla.relations.rating("Theo");
    assert.ok(score > 0, "there is a score to lose");
    return score;
  };
  return { board, t, give, tossNext, settled, cared, holder, offered, scored, running: () => onWork!.running!.controller };
}

/** Theo, who has just heard Ayla, then asks her for `count` bread for an iron ingot, and she agrees: what each side counts as already handed. */
async function tradeAfter(r: ReturnType<typeof rig>, count: number) {
  const { t } = r;
  await t.theo.relations.trades.onDecision({ action: "propose", give: IRON, get: bread(count), first: "them" }, "Ayla", await t.theo.runtime.status());
  await t.ayla.relations.trades.onDecision({ action: "accept", give: bread(count), get: IRON, first: "me" }, "Theo", await t.ayla.runtime.status());
  await r.settled();
  await look(t.theo);
  return { theyReceived: tradeOf(t.theo).received, iGave: tradeOf(t.ayla).gaveAt };
}

/** Theo's tick has a baseline and an open window on Ayla: what reaches his bag from her is kept for a trade agreed next. */
async function theoListens(r: ReturnType<typeof rig>): Promise<void> {
  r.t.theo.relations.trades.heardLine("Ayla", Date.now(), 2);
  await look(r.t.theo);
}

const onClock = (body: (clock: FakeClock) => Promise<void>) => async (): Promise<void> => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  await body(clock);
};

test("a give to a member of an offered family is a care: held while it runs, journalled, hidden from its carer, and costs none of the member's score", onClock(async (clock) => {
  const r = rig(clock);
  const before = await r.scored();
  let during: string | null = null;
  r.tossNext(2, 2, () => { during = r.holder(); });
  const { run } = await r.give(2);
  assert.equal(run.result.status, "done");
  assert.equal(during, "Ayla", "held before the toss");
  assert.equal(r.holder(), "Ayla", "the hold stands after a care");
  assert.equal(r.offered(), false);
  assert.deepEqual(r.cared(), [{ kind: "village", event: "cared", member: "Theo", family: "food", detail: "2 bread to Theo" }]);
  assert.equal(r.t.ayla.relations.rating("Theo"), before);
  assert.deepEqual(r.t.ayla.log.filter((line) => line.includes("kept for")), []);
}));

test("a care is a payment of no trade: a trade agreed just after counts it on neither side", onClock(async (clock) => {
  const r = rig(clock);
  await theoListens(r);
  r.tossNext(2);
  await r.give(2);
  await look(r.t.theo);
  assert.deepEqual(await tradeAfter(r, 2), { theyReceived: [], iGave: null });
}));

test("a care left at the member's feet is no care given, and picked up later it pays no trade", onClock(async (clock) => {
  const r = rig(clock);
  await theoListens(r);
  r.tossNext(2, 0);
  await r.give(2);
  assert.equal(r.holder(), null);
  assert.equal(r.offered(), true);
  assert.deepEqual(r.cared(), []);
  r.t.theo.runtime.addItem("bread", 2);
  await look(r.t.theo);
  assert.deepEqual((await tradeAfter(r, 2)).theyReceived, []);
}));

test("a trade payment to a member with a told need of the same family is credited on both records, and is no care", onClock(async (clock) => {
  const r = rig(clock);
  await r.t.theo.relations.trades.onDecision({ action: "propose", give: IRON, get: bread(3), first: "them" }, "Ayla", await r.t.theo.runtime.status());
  await r.t.ayla.relations.trades.onDecision({ action: "accept", give: bread(3), get: IRON, first: "me" }, "Theo", await r.t.ayla.runtime.status());
  await r.settled();
  await look(r.t.theo);
  let during: string | null = null;
  r.tossNext(3, 3, () => { during = r.holder(); });
  await r.give(3);
  await look(r.t.theo);
  await r.settled();
  assert.equal(during, "Ayla", "held as any give of the family, then freed: the trade takes it all");
  assert.deepEqual(tradeOf(r.t.theo).received, bread(3));
  assert.notEqual(tradeOf(r.t.ayla).gaveAt, null);
  assert.deepEqual(r.cared(), []);
  assert.equal(r.holder(), null);
  assert.equal(r.offered(), true);
}));

test("a give beyond what an open proposal wants counts the wanted part to it and the rest as a care", onClock(async (clock) => {
  const r = rig(clock);
  await r.t.ayla.relations.trades.onDecision({ action: "propose", give: bread(3), get: IRON, first: "me" }, "Theo", await r.t.ayla.runtime.status());
  await r.settled();
  r.tossNext(5);
  await r.give(5);
  assert.deepEqual(r.t.ayla.relations.trades.leftToGive(tradeOf(r.t.ayla).id), []);
  assert.deepEqual(r.cared(), [{ kind: "village", event: "cared", member: "Theo", family: "food", detail: "2 bread to Theo" }]);
}));

/** Ayla and Theo agree, Theo pays what Ayla gets, and Ayla calls the trade off with her side not given: she holds his payment. */
async function heldPaymentTrade(r: ReturnType<typeof rig>, aylaGives: { item: string; count: number }[], theoPays: { item: string; count: number }[]): Promise<void> {
  const { t } = r;
  await t.theo.relations.trades.onDecision({ action: "propose", give: theoPays, get: aylaGives, first: "me" }, "Ayla", await t.theo.runtime.status());
  await t.ayla.relations.trades.onDecision({ action: "accept", give: aylaGives, get: theoPays, first: "them" }, "Theo", await t.ayla.runtime.status());
  await r.settled();
  await look(t.ayla);
  for (const { item, count } of theoPays) {
    t.theo.runtime.addItem(item, -count);
    t.ayla.runtime.addItem(item, count);
  }
  await look(t.ayla);
  await t.ayla.relations.trades.onDecision({ action: "cancel", give: [], get: [], first: "me" }, "Theo", await t.ayla.runtime.status());
  await r.settled();
  assert.equal(tradeOf(t.ayla).state, "cancelled");
  assert.deepEqual(tradeOf(t.ayla).received, theoPays);
}

for (const [what, aylaGives, theoPays] of [
  ["the member's own payment held for an ended trade goes back to it", IRON, bread(2)],
  ["what an ended trade still has me owe the member is paid late", bread(2), IRON],
] as const) {
  test(`${what}: no care, and the hold is freed`, onClock(async (clock) => {
    const r = rig(clock);
    // Theo pays from his own bag; Ayla's stays the bread stack with its family.
    r.t.theo.runtime.addItem("bread", 2);
    await heldPaymentTrade(r, [...aylaGives], [...theoPays]);
    r.t.ayla.runtime.snapshot = { ...r.t.ayla.runtime.snapshot, inventory: [{ name: "bread", count: 5, families: ["food"] }] };
    let during: string | null = null;
    r.tossNext(2, 2, () => { during = r.holder(); });
    await r.give(2);
    assert.equal(during, "Ayla");
    assert.equal(r.holder(), null);
    assert.deepEqual(r.cared(), []);
  }));
}

test("a recipient that never stands still frees the hold: no care, and the offer stays", onClock(async (clock) => {
  const r = rig(clock);
  let during: string | null = null;
  r.t.ayla.runtime.dropOutcomes.push({ status: "failed", error: "[DROP_RECIPIENT_MOVING] Theo kept moving", dropped: [], effect: () => { during = r.holder(); } });
  const { run } = await r.give(2);
  assert.equal(run.result.status, "failed");
  assert.equal(during, "Ayla");
  assert.equal(r.holder(), null);
  assert.equal(r.offered(), true);
  assert.deepEqual(r.cared(), []);
}));

test("a give the reflex takes the body from frees the hold", onClock(async (clock) => {
  const r = rig(clock);
  let during: string | null = null;
  r.t.ayla.runtime.failNext.drop_item = { error: "preempted by the reflex", status: "cancelled", effect: () => { during = r.holder(); } };
  const { run } = await r.give(2);
  assert.equal(run.result.status, "failed");
  assert.equal(during, "Ayla");
  assert.equal(r.holder(), null);
  assert.deepEqual(r.cared(), []);
}));

test("a give an owner's stop cuts frees the hold", onClock(async (clock) => {
  const r = rig(clock);
  let during: string | null = null;
  r.t.ayla.runtime.durations.drop_item = 5;
  r.t.ayla.runtime.dropOutcomes.push({ status: "failed", error: "cancelled", dropped: [], effect: () => { during = r.holder(); r.running().abort(); } });
  const { run } = await r.give(2);
  assert.equal(run.result.status, "stopped");
  assert.equal(during, "Ayla");
  assert.equal(r.holder(), null);
  assert.equal(r.offered(), true);
  assert.deepEqual(r.cared(), []);
}));

test("a give cut by a body that is down frees the hold", onClock(async (clock) => {
  const r = rig(clock);
  let during: string | null = null;
  r.t.ayla.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [], effect: () => { during = r.holder(); throw new BodyDown(null, new Error("down")); } });
  await assert.rejects(r.give(2), BodyDown);
  assert.equal(during, "Ayla");
  assert.equal(r.holder(), null);
  assert.deepEqual(r.cared(), []);
}));

test("a give the member asked for is its answered request: no hold, no care, and its stock charged once", onClock(async (clock) => {
  const r = rig(clock);
  const before = await r.scored();
  const written = r.t.ayla.journal.length;
  let during: string | null = "unread";
  r.tossNext(2, 2, () => { during = r.holder(); });
  const { work } = await r.give(2, "Theo");
  assert.equal(work.handed, true);
  assert.equal(during, null);
  assert.equal(r.offered(), true);
  assert.deepEqual(r.cared(), []);
  assert.ok(r.t.ayla.relations.rating("Theo") < before);
  assert.equal(r.t.ayla.journal.slice(written).filter((row) => row.kind === "relation").length, 1);
}));

test("a member tick while the give runs takes only the care part: the rest still pays my proposal", onClock(async (clock) => {
  const r = rig(clock);
  await theoListens(r);
  await r.t.ayla.relations.trades.onDecision({ action: "propose", give: bread(3), get: IRON, first: "me" }, "Theo", await r.t.ayla.runtime.status());
  await r.settled();
  const submit = r.t.ayla.runtime.submit.bind(r.t.ayla.runtime);
  r.t.ayla.runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (tool === "drop_item") await look(r.t.theo);
    return state;
  };
  r.tossNext(5);
  await r.give(5);
  await look(r.t.theo);
  await r.t.theo.relations.trades.onDecision({ action: "accept", give: IRON, get: bread(3), first: "them" }, "Ayla", await r.t.theo.runtime.status());
  await r.settled();
  assert.deepEqual(tradeOf(r.t.theo).received, bread(3));
}));

test("a give that answers the member's standing offer is the trade's, not a care, and is not given twice", onClock(async (clock) => {
  const r = rig(clock);
  await theoListens(r);
  await r.t.theo.relations.trades.onDecision({ action: "propose", give: IRON, get: bread(2), first: "them" }, "Ayla", await r.t.theo.runtime.status());
  await r.settled();
  await look(r.t.theo);
  r.tossNext(2);
  await r.give(2);
  assert.deepEqual(r.cared(), []);
  assert.equal(r.holder(), null);
  await r.t.ayla.relations.trades.onDecision({ action: "accept", give: bread(2), get: IRON, first: "me" }, "Theo", await r.t.ayla.runtime.status());
  await r.settled();
  assert.notEqual(tradeOf(r.t.ayla).gaveAt, null);
}));

test("a give of more than is carried waits for no more than left the bag", onClock(async (clock) => {
  const r = rig(clock);
  r.tossNext(5);
  await r.give(64);
  assert.deepEqual(r.board.care.receive("Theo", bread(64), new Set(["ayla"]), () => 0), bread(5));
}));

test("a care of a family other than food is one too", onClock(async (clock) => {
  const r = rig(clock, WEAPON);
  r.t.ayla.runtime.snapshot = { ...r.t.ayla.runtime.snapshot, inventory: [{ name: "stone_sword", count: 2, families: ["sword"] }] };
  await r.give(1, null, "stone_sword");
  assert.deepEqual(r.cared(), [{ kind: "village", event: "cared", member: "Theo", family: "sword", detail: "1 stone_sword to Theo" }]);
}));

test("a member's home need is never answered by a care", onClock(async (clock) => {
  const r = rig(clock, { kind: "home_bed", families: ["bed"] });
  r.t.ayla.runtime.snapshot = { ...r.t.ayla.runtime.snapshot, inventory: [{ name: "red_bed", count: 1, families: ["bed"] }] };
  await r.give(1, null, "red_bed");
  assert.equal(r.board.care.holderOf("Theo", "bed"), null);
  assert.deepEqual(r.cared(), []);
}));

test("an unrelated give, of a family the member is not offered, runs as before: charged, and kept for a trade to come", onClock(async (clock) => {
  const r = rig(clock, WEAPON);
  const before = await r.scored();
  r.tossNext(2);
  await r.give(2);
  assert.ok(r.t.ayla.relations.rating("Theo") < before, "a stock gift that is no care costs score");
  assert.equal(r.board.care.holderOf("Theo", "sword"), null);
  assert.deepEqual(r.cared(), []);
  assert.equal(r.t.ayla.log.filter((line) => line.includes("kept for a trade proposed")).length, 1);
}));

test("a family another carer holds is not offered: the give is no care and the hold stays theirs", onClock(async (clock) => {
  const r = rig(clock);
  r.board.care.hold("Theo", "food", "Bram");
  r.tossNext(2);
  await r.give(2);
  assert.equal(r.holder(), "Bram");
  assert.deepEqual(r.cared(), []);
}));
