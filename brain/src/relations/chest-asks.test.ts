// The owner's side of the chest board's asks: what is left of a loan in its chat call, the ask it is told it may not lend for
// (plan 2026-12-26-collab-share-and-lend Task 5b) and the reports of its chests it writes (plan 2026-12-23-collab-s2a-chests
// Task 11b). The asker's side runs through `agent-relations.test.ts`.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime, untrustingPersona } from "../testing.ts";
import { plotRow } from "../village/village-fixtures.test.ts";
import { ChestAsks, type ChestAsksDeps } from "./chest-asks.ts";
import { ChestBoard, type ChestReport, type LendNo } from "./chest-board.ts";
import type { ItemCount } from "./types.ts";
import { LendShares, type LendSharesDeps } from "./lend-share.ts";
import { chestLines } from "./chest-chat-lines.ts";

const THREE_BREAD = [{ item: "bread", count: 3 }];

/** Theo's side of a chest board where Ayla may ask him: what his chat call is told, and what he writes of his chests. */
function ownerOf(extra: (board: ChestBoard, now: () => number) => Partial<ChestAsksDeps> = () => ({})) {
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Ayla");
  chestBoard.join("Theo");
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const time = { at: 1_000_000 };
  const now = () => time.at;
  const chests = new ChestAsks({ self: "Theo", board: chestBoard, runtime, grantMinutes: 10, strangerMinutes: 30, now, isOnline: () => true, score: async () => {}, log: (line) => logs.push(line), ...extra(chestBoard, now) });
  const lentOpen = async () => (await chests.shown("Ayla", runtime.snapshot)).facts?.lentOpen?.list;
  return { chestBoard, runtime, logs, time, chests, lentOpen };
}

/**
 * Theo, who rates Ayla `rates.score` (a test may move it), with `held` bread in the one chest he knows. `ask` posts her ask
 * for 3 bread and shows it to his chat call. `free`: what no deal of his keeps of each item.
 */
function lendingTheo(score: number, held: number, { member = false, free, friendTake }: { readonly member?: boolean; readonly free?: number; readonly friendTake?: number } = {}) {
  // `free`: a test may change it, to one count for every item or one an item (0 for an item it leaves out).
  const rates: { score: number; free: number | Readonly<Record<string, number>> | undefined } = { score, free };
  const { settings } = untrustingPersona();
  const { score: scoring } = settings.relations;
  const take = friendTake === undefined ? scoring.take : { ...scoring.take, atFriend: friendTake, atTop: friendTake };
  const persona: LendSharesDeps["persona"] = { ...untrustingPersona(), username: "Theo", settings: { ...settings, relations: { ...settings.relations, score: { ...scoring, take } } } };
  const h = ownerOf((board, now) => ({
    shares: new LendShares({ persona, board, now, rating: () => rates.score, memberOf: () => member, tally: () => null }),
    freeOf: () => (item) => ({ free: typeof rates.free === "object" ? rates.free[item] ?? 0 : rates.free ?? Infinity }),
  }));
  h.runtime.containers = held > 0 ? [breadChest(5, held)] : [];
  const ask = (items: readonly ItemCount[] = THREE_BREAD) => {
    h.chestBoard.post({ owner: "Theo", asker: "Ayla", items, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
    return h.chests.shown("Ayla", h.runtime.snapshot);
  };
  const answer = () => h.chestBoard.ask("Theo", "Ayla")?.answer;
  return { ...h, rates, ask, answer };
}

const OUTSIDER_LINE = `"Ayla" asks for 3 bread from your chests. They are no member of your village and not your friend: you do not lend to them. You may offer them a trade.`;
const BARRED_LINES: Record<LendNo, string> = {
  stranger: OUTSIDER_LINE,
  limit: `"Ayla" asks for 3 bread from your chests. You may lend them none of it for now.`,
  "none-known": `"Ayla" asks for 3 bread from your chests. You know of none of it in your chests, so you have none to lend them.`,
  "none-free": `"Ayla" asks for 3 bread from your chests. Your chests hold some, but all of it is owed in a trade or already lent, so you cannot lend it.`,
};

test("an ask my share lends nothing of is barred: the chat call is told why and is offered no yes", async () => {
  const rows: readonly { readonly score: number; readonly held: number; readonly free?: number; readonly friendTake?: number; readonly why: LendNo }[] = [
    { score: 0, held: 10, why: "stranger" },
    { score: 59, held: 10, why: "stranger" },
    // A share of 25 % of 3 bread is none.
    { score: 60, held: 3, why: "limit" },
    // A friend whose share the settings put at nothing is a friend all the same.
    { score: 60, held: 10, friendTake: 0, why: "limit" },
    { score: 60, held: 10, free: 0, why: "none-free" },
    { score: 0, held: 0, why: "none-known" },
    { score: 60, held: 0, why: "none-known" },
  ];
  for (const { score, held, free, friendTake, why } of rows) {
    const h = lendingTheo(score, held, { ...(free !== undefined && { free }), ...(friendTake !== undefined && { friendTake }) });
    const shown = await h.ask();
    assert.deepEqual(shown.facts, { barred: { list: THREE_BREAD, why } }, `${score} ${held} ${why}`);
    assert.equal(shown.ask, h.chestBoard.ask("Theo", "Ayla"), why);
    assert.equal(chestLines("Ayla", shown.facts), BARRED_LINES[why]);
  }
});

test("an ask a share lends some of, or a member's where no chest is known, is not barred: the call is asked", async () => {
  for (const { score, held, member } of [{ score: 60, held: 10, member: false }, { score: 0, held: 0, member: true }]) {
    const h = lendingTheo(score, held, { member });
    const facts = (await h.ask()).facts;
    assert.deepEqual([facts?.barred, facts?.asked?.list], [undefined, THREE_BREAD], `${score} ${held} ${member}`);
    h.chests.answerBarred("Ayla", h.chestBoard.ask("Theo", "Ayla"));
    assert.equal(h.answer(), null, "nothing is answered by code");
  }
});

test("a barred ask is answered no by code, with its why, once the chat call that was told so is made, and never yes", async () => {
  const h = lendingTheo(0, 10);
  const shown = await h.ask();
  h.chests.answerBarred("Ayla", shown.ask);
  assert.equal(h.answer(), null, "no call was made yet");
  h.chests.heard(shown.ask);
  h.chests.answerBarred("Ayla", shown.ask);
  assert.deepEqual(h.answer(), { lend: "no", why: "stranger" });
  assert.deepEqual(h.logs, ["answered Ayla's chest ask: no (stranger)"]);

  const again = await h.ask();
  h.chests.answer("Ayla", "yes", again.ask, h.runtime.snapshot);
  assert.deepEqual([h.answer(), h.chestBoard.loansTo("Ayla")], [{ lend: "no", why: "stranger" }, []]);
});

test("an ask no longer barred when it is shown again, or replaced since, gets no code answer", async () => {
  const friendNow = lendingTheo(0, 10);
  const first = await friendNow.ask();
  friendNow.chests.heard(first.ask);
  friendNow.rates.score = 60;
  await friendNow.chests.shown("Ayla", friendNow.runtime.snapshot);
  friendNow.chests.answerBarred("Ayla", first.ask);
  assert.equal(friendNow.answer(), null);

  const replaced = lendingTheo(0, 10);
  const old = await replaced.ask();
  replaced.chests.heard(old.ask);
  replaced.chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread!", postedAt: replaced.time.at, dimension: "overworld" });
  replaced.chests.answerBarred("Ayla", old.ask);
  assert.equal(replaced.answer(), null);
});

test("the asker scores a refused ask once, its ledger says why; a no that says none is known or free costs it nothing", async () => {
  // Each row: the code's why of the no (absent: the owner's own), and the ledger lines the asker writes for it.
  const rows: readonly (readonly [LendNo | undefined, readonly string[]])[] = [
    ["stranger", ["request_refused Theo: refused to lend you 3 bread: they lend only to their village and friends"]],
    ["limit", ["request_refused Theo: refused to lend you 3 bread: they may lend you none of it for now"]],
    ["none-known", []],
    ["none-free", []],
    [undefined, ["request_refused Theo: refused to lend you 3 bread"]],
  ];
  for (const [why, lines] of rows) {
    const scores: string[] = [];
    const h = ownerOf(() => ({ self: "Ayla", score: async (partner, kind, text) => { scores.push(`${kind} ${partner}: ${text}`); } }));
    h.chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
    h.chestBoard.answer("Theo", "Ayla", why === undefined ? { lend: "no" } : { lend: "no", why }, h.time.at);
    await h.chests.settle();
    await h.chests.settle();
    assert.deepEqual(scores, lines, String(why));
  }
});

test("a code no that says none is known or free costs the asker nothing when it lands after the deadline, before or after the asker looks; any other silence does", async () => {
  type Theo = ReturnType<typeof lendingTheo>;
  const barred = (h: Theo) => h.chests.answerBarred("Ayla", h.chestBoard.ask("Theo", "Ayla"));
  // Each row: Theo, his reply after the deadline, whether Ayla looked between the two, and whether his silence is scored.
  const rows: readonly { readonly name: string; readonly score?: number; readonly held: number; readonly member?: boolean; readonly free?: number; readonly lookFirst?: true; readonly reply?: (h: Theo, shown: Awaited<ReturnType<Theo["ask"]>>) => void; readonly scored: boolean }[] = [
    { name: "none known, she looks first", held: 0, lookFirst: true, reply: barred, scored: false },
    { name: "none known, the no lands first", held: 0, reply: barred, scored: false },
    { name: "none free, she looks first", score: 60, held: 10, free: 0, lookFirst: true, reply: barred, scored: false },
    {
      name: "a member's yes counted to none free, the no lands first",
      held: 10,
      member: true,
      reply: (h, shown) => {
        h.rates.free = 0;
        h.chests.answer("Ayla", "yes", shown.ask, h.runtime.snapshot);
      },
      scored: false,
    },
    { name: "a stranger's no, the no lands first", held: 10, reply: barred, scored: true },
    { name: "a stranger's no, she looks first", held: 10, lookFirst: true, reply: barred, scored: true },
    { name: "the owner's own no, landed first", held: 10, member: true, reply: (h, shown) => h.chests.answer("Ayla", "no", shown.ask, h.runtime.snapshot), scored: true },
    { name: "a member that knows of none never answers", held: 0, member: true, scored: true },
    // Offered no yes: its silence is for want of goods, as its no would be (review 2026-12-28).
    { name: "a member with all of it owed or lent never answers, she looks first", held: 10, member: true, free: 0, lookFirst: true, scored: false },
    { name: "a member with some of it free never answers", held: 10, member: true, free: 1, scored: true },
  ];
  for (const { name, score = 0, held, member = false, free, lookFirst, reply, scored } of rows) {
    const h = lendingTheo(score, held, { member, ...(free !== undefined && { free }) });
    const scores: string[] = [];
    const ayla = new ChestAsks({ self: "Ayla", board: h.chestBoard, runtime: new FakeRuntime(), grantMinutes: 10, now: () => h.time.at, isOnline: () => true, score: async (partner, kind) => { scores.push(`${kind} ${partner}`); }, log: () => {} });
    const shown = await h.ask();
    h.chests.heard(shown.ask);
    h.time.at += 2 * 60_000;
    if (lookFirst) await ayla.settle();
    reply?.(h, shown);
    await ayla.settle();
    assert.deepEqual(scores, scored ? ["request_ignored Theo"] : [], name);
  }
});

test("a member's no to an ask that offered no yes says none is free; where a yes was offered it is the owner's own no", async () => {
  // `free`: what no deal keeps of the 10 bread held. At 0 the call is told it cannot lend them.
  for (const { free, answered } of [{ free: 0, answered: { lend: "no", why: "none-free" } }, { free: 1, answered: { lend: "no" } }] as const) {
    const h = lendingTheo(0, 10, { member: true, free });
    const shown = await h.ask();
    h.chests.answer("Ayla", "no", shown.ask, h.runtime.snapshot);
    assert.deepEqual(h.answer(), answered, `${free} free`);
  }
});

test("a yes that lends nothing while some kind is free says the share is why for a friend, and none free for a member", async () => {
  const asked = [...THREE_BREAD, { item: "fish", count: 3 }];
  for (const { member, why } of [{ member: false, why: "limit" }, { member: true, why: "none-free" }] as const) {
    const h = lendingTheo(member ? 0 : 60, 0, { member });
    h.runtime.containers = [{ ...breadChest(5, 40), items: [{ item: "bread", count: 40 }, { item: "fish", count: 40 }] }];
    h.rates.free = { bread: 40 };
    const shown = await h.ask(asked);
    // What was shown is owed by now, and what was owed is free: no kind of the yes is left.
    h.rates.free = { fish: 40 };
    h.chests.answer("Ayla", "yes", shown.ask, h.runtime.snapshot);
    assert.deepEqual(h.answer(), { lend: "no", why }, `${member}`);
  }
});

test("the owner scores its asker's takes out of a loan once it is over: the share of the held stock taken, and the ledger says what was lent", async () => {
  // Each row: the asked items, what the owner held of them (absent: none counted), what was taken, and the one charge it makes.
  const rows: readonly { readonly items: readonly ItemCount[]; readonly held?: readonly ItemCount[]; readonly took: readonly ItemCount[]; readonly charge: readonly [number, string] }[] = [
    { items: THREE_BREAD, held: [{ item: "bread", count: 10 }], took: [{ item: "bread", count: 1 }], charge: [0.1, "you lent 1 bread"] },
    { items: THREE_BREAD, held: [{ item: "bread", count: 3 }], took: [{ item: "bread", count: 3 }], charge: [1, "you lent 3 bread"] },
    { items: THREE_BREAD, took: [{ item: "bread", count: 2 }], charge: [1, "you lent 2 bread"] },
    // The share is the largest of the kinds: fish all taken.
    { items: [...THREE_BREAD, { item: "fish", count: 2 }], held: [{ item: "bread", count: 10 }, { item: "fish", count: 2 }], took: [{ item: "bread", count: 1 }, { item: "fish", count: 2 }], charge: [1, "you lent 1 bread and 2 fish"] },
  ];
  for (const { items, held, took, charge } of rows) {
    const calls: (readonly unknown[])[] = [];
    const h = ownerOf(() => ({ stockGiven: (partner, share, what, tradeId, ledger) => { calls.push([partner, share, what, tradeId, ledger]); } }));
    h.chestBoard.post({ owner: "Theo", asker: "Ayla", items, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
    h.chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [], ...(held !== undefined && { held }) }, h.time.at);
    const loan = h.chestBoard.loansTo("Ayla")[0]!;
    h.chestBoard.took(loan, took);
    // A loan all taken is over at once; one with some left is charged by nothing while its grant runs.
    const allTaken = items.every(({ item, count }) => (took.find((taking) => taking.item === item)?.count ?? 0) >= count);
    await h.chests.settle();
    if (!allTaken) assert.deepEqual(calls, [], "a loan still open is charged by nothing");
    h.time.at += 10 * 60_000;
    await h.chests.settle();
    await h.chests.settle();
    assert.deepEqual(calls, [["Ayla", charge[0], charge[1].replace("you lent ", ""), `chest-loan:${loan.id}`, charge[1]]], JSON.stringify(took));
  }
});

test("the owner's open-grant line lists what is left of the loan, and there is none once it is all taken", async () => {
  const h = ownerOf();
  h.chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
  h.chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [] }, h.time.at);
  assert.deepEqual(await h.lentOpen(), THREE_BREAD);
  const loan = h.chestBoard.loansTo("Ayla")[0]!;
  h.chestBoard.took(loan, [{ item: "bread", count: 2 }]);
  assert.deepEqual(await h.lentOpen(), [{ item: "bread", count: 1 }]);
  h.chestBoard.took(loan, [{ item: "bread", count: 1 }]);
  assert.equal((await h.chests.shown("Ayla", h.runtime.snapshot)).facts, undefined);
});

/** A chest of Theo's knowledge at x=`x`, holding `bread`. */
const breadChest = (x: number, bread: number) => ({ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "bread", count: bread }] });

test("the warehouse's chests are not the owner's to lend; with the protected areas not read whole the ask is not shown", async () => {
  const h = ownerOf();
  h.runtime.containers = [breadChest(5, 10), breadChest(-30, 2)];
  h.runtime.areas.push(plotRow(60, "warehouse", { x: 5, y: 64, z: 0 }, "Theo", { village: true }));
  h.chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
  const held = async () => (await h.chests.shown("Ayla", h.runtime.snapshot)).facts?.asked?.held;
  assert.deepEqual(await held(), [{ item: "bread", count: 2 }]);
  h.runtime.readProtectedRegions = async () => ({ values: [], complete: false });
  assert.equal(await held(), undefined, "no chest is then sure to be no warehouse's");
  assert.equal(h.logs.filter((line) => line.includes("could not read my chests")).length, 1);
});

/** What Ayla saw in Theo's chest at x=`x`, `bread` of it left at `observedAt`. */
const sighting = (x: number, bread: number, observedAt = "2026-12-25T10:00:00.000Z"): ChestReport => ({
  by: "Ayla", dimension: "overworld", position: { x, y: 64, z: -3 }, blockName: "chest", slotCount: 27, contents: [{ slot: 0, item: "bread", count: bread }], observedAt,
});
const written = (report: ChestReport) => ({ operation: "report" as const, ...report });

test("the owner's next look writes what the asker saw; a send that throws is tried every 5 s until taken, logged once", async () => {
  const h = ownerOf();
  h.runtime.chestAccessFails.push("[RUNTIME_EXITED] gone", "[RUNTIME_EXITED] gone");
  h.chestBoard.report("Theo", sighting(10, 71));
  const sends = async (after: number) => { h.time.at += after; await h.chests.settle(); return h.runtime.chestAccesses.length; };
  assert.equal(await sends(0), 1);
  assert.equal(await sends(4_999), 1, "no second try inside 5 s");
  assert.equal(await sends(1), 2);
  assert.equal(await sends(5_000), 3, "taken");
  assert.equal(await sends(60_000), 3, "written once");
  assert.deepEqual(h.runtime.chestAccesses.at(-1), written(sighting(10, 71)));
  assert.equal(h.logs.filter((line) => line.includes("[RUNTIME_EXITED] gone")).length, 1);
});

test("a report the runtime refuses is logged and dropped", async () => {
  const h = ownerOf();
  h.runtime.chestAccessRefusal = "[ACTION_FAILED] no store";
  h.chestBoard.report("Theo", sighting(10, 71));
  await h.chests.settle();
  h.time.at += 60_000;
  await h.chests.settle();
  assert.equal(h.runtime.chestAccesses.length, 1);
  assert.equal(h.logs.filter((line) => line.includes("[ACTION_FAILED] no store")).length, 1);
});

test("a newer report of a chest replaces the one still unsent; another chest's is sent beside it", async () => {
  const h = ownerOf();
  h.runtime.chestAccessFails.push("[RUNTIME_EXITED] gone");
  h.chestBoard.report("Theo", sighting(10, 71));
  await h.chests.settle();
  const newer = sighting(10, 68, "2026-12-25T10:00:05.000Z");
  h.chestBoard.report("Theo", newer);
  h.chestBoard.report("Theo", sighting(20, 5));
  h.time.at += 5_000;
  await h.chests.settle();
  assert.deepEqual(h.runtime.chestAccesses, [written(sighting(10, 71)), written(newer), written(sighting(20, 5))]);
});

test("a report seen before the one still unsent, handed over after it, does not replace it", async () => {
  const h = ownerOf();
  h.runtime.chestAccessFails.push("[RUNTIME_EXITED] gone");
  const newer = sighting(10, 68, "2026-12-25T10:00:05.000Z");
  h.chestBoard.report("Theo", newer);
  await h.chests.settle();
  h.chestBoard.report("Theo", sighting(10, 71));
  h.time.at += 5_000;
  await h.chests.settle();
  assert.deepEqual(h.runtime.chestAccesses, [written(newer), written(newer)]);
});

const THREE_COBBLE = [{ item: "cobblestone", count: 3 }];
const PUT_GRANT_MS = 10 * 60_000;

/** A chest of Theo's knowledge at x=`x` with `usedSlots` of its 27 slots taken. */
const chestWith = (x: number, usedSlots: number) => ({ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots, items: [{ item: "bread", count: 1 }] });

/** Theo, who knows `chests`, with Ayla's ask to put 3 cobblestone posted and shown to his chat call; she is a stranger to him. */
async function askedToPut(chests: readonly ReturnType<typeof chestWith>[] = [chestWith(5, 3)]) {
  const h = lendingTheo(0, 0);
  h.runtime.containers = [...chests];
  h.chestBoard.post({ owner: "Theo", asker: "Ayla", op: "put", items: THREE_COBBLE, say: "Room?", postedAt: h.time.at, dimension: "overworld" });
  return { ...h, shown: await h.chests.shown("Ayla", h.runtime.snapshot) };
}

const PUT_QUESTION = `"Ayla" asks to put 3 cobblestone in your chest; 1 of your chests that you know has room. Answer "lend": "yes" to let them put it there, "lend": {"cobblestone": n} to take fewer, "lend": "no" to refuse; leave "lend" out to say nothing about it.`;

test("an ask to put is shown with the chests that have room, barred for nobody: a yes names those chests only and lends nothing", async () => {
  // A full chest (x=9) and the village warehouse's (x=-30) take nothing of the asker's.
  const h = await askedToPut([chestWith(5, 3), chestWith(9, 27), chestWith(-30, 0)]);
  h.runtime.areas.push(plotRow(60, "warehouse", { x: -30, y: 64, z: 0 }, "Theo", { village: true }));
  const shown = await h.chests.shown("Ayla", h.runtime.snapshot);
  assert.deepEqual(shown.facts, { asked: { list: THREE_COBBLE, held: [], rooms: 1 } });
  assert.equal(chestLines("Ayla", shown.facts), PUT_QUESTION);
  assert.equal(chestLines("Ayla", shown.facts, true), PUT_QUESTION.replace(`"lend": "yes" to let them put it there, "lend": {"cobblestone": n} to take fewer, `, ""), "a rolled no offers no yes");
  h.chests.heard(shown.ask);
  h.chests.answer("Ayla", "yes", shown.ask, h.runtime.snapshot);
  const answer = h.answer();
  assert.ok(answer?.lend === "yes");
  assert.deepEqual(answer.places.map(({ x, y, z }) => [x, y, z]), [[5, 64, 0]]);
  assert.deepEqual(h.chestBoard.loansBy("Theo", h.time.at, PUT_GRANT_MS), [], "no goods are lent");
  assert.equal(h.chestBoard.loansBy("Theo", h.time.at, PUT_GRANT_MS, "put").length, 1);
});

test("an ask to put counts the chests with room in its question, and says so when it knows of none", async () => {
  const two = await askedToPut([chestWith(5, 3), chestWith(6, 0)]);
  assert.match(chestLines("Ayla", two.shown.facts), /; 2 of your chests that you know have room\. /u);
  const none = await askedToPut([chestWith(9, 27)]);
  assert.match(chestLines("Ayla", none.shown.facts), /; you know of no chest of yours with room\. Answer "lend": "yes" /u);
});

test("a yes to a put counts nothing lent, out of its chests or in the takings, and a stop takes it back", async () => {
  const h = await askedToPut();
  h.chests.answer("Ayla", "yes", h.shown.ask, h.runtime.snapshot);
  const [loan] = h.chestBoard.loansTo("Ayla");
  assert.ok(loan);
  const row = { x: 5, y: 64, z: 0, blockName: "chest", item: "cobblestone", count: 8, distance: 5 };
  assert.deepEqual(h.chests.outOnLoan([row]), []);
  const OPEN = `You let "Ayla" put 3 cobblestone in your chests, not yet there: "lend": "stop" takes that back; leave "lend" out to keep it as it is.`;
  assert.equal(chestLines("Ayla", (await h.chests.shown("Ayla", h.runtime.snapshot)).facts), OPEN);
  h.chestBoard.took(loan, [{ item: "cobblestone", count: 1 }]);
  assert.match(chestLines("Ayla", (await h.chests.shown("Ayla", h.runtime.snapshot)).facts), /put 2 cobblestone in your chests/u);
  assert.deepEqual([h.chestBoard.takenFrom("Theo"), h.chestBoard.takeLent("Theo", h.time.at + PUT_GRANT_MS, PUT_GRANT_MS)], [[], []], "nothing is taken from Theo");
  h.chests.answer("Ayla", "stop", undefined, h.runtime.snapshot);
  assert.equal((await h.chests.shown("Ayla", h.runtime.snapshot)).facts, undefined);
  assert.deepEqual(h.chestBoard.loansBy("Theo", h.time.at, PUT_GRANT_MS, "put"), []);
});

test("an open loan and an open put leave of one bot are both said, and one stop ends both", async () => {
  const h = await askedToPut();
  h.chests.answer("Ayla", "yes", h.shown.ask, h.runtime.snapshot);
  h.chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
  h.chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [] }, h.time.at);
  const facts = (await h.chests.shown("Ayla", h.runtime.snapshot)).facts;
  assert.deepEqual([facts?.lentOpen?.list, facts?.putOpen?.list], [THREE_BREAD, THREE_COBBLE]);
  assert.match(chestLines("Ayla", facts), /You lent "Ayla" 3 bread[^\n]*\n[^\n]*put 3 cobblestone in your chests, not yet there: that "stop" takes this back too\./u);
  h.chests.answer("Ayla", "stop", undefined, h.runtime.snapshot);
  assert.equal((await h.chests.shown("Ayla", h.runtime.snapshot)).facts, undefined);
});
