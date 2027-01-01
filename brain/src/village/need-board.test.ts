// The village board's needs (`need-board.ts`), through the board that holds them: posting, whispers, takes and the
// bounds that end a need. Its counts are `need-board-counts.test.ts`, what keeps or ends a taken one
// `need-board-held-goods.test.ts`.
import assert from "node:assert/strict";
import test from "node:test";
import type { VillageBoard } from "./board.ts";
import { member, minute, needBoard, needDraft } from "./need-fixtures.test.ts";
import { describeVillageNote } from "./notes.ts";

test("a posted need is open for its poster and activity; a second need of that activity is refused", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  assert.equal(b.postNeed(needDraft()), true);
  assert.equal(b.openNeed("finn", "woodcutting")?.id, "need-1", "the poster's name matches in any case");
  assert.equal(b.postNeed(needDraft({ id: "need-2" })), false, "a second need of the same activity is refused");
  assert.equal(b.postNeed(needDraft({ id: "need-3", activity: "mining" })), true, "another activity is posted");
});

test("a need nobody is whispered to does not lapse, however long it waits", async () => {
  const { b, clock } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.postNeed(needDraft());
  await clock.advance(60 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "nothing starts its answer clock but a whisper");
  assert.deepEqual(finn.ended, []);
});

test("whispering starts the answer clock: open at requestAnswerMinutes, lapsed a millisecond later, and the poster is told", async () => {
  const { b, clock } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  await clock.advance(2 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "exactly requestAnswerMinutes after the whisper: still open");
  await clock.advance(1);
  b.lapse(clock.now());
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "lapsed" }], "lapse() alone ends it and tells, before any read");
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "one millisecond later: lapsed");
});

test("a whisper refused for one member leaves the others, and only the members whispered are told to expect the need", () => {
  const { b } = needBoard();
  const finn = member();
  const ayla = member();
  const theo = member();
  b.join("Finn", finn);
  b.join("Ayla", ayla);
  b.join("Theo", theo);
  b.postNeed(needDraft());
  b.whispered("need-1", ["Theo"]);
  assert.deepEqual(b.openNeed("Finn", "woodcutting")?.to, ["Theo"]);
  assert.deepEqual(theo.expected, ["need-1"]);
  assert.deepEqual(ayla.expected, [], "Ayla's whisper was refused: it is not told to expect the need");
});

test("a whisper refused for every member ends the need failed, and the poster is told once", () => {
  const { b } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ id: "need-2", activity: "mining" }));
  b.whispered("need-2", []);
  assert.equal(b.openNeed("Finn", "mining"), null);
  assert.deepEqual(finn.ended, [{ id: "need-2", why: "failed" }]);
});

test("takeNeed is true once for a member in `to`: false for a second taker and for a name not in `to`", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  assert.equal(b.takeNeed("need-1", "Theo"), true);
  assert.equal(b.takeNeed("need-1", "Ayla"), false, "a second taker");
  b.postNeed(needDraft({ id: "need-2", activity: "mining", to: ["Ayla"] }));
  b.whispered("need-2", ["Ayla"]);
  assert.equal(b.takeNeed("need-2", "Theo"), false, "a name not in `to`");
  assert.equal(b.takeNeed("need-2", "AYLA"), true, "names match in any case");
});

test("a taken need with no first step within startMs lapses; exactly startMs after the yes it is still open", async () => {
  const { b, clock } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  await clock.advance(minute);
  b.takeNeed("need-1", "Theo");
  await clock.advance(10 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "exactly startMs after the yes: still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "one millisecond later, with no first step: lapsed");
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "lapsed" }]);
});

test("after the first step, 15 quiet minutes lapse the need; exactly 15 minutes it is still open", async () => {
  const { b, clock } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  await clock.advance(5 * minute);
  b.progressNeed("need-1", 0, false);
  await clock.advance(15 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "exactly 15 quiet minutes after the first step, 20 after the yes: still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "one millisecond later: lapsed");
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "lapsed" }]);
});

test("a carried count equal to or below the last high does not restart the quiet clock", async () => {
  for (const again of [4, 3]) {
    const { b, clock } = needBoard();
    b.join("Finn", member());
    b.join("Ayla", member());
    b.join("Theo", member());
    b.postNeed(needDraft());
    b.whispered("need-1", ["Ayla", "Theo"]);
    b.takeNeed("need-1", "Theo");
    b.progressNeed("need-1", 4, false);
    await clock.advance(10 * minute);
    b.progressNeed("need-1", again, false);
    await clock.advance(5 * minute + 1);
    assert.equal(b.openNeed("Finn", "woodcutting"), null, `a count of ${again} after a high of 4: 15 minutes and a millisecond after the last new high, lapsed`);
  }
});

test("a new high of the carried count restarts the quiet clock: 15 minutes after it the need is still open", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.progressNeed("need-1", 4, false);
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 5, false);
  await clock.advance(15 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "15 minutes after the new high: still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "a millisecond later: lapsed");
});

test("while holding (all carried, or a give running) the clock does not end the need, and the holding time does not count toward its 15 minutes", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.progressNeed("need-1", 1, false);
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 1, true);
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 1, true);
  await clock.advance(20 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "holding: the clock does not end it");
  assert.equal(b.heldBy("THEO"), 1, "the taker holds one need");
  assert.equal(b.heldBy("Ayla"), 0, "another member holds none");
  b.progressNeed("need-1", 1, false);
  await clock.advance(5 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "10 quiet minutes before the hold and 5 after it: 15, still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "a millisecond later: lapsed (the hold restarted nothing)");
});

test("a new high reached while holding gets no held time added: 15 quiet minutes from the release", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.progressNeed("need-1", 1, true);
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 2, true);
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 2, false);
  await clock.advance(15 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "exactly 15 minutes after the release: still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "a millisecond later: lapsed");
});

test("when every member in `to` declines, the need ends declined and the poster is told", () => {
  const { b } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.declineNeed("need-1", "Ayla");
  assert.deepEqual(b.openNeed("Finn", "woodcutting")?.to, ["Theo"]);
  b.declineNeed("need-1", "Theo");
  assert.equal(b.openNeed("Finn", "woodcutting"), null);
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "declined" }]);
});

test("a late no after the take changes nothing: the need stays Theo's, and nothing is journalled", () => {
  const { b, journal } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  const before = journal.length;
  b.declineNeed("need-1", "Ayla");
  assert.equal(b.openNeed("Finn", "woodcutting")?.taker, "Theo");
  assert.equal(journal.length, before);
});

test("after any end, the poster can post a need of the same activity again", async () => {
  const ends: [string, (b: VillageBoard, clock: { advance(ms: number): Promise<void> }) => Promise<void>][] = [
    ["delivered", async (b) => { b.takeNeed("need-1", "Theo"); b.givenNeed("need-1", "taker", "spruce_log", 64); }],
    ["lapsed", async (b, clock) => { b.whispered("need-1", ["Ayla", "Theo"]); await clock.advance(2 * minute + 1); }],
    ["declined", async (b) => { b.declineNeed("need-1", "Ayla"); b.declineNeed("need-1", "Theo"); }],
    ["failed", async (b) => { b.whispered("need-1", []); }],
    ["cancelled", async (b) => { b.endNeed("need-1", "cancelled"); }],
  ];
  for (const [why, end] of ends) {
    const { b, clock } = needBoard();
    b.join("Finn", member());
    b.join("Ayla", member());
    b.join("Theo", member());
    b.postNeed(needDraft());
    if (why !== "lapsed") b.whispered("need-1", why === "failed" ? [] : ["Ayla", "Theo"]);
    await end(b, clock);
    assert.equal(b.postNeed(needDraft({ id: "need-2" })), true, `after ${why}: a new need is posted`);
  }
});

test("a need ends once: cancelling it tells the poster and the taker, and a second end tells nobody", () => {
  const { b } = needBoard();
  const finn = member();
  const theo = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", theo);
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.endNeed("need-1", "cancelled");
  b.endNeed("need-1", "cancelled");
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "cancelled" }]);
  assert.deepEqual(theo.ended, [{ id: "need-1", why: "cancelled" }]);
  assert.equal(b.heldBy("Theo"), 0, "an ended need is no longer held");
});

test("endedLately is true for every end but a delivery, and for a lapse with no part given", async () => {
  const ends: [string, (b: VillageBoard) => void][] = [
    ["cancelled", (b) => b.endNeed("need-1", "cancelled")],
    // Failed after a whisper: with none sent it asked nobody (the case at the end of the file).
    ["failed", (b) => { b.whispered("need-1", ["Ayla"]); b.endNeed("need-1", "failed"); }],
    ["declined", (b) => { b.declineNeed("need-1", "Ayla"); b.declineNeed("need-1", "Theo"); }],
  ];
  for (const [why, end] of ends) {
    const { b } = needBoard();
    b.join("Finn", member());
    b.join("Ayla", member());
    b.join("Theo", member());
    b.postNeed(needDraft());
    end(b);
    assert.equal(b.endedLately("Finn", "woodcutting", 10 * minute), true, why);
  }
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  await clock.advance(2 * minute + 1);
  b.lapse(clock.now());
  assert.equal(b.endedLately("Finn", "woodcutting", 10 * minute), true, "lapsed, nothing given");
});

test("endedLately is false for a delivery, for a lapse after a part, and for an end outside the window", async () => {
  const delivered = needBoard();
  delivered.b.join("Finn", member());
  delivered.b.join("Ayla", member());
  delivered.b.join("Theo", member());
  delivered.b.postNeed(needDraft({ items: [{ item: "spruce_log", count: 2 }] }));
  delivered.b.takeNeed("need-1", "Theo");
  delivered.b.givenNeed("need-1", "taker", "spruce_log", 2);
  assert.equal(delivered.b.endedLately("Finn", "woodcutting", 10 * minute), false, "a delivery");

  const part = needBoard();
  part.b.join("Finn", member());
  part.b.join("Ayla", member());
  part.b.join("Theo", member());
  part.b.postNeed(needDraft());
  part.b.whispered("need-1", ["Ayla", "Theo"]);
  part.b.takeNeed("need-1", "Theo");
  part.b.givenNeed("need-1", "taker", "spruce_log", 10);
  await part.clock.advance(15 * minute + 1);
  part.b.lapse();
  assert.equal(part.b.endedLately("Finn", "woodcutting", 10 * minute), false, "a lapse after 10 of 64 were given");

  const window = needBoard();
  window.b.join("Finn", member());
  window.b.join("Ayla", member());
  window.b.postNeed(needDraft());
  window.b.endNeed("need-1", "cancelled");
  await window.clock.advance(10 * minute);
  assert.equal(window.b.endedLately("Finn", "woodcutting", 10 * minute), true, "exactly the window after the end: still lately");
  await window.clock.advance(1);
  assert.equal(window.b.endedLately("Finn", "woodcutting", 10 * minute), false, "a millisecond past the window: not lately");
});

test("the help note's sentence names each covered activity, and says so when none is covered yet", () => {
  assert.equal(describeVillageNote({ kind: "help", covered: {} }), "No help covered my work yet.");
  assert.equal(describeVillageNote({ kind: "help", covered: { woodcutting: "Ayla" } }), "Help covered my work: woodcutting by Ayla.");
});

test("needFor gives a member the open need it was asked to take, and nothing once a member took it", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  assert.equal(b.needFor("Ayla", "Finn")?.id, "need-1");
  assert.equal(b.needFor("Mira", "Finn"), null, "a member not asked");
  b.takeNeed("need-1", "Theo");
  assert.equal(b.needFor("Ayla", "Finn"), null, "taken by Theo");
});

test("a need's post, take, decline and end are each journalled once, with the need's id", () => {
  const { b, journal } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.endNeed("need-1", "cancelled");
  b.postNeed(needDraft({ id: "need-2", activity: "mining", to: ["Ayla"] }));
  b.whispered("need-2", ["Ayla"]);
  b.declineNeed("need-2", "Ayla");
  assert.deepEqual(journal[0], { kind: "village", event: "need", id: "need-1", poster: "Finn", activity: "woodcutting", items: [{ item: "spruce_log", count: 64 }], to: ["Ayla", "Theo"] });
  assert.deepEqual(journal[1], { kind: "village", event: "need_taken", id: "need-1", poster: "Finn", activity: "woodcutting", by: "Theo" });
  assert.deepEqual(journal[2], { kind: "village", event: "need_over", id: "need-1", poster: "Finn", activity: "woodcutting", why: "cancelled" });
  assert.deepEqual(journal[4], { kind: "village", event: "need_declined", id: "need-2", poster: "Finn", activity: "mining", by: "Ayla" });
  assert.deepEqual(journal.map((event) => event.event), ["need", "need_taken", "need_over", "need", "need_declined", "need_over"]);
  assert.deepEqual(journal.filter((event) => event.event === "need_over").map((event) => event.why), ["cancelled", "declined"]);
  assert.deepEqual(journal.map((event) => event.id), ["need-1", "need-1", "need-1", "need-2", "need-2", "need-2"]);
});

test("needFor gives a member the newest untaken need asked of it, and the older one once the newest is taken", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla"]);
  b.postNeed(needDraft({ id: "need-2", activity: "mining", to: ["Ayla"] }));
  b.whispered("need-2", ["Ayla"]);
  assert.equal(b.needFor("Ayla", "Finn")?.id, "need-2", "the newest, the one just whispered");
  b.takeNeed("need-2", "Ayla");
  assert.equal(b.needFor("Ayla", "Finn")?.id, "need-1");
});

test("a need that ends with no whisper sent asked nobody: it is not lately ended, and an end after one whisper is", () => {
  const unsent = needBoard();
  unsent.b.join("Finn", member());
  unsent.b.join("Theo", member());
  unsent.b.postNeed(needDraft({ to: ["Theo"] }));
  unsent.b.whispered("need-1", []);
  assert.equal(unsent.b.needOf("need-1"), null, "ended failed");
  assert.equal(unsent.b.endedLately("Finn", "woodcutting", 10 * minute), false);

  const sent = needBoard();
  sent.b.join("Finn", member());
  sent.b.join("Theo", member());
  sent.b.join("Ayla", member());
  sent.b.postNeed(needDraft());
  sent.b.whispered("need-1", ["Theo"]);
  sent.b.endNeed("need-1", "cancelled");
  assert.equal(sent.b.endedLately("Finn", "woodcutting", 10 * minute), true);
});
