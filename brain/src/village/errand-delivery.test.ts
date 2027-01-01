// An errand's goods reach the one who asked (village run PL1, 28 Dec): goods left at their feet keep the need open until
// their bag shows them, and goods for an asker who keeps walking go into their own chest, or are tried again while they
// are in view. Theo's errand is `errand-fixtures.test.ts`.
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "../actions.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import type { SkillContext } from "../skills.ts";
import { atNextDeposit } from "../testing-containers.ts";
import { errandClose, errandInput } from "./errand.ts";
import { errandOf, give, LOG, MIN, type ErrandSetup } from "./errand-fixtures.test.ts";
import { handOver, type GiveStep } from "./errand-hand-over.ts";
import { openNeedText } from "./help-notice.ts";
import { cameSoFar } from "./need.ts";
import { AYLA_DOOR, DIRK_DOOR, plotRow, villager, World } from "./village-fixtures.test.ts";

const MOVING = "[DROP_RECIPIENT_MOVING] Ayla did not stand still within 2 blocks for 10 s; nothing was tossed. Hand over again once they stop.";
const detailOf = (result: { readonly status: string; readonly detail?: string }): string => result.detail ?? "";
/** Ayla's poll sees `count` logs new in her bag; Theo is near her or not. */
const receives = (e: ReturnType<typeof errandOf>, count: number, near: readonly string[] = []) =>
  e.board.receive("Ayla", [{ item: LOG, count }], e.board.awaitedBy("Ayla").ids, new Set(near));

test("goods left at the asker's feet: the errand ends done with the need open, and the asker's pickup delivers it, the helper gone", async () => {
  const e = errandOf(4, 4);
  e.toss(4, 0);
  const result = await e.send(give(4));
  assert.match(detailOf(result), /left 4 spruce_log at Ayla's feet \(not picked up yet\); it counts when "Ayla" picks it up: give no more of those 4/u);
  assert.deepEqual(errandClose(e.help, e.work.objective, "done", "gave them"), { outcome: "done", detail: "gave them" });
  assert.notEqual(e.need(), null, "the need waits for Ayla's bag");
  assert.deepEqual([errandInput(e.help, e.work.objective), e.board.heldBy("Theo")], [{}, 0], "nothing owed again, nothing held");
  receives(e, 4);
  assert.equal(e.need(), null);
  assert.equal(e.board.endedLately("Ayla", "woodcutting", MIN), false, "delivered, so the next ask is offered");
  assert.deepEqual(e.goodsRows(), [{ kind: "village", event: "need_left", id: "n1", poster: "Ayla", activity: "woodcutting", items: [{ item: LOG, count: 4 }], spot: { x: 3, y: 64, z: 0, dimension: "minecraft:overworld" }, by: "Theo" }]);
});

test("with the helper away only what it left counts, not what else the asker gains; the rest is still owed", async () => {
  const e = errandOf(8, 4);
  e.toss(4, 0);
  await e.send(give(4));
  assert.match(errandInput(e.help, e.work.objective).errandOwes ?? "", /you still owe "Ayla" 4 spruce_log/u);
  receives(e, 6);
  assert.deepEqual(e.need()?.received, [{ item: LOG, count: 4 }]);
});

test("the asker's blocked step is told where the goods lie, and the need ends when they would have despawned", async () => {
  const e = errandOf(4, 4);
  e.toss(4, 0);
  await e.send(give(4));
  errandClose(e.help, e.work.objective, "done", "gave them");
  const need = e.need();
  assert.ok(need !== null);
  // The dimension is named only when it is not the asker's own, in either spelling.
  assert.match(openNeedText(need, e.clock.now(), "overworld"), /"Theo" left 4 spruce_log for you on the ground at 3 64 0: go_to 3 64 0 picks up what still lies there/u);
  assert.match(openNeedText(need, e.clock.now(), "minecraft:the_nether"), /on the ground at 3 64 0 in overworld, not in your dimension: go there, then go_to 3 64 0 picks up what still lies there/u);
  await e.clock.advance(5 * MIN);
  assert.notEqual(e.need(), null);
  await e.clock.advance(1_000);
  assert.equal(e.need(), null);
});

/** Theo's 4 logs left at Ayla's feet with the world at age 1000; `world.age` is what Ayla's status says now. */
async function leftAtAge(world: { age: number }) {
  const e = errandOf(4, 4, { peer: { worldAge: () => world.age } });
  e.runtime.snapshot = { ...e.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 5, worldAge: 1_000 } };
  e.toss(4, 0);
  await e.send(give(4));
  errandClose(e.help, e.work.objective, "done", "gave them");
  return e;
}

for (const tps of [20, 10]) {
  test(`what lies at the feet goes after its 6000 ticks of the world, at ${tps} ticks a second`, async () => {
    const world = { age: 1_000 };
    const e = await leftAtAge(world);
    const seconds = 6_000 / tps;
    await e.clock.advance((seconds - 10) * 1_000);
    world.age += (seconds - 10) * tps;
    assert.notEqual(e.need(), null);
    await e.clock.advance(10_000);
    world.age += 10 * tps;
    assert.equal(e.need(), null);
  });
}

// The asker left the dimension, so nobody reads its age: at 10 tps the goods have half their life left after 5 minutes.
test("goods whose world's age can no longer be read are still the asker's to pick up after 5 minutes", async () => {
  const e = await leftAtAge({ age: 1_000 });
  e.ayla.position = { ...e.ayla.position, dimension: "minecraft:the_nether" };
  await e.clock.advance(5 * MIN + 1_000);
  assert.deepEqual(errandInput(e.help, e.work.objective), {}, "nothing owed again");
  receives(e, 4);
  assert.equal(e.need(), null);
  assert.equal(e.board.endedLately("Ayla", "woodcutting", MIN), false, "delivered");
});

// The toss comes at the end of the walk up and the wait for the asker to stand still, seconds after the give began.
for (const { read, age } of [{ read: "as read after the toss", age: 1_200 }, { read: "as read before it when that status fails", age: 1_000 }]) {
  test(`the life of goods left at the feet counts from the world age ${read}`, async () => {
    const e = errandOf(4, 4);
    e.runtime.snapshot = { ...e.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 5, worldAge: 1_000 } };
    e.toss(4, 0);
    e.onGive(() => {
      e.runtime.snapshot = { ...e.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 5, worldAge: 1_200 } };
      if (age === 1_200) return;
      const status = e.runtime.status.bind(e.runtime);
      e.runtime.status = () => { e.runtime.status = status; return Promise.reject(new Error("no status")); };
    });
    const result = await e.send(give(4));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.equal(e.need()?.atFeetAge, age);
  });
}

test("goods despawned while the errand runs are owed again", async () => {
  const e = errandOf(4, 4);
  e.toss(4, 0);
  await e.send(give(4));
  await e.clock.advance(5 * MIN + 1_000);
  assert.match(errandInput(e.help, e.work.objective).errandOwes ?? "", /you still owe "Ayla" 4 spruce_log/u);
});

test("with a surplus carried, nothing is held once all that is owed lies there: the need's quiet clock runs", async () => {
  const e = errandOf(4, 8);
  e.toss(4, 0);
  await e.send(give(4));
  assert.equal(e.need()?.holding, false);
});

test("a second toss left at the feet adds to the first: nothing is owed, and all of it counts", async () => {
  const e = errandOf(8, 8);
  e.toss(4, 0);
  const first = await e.send(give(4));
  assert.match(detailOf(first), /give no more of those 4; you still owe "Ayla" 4 spruce_log/u);
  e.toss(4, 0);
  await e.send(give(4));
  assert.deepEqual(errandInput(e.help, e.work.objective), {});
  receives(e, 8);
  assert.equal(e.need(), null, "delivered");
  assert.deepEqual(e.goodsRows().map((row) => row.items), [[{ item: LOG, count: 4 }], [{ item: LOG, count: 4 }]], "one row for each toss left, of what that toss left");
});

test("a toss taken after one left at the feet keeps the first one due: the errand's end does not fail the need", async () => {
  const e = errandOf(8, 8);
  e.toss(4, 0);
  await e.send(give(4));
  e.toss(4, 4);
  await e.send(give(4));
  assert.deepEqual(errandInput(e.help, e.work.objective), {});
  assert.equal(errandClose(e.help, e.work.objective, "done", "gave them").outcome, "done");
  receives(e, 8);
  assert.equal(e.need(), null, "delivered");
  assert.equal(e.goodsRows().length, 1, "a toss that was taken leaves nothing to write down");
});

test("once what lay there is picked up, a need whose errand is over ends, though a part was never handed over", async () => {
  const e = errandOf(8, 4);
  e.toss(4, 0);
  await e.send(give(4));
  errandClose(e.help, e.work.objective, "failed", "no more logs");
  assert.equal(e.board.heldBy("Theo"), 0);
  receives(e, 4);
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

/** The next deposit moves `put` logs out of Theo's bag and answers so; the look before it goes through. */
const deposits = (e: ReturnType<typeof errandOf>, put: number): void => atNextDeposit(e.runtime, () => {
  e.runtime.succeedNext.use_container = { result: { container: { transfers: [{ item: LOG, transferred: put }] } }, effect: () => e.runtime.addItem(LOG, -put) };
});

/** Ayla has a chest at {@link CHEST}; a deposit moves `put` logs out of Theo's bag, and his data shows the chest after it. */
function withChest(carried: number, put: number, setup: ErrandSetup = {}) {
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  const e = errandOf(4, carried, { ...setup, peer: { chestFor: async () => CHEST, ...setup.peer }, options: { chestBoard } });
  deposits(e, put);
  const query = e.runtime.queryBotData.bind(e.runtime);
  e.runtime.queryBotData = async (sql) => sql.includes("FROM observed_containers")
    ? [[e.runtime.snapshot.dimension, "chest", 27, JSON.stringify([{ slot: 0, item: LOG, count: put }]), "2026-12-28T03:00:00.000Z"]]
    : query(sql);
  const tools = () => e.runtime.submitted.map((call) => call.tool).filter((tool) => tool === "drop_item" || tool === "use_container");
  return { ...e, chestBoard, tools };
}

for (const { asker, walking: moves, said } of [
  { asker: "who keeps walking", walking: true, said: /"Ayla" kept moving, so I left 4 spruce_log in their chest at 2 64 2/u },
  { asker: "out of sight", walking: false, said: /"Ayla" is out of sight, so I left 4 spruce_log in their chest at 2 64 2/u },
]) {
  test(`an asker ${asker} who has a chest gets the goods in it: delivered, and the chest is told to their data by then`, async () => {
    // What is on its way to their data when they hear the need ended: their next step looks for the goods.
    let reported: [string, unknown][] = [];
    const e = withChest(4, 4, { peer: { needEnded: () => { reported = e.chestBoard.takeReports("Ayla").map((report) => [report.by, report.position]); } } });
    if (moves) e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
    else e.runtime.snapshot = { ...e.runtime.snapshot, players: [{ username: "Ayla", position: null }] };
    const result = await e.send(give(4));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.match(detailOf(result), said);
    assert.equal(e.need(), null, "delivered");
    assert.deepEqual(e.runtime.chestAccesses.map((access) => [access.operation, "owner" in access ? access.owner : ""]), [["grant", "Ayla"], ["revoke", "Ayla"]]);
    assert.deepEqual(reported, [["Theo", CHEST]]);
    assert.deepEqual(e.goodsRows(), [{ kind: "village", event: "need_stored", id: "n1", poster: "Ayla", activity: "woodcutting", items: [{ item: LOG, count: 4 }], spot: { ...CHEST, dimension: "minecraft:overworld" }, by: "Theo" }]);
  });
}

for (const { where, event, give: arrange } of [
  { where: "left at their feet", event: "need_left", give: () => { const e = errandOf(4, 4); e.toss(4, 0); return e; } },
  { where: "put in their chest", event: "need_stored", give: () => { const e = withChest(4, 4); e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] }); return e; } },
]) {
  test(`goods ${where} after the asker stopped asking are still written down`, async () => {
    const e = arrange();
    e.onGive(() => e.board.endNeed("n1", "cancelled"));
    await e.send(give(4));
    assert.equal(e.need(), null);
    assert.deepEqual(e.goodsRows().map((row) => [row.event, row.by, row.items]), [[event, "Theo", [{ item: LOG, count: 4 }]]]);
  });
}

test("goods put in the asker's chest are not awaited in their bag: the same item gained next to the helper is left to the trades", async () => {
  const e = withChest(4, 4);
  e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
  const watched = e.board.awaitedBy("Ayla").ids;
  await e.send(give(4));
  assert.equal(e.need(), null, "delivered");
  assert.deepEqual(e.board.receive("Ayla", [{ item: LOG, count: 4 }], watched, new Set(["theo"])), []);
});

for (const [helper, near] of [["near", ["theo"]], ["gone", []]] as const) {
  test(`3 put in the chest and 1 left at the feet, picked up with the helper ${helper}: delivered, and no more than that 1 is the need's`, async () => {
    const e = withChest(4, 3);
    e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
    await e.send(give(4));
    e.toss(1, 0);
    await e.send(give(1));
    assert.notEqual(e.need(), null, "waits for the one at the feet");
    assert.deepEqual(errandInput(e.help, e.work.objective), {}, "nothing owed again");
    // A payment of 5 comes in with the log picked up: only the log is the need's.
    assert.deepEqual(receives(e, 6, near), [{ item: LOG, count: 1 }]);
    assert.equal(e.need(), null, "delivered");
  });
}

test("a part put in the asker's chest is counted, and the rest is still owed", async () => {
  const e = withChest(4, 3);
  e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
  const result = await e.send(give(4));
  assert.match(detailOf(result), /left 3 spruce_log in their chest at 2 64 2.*you still owe "Ayla" 1 spruce_log/u);
  assert.deepEqual(cameSoFar(e.need()!), [{ item: LOG, count: 3 }]);
  e.toss(1, 1);
  await e.send(give(1));
  assert.equal(e.helped(), "fetched 4 spruce_log for you, and put 3 spruce_log of that in your chest at 2 64 2");
});

test("an asker told that goods came is told how many of them are in its chest, and where", async () => {
  const e = withChest(4, 3);
  e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
  await e.send(give(4));
  assert.match(openNeedText(e.need()!, e.clock.now(), "overworld"), /3 spruce_log came \(3 spruce_log of it put in your chest at 2 64 2\), 1 spruce_log still missing/u);
});

test("goods a deposit nobody counted may hold are not told as still missing beside what came", () => {
  const e = withChest(4, 4);
  e.board.givenNeed("n1", "taker", LOG, 3);
  e.board.unsureNeed(e.need()!, { x: 2, y: 64, z: 2, dimension: "overworld" }, LOG, 1);
  assert.match(openNeedText(e.need()!, e.clock.now(), "overworld"), /ago; 3 spruce_log came; "Theo" may have put 1 spruce_log in your chest at 2 64 2: the deposit was not counted\./u);
});

test("an open need with a part in a deposit nobody counted and a part still owed names both", () => {
  const e = withChest(4, 4);
  e.board.givenNeed("n1", "taker", LOG, 1);
  e.board.unsureNeed(e.need()!, { x: 2, y: 64, z: 2, dimension: "overworld" }, LOG, 1);
  assert.match(openNeedText(e.need()!, e.clock.now(), "overworld"), /ago; 1 spruce_log came, 2 spruce_log still missing; "Theo" may have put 1 spruce_log in your chest at 2 64 2: the deposit was not counted; "Theo" said yes and is fetching it\./u);
});

const FAR_CHEST = { x: 20, y: 64, z: 2 } as const;

test("goods put in two of the asker's chests are each named where they lie", async () => {
  const chests = [CHEST, FAR_CHEST];
  const e = withChest(4, 2, { peer: { chestFor: async () => chests.shift() ?? null } });
  e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] }, { status: "failed", error: MOVING, dropped: [] });
  await e.send(give(4));
  deposits(e, 1);
  await e.send(give(2));
  assert.match(openNeedText(e.need()!, e.clock.now(), "overworld"), /3 spruce_log came \(2 spruce_log of it put in your chest at 2 64 2 and 1 spruce_log in your chest at 20 64 2\), 1 spruce_log still missing/u);
});

test("two deposits in one chest are told as one sum, and never past what was asked", () => {
  const e = errandOf(4, 4);
  e.board.storedNeed(e.need()!, { ...CHEST, dimension: "minecraft:overworld" }, LOG, 1);
  e.board.storedNeed(e.need()!, { ...CHEST, dimension: "overworld" }, LOG, 2);
  assert.match(openNeedText(e.need()!, e.clock.now(), "overworld"), /3 spruce_log came \(3 spruce_log of it put in your chest at 2 64 2\)/u);
  e.board.storedNeed(e.need()!, { ...FAR_CHEST, dimension: "overworld" }, LOG, 9);
  assert.equal(e.helped(), "fetched 4 spruce_log for you, and put 3 spruce_log of that in your chest at 2 64 2 and 1 spruce_log in your chest at 20 64 2");
});

test("goods that uncounted deposits may hold are named in each chest, while the need is open and when it ends", () => {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  villager(world, "Dirk", { door: DIRK_DOOR });
  ayla.memory.areas.push(plotRow(300, "home", DIRK_DOOR, "Dirk", { village: true })); // a partner of Ayla
  world.board.postNeed({ id: "n1", poster: "Ayla", items: [{ item: LOG, count: 4 }], activity: "woodcutting", to: ["Dirk"], bounds: { answerMs: 2 * MIN, startMs: 10 * MIN, quietMs: 15 * MIN } });
  world.board.whispered("n1", ["Dirk"]);
  world.board.takeNeed("n1", "Dirk");
  world.board.unsureNeed(world.board.needOf("n1")!, { ...CHEST, dimension: "overworld" }, LOG, 1);
  world.board.unsureNeed(world.board.needOf("n1")!, { ...FAR_CHEST, dimension: "overworld" }, LOG, 2);
  const where = "1 spruce_log in your chest at 2 64 2 and 2 spruce_log in your chest at 20 64 2";
  assert.match(openNeedText(world.board.needOf("n1")!, world.time, "overworld"), new RegExp(`"Dirk" may have put ${where}: those deposits were not counted`, "u"));
  world.board.endNeed("n1", "cancelled");
  assert.equal(ayla.told.at(-1), `"Dirk" may have put ${where}: those deposits were not counted, so nobody has seen whether they are there.`);
});

/** The next deposit moves `count` logs out of the bag, and neither it nor any look at the chest after it gets an answer; `then` runs as it settles. */
function uncounted(e: ReturnType<typeof withChest>, count: number, then?: () => void): void {
  atNextDeposit(e.runtime, () => {
    e.runtime.failNext.use_container = { error: "[CONTAINER_COUNT_UNCONFIRMED] x", effect: () => { e.runtime.addItem(LOG, -count); e.runtime.failures.use_container = "[CONTAINER_UNANSWERED] x"; then?.(); } };
  });
}

// Near, the asker was tossed at once and moved; far, it is out of sight: either way no other toss follows.
for (const { asker, near, tosses } of [{ asker: "who keeps walking", near: true, tosses: ["drop_item"] }, { asker: "out of sight and far", near: false, tosses: [] }]) {
  test(`a deposit nobody counted, for an asker ${asker}, is not asked of the helper again: no other give, nothing owed`, async () => {
    const e = withChest(4, 4);
    if (near) {
      e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
    } else {
      e.ayla.position = { ...e.ayla.position, x: 100 };
      e.runtime.snapshot = { ...e.runtime.snapshot, players: [{ username: "Ayla", position: null }] };
    }
    uncounted(e, 4);
    const result = await e.send(give(4));
    assert.match(detailOf(result), /they may be in "Ayla"'s chest at 2 64 2: give no more of those, and say "done"\.$/u);
    assert.deepEqual(e.tools().filter((tool) => tool === "drop_item"), tosses);
    assert.match(openNeedText(e.need()!, e.clock.now(), "overworld"), /"Theo" may have put 4 spruce_log in your chest at 2 64 2: the deposit was not counted\./u);
    assert.deepEqual([errandInput(e.help, e.work.objective), e.board.heldBy("Theo")], [{}, 0]);
    assert.deepEqual(cameSoFar(e.need()!), [], "uncounted, so not given");
    assert.equal(errandClose(e.help, e.work.objective, "done", "may be in their chest").outcome, "failed");
    assert.equal(e.need(), null);  });
}

test("a deposit nobody counted for a need that ended meanwhile names no more to give", async () => {
  const e = withChest(4, 4);
  e.runtime.snapshot = { ...e.runtime.snapshot, players: [{ username: "Ayla", position: null }] };
  uncounted(e, 4, () => e.board.endNeed("n1", "cancelled"));
  const result = await e.send(give(4));
  assert.match(detailOf(result), /they may be in "Ayla"'s chest at 2 64 2: give no more of those, and say "done"\.$/u);
  assert.deepEqual(e.goodsRows(), [], "not goods known to be left or stored");
});

test("a deposit nobody counted of part of the need leaves the rest owed", async () => {
  const e = withChest(2, 2);
  e.runtime.snapshot = { ...e.runtime.snapshot, players: [{ username: "Ayla", position: null }] };
  uncounted(e, 2);
  const result = await e.send(give(2));
  assert.match(detailOf(result), /give no more of those; you still owe "Ayla" 2 spruce_log: give_item them too\.$/u);
  assert.match(errandInput(e.help, e.work.objective).errandOwes ?? "", /you still owe "Ayla" 2 spruce_log/u);
});

test("a deposit cut with the bag emptied books nothing: the need stays", async () => {
  const e = withChest(4, 4);
  e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
  atNextDeposit(e.runtime, () => { e.runtime.failNext.use_container = { error: "cancelled", status: "cancelled", effect: () => { e.runtime.snapshot = { ...e.runtime.snapshot, inventory: [] }; } }; });
  const result = await e.send(give(4));
  assert.deepEqual(e.tools(), ["drop_item", "use_container", "use_container"], "the look went through, the deposit was cut");
  assert.doesNotMatch(detailOf(result), /in their chest/u);
  assert.deepEqual(e.need()?.taken, []);
});

test("what a trade owes another stays out of the asker's chest", async () => {
  const e = withChest(4, 2);
  await e.relations.book.update("Mo", (record) => ({ ...record, trades: [{
    id: "Theo-Mo-1", partner: "Mo", give: [{ item: LOG, count: 2 }], get: [{ item: "iron_ingot", count: 1 }], first: "them", state: "agreed",
    createdAt: 1, agreedAt: 1, receivedAt: null, gaveAt: null, received: [], endedAt: null, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [],
  }] }));
  e.runtime.snapshot = { ...e.runtime.snapshot, players: [{ username: "Ayla", position: null }] };
  await e.send(give(4));
  const deposit = e.runtime.submitted.find((call) => call.tool === "use_container" && call.input.operation === "deposit");
  assert.deepEqual((deposit?.input as { items?: unknown } | undefined)?.items, [{ item_name: LOG, count: 2 }]);
});

/** Each drop takes `seconds` on the board's clock; the first `busy` of them find Ayla moving, the next tosses all four and she takes `took`. */
function walking(busy: number, seconds: number, took = 4) {
  const e = errandOf(4, 4);
  for (let i = 0; i < busy; i += 1) e.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
  e.toss(4, took);
  e.onGive(() => e.clock.advance(seconds * 1_000));
  const drops = () => e.runtime.submitted.filter((call) => call.tool === "drop_item").length;
  return { ...e, drops };
}

// A try that tossed nothing writes no row, and neither does a hand-over they took.
for (const { then, took, delivered, rows } of [
  { then: "gets the goods at their next stop", took: 4, delivered: true, rows: [] },
  { then: "has them left at their feet, in one row and not one for each try", took: 0, delivered: false, rows: ["need_left"] },
]) {
  test(`an asker with no chest who keeps walking is tried again by the same give, and ${then}`, async () => {
    const e = walking(2, 10, took);
    const result = await e.send(give(4));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.equal(e.drops(), 3);
    assert.equal(e.need() === null, delivered);
    assert.deepEqual(e.goodsRows().map((row) => row.event), rows);
  });
}

test("the tries for a walking asker end after a minute, with the items kept and what to send next", async () => {
  const e = walking(10, 20);
  const result = await e.send(give(4));
  assert.equal(e.drops(), 3);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /DROP_RECIPIENT_MOVING.*I tried for 60 s and still carry them: give_item again, which follows them; wait only keeps you still/u);
});

test("a stop that came with a busy answer sends no other try: the give ends stopped", async () => {
  const e = errandOf(4, 4);
  const stop = new AbortController();
  const context = { signal: stop.signal, runtime: e.runtime } as unknown as SkillContext;
  let tries = 0;
  const result = await handOver({ context, help: e.help, need: e.need()!, give: give(4) as GiveStep }, async () => {
    await e.clock.advance(10_000);
    if ((tries += 1) === 2) stop.abort();
    return { status: "failed", detail: MOVING, reason: "recipient_busy" };
  });
  assert.equal(result.status, "stopped");
  assert.equal(tries, 2);
});

test("an asker answered as crowded at once is not tried again and again", async () => {
  const e = errandOf(4, 4);
  for (let i = 0; i < 100; i += 1) e.runtime.dropOutcomes.push({ status: "failed", error: "[DROP_RECIPIENT_CROWDED] x", dropped: [] });
  e.onGive(() => e.clock.advance(100));
  await e.send(give(4));
  assert.equal(e.runtime.submitted.filter((call) => call.tool === "drop_item").length, 1);
});

// Out of the game (kicked, its bot down) a player stands nowhere: its last place is no place to walk to.
for (const { asker, players, said } of [
  { asker: "not in the game", players: [], said: /is not in the world now.*; no give can reach "Ayla" now: say "done", and "done" again if you are told what you still owe, to give this up and keep what you carry\.$/u },
  { asker: "in the game and out of sight", players: [{ username: "Ayla", position: null }], said: /; "Ayla" is at 100 64 0: go_to it, then give_item again\.$/u },
]) {
  test(`a give for an asker ${asker} names a next step that can work`, async () => {
    const e = errandOf(4, 4, { peer: { sees: () => true } });
    e.ayla.position = { ...e.ayla.position, x: 100 };
    e.runtime.snapshot = { ...e.runtime.snapshot, players };
    assert.match(detailOf(await e.send(give(4))), said);
    // The named next step, as the work loop takes it: told what is owed at the first "done", the errand closes at the second.
    assert.match(errandInput(e.help, e.work.objective).errandOwes ?? "", /say "done" again to give this up/u);
    assert.equal(errandClose(e.help, e.work.objective, "done", "gave up").outcome, "failed");
    assert.equal(e.need(), null);
  });
}

test("a give of its own goal to a walking player is tried once: only an errand is tried again", async () => {
  const e = walking(1, 1);
  const step: Step = give(4);
  const result = await e.send(step, { ...e.work, objective: { text: "give", requester: null, purpose: "exploring" } });
  assert.equal(result.status, "failed");
  assert.equal(e.drops(), 1);
});
