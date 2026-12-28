// A lender lends exactly what it said (plan 2026-12-23-collab-s2a-chests-a3 Task 34): the counts a reply gives, the leave
// they open or change, and what the next get_items then takes.
import assert from "node:assert/strict";
import test from "node:test";
import { monotonicNow } from "../monotonic-clock.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { answerInstructions } from "../village/prompts.ts";
import { claimWorld, granted, IN_HOUSE, ON_PLOT, type ClaimWorld } from "../skills/claim-chest-fixtures.test.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { ChestAsks, type ChestAsksDeps } from "./chest-asks.ts";
import { ChestBoard, type ChestOp } from "./chest-board.ts";
import { chestLines, chestReplyFields, unreadableLeave } from "./chest-chat-lines.ts";
import type { ChatInput } from "../mind.ts";
import type { ItemCount } from "./types.ts";

const bread = (count: number): ItemCount[] => [{ item: "bread", count }];
const apple = (count: number): ItemCount => ({ item: "apple", count });
const both = (loaves: number, apples: number): ItemCount[] => [...bread(loaves), apple(apples)];

// --- what a reply gives ---

/** A line Theo whispers, with what the chat call is told of the chests. */
const heard = (chest: ChatInput["chest"]) => ({ ...(chest !== undefined && { chest }), message: { username: "Theo", channel: "whisper" as const, message: "", addressed: true } });
const mine = (list: ItemCount[] = bread(5)) => heard({ iAsked: { list } });

test("a player's counts are read per kind, a bare count where one kind is shown, and all at 0 is a no", () => {
  const two = { lent: "yes" as const, lentCounts: bread(2) };
  for (const lent of [{ bread: 2 }, { bread: "2" }, 2, "2", { Bread: 2 }, { "minecraft:bread": 2 }, { bread: 2, cake: 4 }]) {
    assert.deepEqual(chestReplyFields(mine(), { lent }), two, JSON.stringify(lent));
    assert.equal(unreadableLeave(mine(), { lent }), null, JSON.stringify(lent));
  }
  assert.deepEqual(chestReplyFields(mine(), { lent: { bread: 9 } }), { lent: "yes", lentCounts: bread(9) }, "cut where the leave is opened");
  assert.deepEqual(chestReplyFields(mine(both(5, 5)), { lent: { bread: 1, apple: 3 } }), { lent: "yes", lentCounts: both(1, 3) });
  assert.deepEqual(chestReplyFields(mine(both(5, 5)), { lent: { bread: 0, apple: 3 } }), { lent: "yes", lentCounts: both(0, 3) });
  for (const lent of [{ bread: 0 }, 0, { bread: 0, apple: 0 }]) assert.deepEqual(chestReplyFields(mine(), { lent }), { lent: "no" }, JSON.stringify(lent));
});

test("a count that is no whole number from 0, or names no kind shown, gives no leave and says why", () => {
  for (const lent of [{ bread: "a few" }, { bread: 2.5 }, { bread: -1 }, { bread: null }, { bread: true }, { cake: 2 }, [2], 2.5, -1, "2 bread", "-1"]) {
    assert.deepEqual(chestReplyFields(mine(), { lent }), {}, JSON.stringify(lent));
    assert.match(unreadableLeave(mine(), { lent }) ?? "", /^"lent" gives no whole number of bread .*"Theo"/u, JSON.stringify(lent));
  }
  // One unreadable count among several: no leave at all.
  assert.deepEqual(chestReplyFields(mine(both(5, 5)), { lent: { bread: 2, apple: "some" } }), {});
  // One number cannot be told apart between two kinds.
  assert.deepEqual(chestReplyFields(mine(both(5, 5)), { lent: 2 }), {});
  assert.match(unreadableLeave(mine(both(5, 5)), { lent: 2 }) ?? "", /bread, apple/u);
});

test("no count given is as before: a word, nothing or junk that is no count sends nothing back", () => {
  assert.deepEqual(chestReplyFields(mine(), { lent: "yes" }), { lent: "yes" });
  for (const lent of [undefined, null, {}, "", "maybe", true]) {
    assert.deepEqual([chestReplyFields(mine(), { lent }), unreadableLeave(mine(), { lent })], [{}, null], JSON.stringify(lent));
  }
  // With no ask and no leave shown, a count is nothing of mine to read.
  assert.deepEqual([chestReplyFields(heard(undefined), { lent: { bread: 2 } }), unreadableLeave(heard(undefined), { lent: { bread: "x" } })], [{}, null]);
});

test("an owner's counts answer the ask shown only: not an open grant, and no yes where none is offered", () => {
  const asked = heard({ asked: { list: bread(5), held: bread(10) } });
  assert.deepEqual(chestReplyFields(asked, { lend: { bread: 2 } }), { lend: "yes", lendCounts: bread(2) });
  assert.deepEqual(chestReplyFields(asked, { lend: { bread: 0 } }), { lend: "no" });
  assert.match(unreadableLeave(asked, { lend: { bread: "some" } }) ?? "", /^"lend" gives no whole number of bread /u);
  assert.deepEqual(chestReplyFields(heard({ asked: { list: bread(5), held: [], kept: "all" } }), { lend: { bread: 2 } }), {});
  const open = heard({ lentOpen: { list: bread(5) } });
  assert.deepEqual([chestReplyFields(open, { lend: { bread: 2 } }), unreadableLeave(open, { lend: { bread: 2 } })], [{}, null]);
});

test("a later count of a player's is read with their leave open, 0 too: it changes the leave, it refuses no ask", () => {
  const open = heard({ lentToMe: { list: bread(3) } });
  assert.deepEqual(chestReplyFields(open, { lent: { bread: 1 } }), { lent: "yes", lentCounts: bread(1) });
  assert.deepEqual(chestReplyFields(open, { lent: { bread: 0 } }), { lent: "yes", lentCounts: bread(0) });
  assert.deepEqual(chestReplyFields(open, { lent: "yes" }), {}, "a bare yes after a yes changes nothing");
  assert.deepEqual(chestReplyFields(heard({ putToMe: { list: bread(3) } }), { lent: 2 }), { lent: "yes", lentCounts: bread(2) });
});

test("the lines name the counts a reply may give, with the kinds asked", () => {
  assert.match(chestLines("Theo", { iAsked: { list: both(5, 5) } }), /\{"bread": n, "apple": n\}/u);
  assert.match(chestLines("Theo", { lentToMe: { list: bread(3) } }), /\{"bread": n\}/u);
  assert.match(chestLines("Theo", { asked: { list: bread(5), held: bread(10) } }), /"lend": \{"bread": n\}/u);
  assert.match(chestLines("Theo", { asked: { list: bread(5), held: [], rooms: 1 } }), /"lend": \{"bread": n\}/u);
  // No yes offered: no counts either.
  assert.doesNotMatch(chestLines("Theo", { asked: { list: bread(5), held: [], kept: "all" } }), /\{/u);
  assert.doesNotMatch(chestLines("Theo", { asked: { list: bread(5), held: bread(10) } }, true), /\{/u);
});

// --- a player's leave, and what the asker then takes ---

/** Tester, who asked the player Theo for `items` (`op` "put": to keep them in his chest), in his claim world. */
function asker(items: ItemCount[] = bread(5), op: ChestOp = "take") {
  const world = claimWorld([{ at: IN_HOUSE, holds: { bread: 6 } }, { at: ON_PLOT, holds: { bread: 6 } }]);
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Tester");
  const clock = createFakeClock({ mode: "manual" });
  board.post({ owner: "Theo", asker: "Tester", ...(op === "put" && { op }), player: true, items, say: "May I?", postedAt: clock.now(), dimension: "minecraft:overworld" });
  const chests = new ChestAsks({ self: "Tester", board, runtime: world.runtime, grantMinutes: 10, now: clock.now, isOnline: () => true, score: async () => {}, log: () => {} });
  const loan = (of: ChestOp = op) => board.loan("Theo", "Tester", clock.now(), 600_000, of);
  const answer = (counts?: ItemCount[]) => chests.playerAnswered("Theo", "yes", board.ask("Theo", "Tester"), counts);
  return { world, board, chests, clock, loan, answer, say: (counts: ItemCount[]) => chests.playerAnswered("Theo", "yes", undefined, counts) };
}

/** Says `counts` to `h` and writes them as the first withdraw of the next get_items has been done: a line mid-step. */
function saidDuringATake(h: ReturnType<typeof asker>, counts: ItemCount[]): void {
  const { runtime } = h.world;
  const submit = runtime.submit.bind(runtime);
  let said = false;
  runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (said || input.operation !== "withdraw") return state;
    said = true;
    h.say(counts);
    await settled(h);
    return state;
  };
}

/** Writes what the board holds, and gives the fake's grant rows what was written; returns the writes and revokes so far. */
async function settled(h: { readonly chests: ChestAsks; readonly world: ClaimWorld }) {
  const { runtime } = h.world;
  const sent = runtime.chestAccesses.length;
  await h.chests.settle();
  for (const access of runtime.chestAccesses.slice(sent)) {
    if (access.operation === "grant") granted(runtime, Object.fromEntries(access.items.map(({ item, count }) => [item, count])));
    else runtime.chestGrantRows = [];
  }
  return runtime.chestAccesses.slice(sent).map((access) => (access.operation === "grant" ? access.items : access.operation));
}

const get = (world: ClaimWorld, board: ChestBoard, count: number) => runStep({ skill: "get_items", items: bread(count) }, contextFor(world.runtime, { self: "Tester", chestBoard: board }));
const withdrawn = (world: ClaimWorld) => world.runtime.submitted.filter(({ tool, input }) => tool === "use_container" && input.operation === "withdraw")
  .map(({ input }) => (input.items as { count: number }[])[0]!.count);

test("5 asked, \"just two\": the grant is 2, get_items takes 2 and not 5, a third is refused and the leave ends", async () => {
  const h = asker();
  h.answer(bread(2));
  assert.deepEqual(await settled(h), [bread(2)]);
  assert.deepEqual((await h.chests.lines(undefined)).states, ['"Theo" lends you 2 bread from their chests: get_items looks for the chests of their claim']);
  await get(h.world, h.board, 5);
  assert.deepEqual(withdrawn(h.world), [2]);
  const submits = h.world.runtime.submitted.length;
  await get(h.world, h.board, 1);
  assert.deepEqual(h.world.runtime.submitted.slice(submits).filter((call) => call.tool === "use_container"), [], "no third take");
  await h.chests.settle();
  assert.deepEqual(h.board.loansTo("Tester"), []);
});

test("a count over the asked one is cut to it, a kind asked and not named is not lent, no count is all asked", () => {
  for (const [counts, lent] of [[bread(9), bread(5)], [undefined, both(5, 4)], [[apple(2)], [apple(2)]], [both(5, 0), bread(5)]] as const) {
    const h = asker(counts === undefined ? both(5, 4) : counts.some((c) => c.item === "apple") ? both(5, 4) : bread(5));
    h.answer(counts === undefined ? undefined : [...counts]);
    assert.deepEqual(h.loan()?.items, lent, JSON.stringify(counts));
  }
});

test("a second line lowers, raises up to the asked count and no further, and each is written to the grant", async () => {
  const h = asker();
  h.answer(bread(2));
  assert.deepEqual(await settled(h), [bread(2)]);
  for (const [said, lent] of [[3, 3], [1, 1], [9, 5]] as const) {
    h.say(bread(said));
    assert.deepEqual(await settled(h), [bread(lent)], `${said}`);
  }
  assert.deepEqual(await settled(h), [], "nothing changed, nothing sent");
  h.say(bread(5));
  assert.deepEqual(await settled(h), [], "the same count is no change");
  await get(h.world, h.board, 8);
  assert.deepEqual(withdrawn(h.world), [5]);
});

test("a later count is in all: after 2 taken of 5, \"three\" leaves 1 and \"one\" ends the leave as a stop does", async () => {
  const three = asker();
  three.answer();
  await settled(three);
  three.board.took(three.loan()!, bread(2));
  three.say(bread(3));
  assert.deepEqual(await settled(three), [bread(1)]);
  await get(three.world, three.board, 8);
  assert.deepEqual(withdrawn(three.world), [1]);

  const one = asker();
  one.answer();
  await settled(one);
  one.board.took(one.loan()!, bread(2));
  one.say(bread(1));
  assert.equal(one.loan(), undefined);
  assert.deepEqual(await settled(one), ["revoke"]);
  await get(one.world, one.board, 8);
  assert.deepEqual(withdrawn(one.world), []);
});

test("a later 0 takes the leave back, and a later stop takes back what was changed", async () => {
  for (const takeBack of [(h: ReturnType<typeof asker>) => h.say(bread(0)), (h: ReturnType<typeof asker>) => { h.say(bread(3)); h.chests.playerAnswered("Theo", "stop", undefined); }]) {
    const h = asker();
    h.answer(bread(2));
    await settled(h);
    takeBack(h);
    assert.deepEqual(await settled(h), ["revoke"]);
    assert.deepEqual(h.board.loansTo("Tester"), []);
    await get(h.world, h.board, 8);
    assert.deepEqual(withdrawn(h.world), []);
  }
});

test("before the changed grant is written, the work line says no more than the leave holds", async () => {
  const h = asker();
  h.answer();
  await settled(h);
  h.say(bread(2));
  assert.match((await h.chests.lines(undefined)).states[0] ?? "", /^"Theo" lends you 2 bread /u);
});

test("a raised leave whose write throws is sent again, though the grant rows still show the lower one", async () => {
  const h = asker();
  h.answer(bread(2));
  await settled(h);
  h.say(bread(3));
  h.world.runtime.chestAccessFails.push("the runtime is down");
  await h.chests.settle();
  await h.clock.advance(5_000);
  assert.deepEqual(await settled(h), [bread(3)]);
});

test("a lowered leave bounds the take though its grant is not written yet", async () => {
  const h = asker();
  h.answer();
  await settled(h);
  h.say(bread(2));
  h.world.runtime.chestAccessFails.push("the runtime is down");
  await h.chests.settle();
  await get(h.world, h.board, 5);
  assert.deepEqual(withdrawn(h.world), [2]);
});

test("a count said during a take is in all too: the grant is written again once the take is counted", async () => {
  const h = asker();
  h.answer();
  await settled(h);
  saidDuringATake(h, bread(3));
  await get(h.world, h.board, 2);
  assert.deepEqual(await settled(h), [bread(1)]);
  await get(h.world, h.board, 8);
  assert.deepEqual(withdrawn(h.world), [2, 1]);
});

test("a leave lowered under what a running take gets is revoked once that take is counted", async () => {
  const h = asker();
  h.answer();
  await settled(h);
  saidDuringATake(h, bread(1));
  await get(h.world, h.board, 2);
  assert.deepEqual(await settled(h), ["revoke"]);
  assert.deepEqual(h.board.loansTo("Tester"), []);
  await get(h.world, h.board, 8);
  assert.deepEqual(withdrawn(h.world), [2]);
});

test("the line says what was already moved, so a new count is read in all", () => {
  const moved = chestLines("Theo", { lentToMe: { list: bread(3), moved: bread(2) } });
  assert.match(moved, /\{"bread": n\} when it sets a new total \(2 bread already moved count in it\)/u);
  assert.doesNotMatch(chestLines("Theo", { lentToMe: { list: bread(3) } }), /already/u);
});

test("the call of a leave partly taken is told what was taken", async () => {
  const h = asker();
  h.answer();
  h.board.took(h.loan()!, bread(2));
  const shown = await h.chests.shown("Theo", h.world.runtime.snapshot);
  assert.deepEqual(shown.facts?.lentToMe, { list: bread(3), moved: bread(2) });
});

test("a turned-down speaker's unreadable lend asks for no count, their own goods back excepted; a player's words are read all the same", () => {
  const refused = (chest: ChatInput["chest"]) => ({ ...heard(chest), relations: { block: "", tradeOn: false, refuses: true as const } });
  assert.equal(unreadableLeave(refused({ asked: { list: bread(5), held: bread(10) } }), { lend: { bread: "some" } }), null);
  assert.notEqual(unreadableLeave(refused({ asked: { list: bread(5), held: [], back: true } }), { lend: { bread: "some" } }), null);
  assert.notEqual(unreadableLeave(refused({ iAsked: { list: bread(5) } }), { lent: { bread: "some" } }), null);
});

test("the answer fields' bullet names numbers for lend only with a chest ask", () => {
  assert.match(answerInstructions(["lend"]), /"lend" "yes", "no", "stop" or numbers/u);
  assert.match(answerInstructions(["help"]), /"lend" "yes", "no" or "stop";/u);
});

test("an ask to put is cut and changed the same way", async () => {
  const h = asker(bread(32), "put");
  h.answer(bread(10));
  assert.deepEqual(await settled(h), [bread(10)]);
  h.say(bread(16));
  assert.deepEqual(await settled(h), [bread(16)]);
  h.say(bread(0));
  assert.deepEqual(await settled(h), ["revoke"]);
});

test("two kinds: a later count changes the kind it names, and each leave of the pair by its own kinds", async () => {
  const h = asker(both(5, 4));
  h.answer(both(2, 1));
  h.board.post({ owner: "Theo", asker: "Tester", op: "put", player: true, items: [{ item: "dirt", count: 8 }], say: "Room?", postedAt: monotonicNow(), dimension: "minecraft:overworld" });
  // A count of the standing kinds, said while the ask to put waits, changes the loan and leaves the ask unanswered.
  h.chests.playerAnswered("Theo", "yes", h.board.ask("Theo", "Tester"), [apple(3)]);
  assert.deepEqual(h.loan("take")?.items, both(2, 3));
  assert.equal(h.board.ask("Theo", "Tester")?.answer, null);
  h.answer([{ item: "dirt", count: 4 }]);
  h.say([{ item: "dirt", count: 2 }]);
  assert.deepEqual([h.loan("take")?.items, h.loan("put")?.items], [both(2, 3), [{ item: "dirt", count: 2 }]]);
  h.say(both(0, 0));
  assert.deepEqual([h.loan("take"), h.loan("put")?.items], [undefined, [{ item: "dirt", count: 2 }]], "the put leave is not named: it stands");
});

// --- a bot that owns the chest ---

/** Theo, who knows one chest of his with 10 bread and 10 apples, with Ayla's ask of him (`op` "put": to keep hers). */
async function owner(items: ItemCount[], op: ChestOp = "take", free?: number) {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Ayla");
  board.join("Theo");
  const runtime = new FakeRuntime();
  runtime.containers = [{ x: 5, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 2, items: both(10, 10) }];
  const deps: ChestAsksDeps = { self: "Theo", board, runtime, grantMinutes: 10, now: monotonicNow, isOnline: () => true, score: async () => {}, log: () => {}, ...(free !== undefined && { freeOf: () => () => ({ free }) }) };
  const chests = new ChestAsks(deps);
  board.post({ owner: "Theo", asker: "Ayla", ...(op === "put" && { op }), items, say: "May I?", postedAt: monotonicNow(), dimension: "overworld" });
  const { ask } = await chests.shown("Ayla", runtime.snapshot);
  const lend = (counts?: ItemCount[]) => {
    chests.answer("Ayla", "yes", ask, runtime.snapshot, counts);
    return board.loan("Theo", "Ayla", monotonicNow(), 600_000, op)?.items;
  };
  return { board, lend };
}

test("a bot's yes with counts lends those, cut to the asked ones, for a take and for a put", async () => {
  assert.deepEqual((await owner(bread(5))).lend(bread(2)), bread(2));
  assert.deepEqual((await owner(bread(5))).lend(bread(9)), bread(5));
  assert.deepEqual((await owner(bread(5))).lend(), bread(5));
  assert.deepEqual((await owner(both(5, 5))).lend([apple(2)]), [apple(2)]);
  assert.deepEqual((await owner(bread(32), "put")).lend(bread(10)), bread(10));
});

test("a bot's counts stay within what is free: the least of the two is lent, and none free is a no", async () => {
  assert.deepEqual((await owner(bread(5), "take", 1)).lend(bread(3)), bread(1));
  assert.deepEqual((await owner(bread(5), "take", 4)).lend(bread(3)), bread(3));
  const none = await owner(bread(5), "take", 0);
  assert.equal(none.lend(bread(3)), undefined);
  assert.equal(none.board.ask("Theo", "Ayla")?.answer?.lend, "no");
});
