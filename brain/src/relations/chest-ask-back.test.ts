// Asking for one's own goods back (plan 2026-12-23-collab-s2a-chests-a2 Task 33b): no bar, no charge, nothing counted lent.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime, untrustingPersona } from "../testing.ts";
import { ChestAsks, type ChestAsksDeps } from "./chest-asks.ts";
import { ChestBoard } from "./chest-board.ts";
import { chestLines } from "./chest-chat-lines.ts";
import { LendShares, type LendSharesDeps } from "./lend-share.ts";
import type { ItemCount } from "./types.ts";

const PUT_AT = "2026-12-27T10:00:00.000Z";
const NEWER = "2026-12-27T10:00:01.000Z";
const NOW = 1_000_000;
const cobble = (count: number): ItemCount[] => [{ item: "cobblestone", count }];
const CHEST = { x: 5, y: 64, z: 0, blockName: "chest" };
/** Theo's record of his chest, holding `count` cobblestone, seen at `observedAt`. */
const record = (count: number, observedAt = PUT_AT) => ({ ...CHEST, slotCount: 27, usedSlots: 1, items: count > 0 ? cobble(count) : [], observedAt });

/** A board where Ayla left 3 cobblestone in Theo's chest. */
function leftBoard(): ChestBoard {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Ayla");
  board.join("Theo");
  board.left.put({ owner: "Theo", asker: "Ayla", dimension: "overworld" }, CHEST, cobble(3), PUT_AT);
  return board;
}

/** One side of `board`, with the scores it writes. */
function side(board: ChestBoard, self: string, more: Partial<ChestAsksDeps> = {}) {
  const runtime = new FakeRuntime();
  const scores: string[] = [];
  const chests = new ChestAsks({ self, board, runtime, grantMinutes: 10, now: () => NOW, isOnline: () => true, score: async (partner, kind, why) => { scores.push(`${kind} ${partner}: ${why}`); }, log: () => {}, ...more });
  return { runtime, chests, scores };
}

/** Theo, who does not know Ayla (a stranger he lends nothing), with `held` cobblestone on record; `counted` hears what his orders' tally is told. */
function theo(held = 10, observedAt = PUT_AT) {
  const board = leftBoard();
  const counted: string[] = [];
  const persona: LendSharesDeps["persona"] = { ...untrustingPersona(), username: "Theo" };
  const tally = () => ({ lendLimit: () => 0, countLent: (name: string, item: string) => void counted.push(`${name} ${item}`) });
  const shares = new LendShares({ persona, board, now: () => NOW, rating: () => 0, memberOf: () => false, tally });
  const h = side(board, "Theo", { shares, freeOf: () => () => ({ free: 0 }) });
  h.runtime.containers = [record(held, observedAt)];
  const ask = async (items = cobble(3)) => {
    board.post({ owner: "Theo", asker: "Ayla", items, say: "My cobblestone?", postedAt: NOW, dimension: "overworld" });
    return h.chests.shown("Ayla", h.runtime.snapshot);
  };
  return { board, counted, ...h, ask };
}

const BACK_LINE = `"Ayla" asks for 3 cobblestone from your chests, which "Ayla" put there on your yes. Answer "lend": "yes" to give it back, "lend": "no" to refuse; leave "lend" out to say nothing about it.`;

test("an ask back passes no bar, share, deal or roll: its line offers the yes, which names the chest it was put in", async () => {
  const h = theo();
  const shown = await h.ask();
  assert.deepEqual(shown.facts, { asked: { list: cobble(3), held: [], back: true } });
  assert.equal(chestLines("Ayla", shown.facts), BACK_LINE);
  // The turned-down line, beside this one, asks for a no to anything they ask to be handed: not to their own goods.
  assert.equal(chestLines("Ayla", shown.facts, true), `${BACK_LINE} These are "Ayla"'s own goods: what you were told about turning "Ayla" down does not cover them.`);
  h.chests.answer("Ayla", "yes", shown.ask, h.runtime.snapshot);
  assert.deepEqual(h.board.ask("Theo", "Ayla")?.answer, { lend: "yes", places: [{ ...CHEST, items: cobble(3) }] });
});

test("an ask for more than was left is wholly an ordinary one: a stranger is barred", async () => {
  const h = theo();
  assert.deepEqual((await h.ask(cobble(5))).facts, { barred: { list: cobble(5), why: "stranger" } });
});

test("taking one's own back charges nothing, counts nothing lent and is no help; the owner still counts it gone, and 1 is left after 2", async () => {
  const h = theo();
  const shown = await h.ask();
  h.chests.answer("Ayla", "yes", shown.ask, h.runtime.snapshot);
  h.board.took(h.board.loansTo("Ayla")[0]!, cobble(2), { position: CHEST, at: NEWER });
  await h.chests.settle();
  assert.deepEqual(h.counted, [], "the orders' tally");
  assert.deepEqual(h.board.takeHelped("Ayla"), []);
  assert.deepEqual(h.board.takeLent("Theo", NOW + 600_000, 600_000), []);
  assert.equal(h.board.takenFrom("Theo").length, 1);
  assert.deepEqual(h.board.left.of({ owner: "Theo", asker: "Ayla", dimension: "overworld" }).map(({ count }) => count), [1]);
  const lentOpen = (await h.chests.shown("Ayla", h.runtime.snapshot)).facts;
  assert.equal(chestLines("Ayla", lentOpen), `You let "Ayla" take back 1 cobblestone from your chests, not yet taken: "lend": "stop" stops that; leave "lend" out to keep it as it is.`);
});

test("goods the owner used since make it an ordinary ask, and what was left is forgotten", async () => {
  const h = theo(0, NEWER);
  assert.deepEqual((await h.ask()).facts, { barred: { list: cobble(3), why: "none-known" } });
  assert.deepEqual(h.board.left.of({ owner: "Theo", asker: "Ayla", dimension: "overworld" }), []);
});

test("the asker scores a refused or unanswered ask back as goods not given back, and reads it so", async () => {
  for (const answer of ["no", "none"] as const) {
    const board = leftBoard();
    let now = NOW;
    const h = side(board, "Ayla", { now: () => now });
    board.post({ owner: "Theo", asker: "Ayla", items: cobble(3), say: "My cobblestone?", postedAt: NOW, dimension: "overworld" });
    if (answer === "no") board.answer("Theo", "Ayla", { lend: "no" }, NOW);
    else {
      board.ask("Theo", "Ayla")!.heard = true;
      now = NOW + 120_000;
    }
    await h.chests.settle();
    assert.deepEqual(h.scores, [answer === "no" ? "request_refused Theo: refused to give you back 3 cobblestone that you put in their chest" : "request_ignored Theo: did not answer when you asked for your 3 cobblestone back"]);
    const { states } = await h.chests.lines(undefined);
    assert.equal(states[0], answer === "no" ? `"Theo" refused to give your 3 cobblestone back` : `"Theo" did not answer your ask for your 3 cobblestone back`);
  }
});

test("a player's no to an ask back is scored as goods not given back, said so, and leaves them recorded", async () => {
  const board = leftBoard();
  board.left.put({ owner: "Steve", asker: "Ayla", dimension: "overworld" }, CHEST, cobble(3), PUT_AT);
  const h = side(board, "Ayla");
  board.post({ owner: "Steve", asker: "Ayla", player: true, items: cobble(3), say: "My cobblestone?", postedAt: NOW, dimension: "overworld" });
  h.chests.playerAnswered("Steve", "no", (await h.chests.shown("Steve", h.runtime.snapshot)).ask);
  await h.chests.settle();
  assert.deepEqual(h.scores, ["request_refused Steve: refused to give you back 3 cobblestone that you put in their chest"]);
  assert.equal((await h.chests.lines(undefined)).states[0], `"Steve" refused to give your 3 cobblestone back`);
  assert.deepEqual(board.left.of({ owner: "Steve", asker: "Ayla", dimension: "overworld" }).map(({ count }) => count), [3]);
});

test("a player owner: the ask and their yes read as goods of one's own given back", async () => {
  const board = leftBoard();
  board.left.put({ owner: "Steve", asker: "Ayla", dimension: "overworld" }, CHEST, cobble(3), PUT_AT);
  const h = side(board, "Ayla");
  board.post({ owner: "Steve", asker: "Ayla", player: true, items: cobble(3), say: "My cobblestone?", postedAt: NOW, dimension: "overworld" });
  const shown = await h.chests.shown("Steve", h.runtime.snapshot);
  assert.match(chestLines("Steve", shown.facts), /^You asked "Steve" for 3 cobblestone from their chests, which you put there on their yes\. "lent": "yes"/u);
  h.chests.playerAnswered("Steve", "yes", shown.ask);
  const open = (await h.chests.shown("Steve", h.runtime.snapshot)).facts;
  assert.match(chestLines("Steve", open), /^"Steve" gives you back 3 cobblestone from their chests\. "lent": "stop"/u);
});
