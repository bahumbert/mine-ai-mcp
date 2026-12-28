// What the village board's needs count (`need-board.ts`, `receipts.ts`): the two sides' reports of what was given, the
// progress a count makes on the quiet clock, and what the poster's bag shows of it.
import assert from "node:assert/strict";
import test from "node:test";
import type { Need } from "./need.ts";
import { gained, member, minute, NEAR, needBoard, needDraft, takenByTheo } from "./need-fixtures.test.ts";

test("the poster's receipt of what the taker gave is no new high: the two sides are not summed", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.givenNeed("need-1", "taker", "spruce_log", 10);
  await clock.advance(10 * minute);
  b.givenNeed("need-1", "poster", "spruce_log", 10);
  await clock.advance(5 * minute + 1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "15 minutes and a millisecond after the give: lapsed");
});

test("a poster's receipt counts as the taker's progress: 14 minutes after the first step, 10 received restarts the quiet clock", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.progressNeed("need-1", 1, false);
  await clock.advance(14 * minute);
  assert.equal(b.givenNeed("need-1", "poster", "spruce_log", 10), "open");
  await clock.advance(2 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "16 minutes after the first step, but 2 after the receipt: still open");
});

test("the two sides' counts of an item are not added: a poster's 1 and a taker's 1 of 2 stone leave it short", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ items: [{ item: "stone", count: 2 }] }));
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  assert.equal(b.givenNeed("need-1", "poster", "stone", 1), "open");
  assert.equal(b.givenNeed("need-1", "taker", "stone", 1), "open", "the higher of 1 and 1 stands: 1 of 2");
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1");
  assert.equal(b.givenNeed("need-1", "taker", "stone", 1), "open", "a side's count is its running total: 1 reported twice is 1, not 2");
  assert.equal(b.givenNeed("need-1", "taker", "stone", 2), "done");
});

test("a count above the need's count is capped, so the clock counts the capped count and a higher one restarts it", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ items: [{ item: "spruce_log", count: 4 }, { item: "stone", count: 2 }] }));
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  assert.equal(b.givenNeed("need-1", "taker", "spruce_log", 9), "open", "9 given of 4 needed: capped at 4");
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 5, false);
  await clock.advance(15 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "5 is a new high above the capped 4: 15 minutes after it, still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "a millisecond later: lapsed");
});

test("a taker's given count that is a new high restarts the quiet clock", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  assert.equal(b.givenNeed("need-1", "taker", "spruce_log", 2), "open");
  await clock.advance(10 * minute);
  assert.equal(b.givenNeed("need-1", "taker", "spruce_log", 3), "open");
  await clock.advance(15 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "15 minutes after the new high of 3: still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "a millisecond later: lapsed");
});

test("only a raised count is a step: a report of 0 or a poster's receipt before the first step leaves the start bound", async () => {
  for (const [side, count] of [["taker", 0], ["poster", 0], ["poster", 10]] as const) {
    const { b, clock } = needBoard();
    b.join("Finn", member());
    b.join("Theo", member());
    b.postNeed(needDraft({ to: ["Theo"] }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    await clock.advance(minute);
    assert.equal(b.givenNeed("need-1", side, "spruce_log", count), "open");
    await clock.advance(9 * minute + 1);
    assert.equal(b.openNeed("Finn", "woodcutting"), null, `a ${side} report of ${count}: no step, so startMs after the yes it has lapsed`);
  }
});

test("after the first step, a report that raises no count does not restart the quiet clock", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.givenNeed("need-1", "poster", "spruce_log", 10);
  b.progressNeed("need-1", 1, false);
  await clock.advance(10 * minute);
  b.givenNeed("need-1", "taker", "spruce_log", 0);
  await clock.advance(5 * minute + 1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "15 minutes and a millisecond after the first step: lapsed");
});

test("the taker's first give is the first step, also when the poster reported the receipt first: the quiet clock replaces the start bound", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.givenNeed("need-1", "poster", "spruce_log", 2);
  b.givenNeed("need-1", "taker", "spruce_log", 2);
  await clock.advance(10 * minute + 1);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "past startMs after the yes: still open");
});

test("givenNeed takes the higher side per item, never past the count: open until every item is covered, then delivered", () => {
  const { b } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ items: [{ item: "spruce_log", count: 4 }, { item: "stone", count: 2 }] }));
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  assert.equal(b.givenNeed("need-1", "taker", "spruce_log", 4), "open");
  assert.equal(b.givenNeed("need-1", "poster", "stone", 1), "open", "stone is one of two");
  assert.equal(b.givenNeed("need-1", "poster", "spruce_log", 9), "open", "the poster's 9 is capped at the 4 needed: stone is still short");
  assert.equal(b.givenNeed("need-1", "taker", "stone", 2), "done", "the taker's 2 covers the stone");
  assert.equal(b.openNeed("Finn", "woodcutting"), null);
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "delivered" }]);
});

test("a poster's report before any yes is no report: the need stays open and records nothing", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla"]);
  assert.equal(b.givenNeed("need-1", "poster", "spruce_log", 64), "open");
  assert.deepEqual(b.openNeed("Finn", "woodcutting")?.received, [], "64 given before any yes is not recorded");
});

// What a poster's own bag tells the board (spec D5 "Delivery"), and what ends a need that the board keeps for it.

test("a poster awaits nothing before a yes, then its taken needs and the items still to come", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  assert.deepEqual(b.awaitedBy("Finn"), { ids: new Set(), items: new Set() });
  b.takeNeed("need-1", "Theo");
  assert.deepEqual(b.awaitedBy("finn"), { ids: new Set(["need-1"]), items: new Set(["spruce_log"]) });
  assert.deepEqual(b.awaitedBy("Theo"), { ids: new Set(), items: new Set() }, "the taker awaits nothing");
});

test("a receipt takes at most what is still to come, adds to what was received, and reports it", () => {
  const { b } = takenByTheo();
  const watched = b.awaitedBy("Finn").ids;
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 2), watched, new Set(["ayla"])), [], "the taker is not near");
  assert.deepEqual(b.receive("Finn", [...gained("spruce_log", 1), ...gained("dirt", 9)], watched, NEAR), gained("spruce_log", 1));
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 9), watched, NEAR), gained("spruce_log", 3), "4 needed, 1 came: 3 of the 9");
  assert.deepEqual(b.needOf("need-1")?.received, gained("spruce_log", 4));
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 5), watched, NEAR), [], "all the spruce came: the rest is not the need's");
  assert.deepEqual(b.awaitedBy("Finn").items, new Set(["stone"]));
});

test("the item an errand hands over is taken though a trade has the taker owe it; another item of the need it owes too is not", () => {
  const { b } = takenByTheo();
  const watched = b.awaitedBy("Finn").ids;
  b.progressNeed("need-1", 4, true, "spruce_log");
  assert.deepEqual(b.receive("Finn", [...gained("spruce_log", 4), ...gained("stone", 2)], watched, NEAR, () => true), gained("spruce_log", 4));
});

test("a need not watched at the previous look takes nothing: what was gained before the yes is no delivery", () => {
  const { b } = takenByTheo();
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 20), new Set(), NEAR), []);
  assert.deepEqual(b.needOf("need-1")?.received, []);
});

test("the receipt that covers the need ends it delivered, and the ended need told to the peers has the final counts", () => {
  const { b } = needBoard();
  const ends: Need[] = [];
  b.join("Finn", { needEnded: (need) => ends.push(need) });
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"], items: gained("spruce_log", 4) }));
  b.takeNeed("need-1", "Theo");
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 4), b.awaitedBy("Finn").ids, NEAR), gained("spruce_log", 4));
  assert.equal(b.needOf("need-1"), null);
  assert.deepEqual(ends.map((need) => need.received), [gained("spruce_log", 4)]);
});

test("what the taker saw the poster take of an ended need is still the need's for a minute, once", async () => {
  const { b, clock } = takenByTheo();
  const watched = b.awaitedBy("Finn").ids;
  b.givenNeed("need-1", "taker", "spruce_log", 3);
  b.endNeed("need-1", "cancelled");
  assert.deepEqual(b.awaitedBy("Finn"), { ids: new Set(["need-1"]), items: new Set(["spruce_log"]) });
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 2), watched, NEAR), gained("spruce_log", 2));
  await clock.advance(minute);
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 5), watched, NEAR), gained("spruce_log", 1), "a minute after the end: the last of the 3");
  assert.deepEqual(b.awaitedBy("Finn"), { ids: new Set(), items: new Set() });
});

test("an ended need's unseen items are forgotten after a minute", async () => {
  const { b, clock } = takenByTheo();
  const watched = b.awaitedBy("Finn").ids;
  b.givenNeed("need-1", "taker", "spruce_log", 3);
  b.endNeed("need-1", "failed");
  await clock.advance(minute + 1);
  b.lapse();
  assert.deepEqual(b.awaitedBy("Finn"), { ids: new Set(), items: new Set() });
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 3), watched, NEAR), []);
});
