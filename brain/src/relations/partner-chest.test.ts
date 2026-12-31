// A side of a trade left in the partner's own chest when the partner walked off (private ticket #27): Finn owes Ayla 8 bread and cannot see her.
import assert from "node:assert/strict";
import test from "node:test";
import { BodyDown } from "../body-down.ts";
import { Body } from "../body.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { atNextDeposit, partialDeposits, transfersOf, whenSubmitted } from "../testing-containers.ts";
import { plotRow } from "../village/village-fixtures.test.ts";
import { TradeBoard } from "./board.ts";
import type { Handoff } from "./handoff.ts";
import { bread, character, type Chest, chestAt, logs, walkedOff } from "./partner-chest-fixtures.test.ts";
import { type ChestOfPartner, type ChestResult, leaveInChest, type UnansweredDeposit } from "./partner-chest.ts";
import { agreed, BREAD, look, spotAt, tradeOf } from "./trade-pair-fixtures.test.ts";
import type { ItemCount } from "./types.ts";

type Moved = { item_name: string; count: number }[];

/** The look a give takes into the partner's chest before it puts anything in it. */
const INSPECT = { operation: "inspect", x: 60, y: 64, z: 0 };

/** Ayla meets Finn again and hands her logs over. */
async function handsOver(ayla: Awaited<ReturnType<typeof walkedOff>>["ayla"]) {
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
  assert.equal(ayla.runtime.chestAccesses.length, 0, "her own chest needs no grant");
  const fetched = await ayla.relations.runHandoff(fetch, ayla.context());
  assert.equal(fetched.outcome, "done", fetched.detail);
  assert.deepEqual(ayla.calls("use_container"), [{ operation: "inspect", x: 60, y: 64, z: 0 }, { operation: "withdraw", x: 60, y: 64, z: 0, items: [{ item_name: "bread", count: 8 }] }]);
  ayla.clock.now += 120_000;
  await ayla.tick();
  assert.equal(fetchOf(ayla.handoffs).length, 1, "fetched once");
  assert.deepEqual(ayla.trade().received, bread, "what she fetched is not counted a second time");
});

test("the partner naming its chest is its yes: the giver holds a grant to put exactly its side there while it leaves it, and none after", async () => {
  const granted = { operation: "grant", kind: "put", owner: "Ayla", items: bread, minutes: 10 };
  const ended = { operation: "revoke", kind: "put", owner: "Ayla" };
  for (const refused of [false, true]) {
    const { finn, run } = await walkedOff([chestAt(60)]);
    const during: unknown[] = [];
    const move = finn.runtime.succeedEffects.use_container!;
    finn.runtime.succeedEffects.use_container = (input) => { during.push(...finn.runtime.chestAccesses); move(input); };
    if (refused) atNextDeposit(finn.runtime, () => { finn.runtime.failures.use_container = "[ACTION_FAILED] the chest has no more room"; });
    await run();
    if (!refused) assert.deepEqual(during, [granted]);
    assert.deepEqual(finn.runtime.chestAccesses, [granted, ended], `refused: ${refused}`);
  }
});

test("a side that names an item twice is one entry of the grant, which names each item once", async () => {
  const { finn, run } = await walkedOff([chestAt(60)], { give: [{ item: "bread", count: 5 }, { item: "bread", count: 3 }] });
  const end = await run();
  assert.equal(end.outcome, "done", end.detail);
  assert.deepEqual(finn.runtime.chestAccesses[0], { operation: "grant", kind: "put", owner: "Ayla", items: bread, minutes: 10 });
  assert.deepEqual(finn.calls("use_container"), [INSPECT, { operation: "deposit", x: 60, y: 64, z: 0, items: [{ item_name: "bread", count: 8 }] }]);
});

test("a put grant that cannot be written or taken back never keeps the deposit from being sent, an unwritten one is logged with why, and a deposit that throws still ends its grant", async () => {
  for (const fault of ["grant", "refused grant", "deposit", "revoke"] as const) {
    const { finn, run } = await walkedOff([chestAt(60)]);
    const move = finn.runtime.succeedEffects.use_container!;
    finn.runtime.succeedEffects.use_container = (input) => {
      if (fault === "deposit") throw new Error("the connection was lost");
      move(input);
      if (fault === "revoke") finn.runtime.chestAccessFails.push("the bot database is locked");
    };
    if (fault === "grant") finn.runtime.chestAccessFails.push("the bot database is locked");
    if (fault === "refused grant") finn.runtime.chestAccessRefusal = "items: each item is named once";
    const end = await run().then((done) => done.outcome, () => "threw");
    assert.deepEqual(finn.runtime.chestAccesses.map((access) => access.operation), ["grant", "revoke"], fault);
    // Ayla's chest is claimed as hers: with no grant written it refuses the put that is sent all the same.
    if (fault !== "deposit") assert.equal(end, fault === "revoke" ? "done" : "failed", fault);
    assert.equal(finn.calls("use_container").filter((call) => call.operation === "deposit").length, 1, fault);
    const why = fault === "grant" ? "the bot database is locked" : fault === "refused grant" ? "items: each item is named once" : undefined;
    if (why !== undefined) assert.ok(finn.lines.some((line) => line.includes("Ayla's chest may refuse my side") && line.includes(why)), `${fault}: ${finn.lines.join("\n")}`);
  }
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

/** The runtime's answer to a deposit under a put grant that a reflex cut and it resumed: refused, the leave set aside still used. */
const PUT_CUT = `[CONTAINER_PUT_CUT] a reflex cut in on this deposit, and the leave it had set aside stays used: the chest at 60 64 0 is "Ayla"'s, not yours: nothing is put in it or sorted`;

// The runtime refuses the resumed attempt with what had gone in: as transfers when the put grant refuses the rest, as
// `alreadyPut` when anything else does (the grant with nothing gone in, the route). The hunger reflex that cut it then ate
// 2 of the bread: the bag's drop is not what went in.
const NOTHING_PUT = { alreadyPut: [] };
const ONE_PUT = { alreadyPut: [{ item: "bread", transferred: 1 }] };
const ROUTE_CUT = "[CONTAINER_PUT_CUT] a reflex cut in on this deposit: [CONTAINER_UNREACHABLE] Pathfinder could not reach the container: no path.";
for (const [when, error, status, moved, result] of [
  ["after 1 of the 8 went in", PUT_CUT, "partial", 1, transfersOf([{ item: "bread", requested: 8, transferred: 1 }])],
  ["before its first click", PUT_CUT, "failed", 0, NOTHING_PUT],
  ["after 1 of the 8 went in and then found no way back", ROUTE_CUT, "failed", 1, ONE_PUT],
] as const) {
  test(`a chest deposit a reflex cut ${when} counts no try: the retake gives the rest under a fresh grant, and the 8 are counted once`, async () => {
    const { finn, ayla, run } = await walkedOff([chestAt(60)]);
    finn.runtime.addItem("bread", 4);
    // Two cuts in a row: counted as tries they would end the trade.
    for (let cut = 0; cut < 2; cut += 1) {
      const gone = cut === 0 ? moved : 0;
      atNextDeposit(finn.runtime, () => { finn.runtime.failNext.use_container = { error, status, result: cut === 0 ? result : NOTHING_PUT, effect: () => finn.runtime.addItem("bread", -(gone + 2)) }; });
      const end = await run();
      assert.deepEqual([end.outcome, end.cut], ["dropped", true], end.detail);
    }
    assert.notEqual(finn.trade().state, "failed");

    const end = await run();

    assert.equal(end.outcome, "done", end.detail);
    const rest = [{ item: "bread", count: 8 - moved }];
    assert.deepEqual(finn.calls("use_container").at(-1), { operation: "deposit", x: 60, y: 64, z: 0, items: [{ item_name: "bread", count: 8 - moved }] });
    assert.deepEqual(finn.runtime.chestAccesses.filter((access) => access.operation === "grant").at(-1), { operation: "grant", kind: "put", owner: "Ayla", items: rest, minutes: 10 });
    assert.deepEqual(ayla.trade().received, bread, "what went in is counted once");
    assert.equal(finn.trade().state, "i_gave");
  });
}

/** A deposit whose last click the server did not answer: the runtime says all 8 went in, on the bot's own prediction. */
const UNANSWERED = {
  error: "[CONTAINER_COUNT_UNCONFIRMED] the server did not answer the last click, so what moved may differ from these counts: check what you carry before moving more.",
  status: "partial",
  result: transfersOf([{ item: "bread", requested: 8, transferred: 8 }]),
} as const;

/** Scripts an unanswered deposit: the bag shows the client's guess until the chest is opened again, `wentIn` of the 8 having really gone in. */
function unanswered(finn: Awaited<ReturnType<typeof walkedOff>>["finn"], wentIn: number) {
  atNextDeposit(finn.runtime, () => {
    finn.runtime.failNext.use_container = { ...UNANSWERED, effect: () => finn.runtime.addItem("bread", -8) };
    finn.runtime.succeedNext.use_container = { result: { container: { operation: "inspect" } }, effect: () => finn.runtime.addItem("bread", 8 - wentIn) };
  });
}

/** Scripts a deposit that is not answered, with every look at the chest after it failing with `error`. */
function unansweredThen(finn: Awaited<ReturnType<typeof walkedOff>>["finn"], error: string) {
  atNextDeposit(finn.runtime, () => {
    finn.runtime.failNext.use_container = { ...UNANSWERED, effect: () => finn.runtime.addItem("bread", -8) };
    finn.runtime.failures.use_container = error;
  });
}

test("an unanswered deposit that never reached the chest is not counted: the bread stays due", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60)]);
  unanswered(finn, 0);

  const end = await run();

  assert.equal(end.outcome, "failed", end.detail);
  assert.deepEqual(ayla.trade().received, []);
  assert.deepEqual(finn.relations.trades.leftToGive(finn.trade().id), bread);
});

for (const [really, deposits] of [[8, 0], [0, 1]] as const) {
  test(`an unanswered deposit the server still gives no answer about counts no try and gives nothing more until my bag is read back (${really} had gone in)`, async () => {
    const { finn, ayla, run } = await walkedOff([chestAt(60)]);
    unansweredThen(finn, "[CONTAINER_OPEN_FAILED] no window");

    // Twice: counted as tries they would end the trade.
    for (const _ of [1, 2]) {
      const end = await run();
      assert.deepEqual([end.outcome, end.cut], ["dropped", true], end.detail);
    }
    assert.deepEqual(ayla.trade().received, []);
    assert.equal(finn.calls("use_container").filter((call) => call.operation === "deposit").length, 1, "nothing given again on a guess");

    delete finn.runtime.failures.use_container;
    finn.runtime.succeedNext.use_container = { result: { container: { operation: "inspect" } }, effect: () => finn.runtime.addItem("bread", 8 - really) };
    const end = await run();

    assert.equal(end.outcome, "done", end.detail);
    assert.equal(finn.calls("use_container").filter((call) => call.operation === "deposit").length, 1 + deposits, "given again only what never went in");
    assert.deepEqual(ayla.trade().received, bread, "paid once");
    assert.deepEqual(finn.calls("use_container")[2], INSPECT, "the chest is opened again, not guessed");
    assert.equal(finn.trade().state, "i_gave");
  });
}

// Chest broken or claimed since: the give must not wait for it for good.
test("an unanswered deposit whose chest cannot be looked into is counted from my bag at the third look, and the rest is given by hand", async () => {
  const { finn, run } = await walkedOff([chestAt(60)]);
  unansweredThen(finn, "[CONTAINER_NOT_PRESENT] The loaded target block is air");

  const first = await run();
  assert.deepEqual([first.outcome, first.cut], ["dropped", true], first.detail);
  assert.match(first.detail, /CONTAINER_NOT_PRESENT/u);
  finn.runtime.addItem("bread", 8); // none had gone in: the server's bag shows them again
  finn.setPartner({ x: 2, y: 64, z: 0 });
  const second = await run();
  assert.deepEqual([second.outcome, second.cut], ["dropped", true], second.detail);
  assert.equal(finn.calls("drop_item").length, 0, "nothing given before the third look");
  await run();

  assert.equal(finn.calls("drop_item").length, 1);
});

// A put can pass the grant (the chest's slot emptied under a click): my side is what I owe, and no more is told or counted.
test("a deposit that put more than my side tells the partner of my side only", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60)]);
  finn.runtime.addItem("bread", 56);
  atNextDeposit(finn.runtime, () => {
    finn.runtime.failNext.use_container = {
      error: "[CONTAINER_OVER_GRANT] you put 64 bread in", status: "partial", result: transfersOf([{ item: "bread", requested: 8, transferred: 64 }]), effect: () => finn.runtime.addItem("bread", -64),
    };
  });

  const end = await run();

  assert.equal(end.outcome, "done", end.detail);
  assert.match(end.detail, /^left 8 bread in/u);
  assert.deepEqual(ayla.trade().received, bread);
  await ayla.tick();
  await handsOver(ayla);
  await ayla.tick();
  assert.deepEqual(fetchOf(ayla.handoffs).map((fetch) => fetch.items), [bread]);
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

test("a partner's chest in the village warehouse is not named for its payment: its own chest is", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(64), chestAt(30)]);
  ayla.runtime.areas.push(plotRow(60, "warehouse", { x: 30, y: 64, z: 0 }, "Ayla", { village: true }));
  await run();
  assert.deepEqual(finn.calls("use_container").map((c) => c.x), [64, 64], "the look, then the deposit");
});

test("a partner in another dimension names no chest", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60, { dimension: "the_nether" })]);
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, dimension: "the_nether" };
  assert.equal((await run()).outcome, "failed");
  assert.equal(finn.calls("use_container").length, 0);
});

test("a chest that takes only a part: that part is counted on both sides, the rest stays due", async () => {
  const { finn, ayla, run } = await walkedOff([chestAt(60)]);
  // The chest fills up after 5: the runtime answers partial with its own count.
  partialDeposits(finn.runtime, 5);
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
  let waiting: UnansweredDeposit | undefined;
  const unanswered = { get: () => waiting, set: (deposit: UnansweredDeposit | undefined) => { waiting = deposit; } };
  const chest: ChestOfPartner = { find: async () => ({ x: 60, y: 64, z: 0 }), left: (at, items) => void told.push({ at, items }), unanswered };
  const operations = () => runtime.submitted.filter((call) => call.tool === "use_container").map((call) => call.input.operation);
  return { runtime, context, chest, box, credited, told, operations, credit: (entry: ItemCount) => void credited.push(entry) };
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
