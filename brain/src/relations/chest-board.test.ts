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

function board(): ChestBoard {
  return new ChestBoard({ requestAnswerMinutes: REQUEST_MINUTES });
}

function askOf(chestBoard: ChestBoard, owner: string, asker: string, now = t0): void {
  chestBoard.post({ owner, asker, items: bread, say: "could I take 3 bread from your chest?", postedAt: now });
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
  const yes = { lend: "yes", places: [door] } as const;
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
  assert.equal(chestBoard.answer("Ayla", "Theo", { lend: "yes", places: [door] }, deadline), false);
});

test("a withdrawn ask is gone for both sides", () => {
  const chestBoard = board();
  askOf(chestBoard, "Ayla", "Theo");
  chestBoard.withdraw("Ayla", "Theo");
  assert.equal(chestBoard.ask("Ayla", "Theo"), undefined);
  assert.equal(chestBoard.state("Ayla", "Theo", t0 + 1), null);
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
