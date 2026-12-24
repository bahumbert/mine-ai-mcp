// The chest board: an ask is open from its post until it is withdrawn, the owner answers it only in time, and the asker
// reads its state (spec 2026-12-23-collab-s2a-chests D4). Times are plain numbers, so no clock is read here.
import assert from "node:assert/strict";
import test from "node:test";
import type { Position } from "../runtime-client.ts";
import { ChestBoard } from "./chest-board.ts";

const REQUEST_MINUTES = 2;
const MINUTE_MS = 60_000;
const t0 = 1_000_000;
const bread = [{ item: "bread", count: 3 }];
const door: Position = { x: 4, y: 64, z: -2 };
const lentChest = { ...door, blockName: "chest", items: bread };

function board(): ChestBoard {
  return new ChestBoard({ requestAnswerMinutes: REQUEST_MINUTES });
}

function askOf(chestBoard: ChestBoard, owner: string, asker: string, now = t0): () => void {
  return chestBoard.post({ owner, asker, items: bread, say: "could I take 3 bread from your chest?", postedAt: now, dimension: "minecraft:overworld" });
}

test("a new board knows no bot to ask and holds no ask; a joined name is a bot whatever its case", () => {
  const chestBoard = board();
  assert.equal(chestBoard.isLocal("Ayla"), false);
  assert.equal(chestBoard.state("Ayla", "Theo", t0), null);
  assert.equal(chestBoard.pending("Ayla", "Theo", t0), undefined);
  chestBoard.join("Ayla");
  assert.equal(chestBoard.isLocal("AYLA"), true);
  assert.equal(chestBoard.isLocal("Theo"), false);
});

test("an ask is pending for its owner and reads as waiting for its asker until answered", () => {
  const chestBoard = board();
  askOf(chestBoard, "Ayla", "Theo");
  assert.equal(chestBoard.pending("Ayla", "Theo", t0 + 1), chestBoard.ask("Ayla", "Theo"));
  assert.equal(chestBoard.state("Ayla", "Theo", t0 + 1), "waiting");
});

test("an owner's yes is lent with its places, an owner's no is refused, and a second answer changes nothing", () => {
  const yes = { lend: "yes", places: [lentChest] } as const;
  const chestBoard = board();
  askOf(chestBoard, "Ayla", "Theo");
  assert.equal(chestBoard.answer("Ayla", "Theo", yes, t0 + 1), true);
  assert.equal(chestBoard.state("Ayla", "Theo", t0 + 1), "lent");
  assert.deepEqual(chestBoard.ask("Ayla", "Theo")?.answer, yes);
  assert.equal(chestBoard.pending("Ayla", "Theo", t0 + 1), undefined, "an answered ask waits for nothing more");
  const refused = board();
  askOf(refused, "Ayla", "Theo");
  assert.equal(refused.answer("Ayla", "Theo", { lend: "no" }, t0 + 1), true);
  assert.equal(refused.answer("Ayla", "Theo", yes, t0 + 2), false, "a second answer is not taken");
  assert.equal(refused.state("Ayla", "Theo", t0 + 2), "refused");
});

test("an ask is no answer once requestAnswerMinutes has passed, and the owner can no longer answer it", () => {
  const chestBoard = board();
  askOf(chestBoard, "Ayla", "Theo");
  const deadline = t0 + REQUEST_MINUTES * MINUTE_MS;
  assert.equal(chestBoard.state("Ayla", "Theo",deadline - 1), "waiting", "one millisecond short is still waiting");
  assert.equal(chestBoard.state("Ayla", "Theo",deadline), "no answer");
  assert.equal(chestBoard.pending("Ayla", "Theo", deadline), undefined);
  assert.equal(chestBoard.answer("Ayla", "Theo", { lend: "yes", places: [lentChest] }, deadline), false);
});

test("the undo of a post changes nothing once another ask replaced it", () => {
  const replaced = board();
  const undoFirst = askOf(replaced, "Ayla", "Theo");
  askOf(replaced, "Ayla", "Theo", t0 + 5);
  const second = replaced.ask("Ayla", "Theo");
  undoFirst();
  assert.equal(replaced.ask("Ayla", "Theo"), second);
});

test("the undo of a post does not bring back a yes whose loan was taken back or ended since the post", () => {
  for (const end of ["stop", "endLoan"] as const) {
    const chestBoard = lentBoard();
    const undo = askOf(chestBoard, "Ayla", "Theo", t0 + 5);
    if (end === "stop") chestBoard.stop("Ayla", "Theo");
    else chestBoard.endLoan(chestBoard.loansTo("Theo")[0]!);
    undo();
    assert.equal(chestBoard.ask("Ayla", "Theo"), undefined, end);
    assert.equal(chestBoard.state("Ayla", "Theo", t0 + 6), null, end);
  }
});

test("an answer after the deadline lends nothing and is kept on the ask as late; an answer in time, or a second one, marks nothing", () => {
  const deadline = t0 + REQUEST_MINUTES * MINUTE_MS;
  for (const lend of ["yes", "no"] as const) {
    const chestBoard = board();
    askOf(chestBoard, "Ayla", "Theo");
    assert.equal(chestBoard.answer("Ayla", "Theo", lend === "yes" ? { lend, places: [] } : { lend }, deadline), false);
    assert.equal(chestBoard.ask("Ayla", "Theo")?.late, lend);
    assert.equal(chestBoard.state("Ayla", "Theo", deadline), "no answer");
    assert.deepEqual(chestBoard.loansTo("Theo"), []);
  }
  const inTime = board();
  askOf(inTime, "Ayla", "Theo");
  assert.equal(inTime.answer("Ayla", "Theo", { lend: "no" }, deadline - 1), true);
  assert.equal(inTime.answer("Ayla", "Theo", { lend: "yes", places: [] }, deadline), false);
  assert.equal(inTime.ask("Ayla", "Theo")?.late, undefined);
});

test("asks of two askers to one owner are kept apart", () => {
  const chestBoard = board();
  askOf(chestBoard, "Ayla", "Theo");
  askOf(chestBoard, "Ayla", "Finn");
  assert.equal(chestBoard.answer("Ayla", "Theo", { lend: "no" }, t0 + 1), true);
  assert.equal(chestBoard.state("Ayla", "Finn", t0 + 1), "waiting");
});

test("a report is kept for its owner, oldest first, and no other owner sees it", () => {
  const chestBoard = board();
  const first = { by: "Theo", dimension: "minecraft:overworld", position: door, observedAt: t0 };
  const second = { ...first, observedAt: t0 + 5 };
  chestBoard.report("Ayla", first);
  chestBoard.report("Ayla", second);
  assert.deepEqual(chestBoard.reportsOf("Ayla"), [first, second]);
  assert.deepEqual(chestBoard.reportsOf("Finn"), []);
});

const GRANT_MS = 10 * MINUTE_MS;

/** Ayla lends Theo (or `asker`) 3 bread at `t0 + 1`. */
function lentBoard(asker = "Theo"): ChestBoard {
  const chestBoard = board();
  chestBoard.join("Ayla");
  chestBoard.join(asker);
  askOf(chestBoard, "Ayla", asker);
  assert.equal(chestBoard.answer("Ayla", asker, { lend: "yes", places: [lentChest] }, t0 + 1), true);
  return chestBoard;
}

test("a yes opens a loan for the grant's minutes, a no opens none", () => {
  const chestBoard = lentBoard();
  const loan = chestBoard.loan("ayla", "THEO", t0 + 2, GRANT_MS);
  assert.deepEqual(loan?.ask.items, bread);
  assert.equal(loan?.lentAt, t0 + 1);
  assert.ok(chestBoard.loan("Ayla", "Theo", t0 + 1 + GRANT_MS - 1, GRANT_MS) !== undefined, "one millisecond short is still open");
  assert.equal(chestBoard.loan("Ayla", "Theo", t0 + 1 + GRANT_MS, GRANT_MS), undefined, "open for the grant's minutes, not after");
  assert.deepEqual(chestBoard.loansTo("Theo"), [loan]);
  assert.deepEqual(chestBoard.loansTo("Ayla"), []);
  const refused = board();
  askOf(refused, "Ayla", "Theo");
  refused.answer("Ayla", "Theo", { lend: "no" }, t0 + 1);
  assert.equal(refused.loan("Ayla", "Theo", t0 + 2, GRANT_MS), undefined);
  assert.deepEqual(refused.loansTo("Theo"), []);
  // The asks of one asker, whatever the case of its name: not those another bot made of it.
  askOf(refused, "Finn", "Theo");
  askOf(refused, "Theo", "Ayla");
  assert.deepEqual(refused.asksBy("theo").map((ask) => ask.owner), ["Ayla", "Finn"]);
});

test("an owner's stop ends the loan for its prompt and the asker's state, and leaves it for the asker to revoke", () => {
  const chestBoard = lentBoard();
  assert.equal(chestBoard.stop("Ayla", "Theo"), true);
  assert.equal(chestBoard.loan("Ayla", "Theo", t0 + 2, GRANT_MS), undefined);
  assert.equal(chestBoard.state("Ayla", "Theo", t0 + 2), null, "a taken-back yes is no longer lent");
  assert.equal(chestBoard.loansTo("Theo")[0]?.stopped, true);
  assert.equal(chestBoard.stop("Ayla", "Theo"), false, "a second stop finds no open loan");
  assert.equal(chestBoard.stop("Ayla", "Finn"), false);
  const askedAgain = lentBoard();
  askOf(askedAgain, "Ayla", "Theo", t0 + 5);
  askedAgain.stop("Ayla", "Theo");
  assert.equal(askedAgain.state("Ayla", "Theo", t0 + 6), "waiting", "a newer ask of the same pair stays");
});

test("ending a loan clears its yes, and a loan a newer yes replaced ends nothing", () => {
  const chestBoard = lentBoard();
  const first = chestBoard.loansTo("Theo")[0]!;
  chestBoard.endLoan(first);
  assert.deepEqual(chestBoard.loansTo("Theo"), []);
  assert.equal(chestBoard.ask("Ayla", "Theo"), undefined);
  assert.equal(chestBoard.state("Ayla", "Theo", t0 + 2), null);
  askOf(chestBoard, "Ayla", "Theo", t0 + 5);
  chestBoard.answer("Ayla", "Theo", { lend: "yes", places: [] }, t0 + 6);
  chestBoard.endLoan(first);
  assert.equal(chestBoard.loansTo("Theo").length, 1, "the newer loan stays");
  assert.equal(chestBoard.state("Ayla", "Theo", t0 + 7), "lent");
});

test("an owner who leaves the brain cannot answer, its unanswered asks are marked for the asker, and a loan it made runs on", () => {
  const chestBoard = lentBoard("Finn");
  chestBoard.join("Theo");
  askOf(chestBoard, "Ayla", "Theo");
  chestBoard.leave("Ayla", t0 + 2);
  assert.equal(chestBoard.isLocal("Ayla"), false);
  assert.equal(chestBoard.pending("Ayla", "Theo", t0 + 2), undefined);
  assert.equal(chestBoard.answer("Ayla", "Theo", { lend: "no" }, t0 + 2), false);
  assert.equal(chestBoard.state("Ayla", "Theo", t0 + 2), "left");
  assert.equal(chestBoard.ask("Ayla", "Theo")?.ownerLeft, true, "the asker is told by this mark");
  assert.equal(chestBoard.loansTo("Finn").length, 1, "a yes already given stays");
});

test("an owner who leaves marks only the asks it could still answer: one past its deadline stays no answer", () => {
  const deadline = t0 + REQUEST_MINUTES * MINUTE_MS;
  for (const [leftAt, state] of [[deadline - 1, "left"], [deadline, "no answer"]] as const) {
    const chestBoard = board();
    askOf(chestBoard, "Ayla", "Theo");
    chestBoard.leave("Ayla", leftAt);
    assert.equal(chestBoard.state("Ayla", "Theo", deadline), state);
  }
});

test("an asker who leaves the brain has its asks and loans dropped, the others' stay", () => {
  const chestBoard = lentBoard("Theo");
  chestBoard.join("Finn");
  askOf(chestBoard, "Finn", "Theo");
  askOf(chestBoard, "Ayla", "Finn");
  chestBoard.leave("Theo");
  assert.equal(chestBoard.isLocal("Theo"), false);
  assert.deepEqual(chestBoard.asksBy("Theo"), []);
  assert.deepEqual(chestBoard.loansTo("Theo"), []);
  assert.equal(chestBoard.state("Ayla", "Finn", t0 + 2), "waiting");
});
