// A side of a trade left in the partner's own chest when the partner walked off (private ticket #27): Finn owes Ayla 8 bread and cannot see her.
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import { BodyDown } from "../body-down.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { partialDeposits, transfersOf } from "../testing-containers.ts";
import { AgentRelations } from "./agent-relations.ts";
import { TradeBoard } from "./board.ts";
import type { Handoff } from "./handoff.ts";
import { type ChestOfPartner, type ChestResult, leaveInChest } from "./partner-chest.ts";
import { agreed, BREAD, look, spotAt, tradeOf } from "./trade-pair-fixtures.test.ts";
import type { ItemCount } from "./types.ts";

type Chest = FakeRuntime["containers"][number];
type Moved = { item_name: string; count: number }[];

const bread: ItemCount[] = [{ item: "bread", count: 8 }];
const logs: ItemCount[] = [{ item: "oak_log", count: 4 }];
const chestAt = (x: number, more: Partial<Chest> = {}): Chest => ({ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [], ...more });

/** A character whose `use_container` moves items between its bag and nothing: `keeps` cuts what a deposit takes (a chest that fills up). */
function character(name: string, partner: string, board: TradeBoard, bag: ItemCount[], o: { readonly at?: Position; readonly keeps?: number } = {}) {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const clock = { now: 1_000_000 };
  const setPartner = (position: Position | null): void => { runtime.snapshot = { ...runtime.snapshot, players: [{ username: partner, position }] }; };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory: bag.map(({ item, count }) => ({ name: item, count })) };
  setPartner({ x: 2, y: 64, z: 0 });
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as Moved) runtime.addItem(item, input.operation === "deposit" ? -count : count);
  };
  // A deposit into a chest that keeps only part of it settles as the game answers a part (`partialDeposits`).
  if (o.keeps !== undefined) partialDeposits(runtime, o.keeps);
  const handoffs: Handoff[] = [];
  const lines: string[] = [];
  const relations = new AgentRelations({
    persona: { ...testPersona(), username: name }, mind: scriptedMind().mind, runtime, body: new Body(runtime, () => undefined), takeHandoff: (h) => void handoffs.push(h), isAgent: () => true, lacks: () => [], shortOfObjective: () => [],
    journal: () => undefined, log: (line) => lines.push(line), board, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, monotonic: () => clock.now,
  });
  const context = (signal = new AbortController().signal): SkillContext => ({ runtime, body: new Body(runtime, () => undefined), signal, self: name });
  const calls = (tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
  const trade = () => relations.book.trades().at(-1)!;
  const tick = () => relations.trades.tick(runtime.snapshot, new Set(), new AbortController().signal);
  return { relations, runtime, handoffs, lines, context, calls, trade, tick, setPartner, clock };
}

/** Finn agreed to give 8 bread first for Ayla's 4 logs, then she walked `aylaAt` away, out of sight; `chests` are hers. */
async function walkedOff(chests: Chest[], o: { readonly aylaAt?: Position; readonly keeps?: number } = {}) {
  const board = new TradeBoard();
  const finn = character("Finn", "Ayla", board, bread, o.keeps === undefined ? {} : { keeps: o.keeps });
  const ayla = character("Ayla", "Finn", board, logs);
  await finn.relations.trades.onDecision({ action: "propose", give: bread, get: logs, first: "me" }, "Ayla", finn.runtime.snapshot);
  await ayla.relations.trades.onDecision({ action: "accept", give: logs, get: bread, first: "them" }, "Finn", ayla.runtime.snapshot);
  await finn.relations.trades.settled();
  finn.setPartner(null);
  ayla.setPartner(null);
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, position: o.aylaAt ?? { x: 90, y: 64, z: 0 } };
  ayla.runtime.containers = chests;
  const give = finn.handoffs.find((h) => h.kind === "give")!;
  const run = async (signal?: AbortSignal) => {
    const end = await finn.relations.runHandoff(give, finn.context(signal));
    await ayla.relations.trades.settled();
    return end;
  };
  return { finn, ayla, run };
}

/** Ayla meets Finn again and hands her logs over. */
async function handsOver(ayla: ReturnType<typeof character>) {
  ayla.setPartner({ x: 88, y: 64, z: 0 });
  ayla.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "oak_log", dropped: 4 }], recipient: { collected: true, collectedCount: 4 } });
  const end = await ayla.relations.runHandoff(ayla.handoffs.find((h) => h.kind === "give")!, ayla.context());
  assert.equal(end.outcome, "done", end.detail);
}

const fetchOf =(handoffs: readonly Handoff[]) => handoffs.filter((h) => h.kind === "fetch");

test("a side due to a partner out of sight goes into the partner's own chest: both records count it, and the partner fetches it", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60)]);
  const end = await run();
  assert.equal(end.outcome, "done", end.detail);
  assert.match(end.detail, /left 8 bread in Ayla's chest at 60 64 0/u);
  assert.deepEqual(finn.calls("use_container"), [{ operation: "inspect", x: 60, y: 64, z: 0 }, { operation: "deposit", x: 60, y: 64, z: 0, items: [{ item_name: "bread", count: 8 }] }]);
  assert.equal(finn.calls("drop_item").length, 0);
  assert.equal(finn.trade().state, "i_gave");
  assert.deepEqual([ayla.trade().state, ayla.trade().received], ["they_gave", bread]);

  await ayla.tick();
  assert.deepEqual(ayla.handoffs.map((h) => h.kind).filter((kind) => kind !== "await"), ["give"], "her own side goes first");
  await handsOver(ayla);
  await ayla.tick();
  const [fetch] = fetchOf(ayla.handoffs);
  assert.ok(fetch !== undefined, "she goes to her chest");
  const fetched = await ayla.relations.runHandoff(fetch, ayla.context());
  assert.equal(fetched.outcome, "done", fetched.detail);
  assert.deepEqual(ayla.calls("use_container"), [{ operation: "inspect", x: 60, y: 64, z: 0 }, { operation: "withdraw", x: 60, y: 64, z: 0, items: [{ item_name: "bread", count: 8 }] }]);
  ayla.clock.now += 120_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 1, "fetched once");
  assert.deepEqual(ayla.trade().received, bread, "what she fetched is not counted a second time");
});

test("a fetch waits while I wait for a partner: a giver walks to the spot I told", async () => {
  const t = await agreed(); // Theo waits for Ayla's bread
  const id = tradeOf(t.theo).id;
  assert.ok(t.theo.handoffs.some((h) => h.kind === "await"), "the wait is on his stack");
  await t.theo.relations.trades.leftInChest("Theo-Bruno-9", "Bruno", spotAt(-50), BREAD);
  await look(t.theo);
  assert.deepEqual(fetchOf(t.theo.handoffs), [], "not while he waits");
  t.theo.relations.trades.awaitEnded(id, "failed");
  await look(t.theo);
  assert.equal(fetchOf(t.theo.handoffs).length, 1, "then he goes to his chest");
});

test("an offer my own near chest pays for is still payable when the partner accepts it", async () => {
  const board = new TradeBoard();
  const finn = character("Finn", "Ayla", board, []);
  const ayla = character("Ayla", "Finn", board, logs);
  finn.runtime.containers = [chestAt(10, { usedSlots: 1, items: bread })];
  await finn.relations.ownStock(finn.runtime.snapshot); // the chest read of the reply that proposes
  await finn.tick();
  await finn.relations.trades.onDecision({ action: "propose", give: bread, get: logs, first: "me" }, "Ayla", finn.runtime.snapshot);
  await ayla.relations.trades.onDecision({ action: "accept", give: logs, get: bread, first: "them" }, "Finn", ayla.runtime.snapshot);
  await finn.relations.trades.settled();
  assert.equal(finn.trade().state, "agreed");
});

test("a deposit a reflex cuts is a give not made: no try counted, nothing credited", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60)]);
  const submit = finn.runtime.submit.bind(finn.runtime);
  finn.runtime.submit = async (tool, input) => {
    if (input.operation === "deposit") finn.runtime.failNext.use_container = { error: "preempted by the combat reflex", status: "cancelled" };
    return submit(tool, input);
  };
  const end = await run();
  assert.deepEqual([end.outcome, end.cut], ["dropped", true], end.detail);
  assert.deepEqual(finn.calls("use_container").map((c) => c.operation), ["inspect", "deposit"], "the look went through, the deposit was cut");
  assert.deepEqual(ayla.trade().received, []);
});

test("the way back works the same: the trade ends done with the two never meeting again", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60)]);
  finn.runtime.containers = [chestAt(40)];
  await run();
  await ayla.tick();
  const give = ayla.handoffs.find((h) => h.kind === "give");
  assert.ok(give !== undefined, "her side is due");
  const end = await ayla.relations.runHandoff(give, ayla.context());
  await finn.relations.trades.settled();
  assert.match(end.detail, /left 4 oak_log in Finn's chest at 40 64 0/u);
  assert.deepEqual([finn.trade().state, ayla.trade().state], ["done", "done"]);
  assert.equal(finn.relations.trades.busy(), true, "the trade is over, the logs still to fetch");
  await finn.tick();
  assert.equal(fetchOf(finn.handoffs).length, 1);
});

test("a partner who walks out of sight while the giver comes gets it in the chest too", async () => {
  const { finn, run } = await walkedOff([chestAt(60)]);
  finn.setPartner({ x: 20, y: 64, z: 0 });
  finn.runtime.succeedEffects.navigate = () => finn.setPartner(null);
  finn.runtime.failures.drop_item = "[RECIPIENT_NOT_SEEN] Ayla is not loaded around the bot";
  const end = await run();
  assert.equal(end.outcome, "done", end.detail);
  assert.deepEqual(finn.calls("use_container").map((c) => c.operation), ["inspect", "deposit"]);
});

test("a partner in sight is handed the items, whatever chests it has", async () => {
  const { finn, run } = await walkedOff([chestAt(10)]);
  finn.setPartner({ x: 2, y: 64, z: 0 });
  await run();
  assert.equal(finn.calls("use_container").length, 0);
  assert.equal(finn.calls("drop_item").length, 1);
});

for (const [why, chests, aylaAt] of [
  ["has no chest", [], 90],
  ["has only a full chest", [chestAt(60, { usedSlots: 27 })], 90],
  ["has a chest 65 blocks from the giver", [chestAt(65)], 90],
  ["stands 65 blocks from its chest", [chestAt(60)], 125],
  ["only opened somebody else's chest", [chestAt(60, { placedBy: "Lena" })], 90],
] as const) {
  test(`a partner out of sight that ${why} is not given through a chest: the give fails as before and stays due`, async () => {
    const { finn, ayla, run } = await walkedOff([...chests], { aylaAt: { x: aylaAt, y: 64, z: 0 } });
    const end = await run();
    assert.equal(end.outcome, "failed");
    assert.match(end.detail, /cannot see Ayla/u);
    assert.equal(finn.calls("use_container").length, 0);
    assert.deepEqual([finn.trade().state, ayla.trade().state], ["agreed", "agreed"]);
  });
}

test("chests at exactly 64 blocks count, and the nearest to the giver with room is used", async () => {
  const { finn, run } = await walkedOff([chestAt(64), chestAt(30, { usedSlots: 27 })], { aylaAt: { x: 128, y: 64, z: 0 } });
  await run();
  assert.deepEqual(finn.calls("use_container").map((c) => c.x), [64, 64], "the look, then the deposit, both at the chest at 64");
});

test("a partner in another dimension names no chest", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60, { dimension: "the_nether" })]);
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, dimension: "the_nether" };
  assert.equal((await run()).outcome, "failed");
  assert.equal(finn.calls("use_container").length, 0);
});

test("a chest that takes only a part: that part is counted on both sides, the rest stays due", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60)], { keeps: 5 });
  const end = await run();
  assert.equal(end.outcome, "failed");
  assert.deepEqual(finn.relations.trades.leftToGive(finn.trade().id), [{ item: "bread", count: 3 }]);
  assert.deepEqual([ayla.trade().state, ayla.trade().received], ["agreed", [{ item: "bread", count: 5 }]]);
});

test("a chest that cannot be reached: nothing counted, the give stays due", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60)]);
  finn.runtime.failures.use_container = "[NO_PATH] no path";
  assert.equal((await run()).outcome, "failed");
  assert.deepEqual(finn.relations.trades.leftToGive(finn.trade().id), bread);
  assert.deepEqual(ayla.trade().received, []);
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 0);
});

test("a stop during the walk to the chest drops the give, still due, with nothing counted", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60)]);
  finn.runtime.durations.use_container = 5;
  const abort = new AbortController();
  const status = finn.runtime.status.bind(finn.runtime);
  finn.runtime.status = async () => { if (finn.calls("use_container").length > 0) abort.abort(); return status(); };
  const running = run(abort.signal);
  setImmediate(() => abort.abort());
  assert.equal((await running).outcome, "dropped");
  assert.deepEqual(finn.relations.trades.leftToGive(finn.trade().id), bread);
  assert.deepEqual(ayla.trade().received, []);
});

test("a fetch the body went down in is still the running one: the agent takes it up again, no second one is asked for", async () => {
  const { ayla, run } = await walkedOff([chestAt(60)]);
  await run();
  await ayla.tick();
  await handsOver(ayla);
  await ayla.tick();
  const [fetch] = fetchOf(ayla.handoffs);
  const status = ayla.runtime.status;
  ayla.runtime.status = async () => { throw new BodyDown(null, new Error("the runtime is down")); };
  await assert.rejects(ayla.relations.runHandoff(fetch!, ayla.context()), BodyDown);
  ayla.runtime.status = status;
  ayla.clock.now += 30_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 1, "it stands on the agent's stack yet");
  assert.equal((await ayla.relations.runHandoff(fetch!, ayla.context())).outcome, "done");
  ayla.clock.now += 30_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 1, "fetched: over");
});

/** Ayla, whose hand-off of `kind` gets items out of her own chest (Finn's 8 bread, or the 4 logs she owes him), while Theo beside her owes her the same item and pays `paid` of it meanwhile; what Theo's trade then counts as received. */
async function paidDuring(kind: "fetch" | "give", paid: number): Promise<{ readonly end: string; readonly received: readonly ItemCount[] }> {
  const { ayla, run } = await walkedOff([chestAt(60)]);
  await run();
  await ayla.tick();
  if (kind === "fetch") await handsOver(ayla);
  await ayla.tick();
  const handoff = ayla.handoffs.find((h) => h.kind === kind)!;
  const own = kind === "fetch" ? { item: "bread", count: 8 } : { item: "oak_log", count: 4 };
  const { runtime, relations } = ayla;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 5 }], players: [{ username: "Theo", position: { x: 88, y: 64, z: 0 } }, { username: "Finn", position: { x: 88, y: 64, z: 2 } }] };
  if (kind === "give") runtime.containers = [chestAt(60, { usedSlots: 1, items: [own] })];
  await relations.trades.onDecision({ action: "accept", give: [{ item: "cobblestone", count: 5 }], get: [{ item: own.item, count: 10 }], first: "them" }, "Theo", runtime.snapshot);
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "oak_log", dropped: 4 }], recipient: { collected: true, collectedCount: 4 }, effect: () => runtime.addItem("oak_log", -4) });
  await ayla.tick();
  const take = runtime.succeedEffects.use_container!;
  const status = runtime.status.bind(runtime);
  let seen = false;
  runtime.succeedEffects.use_container = (input) => { take(input); if (paid > 0) runtime.addItem(own.item, paid); seen = true; };
  runtime.status = async () => { if (seen) { seen = false; await ayla.tick(); } return status(); }; // a tick reads the bag before the hand-off does
  const end = await relations.runHandoff(handoff, ayla.context());
  await ayla.tick();
  await ayla.tick();
  return { end: end.outcome, received: relations.book.get("Theo")?.trades.at(-1)?.received ?? [] };
}

for (const kind of ["fetch", "give"] as const) {
  const item = kind === "fetch" ? "bread" : "oak_log";
  test(`what a ${kind} takes out of her own chest pays no trade that is owed the same item; what the partner of that trade pays meanwhile does`, async () => {
    assert.deepEqual(await paidDuring(kind, 0), { end: "done", received: [] });
    assert.deepEqual(await paidDuring(kind, 5), { end: "done", received: [{ item, count: 5 }] });
  });
}

type Ayla = ReturnType<typeof character>;

/** Finn's bread lies in Ayla's chest, her own side is given, and her fetch is on her stack. */
async function fetching(): Promise<Ayla> {
  const { ayla, run } = await walkedOff([chestAt(60)]);
  await run();
  await ayla.tick();
  await handsOver(ayla);
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 1);
  return ayla;
}

const runFetch = (ayla: Ayla, o: { readonly signal?: AbortSignal; readonly keptBelow?: () => boolean } = {}) =>
  ayla.relations.runHandoff(fetchOf(ayla.handoffs).at(-1)!, ayla.context(o.signal), o.keptBelow === undefined ? {} : { keptBelow: o.keptBelow });

for (const { how, ends, outcome, taken } of [
  { how: "the reflex cuts", outcome: "dropped", taken: 5, ends: async (ayla: Ayla) => {
    ayla.runtime.failNext.use_container = { error: "[HOSTILE_CONTACT] fight response for skeleton at 1,64,0 (6 blocks).", status: "cancelled" };
    return (await runFetch(ayla)).outcome;
  } },
  { how: "a stop ends", outcome: "dropped", taken: 5, ends: async (ayla: Ayla) => {
    const stop = new AbortController();
    ayla.runtime.failNext.use_container = { error: "cancelled by caller", status: "cancelled", effect: () => stop.abort() };
    return (await runFetch(ayla, { signal: stop.signal })).outcome;
  } },
  { how: "the lost connection cuts", outcome: "dropped", taken: 5, ends: async (ayla: Ayla) => {
    ayla.runtime.failNext.use_container = { error: "[MINECRAFT_DISCONNECTED] Minecraft connection ended: socketClosed" };
    return (await runFetch(ayla)).outcome;
  } },
  { how: "gone from the agent's stack before it ran", outcome: "dropped", taken: 5, ends: async (ayla: Ayla) => {
    ayla.relations.trades.reconcileHandoffs(new Set());
    return "dropped";
  } },
  { how: "that finds no way to the chest", outcome: "failed", taken: 3, ends: async (ayla: Ayla) => {
    ayla.runtime.failNext.use_container = { error: "[CONTAINER_UNREACHABLE] no path" };
    return (await runFetch(ayla)).outcome;
  } },
] as const) {
  test(`a fetch ${how} is taken again after the retake wait, ${taken === 3 ? "three times at the most" : "with no try counted"}`, async () => {
    const ayla = await fetching();
    for (let n = 1; n < 5; n += 1) {
      assert.equal(await ends(ayla), outcome);
      ayla.clock.now += 29_999;
      await ayla.tick();
      assert.equal(fetchOf(ayla.handoffs).length, Math.min(n, taken), "not before 30 s");
      ayla.clock.now += 1;
      await ayla.tick();
      assert.equal(fetchOf(ayla.handoffs).length, Math.min(n + 1, taken));
    }
  });
}

for (const { how, ends, outcome, taken } of [
  { how: "cut before it took any", outcome: "dropped", taken: 0, ends: { error: "preempted by the combat reflex", status: "cancelled" } },
  { how: "that finds no way", outcome: "failed", taken: 0, ends: { error: "[CONTAINER_UNREACHABLE] no path" } },
  { how: "cut after 2 of 8", outcome: "done", taken: 2, ends: { error: "preempted by the combat reflex", status: "cancelled" } },
] as const) {
  for (const when of ["on the way to the chest", "at the chest"] as const) {
    if (taken > 0 && when === "on the way to the chest") continue;
    test(`3 more bread handed to her during a fetch ${how}, ${when}: they are not what came out of the chest`, async () => {
      const ayla = await fetching();
      ayla.runtime.containers = [chestAt(60, { items: bread })];
      const cut = { ...ends, effect: () => {
        ayla.runtime.addItem("bread", 3 + taken);
        ayla.runtime.containers = [chestAt(60, { items: [{ item: "bread", count: 8 - taken }] })];
      } };
      const submit = ayla.runtime.submit.bind(ayla.runtime);
      ayla.runtime.submit = async (tool, input) => {
        if (input.operation === (when === "at the chest" ? "withdraw" : "inspect")) ayla.runtime.failNext.use_container = cut;
        return submit(tool, input);
      };
      const end = await runFetch(ayla);
      assert.equal(end.outcome, outcome, end.detail);
      if (taken > 0) assert.match(end.detail, /^took 2 bread from the container/u);
    });
  }
}

test("a fetch cut every time is given up once the pay-back time since the deposit was told has run: the bread stays in her chest", async () => {
  const ayla = await fetching();
  const minutes = testPersona().settings.relations.payBackMinutes;
  let runs = 0;
  for (; fetchOf(ayla.handoffs).length > runs && runs < 100; runs += 1) {
    ayla.runtime.failNext.use_container = { error: "preempted by the combat reflex", status: "cancelled" };
    assert.equal((await runFetch(ayla)).outcome, "dropped");
    ayla.clock.now += 30_000;
    await ayla.tick();
  }
  assert.equal(runs, minutes * 2 + 1, "every 30 s, the last one at the end of that time");
  assert.deepEqual(ayla.lines.filter((line) => /gave up/u.test(line)), ["trade: gave up fetching 8 bread left in my chest at 60 64 0: they stay there"]);
  assert.equal(ayla.relations.trades.busy(), false);
});

test("a fetch whose bag cannot be read after the withdrawal is done all the same: the chest said what it gave", async () => {
  const ayla = await fetching();
  const moves = ayla.runtime.succeedEffects.use_container!;
  ayla.runtime.succeedEffects.use_container = (input) => {
    moves(input);
    ayla.runtime.status = async () => { throw new Error("socket closed"); };
  };
  assert.equal((await runFetch(ayla)).outcome, "done");
});

test("a fetch stopped once the items came out is done: taken again it would take her own from the chest", async () => {
  const ayla = await fetching();
  const stop = new AbortController();
  const moves = ayla.runtime.succeedEffects.use_container!;
  ayla.runtime.succeedEffects.use_container = (input) => { moves(input); stop.abort(); };
  assert.equal((await runFetch(ayla, { signal: stop.signal })).outcome, "done");
  ayla.clock.now += 60_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 1);
});

test("a fetch the body goes down under stays the running one, for the work loop to run again; any other error is a failed try", async () => {
  const ayla = await fetching();
  const status = ayla.runtime.status.bind(ayla.runtime);
  const throwsOnce = (error: Error) => { ayla.runtime.status = async () => { ayla.runtime.status = status; throw error; }; };
  throwsOnce(new BodyDown({ at: new Date(0).toISOString(), attempt: 1, of: 6 }, new Error("[RUNTIME_UNRESPONSIVE] no heartbeat")));
  await assert.rejects(runFetch(ayla), BodyDown);
  ayla.clock.now += 120_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 1);
  throwsOnce(new Error("socket closed"));
  assert.deepEqual(await runFetch(ayla), { outcome: "failed", detail: "socket closed" });
  ayla.clock.now += 30_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 2);
});

test("a fetch kept below a situation stays the running one until the stack lets it go", async () => {
  const ayla = await fetching();
  ayla.runtime.failNext.use_container = { error: "cancelled by caller", status: "cancelled" };
  assert.equal((await runFetch(ayla, { keptBelow: () => true })).outcome, "dropped");
  ayla.clock.now += 120_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 1, "not asked for a second time while it is kept");
  ayla.relations.trades.reconcileHandoffs(new Set()); // a player's stop cleared the stack
  ayla.clock.now += 30_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 2, "then it is asked for again");
  assert.equal((await runFetch(ayla)).outcome, "done");
});

/**
 * One deposit straight into `leaveInChest`: a bag of `bag`; the chest the partner names is `box`, at 60 64 0, which this bot
 * has seen open (its look is the record) and which is in none of my own lists: a partner's chest is not mine to list.
 */
function depositRig(bag: ItemCount[], box: Chest = chestAt(60)) {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, players: [], inventory: bag.map(({ item, count }) => ({ name: item, count })) };
  runtime.observedChests = [box];
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as Moved) runtime.addItem(item, input.operation === "deposit" ? -count : count);
  };
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "Finn" };
  const credited: ItemCount[] = [];
  const told: { at: Position; items: readonly ItemCount[] }[] = [];
  const chest: ChestOfPartner = { find: async () => ({ x: 60, y: 64, z: 0 }), left: (at, items) => void told.push({ at, items }) };
  const operations = () => runtime.submitted.filter((call) => call.tool === "use_container").map((call) => call.input.operation);
  return { runtime, context, chest, box, credited, told, operations, credit: (entry: ItemCount) => void credited.push(entry) };
}

/** Runs `on` with each submit of `operation`'s use_container, before the submit goes on. */
function whenSubmitted(runtime: FakeRuntime, operation: string, on: () => void): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    if (tool === "use_container" && input.operation === operation) on();
    return submit(tool, input);
  };
}

/**
 * A deposit of 8 cut with no transfers in its answer. The chest is seen with `held` bread before and `after` when it is cut
 * (null: unchanged), the bag loses `lost`, and `fails` says which contents reads throw: what is credited and told comes from
 * the chest while both reads answer, else from the bag; never more than asked.
 */
const CUT_DEPOSITS: readonly { name: string; held: number; after: number | null; lost: number; fails?: (read: number) => boolean; credited: number }[] = [
  { name: "a reflex used the whole side, nothing in the chest: nothing, though the bag lost it", held: 0, after: null, lost: 8, credited: 0 },
  { name: "6 of 8 moved: the chest's 6, not the bag's 8", held: 0, after: 6, lost: 8, credited: 6 },
  { name: "no contents seen both ways: the bag's difference", held: 0, after: null, lost: 6, fails: () => true, credited: 6 },
  { name: "the chest unread before it: the bag's difference", held: 0, after: null, lost: 6, fails: (read) => read === 1, credited: 6 },
  { name: "3 bread in the chest before, 9 after: 6", held: 3, after: 9, lost: 0, credited: 6 },
  { name: "10 more in the chest than before: the 8 asked", held: 0, after: 10, lost: 0, credited: 8 },
  { name: "5 before and 5 after: nothing", held: 5, after: 5, lost: 0, credited: 0 },
];
for (const { name, held, after, lost, fails, credited } of CUT_DEPOSITS) {
  test(`a deposit cut with no transfers, ${name} is credited and told`, async () => {
    const holding = (count: number): Chest => chestAt(60, { items: count > 0 ? [{ item: "bread", count }] : [] });
    const d = depositRig(bread, holding(held));
    const read = d.runtime.queryBotData.bind(d.runtime);
    let reads = 0;
    d.runtime.queryBotData = async (sql) => { reads += 1; if (fails?.(reads) === true) throw new Error("no answer"); return read(sql); };
    whenSubmitted(d.runtime, "deposit", () => { d.runtime.failNext.use_container = { error: "preempted by the combat reflex", status: "cancelled", effect: () => {
      d.runtime.addItem("bread", -lost);
      if (after !== null) d.runtime.observedChests = [holding(after)];
    } }; });
    const end = await leaveInChest(d.context, "Ayla", bread, d.chest, { known: null, credit: d.credit });
    const counted = credited === 0 ? [] : [{ item: "bread", count: credited }];
    assert.equal((end as ChestResult).status, credited === 8 ? "done" : "failed");
    assert.deepEqual([d.credited, d.told], [counted, counted.length === 0 ? [] : [{ at: { x: 60, y: 64, z: 0 }, items: counted }]]);
  });
}

test("a deposit refused at its submit moved nothing: nothing credited, though the bag lost the side", async () => {
  const d = depositRig(bread);
  whenSubmitted(d.runtime, "deposit", () => {
    d.runtime.refuseNext = { state: "refused", code: "CONTAINER_BUSY", error: "the bot is busy with a reflex", activeActionId: null, unretrievedActionId: null };
    d.runtime.addItem("bread", -8);
  });
  const end = await leaveInChest(d.context, "Ayla", bread, d.chest, { known: null, credit: d.credit });
  assert.equal((end as ChestResult).status, "failed");
  assert.deepEqual([d.credited, d.told], [[], []]);
});

test("a stop while the deposit runs: what had gone in is credited and told, and the step ends stopped", async () => {
  const d = depositRig(bread);
  const stop = new AbortController();
  whenSubmitted(d.runtime, "deposit", () => { d.runtime.failNext.use_container = { error: "cancelled by caller", status: "cancelled", effect: () => {
    d.runtime.addItem("bread", -5);
    d.runtime.observedChests = [chestAt(60, { items: [{ item: "bread", count: 5 }] })];
    stop.abort();
  } }; });
  const end = await leaveInChest({ ...d.context, signal: stop.signal }, "Ayla", bread, d.chest, { known: null, credit: d.credit });
  assert.deepEqual(end, { status: "stopped" });
  assert.deepEqual([d.credited, d.told.map(({ items }) => items)], [[{ item: "bread", count: 5 }], [[{ item: "bread", count: 5 }]]]);
});

test("a stop before the deposit is sent: nothing credited, though the chest cannot be read and the bag dropped", async () => {
  const d = depositRig(bread);
  const stop = new AbortController();
  d.runtime.queryBotData = async () => { d.runtime.addItem("bread", -8); stop.abort(); throw new Error("no answer"); };
  const end = await leaveInChest({ ...d.context, signal: stop.signal }, "Ayla", bread, d.chest, { known: null, credit: d.credit });
  assert.deepEqual(end, { status: "stopped" });
  assert.deepEqual([d.credited, d.operations()], [[], ["inspect"]]);
});

test("a partner who comes into view by the end of the look, not during it: in_view, and nothing is deposited", async () => {
  const d = depositRig(bread);
  whenSubmitted(d.runtime, "inspect", () => {
    d.runtime.succeedNext.use_container = { result: { container: { operation: "inspect" } }, effect: () => { d.runtime.snapshot = { ...d.runtime.snapshot, players: [{ username: "Ayla", position: { x: 2, y: 64, z: 0 } }] }; } };
  });
  assert.equal(await leaveInChest(d.context, "Ayla", bread, d.chest, { known: null, credit: d.credit }), "in_view");
  assert.deepEqual(d.operations(), ["inspect"]);
  assert.deepEqual(d.credited, []);
});

/** A deposit that answers: its transfers are credited, whatever the bag or a later read does; never more than was asked. */
const ANSWERED_DEPOSITS: readonly { name: string; side: number; arrange: (runtime: FakeRuntime) => void }[] = [
  { name: "9 transferred of 8 asked", side: 8, arrange: (runtime) => whenSubmitted(runtime, "deposit", () => {
    runtime.succeedNext.use_container = { result: transfersOf([{ item: "bread", requested: 8, transferred: 9 }]), effect: () => runtime.addItem("bread", -8) };
  }) },
  { name: "2 picked up on the way of 10 deposited", side: 10, arrange: (runtime) => whenSubmitted(runtime, "deposit", () => runtime.addItem("bread", 2)) },
  { name: "a status read that throws after the answer (none is made)", side: 8, arrange: (runtime) => {
    const moves = runtime.succeedEffects.use_container!;
    runtime.succeedEffects.use_container = (input) => {
      moves(input);
      if (input.operation === "deposit") runtime.status = async () => { throw new Error("socket closed"); };
    };
  } },
];
for (const { name, side, arrange } of ANSWERED_DEPOSITS) {
  test(`a deposit answered with its transfers, ${name}: the side is credited, done`, async () => {
    const items: ItemCount[] = [{ item: "bread", count: side }];
    const d = depositRig(items);
    arrange(d.runtime);
    const end = await leaveInChest(d.context, "Ayla", items, d.chest, { known: null, credit: d.credit });
    assert.deepEqual([(end as ChestResult).status, d.credited], ["done", items]);
  });
}

test("the trade ends during the look: nothing given, nothing deposited", async () => {
  const d = depositRig(bread);
  const closed = new AbortController();
  const submit = d.runtime.submit.bind(d.runtime);
  d.runtime.submit = async (tool, input) => {
    if (input.operation === "inspect") closed.abort();
    return submit(tool, input);
  };
  const end = await leaveInChest(d.context, "Ayla", bread, d.chest, { known: null, credit: d.credit, closed: closed.signal });
  assert.deepEqual(end, { status: "failed", detail: "the trade is over: nothing given" });
  assert.deepEqual(d.operations(), ["inspect"]);
});
