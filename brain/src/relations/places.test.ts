// The place a trade line carries, and how long a place told in a trade is kept (plan 2026-12-24-wild-trade Task 8a).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { distanceSentence, placedLine, placeSaid, ToldPlaces, walkTime, withoutPlaceSaid, withPlaceSaid, type PlaceHold } from "./places.ts";

const HOME = { x: 12, y: 64, z: -5 };
const AWAY = { x: -340, y: 71, z: 8 };

test("a place added to a line is read back as the block the speaker stands in; only one at the end is a place", () => {
  assert.equal(withPlaceSaid("Trade?", { x: 12.7, y: 64.0, z: -4.3 }), "Trade? (I am at 12 64 -5)");
  const middle = "They wrote (I am at 12 64 -5) to me, is it far?";
  // Each line: the place read from it, and what is left once every place at its end is taken off.
  for (const [line, place, left] of [
    ["Trade? (I am at 12 64 -5)", HOME, "Trade?"],
    [middle, null, middle],
    ["I am at 12 64 -5", null, "I am at 12 64 -5"],
    ["Trade? (I am at 1 2 3)  (I am at 12 64 -5) ", HOME, "Trade?"],
    ["(I am at 12 64 -5)", HOME, ""],
  ] as const) {
    assert.deepEqual([placeSaid(line), withoutPlaceSaid(line)], [place, left], line);
  }
});

test("a line to a bot loses the place the model wrote; only a trade line carries the speaker's", () => {
  const stale = "4 logs for bread? (I am at 999 1 999)";
  assert.deepEqual(placedLine(stale, { bot: true, trade: true }, HOME), { text: "4 logs for bread?", place: HOME });
  assert.deepEqual(placedLine(stale, { bot: true, trade: false }, HOME), { text: "4 logs for bread?" });
  assert.deepEqual(placedLine(stale, { bot: false, trade: true }, HOME), { text: stale }, "a player's line is as the model wrote it");
  assert.deepEqual(placedLine(" (I am at 1 2 3) ", { bot: true, trade: true }, HOME), { text: "" }, "nothing is said, so no place is told");
});

/** Told places on the fake clock, with what holds the places of each (lower case) name. */
function told() {
  const clock = createFakeClock({ mode: "manual" });
  const held = new Map<string, PlaceHold>();
  const places = new ToldPlaces(clock.now);
  const pruneAt = async (at: number): Promise<void> => {
    await clock.advance(at - clock.now(), 1_000);
    places.prune((name) => held.get(name) ?? null, clock.now());
  };
  return { held, places, pruneAt };
}

test("a place no trade ever held is kept under 90 s and gone at 90 s, mine with theirs", async () => {
  const { places, pruneAt } = told();
  places.told("Theo", AWAY);
  places.toldByMe("Theo", HOME);
  await pruneAt(89_999);
  assert.deepEqual([places.of("Theo"), places.mine("Theo")], [AWAY, HOME]);
  await pruneAt(90_000);
  assert.deepEqual([places.of("Theo"), places.mine("Theo")], [null, null]);
});

test("a place is kept for as long as its trade is on, and 5 s after it is over", async () => {
  const { held, places, pruneAt } = told();
  places.told("Theo", AWAY);
  held.set("theo", "open");
  await pruneAt(500);
  await pruneAt(600_000);
  assert.deepEqual(places.of("theo"), AWAY, "10 minutes on, still on: any case of the name");
  held.clear();
  await pruneAt(600_500);
  await pruneAt(605_499);
  assert.deepEqual(places.of("Theo"), AWAY);
  await pruneAt(605_500);
  held.set("theo", "asking");
  await pruneAt(606_000);
  assert.equal(places.of("Theo"), null, "gone, and a new trade talk does not bring it back");
});

test("a counter-offer declines before it posts: a trade on again within the 5 s keeps the place", async () => {
  const { held, places, pruneAt } = told();
  places.told("Theo", AWAY);
  held.set("theo", "open");
  await pruneAt(500);
  held.clear();
  await pruneAt(1_000);
  held.set("theo", "open");
  await pruneAt(5_900);
  held.clear();
  await pruneAt(6_400);
  await pruneAt(11_399);
  assert.deepEqual(places.of("Theo"), AWAY, "the 5 s start again from the second end");
  await pruneAt(11_400);
  assert.equal(places.of("Theo"), null);
});

test("a talk alone holds a place until a trade was open with its bot; a line to read or a carried ask holds it after too", async () => {
  const { held, places, pruneAt } = told();
  places.told("Theo", AWAY);
  held.set("theo", "talk");
  await pruneAt(500);
  await pruneAt(200_000);
  assert.deepEqual(places.of("Theo"), AWAY, "told, and no offer yet: the talk holds it");
  held.set("theo", "open");
  await pruneAt(200_500);
  held.set("theo", "asking");
  await pruneAt(300_000);
  assert.deepEqual(places.of("Theo"), AWAY);
  held.set("theo", "talk");
  await pruneAt(300_500);
  await pruneAt(305_499);
  assert.deepEqual(places.of("Theo"), AWAY);
  await pruneAt(305_500);
  assert.equal(places.of("Theo"), null, "the trade is over: the talk going on holds it no longer");
});

test("a newer place replaces the older, is told anew for the talk, and keeps the trade it was told in", async () => {
  const { held, places, pruneAt } = told();
  places.told("Theo", AWAY);
  held.set("theo", "open");
  await pruneAt(500);
  held.set("theo", "talk");
  places.told("Theo", HOME);
  await pruneAt(100_000);
  assert.deepEqual(places.of("Theo"), HOME, "a new tell: the talk holds it");
  held.clear();
  await pruneAt(100_500);
  await pruneAt(105_500);
  assert.equal(places.of("Theo"), null, "gone 5 s after, not after 90 s");
});

const FAR = { x: 700, y: 64, z: -42 };

test("an offer from a far bot whose place is told: the reader gives first, so the reader walks, and the weighing sentence follows", () => {
  assert.equal(
    distanceSentence("Vex", 600, FAR, "you", true),
    "Vex is 600 blocks away (at 700 64 -42). You give first, so you would walk there: about 2.3 minutes each way. Weigh that walk against what you get.",
  );
});

test("an offer from a far bot whose place is told: the speaker gives first, so the speaker walks and no weighing sentence follows", () => {
  assert.equal(
    distanceSentence("Vex", 600, FAR, "they", true),
    "Vex is 600 blocks away (at 700 64 -42). They give first, so they would walk to you: about 2.3 minutes.",
  );
});

test("an agreed trade with a far bot: the reader gives first, and the sentence has no weighing line", () => {
  assert.equal(
    distanceSentence("Vex", 600, FAR, "you"),
    "Vex is 600 blocks away (at 700 64 -42). You give first, so you would walk there: about 2.3 minutes each way.",
  );
});

test("an agreed trade with a far bot: the speaker gives first, and the sentence has no weighing line", () => {
  assert.equal(
    distanceSentence("Vex", 600, FAR, "they"),
    "Vex is 600 blocks away (at 700 64 -42). They give first, so they would walk to you: about 2.3 minutes.",
  );
});

test("the walk time is said in seconds under 60 and in minutes with one decimal from 60 on, by the rounded seconds", () => {
  assert.equal(walkTime(255), "about 59 seconds", "59 s after rounding: seconds");
  assert.equal(walkTime(258), "about 1.0 minutes", "60 s after rounding: minutes");
  assert.equal(walkTime(250), "about 58 seconds");
  assert.equal(walkTime(300), "about 1.2 minutes");
  assert.equal(walkTime(600), "about 2.3 minutes");
});
