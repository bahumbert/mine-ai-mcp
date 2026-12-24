// Tests of what a step's order may take of the bot's stock (order-stock.ts, plan 2026-12-23-relation-score-range-a6 Task 23):
// after a death, after what others made between two steps, after a trade's debt and in the requester's next order.
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "../actions.ts";
import { snapshotWith } from "../prompt-fixtures.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { until } from "../testing.ts";
import { say } from "./agent-fixtures.test.ts";
import { OrderStock, type ConsentFacts } from "./order-stock.ts";
import { newWork, type StepRun, type Work } from "./work.ts";
import { ayla, carrying, chestOf, finished, type Fixture, give, handsOver, ordered, pickupOf, plankHandsOver, plankRecipe, planksGive, stepEvents, stockRows, strangerRated, TABLE, tosses, UNTRUSTING } from "./consent-fixtures.test.ts";

const collect = (count: number) => ({ step: { skill: "collect_block", block: "oak_log", count } });
const get = (count: number, item = "oak_log") => ({ step: { skill: "get_items", items: [{ item, count }] } });
const craftPlanks = (count: number) => ({ step: { skill: "craft_item", item: "oak_planks", count } });
const RECOVER = { step: { skill: "recover_items" } };
const DONE = { done: "done" };
const GIVE_UP = { give_up: "no" };
const WALK = { thought: "Walk over.", step: { skill: "go_to", x: 2, y: 64, z: 0 } };

const WINDOW_MS = UNTRUSTING.settings.safety.untrustedWindowMinutes * 60_000;
const orderOf = (text: string) => newWork({ text, requester: "Mia", purpose: null });
const STRANGER: ConsentFacts = { persona: UNTRUSTING, otherAgents: [], areas: [], houseOwner: undefined, houseStructure: undefined, score: 0 };

for (const { after, free } of [{ after: WINDOW_MS, free: true }, { after: WINDOW_MS + 1, free: false }]) {
  test(`what an order fetched is ${free ? "still" : "no longer"} free for its requester ${after} ms later`, () => {
    let now = 0;
    const stock = new OrderStock(() => now);
    fetched(stock, orderOf("fetch me 10 logs"), bag({}), bag({ oak_log: 10 }));
    now = after;
    const next = orderOf("give me my logs");
    stock.noteBagBeforeStep(UNTRUSTING, next, bag({ oak_log: 10 }));
    const refusal = refusalFor(stock, next, bag({ oak_log: 10 }), "oak_log", 10);
    assert.equal(refusal === null, free, refusal ?? "");
  });
}

/** A bag of `counts` per item (none of an item at 0), and `extra` of the snapshot. */
const bag = (counts: Record<string, number>, extra: Partial<BotSnapshot> = {}): BotSnapshot => ({ ...snapshotWith(Object.entries(counts).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count }))), ...extra });
const DIED = { lastDeath: { dimension: "overworld", position: { x: 0, y: 64, z: 0 }, observedAt: "death-1", minutesAgo: 0, cause: null, worldTicksAgo: null, carried: null } };
const DEAD = { ...DIED, health: 0 };
const giveStep = (item: string, count: number) => ({ skill: "give_item" as const, item, count, player: "Mia" });
const refusalFor = (stock: OrderStock, order: Work, held: BotSnapshot, item: string, count: number, facts = STRANGER) => stock.refusalOf(order, giveStep(item, count), held.inventory, facts);

/** A step that ended done, its give taken in full, with `after` in the bag. */
const ran = (taken: number, after: BotSnapshot): StepRun => ({ label: "step", result: { status: "done", detail: "", taken }, started: 0, actions: [], phases: [], after, stalled: null, died: null });
/** One `step` of `order` that takes the bag from `before` to `after`; `during`: what it reports while it runs. */
function stepped(stock: OrderStock, order: Work, step: Step, before: BotSnapshot, after: BotSnapshot, during: () => void = () => undefined): void {
  stock.noteBagBeforeStep(UNTRUSTING, order, before);
  const mark = stock.mark;
  during();
  stock.noteStepEnd(null, UNTRUSTING, order, step, ran(0, after), before, mark);
  stock.noteBagAfterStep(order, after);
}
const COLLECT = { skill: "collect_block" as const, block: "oak_log", count: 1 };
const fetched = (stock: OrderStock, order: Work, before: BotSnapshot, after: BotSnapshot) => stepped(stock, order, COLLECT, before, after);

/**
 * Mia's order makes 40 planks of 10 own logs and fetches 10 logs; her other order fetches 5, so the first one claims the
 * 15 when it goes on. Returns the two orders' stock and the first order.
 */
function planksThenLogsBack(): { readonly stock: OrderStock; readonly order: Work } {
  const stock = new OrderStock(() => 0);
  const order = orderOf("make planks, get logs back");
  const [logs, planks] = [bag({ oak_log: 10 }), bag({ oak_planks: 40 })];
  stepped(stock, order, { skill: "craft_item", item: "oak_planks", count: 40 }, logs, planks, () => stock.reports().crafted?.(logs.inventory, planks.inventory, new Set(["oak_log"])));
  fetched(stock, order, planks, bag({ oak_planks: 40, oak_log: 10 }));
  fetched(stock, orderOf("fetch 5 logs"), bag({ oak_planks: 40, oak_log: 10 }), bag({ oak_planks: 40, oak_log: 15 }));
  return { stock, order };
}

// Plan 2026-12-23-relation-score-range-a7 Task 28 (task review): what a later step lets go of the bag is not in the count
// the claim saw any more, so the own logs are short again and the planks made of them are stock.
for (const { how, step } of [
  { how: "built with", step: { skill: "improve_house" as const } },
  { how: "dropped", step: { skill: "drop_item" as const, item: "oak_log", count: 15 } },
  { how: "given to her", step: giveStep("oak_log", 15) },
]) {
  test(`40 planks of own logs stay stock after the 15 logs claimed for Mia were ${how}`, () => {
    const { stock, order } = planksThenLogsBack();
    stepped(stock, order, step, bag({ oak_planks: 40, oak_log: 15 }), bag({ oak_planks: 40 }));
    assert.equal(stock.gainedIn(order, bag({ oak_planks: 40 }).inventory)("oak_planks"), 0);
  });
}

test("a step the bot dies in logs nothing gone: with its pile back, the planks are judged as before it", () => {
  const { stock, order } = planksThenLogsBack();
  const held = bag({ oak_planks: 40, oak_log: 15 });
  stepped(stock, order, COLLECT, held, bag({}, DIED), () => stock.noteReading(bag({}, DIED)));
  stock.reports().recoveredPile?.([{ item: "oak_planks", count: 40 }, { item: "oak_log", count: 15 }], "death-1");
  assert.equal(stock.gainedIn(order, held.inventory)("oak_planks"), 40);
});

// Task 36 of the same plan: what leaves the bag between two steps (a hand-off, food, a read that failed) is logged at the
// next read, once for the bot.
/** `planksThenLogsBack` with the order gone on once, so its claim is written on the 15 logs held. */
function planksClaimedOn15Logs() {
  const made = planksThenLogsBack();
  const held = bag({ oak_planks: 40, oak_log: 15 });
  fetched(made.stock, made.order, held, held);
  return { ...made, held };
}
const freePlanks = (stock: OrderStock, order: Work, held: BotSnapshot) => stock.gainedIn(order, held.inventory)("oak_planks");

test("40 planks of own logs stay stock after the 15 logs claimed for Mia left by no step of an order", () => {
  const { stock, order } = planksClaimedOn15Logs();
  stock.noteBagBeforeStep(UNTRUSTING, order, bag({ oak_planks: 40 }));
  assert.equal(freePlanks(stock, order, bag({ oak_planks: 40 })), 0);
});

test("40 planks of own logs stay stock after the 15 logs claimed for Mia left during a recover_items step", () => {
  const { stock, order, held } = planksClaimedOn15Logs();
  const left = bag({ oak_planks: 40 });
  stepped(stock, order, { skill: "recover_items" }, held, left);
  stock.noteBagBeforeStep(UNTRUSTING, order, left);
  assert.equal(freePlanks(stock, order, left), 0);
});

test("15 logs a step let go of with no bag read after it are logged at the next read", () => {
  const { stock, order, held } = planksClaimedOn15Logs();
  stock.noteBagBeforeStep(UNTRUSTING, order, held);
  stock.noteStepEnd(null, UNTRUSTING, order, COLLECT, { ...ran(0, held), after: null }, held, stock.mark);
  stock.noteBagBeforeStep(UNTRUSTING, order, bag({ oak_planks: 40 }));
  assert.equal(freePlanks(stock, order, bag({ oak_planks: 40 })), 0);
});

// 5 logs gone leave 5 of the 10 own logs the planks were made of short: 20 planks stay free. Not logged, all 40 would;
// logged twice, none.
test("5 logs that left between two steps are logged once, whichever orders read the bag next", () => {
  const { stock, order } = planksClaimedOn15Logs();
  const left = bag({ oak_planks: 40, oak_log: 10 });
  for (const reader of [orderOf("other"), order, order]) stock.noteBagBeforeStep(UNTRUSTING, reader, left);
  assert.equal(freePlanks(stock, order, left), 20);
});

for (const recorded of [true, false]) {
  test(`5 logs a step let go of are not logged again at the next read, the step's record ${recorded ? "finished" : "cut short"}`, () => {
    const { stock, order, held } = planksClaimedOn15Logs();
    const left = bag({ oak_planks: 40, oak_log: 10 });
    stock.noteBagBeforeStep(UNTRUSTING, order, held);
    stock.noteStepEnd(null, UNTRUSTING, order, { skill: "drop_item", item: "oak_log", count: 5 }, ran(0, left), held, stock.mark);
    if (recorded) stock.noteBagAfterStep(order, left);
    stock.noteBagBeforeStep(UNTRUSTING, order, left);
    assert.equal(freePlanks(stock, order, left), 20);
  });
}

test("a death between two steps logs nothing gone: with its pile back, the planks are judged as before it", () => {
  const { stock, order, held } = planksClaimedOn15Logs();
  stock.noteBagBeforeStep(UNTRUSTING, order, bag({}, DIED));
  stock.reports().recoveredPile?.([{ item: "oak_planks", count: 40 }, { item: "oak_log", count: 15 }], "death-1");
  assert.equal(freePlanks(stock, order, held), 40);
});

test("logs that arrive after a craft turn none of the planks made before them into stock", () => {
  const stock = new OrderStock(() => 0);
  const order = orderOf("collect 3, craft 12 planks");
  fetched(stock, order, bag({}), bag({ oak_log: 3 }));
  stock.noteBagBeforeStep(UNTRUSTING, order, bag({ oak_log: 3 }));
  stock.reports().crafted?.(bag({ oak_log: 3 }).inventory, bag({ oak_planks: 12 }).inventory, new Set(["oak_log"]));
  stock.noteBagAfterStep(order, bag({ oak_planks: 12 }));
  stock.noteBagBeforeStep(UNTRUSTING, order, bag({ oak_planks: 12, oak_log: 5 }));
  stock.noteBagAfterStep(order, bag({ oak_planks: 12 }));
  assert.equal(refusalFor(stock, order, bag({ oak_planks: 12 }), "oak_planks", 12), null);
});

test("an order whose first read is a dead bot's empty bag counts no recovered pile as gained", () => {
  const stock = new OrderStock(() => 0);
  const order = orderOf("bring your things back");
  stock.noteBagBeforeStep(UNTRUSTING, order, bag({}, DEAD));
  stock.noteReading(bag({}, DIED));
  stock.reports().recoveredPile?.([{ item: "oak_log", count: 40 }], "death-1");
  stock.noteBagAfterStep(order, bag({ oak_log: 40 }, DIED));
  assert.notEqual(refusalFor(stock, order, bag({ oak_log: 40 }), "oak_log", 40), null);
});

for (const read of ["before", "after"] as const) {
  test(`a dead bot's empty bag read ${read} a step forgets nothing fetched: kept at the respawn, it is still hers`, () => {
    const stock = new OrderStock(() => 0);
    const [fetch, other, next] = [orderOf("fetch 10 logs"), newWork({ text: "other", requester: "Tom", purpose: null }), orderOf("give me my logs")];
    fetched(stock, fetch, bag({}), bag({ oak_log: 10 }));
    stock.noteBagBeforeStep(UNTRUSTING, other, bag({ oak_log: 10 }));
    if (read === "before") stock.noteBagBeforeStep(UNTRUSTING, other, bag({}, DEAD));
    else stock.noteBagAfterStep(other, bag({}, DEAD));
    stock.noteReading(bag({ oak_log: 10 }, DIED));
    stock.noteBagBeforeStep(UNTRUSTING, next, bag({ oak_log: 10 }, DIED));
    assert.equal(refusalFor(stock, next, bag({ oak_log: 10 }), "oak_log", 10), null);
  });
}

/** Relations in which Mia is owed `owed.count` of any item. */
const owing = (owed: { count: number }) => ({ trades: { owedTo: () => owed.count, giftTradeFor: () => null }, stockGiven: () => 0 }) as unknown as AgentRelations;

/** `order` gives Mia the 5 she is owed out of `held` logs. */
function payOwed(stock: OrderStock, order: Work, held: number): void {
  const owed = { count: 5 };
  stock.noteBagBeforeStep(UNTRUSTING, order, bag({ oak_log: held }));
  stock.noteStepEnd(owing(owed), UNTRUSTING, order, giveStep("oak_log", 5), ran(5, bag({ oak_log: held - 5 })), bag({ oak_log: held }), stock.mark);
  owed.count = 0;
  stock.noteBagAfterStep(order, bag({ oak_log: held - 5 }));
  stock.noteBagBeforeStep(UNTRUSTING, order, bag({ oak_log: held - 5 }));
}

test("a give that pays a debt uses up nothing fetched for the one owed", () => {
  const stock = new OrderStock(() => 0);
  const next = orderOf("give me what you owe, then mine");
  fetched(stock, orderOf("fetch 10 logs"), bag({ oak_log: 5 }), bag({ oak_log: 15 }));
  payOwed(stock, next, 15);
  assert.equal(refusalFor(stock, next, bag({ oak_log: 10 }), "oak_log", 10), null);
});

test("a give that pays a debt counts nothing against the share", () => {
  const stock = new OrderStock(() => 0);
  const order = orderOf("give me what you owe, then some");
  payOwed(stock, order, 40);
  // Half of the 35 left, at the top rating: 17. Had the 5 owed counted against it, 15.
  assert.equal(refusalFor(stock, order, bag({ oak_log: 35 }), "oak_log", 17, { ...STRANGER, score: 100 }), null);
});

/** A stranger-facing Ayla whose world changes the bag as her actions do. */
function scene(t: Parameters<typeof ayla>[0], logs: number, persona = UNTRUSTING): Fixture {
  const f = ayla(t, carrying(logs, TABLE), persona, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  plankRecipe(f.runtime);
  return f;
}

/** Every give step of the run, as `outcome: detail`. */
const gives = (f: Fixture) => stepEvents(f.events).filter((event) => event.step.startsWith("give "));
const lastGive = (f: Fixture) => gives(f).at(-1);
const assertGiven = (f: Fixture, why = "") => assert.equal(lastGive(f)?.outcome, "done", `${why} ${lastGive(f)?.detail}`);
const assertRefused = (f: Fixture, why = "") => {
  assert.equal(lastGive(f)?.outcome, "failed", `${why} ${lastGive(f)?.detail}`);
  assert.match(lastGive(f)?.detail ?? "", /^\[NOT_TRUSTED\] /u, why);
};

/** The next `times` collects each run `then` after the block is in the bag. */
function onCollect(f: Fixture, ...then: (() => void)[]): void {
  let n = 0;
  f.runtime.succeedEffects.collect_block = () => then[n++]?.();
}
/** A death that loses the whole bag but what `keeps` names. */
const dies = (f: Fixture, keeps: (name: string) => boolean = () => false) => () => {
  f.runtime.die("zombie", { cancelRunning: false });
  f.runtime.snapshot = { ...f.runtime.snapshot, inventory: f.runtime.snapshot.inventory.filter((stack) => keeps(stack.name)) };
};
const diesKeepingBag = (f: Fixture) => dies(f, () => true);

/** Mia's order runs `first`, then walks (set aside); `other` runs a whole order; then Mia's order resumes with `steps`. */
async function setAsideFor(f: Fixture, other: { readonly requester: string; readonly steps: object[] }, steps: object[], first: object[] = []): Promise<void> {
  f.runtime.durations.navigate = 100_000;
  const asked = f.runtime.submitted.length;
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "walk over and give me some" });
  f.action.reply(...first, WALK);
  void f.agent.handle(say("Mia", "Ayla, walk over and give me some"));
  await until(() => f.runtime.submitted.slice(asked).some((call) => call.tool === "navigate"));
  f.runtime.durations.navigate = 0;
  const ended = finished(f.events).length;
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "other work" }, { say: "There." });
  f.action.reply(...other.steps, ...steps);
  await f.agent.handle(say(other.requester, "Ayla, other work"));
  await until(() => finished(f.events).length >= ended + 2);
}

// B1: a death that keeps the bag (keepInventory) sets nothing aside.
test("a death that keeps the bag: the 40 own logs stay stock, in that order and the next", async (t) => {
  const f = scene(t, 40);
  onCollect(f, diesKeepingBag(f));
  handsOver(f.runtime, 40);
  await ordered(f, "Mia", "collect a log and give me all", collect(1), give(40), DONE);
  assertRefused(f, "all own logs to a stranger");
  await ordered(f, "Mia", "give me your logs", give(40), GIVE_UP);
  assertRefused(f, "in the next order");
  assert.deepEqual(tosses(f.runtime), []);
});

// S1: each life has its own shortfall.
test("own logs lost in a death, 3 collected after it and crafted: the 12 planks can be given; no more in the next order", async (t) => {
  const f = scene(t, 40);
  onCollect(f, dies(f, (name) => name === "crafting_table"));
  plankHandsOver(f.runtime, 12);
  await ordered(f, "Mia", "get 3 logs, craft 12 planks and give them to me", collect(1), collect(3), craftPlanks(12), planksGive(12), DONE);
  assertGiven(f, "planks from the logs collected after the death");
  await ordered(f, "Mia", "give me a plank", planksGive(1), GIVE_UP);
  assertRefused(f);
});

// S2: what another order made between two steps is stock for this order, counted once.
test("another order collects logs and crafts them between two steps: Mia's order is refused the planks", async (t) => {
  const f = scene(t, 0);
  plankHandsOver(f.runtime, 12);
  await setAsideFor(f, { requester: "Tom", steps: [collect(3), craftPlanks(12), DONE] }, [planksGive(12), DONE]);
  assertRefused(f, "Tom's planks are not Mia's work");
  await ordered(f, "Mia", "give me the planks", planksGive(12), GIVE_UP);
  assertRefused(f, "in her next order too");
});

test("another order crafts from own logs between two steps: counted once, so what Mia's order then fetches is hers", async (t) => {
  const f = scene(t, 3);
  plankHandsOver(f.runtime, 12);
  await setAsideFor(f, { requester: "Tom", steps: [craftPlanks(12), DONE] }, [{ step: { skill: "collect_block", block: "oak_planks", count: 12 } }, planksGive(12), DONE]);
  assertGiven(f, "the 12 planks Mia's order collected");
  await ordered(f, "Mia", "give me a plank", planksGive(1), GIVE_UP);
  assertRefused(f, "the made planks are still stock");
});

// S3: what arrived between two steps is set aside by a death and given back by its recovery, as stock.
test("logs that arrived between two steps, lost in a death and recovered, stay stock", async (t) => {
  const f = scene(t, 0);
  // Tom's collect is the first one: nothing happens to it; Mia's own later collect dies.
  onCollect(f, () => undefined, dies(f, (name) => name === "crafting_table"));
  f.runtime.succeedNext.pick_up_items = { result: pickupOf("oak_log", 5), effect: () => f.runtime.addItem("oak_log", 5) };
  handsOver(f.runtime, 5);
  await setAsideFor(f, { requester: "Tom", steps: [collect(5), DONE] }, [collect(1), RECOVER, give(5), DONE]);
  assertRefused(f, "Tom's 5, recovered from the pile");
  await ordered(f, "Mia", "give me the logs", give(5), GIVE_UP);
  assertRefused(f, "in her next order too");
});

// S4: what an order fetched and did not hand over stays free for that requester's next orders.
test("logs fetched for Mia and not handed over are hers in her next order, once", async (t) => {
  const f = scene(t, 40);
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await ordered(f, "Mia", "give me the logs you fetched", give(10), DONE);
  assertGiven(f, "fetched for her");
  await ordered(f, "Mia", "give me one more", give(1), GIVE_UP);
  assertRefused(f, "a give uses it up");
});

test("logs fetched for Mia are not free for Tom", async (t) => {
  const f = scene(t, 0);
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await ordered(f, "Tom", "give me those logs", give(10, "Tom"), GIVE_UP);
  assertRefused(f);
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "give me my logs", give(10), DONE);
  assertGiven(f, "Mia's are still hers");
});

test("half of what was fetched for Mia handed over: the other half stays hers", async (t) => {
  const f = scene(t, 0);
  handsOver(f.runtime, 5);
  handsOver(f.runtime, 5);
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await ordered(f, "Mia", "give me 5", give(5), DONE);
  assertGiven(f);
  await ordered(f, "Mia", "give me 6", give(6), give(5), DONE);
  assert.match(gives(f).at(-2)?.detail ?? "", /at most 5 more oak_log/u);
  assertGiven(f);
});

/** How what was fetched for Mia can leave the bag before she asks for it. */
const GONE = [
  { how: "dropped on a trusted order", why: "what the bot no longer holds is not remembered", leaves: async (f: Fixture) => {
    handsOver(f.runtime, 10);
    await ordered(f, "Server", "give me the logs", give(10, "Server"), DONE);
  } },
  { how: "lost in a death", why: "lost and not recovered", leaves: async (f: Fixture) => {
    // Mia's collect was the first one; Tom's dies with the bag.
    f.runtime.succeedEffects.collect_block = dies(f, (name) => name === "crafting_table");
    await ordered(f, "Tom", "collect a log", collect(1), DONE);
  } },
];
for (const { how, why, leaves } of GONE) {
  test(`fetched for Mia, ${how}, then 10 logs from a chest: they are stock, not hers`, async (t) => {
    const f = scene(t, 0);
    chestOf(f.runtime, 10);
    await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
    await leaves(f);
    await ordered(f, "Mia", "give me 10 logs", get(10), give(10), GIVE_UP);
    assertRefused(f, why);
  });
}

test("fetched for Mia, lost in a death and recovered by a later order: still hers", async (t) => {
  const f = scene(t, 0);
  onCollect(f, () => undefined, dies(f, (name) => name === "crafting_table"));
  f.runtime.succeedNext.pick_up_items = { result: pickupOf("oak_log", 10), effect: () => f.runtime.addItem("oak_log", 10) };
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await ordered(f, "Tom", "collect a log and bring your things back", collect(1), RECOVER, DONE);
  await ordered(f, "Mia", "give me my logs", give(10), DONE);
  assertGiven(f, "recovered");
});

test("a trusted order that gives Mia what was fetched for her uses it up", async (t) => {
  const f = scene(t, 30);
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await ordered(f, "Server", "give Mia her logs", give(10, "Mia"), DONE);
  await ordered(f, "Mia", "give me 10 logs", give(10), GIVE_UP);
  assertRefused(f, "she has them");
});

test("two fetches for Mia keep no more than the bot still holds", async (t) => {
  const f = scene(t, 0);
  chestOf(f.runtime, 10);
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await ordered(f, "Mia", "fetch me 10 more", collect(10), DONE);
  await ordered(f, "Server", "give me 10", give(10, "Server"), DONE);
  // The second get_items sent again takes 10 more from the chest.
  await ordered(f, "Mia", "give me 20 logs", get(10), get(10), give(20), GIVE_UP);
  assertRefused(f, "10 of the 20 came from a chest");
  assert.match(lastGive(f)?.detail ?? "", /at most 10 more oak_log for now/u, "she has 10 free of the 20 carried");
});

/** Mia's 10 fetched logs, given in her next order by a give the bot dies in; Tom's order then brings the pile back. */
async function diesGivingThenRecovers(f: Fixture, keeps: (name: string) => boolean, pile: number): Promise<void> {
  handsOver(f.runtime, 10, 10, dies(f, keeps));
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await ordered(f, "Mia", "give me my logs", give(10), DONE);
  f.runtime.succeedNext.pick_up_items = { result: pickupOf("oak_log", pile), effect: () => f.runtime.addItem("oak_log", pile) };
  await ordered(f, "Tom", "bring your things back", RECOVER, DONE);
}

test("a death during the give of fetched logs: once the pile is back, they are not Mia's a second time", async (t) => {
  const f = scene(t, 40);
  await diesGivingThenRecovers(f, (name) => name === "crafting_table", 40);
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "give me 10 logs again", give(10), GIVE_UP);
  assertRefused(f, "she was given her 10");
});

test("a death during the give of fetched logs costs a friend no stock", async (t) => {
  const f = scene(t, 40, strangerRated(100));
  await diesGivingThenRecovers(f, () => false, 40);
  assert.deepEqual(stockRows(f.events), []);
});

test("logs fetched for Mia and crafted in her next order are still hers as planks", async (t) => {
  const f = scene(t, 0);
  plankHandsOver(f.runtime, 12);
  await ordered(f, "Mia", "fetch me 3 logs", collect(3), DONE);
  await ordered(f, "Mia", "make them into planks and give me them", craftPlanks(12), planksGive(12), DONE);
  assertGiven(f, "planks of her logs");
});

test("handing over what was kept leaves what the same order then fetches free", async (t) => {
  const f = scene(t, 0);
  handsOver(f.runtime, 10);
  handsOver(f.runtime, 5);
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await ordered(f, "Mia", "give me them and fetch 5 more", give(10), collect(5), give(5), DONE);
  assertGiven(f, "the 5 fetched after the handover");
});

// A friend's give of what was fetched for them costs no stock_given and does not count against their share.
test("a friend's give of logs fetched in their earlier order costs no stock and leaves their share whole", async (t) => {
  const f = scene(t, 40, strangerRated(100));
  handsOver(f.runtime, 10);
  handsOver(f.runtime, 19);
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await ordered(f, "Mia", "give me my logs", give(10), DONE);
  assertGiven(f);
  assert.deepEqual(stockRows(f.events), [], "fetched goods are no stock gift");
  // 19: her share of the 40 own logs at 97 (her 100 less the asking cost); had the 10 counted against it, 14.
  await ordered(f, "Mia", "give me some of yours", give(19), DONE);
  assertGiven(f, "the whole share of the 40 own logs");
});

// S6: the hint of a full bag names a drop only for what the guard would let go.
test("a full bag of stock on a stranger's order: the failure names storing, not a drop the guard refuses", async (t) => {
  const f = scene(t, 0);
  f.runtime.snapshot = { ...f.runtime.snapshot, inventory: Array.from({ length: 36 }, () => ({ name: "granite", count: 64 })) };
  f.runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), GIVE_UP);
  const detail = stepEvents(f.events)[0]?.detail ?? "";
  assert.match(detail, /you may not drop all your granite on this order/u);
  assert.match(detail, /store_items/u);
  assert.doesNotMatch(detail, /"skill":"drop_item"/u);
  await ordered(f, "Mia", "give me your granite", { step: { skill: "give_item", player: "Mia", item: "granite", count: 1 } }, GIVE_UP);
  assertRefused(f, "what may be dropped or given does not change");
});

// S5 beside the share: nothing owed, nothing more.
test("a friend's give above the share with nothing owed is refused", async (t) => {
  const f = scene(t, 40, strangerRated(60));
  await ordered(f, "Mia", "give me 11 logs", give(11), GIVE_UP);
  assertRefused(f);
});

// Plan 2026-12-23-relation-score-range-a6 Task 27 (second review F2): what was fetched for a player is theirs outside their
// own order too, in an own goal's give and in a gift's hand-off; a paid trade uses up none of it.
for (const { how, after, died } of [{ how: "", after: bag({}), died: null }, { how: " that the bot dies in", after: bag({}, DIED), died: "[DIED] the bot died" }]) {
  test(`an own goal's give of the logs fetched for Mia${how} costs her no stock, and uses them up`, () => {
    const rows: unknown[][] = [];
    const relations = { trades: { owedTo: () => 0, giftTradeFor: () => null }, stockGiven: (...row: unknown[]) => { rows.push(row); return -4; } } as unknown as AgentRelations;
    const stock = new OrderStock(() => 0);
    fetched(stock, orderOf("fetch 10 logs"), bag({}), bag({ oak_log: 10 }));
    const own = newWork({ text: "bring Mia her logs", requester: null, purpose: null });
    stock.noteBagBeforeStep(UNTRUSTING, own, bag({ oak_log: 10 }));
    const mark = stock.mark;
    if (died !== null) stock.noteReading(after);
    stock.noteStepEnd(relations, UNTRUSTING, own, giveStep("oak_log", 10), { ...ran(10, after), died }, bag({ oak_log: 10 }), mark);
    assert.deepEqual(rows, []);
    assert.equal(stock.keptFor(UNTRUSTING, "Mia", "oak_log"), 0, "she has them");
  });
}

test("what is kept for a player is read by name in any case, and ends with the window", () => {
  let now = 0;
  const stock = new OrderStock(() => now);
  fetched(stock, orderOf("fetch me 10 logs"), bag({}), bag({ oak_log: 10 }));
  assert.equal(stock.keptFor(UNTRUSTING, "mia", "oak_log"), 10);
  assert.equal(stock.keptFor(UNTRUSTING, "Tom", "oak_log"), 0);
  stock.handedOver("MIA", [{ item: "oak_log", count: 4 }]);
  now = WINDOW_MS;
  assert.equal(stock.keptFor(UNTRUSTING, "Mia", "oak_log"), 6);
  now = WINDOW_MS + 1;
  assert.equal(stock.keptFor(UNTRUSTING, "Mia", "oak_log"), 0);
});

/** Mia asks for a gift of `count` logs (`trade`: the terms' other half) and Ayla agrees: runs until the logs are handed over. */
async function handedToMia(f: Fixture, count: number, trade: object = { action: "propose", give: [{ item: "oak_log", count }], get: [], first: "me" }): Promise<void> {
  const ended = finished(f.events).length;
  f.chat.reply({ spoken_to: ["Ayla"], say: "Here!", route: "act", request: "give me the logs", trade }, { say: "There." });
  await f.agent.handle(say("Mia", "Ayla, give me the logs you fetched"));
  await until(() => finished(f.events).length > ended || f.events.some((event) => event.kind === "trade" && event.event === "gave"));
}

/** The next hand-off's first status read, the bag read before its gift, fails (trade-handoff.test.ts); returns the fails. */
function failGiftBagRead(f: Fixture): () => number {
  const { relations } = f.agent as unknown as { relations: AgentRelations };
  const handoff = relations.runHandoff.bind(relations);
  let failed = 0;
  relations.runHandoff = (h, context) => {
    const status = f.runtime.status;
    f.runtime.status = async () => {
      f.runtime.status = status;
      failed += 1;
      throw new Error("status unavailable");
    };
    return handoff(h, context);
  };
  return () => failed;
}

for (const readFails of [false, true]) {
  test(`a gift of the logs fetched for Mia${readFails ? ", its bag read failing," : ""} costs her no stock, and uses them up`, async (t) => {
    const f = scene(t, 10);
    handsOver(f.runtime, 10);
    handsOver(f.runtime, 10);
    await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
    const fails = readFails ? failGiftBagRead(f) : () => 0;
    await handedToMia(f, 10);
    assert.equal(fails(), readFails ? 1 : 0);
    assert.deepEqual(stockRows(f.events), []);
    await ordered(f, "Mia", "give me 10 logs", give(10), GIVE_UP);
    assertRefused(f, "she has her 10: these are own logs");
  });
}

test("a gift of more than was fetched for Mia costs the share of the rest only", async (t) => {
  const f = scene(t, 10);
  handsOver(f.runtime, 18);
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await handedToMia(f, 18);
  await until(() => stockRows(f.events).length === 1);
  // 8 of the 10 own logs, a share of 0.8: -3 (0.4, had the 10 fetched counted in the stock, is -2).
  assert.deepEqual(stockRows(f.events).map((event) => [event.why, event.delta]), [["you gave 8 oak_log", -3]]);
});

test("a paid trade of 10 logs leaves the 10 fetched for Mia free", async (t) => {
  const f = scene(t, 10);
  handsOver(f.runtime, 10);
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "fetch me 10 logs", collect(10), DONE);
  await handedToMia(f, 10, { action: "accept", give: [{ item: "oak_log", count: 10 }], get: [{ item: "bread", count: 5 }], first: "me" });
  f.runtime.addItem("bread", 5);
  await until(() => f.events.some((event) => event.kind === "trade" && event.event === "done"));
  await ordered(f, "Mia", "give me my logs", give(10), GIVE_UP);
  assertGiven(f, "she paid for the first 10");
});

// Plan 2026-12-23-relation-score-range-a6 Task 27 (second review F1): a craft is judged on the stock and the bag of its own
// time, so a fetch that came after it does not turn goods made from the bot's own logs into fetched ones.
const bothRefused = (f: Fixture) => assert.deepEqual(gives(f).map((event) => event.outcome), ["failed", "failed"], gives(f).map((event) => event.detail).join("; "));

for (const fetcher of ["Mia", "Tom"]) {
  test(`planks made of own logs stay stock when ${fetcher === "Mia" ? "her" : "Tom's"} other order fetched logs before her order resumed`, async (t) => {
    const f = scene(t, 10);
    plankHandsOver(f.runtime, 20);
    await setAsideFor(f, { requester: fetcher, steps: [collect(5), DONE] }, [planksGive(40), planksGive(20), GIVE_UP], [craftPlanks(40)]);
    bothRefused(f);
    assertRefused(f, "half of them are own planks too");
  });
}

test("own planks lent to a craft before a claim are not taken off a later craft's own planks again", async (t) => {
  const f = ayla(t, carrying(0, [{ name: "oak_planks", count: 4 }, ...TABLE]), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  f.runtime.recipes = { stick: { makes: 4, needs: [{ item: "oak_planks", count: 2 }] }, chest: { makes: 1, needs: [{ item: "oak_planks", count: 8 }] } };
  chestOf(f.runtime, 4, "oak_planks");
  f.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "chest", dropped: 1 }], recipient: { collected: true, collectedCount: 1 }, effect: () => f.runtime.addItem("chest", -1) });
  // Mia's order makes sticks of the 4 own planks; her second order collects 4; hers takes 4 own ones from the chest (the
  // second get_items sent) and makes a chest of the 8.
  await setAsideFor(f,
    { requester: "Mia", steps: [{ step: { skill: "collect_block", block: "oak_planks", count: 4 } }, DONE] },
    [get(4, "oak_planks"), get(4, "oak_planks"), { step: { skill: "craft_item", item: "chest", count: 1 } }, { step: { skill: "give_item", player: "Mia", item: "chest", count: 1 } }, GIVE_UP],
    [{ step: { skill: "craft_item", item: "stick", count: 8 } }]);
  assertRefused(f, "half of the chest is own planks");
});

test("planks another order made of own logs, while logs were kept for Mia, stay stock in her order", async (t) => {
  const f = scene(t, 10);
  plankHandsOver(f.runtime, 20);
  await ordered(f, "Mia", "fetch 5 logs", collect(5), DONE);
  await setAsideFor(f, { requester: "Tom", steps: [craftPlanks(40), DONE] }, [planksGive(40), planksGive(20), GIVE_UP]);
  bothRefused(f);
  assertRefused(f);
});

// Plan 2026-12-23-relation-score-range-a7 Task 28 (third review S1, S2): a craft before a claim is judged on the bag the
// claim saw, so what was fetched after it does not stand in for the own logs the craft used, and the other way round.
test("40 planks of own logs stay stock when 15 logs were claimed for Mia before she was given either", async (t) => {
  const f = scene(t, 10);
  plankHandsOver(f.runtime, 40);
  handsOver(f.runtime, 15);
  await setAsideFor(f, { requester: "Mia", steps: [collect(5), DONE] }, [collect(10), planksGive(40), give(15), GIVE_UP], [craftPlanks(40)]);
  assert.equal(gives(f)[0]?.outcome, "failed", gives(f).map((event) => event.detail).join("; "));
});

test("the same work in one order: the 40 planks are given and the 15 logs then are refused", async (t) => {
  const f = scene(t, 10);
  plankHandsOver(f.runtime, 40);
  handsOver(f.runtime, 15);
  await ordered(f, "Mia", "do", craftPlanks(40), collect(15), planksGive(40), give(15), GIVE_UP);
  assert.deepEqual(gives(f).map((event) => event.outcome), ["done", "failed"]);
});

test("40 planks are free when 10 logs fetched for Mia went into 28 of them", async (t) => {
  const f = scene(t, 15);
  plankHandsOver(f.runtime, 40);
  await setAsideFor(f, { requester: "Mia", steps: [collect(5), DONE] }, [craftPlanks(28), planksGive(40), GIVE_UP], [craftPlanks(12), collect(5)]);
  assert.equal(gives(f)[0]?.outcome, "done", gives(f)[0]?.detail);
});
