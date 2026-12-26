// A side of a trade left in the partner's own chest when the partner walked off (private ticket #27): Finn owes Ayla 8 bread and cannot see her.
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import { BodyDown } from "../body-down.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { plotRow } from "../village/village-fixtures.test.ts";
import { AgentRelations } from "./agent-relations.ts";
import { TradeBoard } from "./board.ts";
import type { Handoff } from "./handoff.ts";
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
    for (const { item_name: item, count } of input.items as Moved) runtime.addItem(item, input.operation === "deposit" ? -Math.min(count, o.keeps ?? count) : count);
  };
  const handoffs: Handoff[] = [];
  const lines: string[] = [];
  const relations = new AgentRelations({
    persona: { ...testPersona(), username: name }, mind: scriptedMind().mind, runtime, body: new Body(runtime, () => undefined), takeHandoff: (h) => void handoffs.push(h), isAgent: () => true, lacks: () => [],
    journal: () => undefined, log: (line) => lines.push(line), board, hearingRange: 32, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, monotonic: () => clock.now,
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
  assert.deepEqual(finn.calls("use_container"), [{ operation: "deposit", x: 60, y: 64, z: 0, items: [{ item_name: "bread", count: 8 }] }]);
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
  assert.deepEqual(ayla.calls("use_container"), [{ operation: "withdraw", x: 60, y: 64, z: 0, items: [{ item_name: "bread", count: 8 }] }]);
  ayla.clock.now += 120_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 1, "fetched once");
  assert.deepEqual(ayla.trade().received, bread, "what she fetched is not counted a second time");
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
  assert.equal(finn.calls("use_container").length, 1);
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
  assert.deepEqual(finn.calls("use_container").map((c) => c.x), [64]);
});

test("a partner's chest in the village warehouse is not named for its payment: its own chest is", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(64), chestAt(30)]);
  ayla.runtime.areas.push(plotRow(60, "warehouse", { x: 30, y: 64, z: 0 }, "Ayla", { village: true }));
  await run();
  assert.deepEqual(finn.calls("use_container").map((c) => c.x), [64]);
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

test("a fetch that was stopped is taken again after the retake wait, three times at the most", async () => {
  const { ayla, run } = await walkedOff([chestAt(60)]);
  await run();
  await ayla.tick();
  await handsOver(ayla);
  await ayla.tick();
  for (const taken of [1, 2]) {
    ayla.relations.trades.reconcileHandoffs(new Set()); // gone from the agent's stack
    ayla.clock.now += 29_999;
    await ayla.tick();
    assert.equal(fetchOf(ayla.handoffs).length, taken, "not before 30 s");
    ayla.clock.now += 1;
    await ayla.tick();
    assert.equal(fetchOf(ayla.handoffs).length, taken + 1);
  }
  ayla.relations.trades.reconcileHandoffs(new Set());
  ayla.clock.now += 60_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 3, "then the items stay in her chest");
});
