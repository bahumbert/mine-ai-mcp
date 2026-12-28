// An errand's goods reach the one who asked (village run PL1, 28 Dec): goods left at their feet keep the need open until
// their bag shows them, and goods for an asker who keeps walking go into their own chest, or are tried again while they
// are in view. Theo's errand is `errand-fixtures.test.ts`.
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "../actions.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import { errandClose, errandInput } from "./errand.ts";
import { errandOf, give, LOG, MIN, type ErrandSetup } from "./errand-fixtures.test.ts";
import { openNeedText } from "./help-notice.ts";

const MOVING = "[DROP_RECIPIENT_MOVING] Ayla did not stand still within 2 blocks for 10 s; nothing was tossed. Hand over again once they stop.";
const detailOf = (result: { readonly status: string; readonly detail?: string }): string => result.detail ?? "";
/** Ayla's poll sees `count` logs new in her bag; Theo is near her or not. */
const receives = (e: ReturnType<typeof errandOf>, count: number, near: readonly string[] = []) =>
  e.board.receive("Ayla", [{ item: LOG, count }], e.board.awaitedBy("Ayla").ids, new Set(near));

test("goods left at the asker's feet: the errand ends done with the need open, and the asker's pickup delivers it, the helper gone", async () => {
  const e = errandOf(4, 4);
  e.toss(4, 0);
  const result = await e.send(give(4));
  assert.match(detailOf(result), /left 4 spruce_log at Ayla's feet \(not picked up yet\); it counts when "Ayla" picks it up: give no more of it/u);
  assert.deepEqual(errandClose(e.help, e.work.objective, "done", "gave them"), { outcome: "done", detail: "gave them" });
  assert.notEqual(e.need(), null, "the need waits for Ayla's bag");
  receives(e, 4);
  assert.equal(e.need(), null);
  assert.equal(e.board.endedLately("Ayla", "woodcutting", MIN), false, "delivered, so the next ask is offered");
});

test("what lies at the asker's feet is not owed again: no send-back to the helper and no held request", async () => {
  const e = errandOf(4, 4);
  e.toss(4, 0);
  await e.send(give(4));
  assert.deepEqual(errandInput(e.help, e.work.objective), {});
  assert.equal(e.board.heldBy("Theo"), 0);
});

test("with the helper away only what it left counts, not what else the asker gains; the rest is still owed", async () => {
  const e = errandOf(8, 4);
  e.toss(4, 0);
  await e.send(give(4));
  assert.match(errandInput(e.help, e.work.objective).errandOwes ?? "", /you still owe "Ayla" 4 spruce_log/u);
  receives(e, 6);
  assert.deepEqual(e.need()?.received, [{ item: LOG, count: 4 }]);
});

test("the asker's blocked step is told where the goods lie, and the need ends at its quiet bound when nobody takes them", async () => {
  const e = errandOf(4, 4);
  e.toss(4, 0);
  await e.send(give(4));
  errandClose(e.help, e.work.objective, "done", "gave them");
  const need = e.need();
  assert.ok(need !== null);
  assert.match(openNeedText(need, e.clock.now()), /"Theo" left 4 spruce_log for you on the ground at 0 64 0: go_to 0 64 0 picks up what still lies there/u);
  await e.clock.advance(15 * MIN);
  assert.notEqual(e.need(), null);
  await e.clock.advance(1_000);
  assert.equal(e.need(), null);
});

test("a toss another player took leaves nothing at the asker's feet: the errand's end fails the need", async () => {
  const e = errandOf(4, 4);
  e.toss(4, 0, ["Mo"]);
  await e.send(give(4));
  assert.equal(errandClose(e.help, e.work.objective, "done", "gave them").outcome, "failed");
  assert.equal(e.need(), null);
});

const CHEST = { x: 2, y: 64, z: 2 } as const;

/** Ayla has a chest at {@link CHEST}; a deposit moves `put` logs out of Theo's bag, and his data shows the chest after it. */
function withChest(carried: number, put: number, setup: ErrandSetup = {}) {
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  const e = errandOf(4, carried, { ...setup, peer: { chestFor: async () => CHEST }, options: { chestBoard } });
  e.runtime.succeedNext.use_container = { result: { container: { transfers: [{ item: LOG, transferred: put }] } }, effect: () => e.runtime.addItem(LOG, -put) };
  const query = e.runtime.queryBotData.bind(e.runtime);
  e.runtime.queryBotData = async (sql) => sql.includes("FROM observed_containers")
    ? [[e.runtime.snapshot.dimension, "chest", 27, JSON.stringify([{ slot: 0, item: LOG, count: put }]), "2026-12-28T03:00:00.000Z"]]
    : query(sql);
  const tools = () => e.runtime.submitted.map((call) => call.tool).filter((tool) => tool === "drop_item" || tool === "use_container");
  return { ...e, chestBoard, tools };
}

test("an asker who keeps walking and has a chest gets the goods in it: delivered, and the chest is told to their data", async () => {
  const e = withChest(4, 4);
  e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
  const result = await e.send(give(4));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /"Ayla" kept moving, so I left 4 spruce_log in their chest at 2 64 2/u);
  assert.deepEqual(e.tools(), ["drop_item", "use_container"]);
  assert.equal(e.need(), null, "delivered");
  assert.deepEqual(e.runtime.chestAccesses.map((access) => [access.operation, "owner" in access ? access.owner : ""]), [["grant", "Ayla"], ["revoke", "Ayla"]]);
  assert.deepEqual(e.chestBoard.takeReports("Ayla").map((report) => [report.by, report.position]), [["Theo", CHEST]]);
});

test("an asker out of sight who has a chest gets the goods in it", async () => {
  const e = withChest(4, 4);
  e.runtime.snapshot = { ...e.runtime.snapshot, players: [{ username: "Ayla", position: null }] };
  const result = await e.send(give(4));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(e.need(), null, "delivered");
});

test("a part put in the asker's chest is counted, and the rest is still owed", async () => {
  const e = withChest(4, 3);
  e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
  const result = await e.send(give(4));
  assert.match(detailOf(result), /left 3 spruce_log in their chest at 2 64 2.*you still owe "Ayla" 1 spruce_log/u);
  assert.deepEqual(e.need()?.taken, [{ item: LOG, count: 3 }]);
});

/** Each drop takes `seconds` on the board's clock; the first `busy` of them find Ayla moving, the next takes all four. */
function walking(busy: number, seconds: number) {
  const e = errandOf(4, 4);
  for (let i = 0; i < busy; i += 1) e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
  e.toss(4, 4);
  e.onGive(() => e.clock.advance(seconds * 1_000));
  const drops = () => e.runtime.submitted.filter((call) => call.tool === "drop_item").length;
  return { ...e, drops };
}

test("an asker with no chest who keeps walking is tried again by the same give, and gets the goods at their next stop", async () => {
  const e = walking(2, 10);
  const result = await e.send(give(4));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(e.drops(), 3);
  assert.equal(e.need(), null, "delivered");
});

test("the tries for a walking asker end after a minute, with the items kept and what to send next", async () => {
  const e = walking(10, 20);
  const result = await e.send(give(4));
  assert.equal(e.drops(), 3);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /DROP_RECIPIENT_MOVING.*I tried for 60 s and still carry them: give_item again, which follows them; wait only keeps you still/u);
});

test("a stop between two tries sends no other toss", async () => {
  const e = walking(10, 10);
  e.onGive(() => { if (e.drops() === 1) e.work.running!.controller.abort(); });
  const result = await e.send(give(4));
  assert.equal(result.status, "stopped");
  assert.equal(e.drops(), 2);
});

test("a give of its own goal to a walking player is tried once: only an errand is tried again", async () => {
  const e = walking(1, 1);
  const step: Step = give(4);
  const result = await e.send(step, { ...e.work, objective: { text: "give", requester: null, purpose: "exploring" } });
  assert.equal(result.status, "failed");
  assert.equal(e.drops(), 1);
});
