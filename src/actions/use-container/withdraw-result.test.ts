// What a withdraw says the bot got: counted from its own inventory, after the server's answers, however the window closes.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { Vec3 } from "vec3";
import { openGrants, recordPlacedContainer } from "../../bot-data/index.js";
import { GRANT_NOW, WITHDRAW_BREAD, atEachRate, claimsHeldBy, errorOf, notYours, takeGrant } from "../../test-support/chest-grant-scene.js";
import { listenersAddedSince } from "../../test-support/fake-bot/listener-counts.js";
import { type ContainerStack, itemOf } from "../../test-support/fake-bot/index.js";
import { scene } from "../../test-support/use-container-scene.js";
import { familyIndexOf } from "../../world/item-families.js";
import type { UseContainerResult } from "./contract.js";
import { beginUseContainer } from "./use-container.js";
import { CLICK_WALL_MS, resyncInventory } from "./window-answer.js";

const bread = (count: number, slot = 0): ContainerStack => ({ slot, name: "bread", count });
/** A chest with no free slot: 27 full stacks of bread. */
const FULL_CHEST = Array.from({ length: 27 }, (_, slot) => bread(64, slot));
const AT_CHEST = { x: 1, y: 64, z: 1 } as const;
const AT_BARREL = { x: 3, y: 64, z: 0 } as const;

const GIVEN_BACK = "the window closed while a stack was in your hand, and the server gave it to you";
const NO_ROOM = "the chest had no room to take the rest back, so it went to your inventory when the window closed";
const closedDuring = (got: string) => `[CONTAINER_WINDOW_CLOSED] the server closed the chest window during the withdraw: you got ${got}.`;
/** The result lists the contents read before the window closed. */
const closed = (got: string) => `${closedDuring(got)} The contents listed are from when it opened: look at the chest again before taking more.`;
/** A later attempt's result, whose contents are not the closed window's (or which lists none). */
const closedEarlier = (got: string) => `${closedDuring(got)} Look at the chest again before taking more.`;
const already = (got: string) => `Before this stop the withdraw had already got you ${got}.`;
const over = (got: string, allowed: number, why: string) =>
  `[CONTAINER_OVER_GRANT] you got ${got}, more than the ${allowed} "Theo" let you take: ${why}. That grant is used up.`;
const UNCONFIRMED_CLOSE =
  "[CONTAINER_COUNT_UNCONFIRMED] the server closed the chest window during the withdraw and did not resend your inventory: how much you got is unknown. Check what you carry before taking more.";
const UNCONFIRMED_OWN_CLOSE =
  "[CONTAINER_COUNT_UNCONFIRMED] the chest window was closed with a stack in your hand and the server did not resend your inventory: how much you got is unknown. Check what you carry before taking more.";
const UNANSWERED_CLICK =
  "[CONTAINER_COUNT_UNCONFIRMED] the server did not answer the last click, so what you got may differ from these counts: check what you carry before taking more.";

interface Arrangement {
  readonly contents?: readonly ContainerStack[];
  /** Theo's claim holds the chest and this much bread is granted; null: the chest is nobody's. */
  readonly grant?: number | null;
  readonly carried?: Readonly<Record<string, number>>;
}

/** The bot beside the chest, Theo's by default with a take grant, and the means to act as the server during a withdraw. */
async function arranged(t: TestContext, ticksPerSecond: number, { contents = [bread(64)], grant = 3, carried = {} }: Arrangement = {}) {
  const built = scene(t, { ticksPerSecond, contents, carried, cells: { "3,64,0": "barrel" } });
  const { bot, data, harness, container } = built;
  if (grant !== null) {
    await claimsHeldBy(data, bot, "Theo");
    await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: grant }]);
  }
  /** Run `change` as the bot's `nth` click is written: before the server applies that click unless `change` queues an answer. */
  const atClick = (nth: number, change: () => void) => {
    let received = 0;
    harness.windows.onClickReceived(() => void (++received === nth && change()));
  };
  /** The server closes its window just after it applied the bot's `nth` click (the chest broken, a plugin's close). */
  const closeAfterClick = (nth: number, also: () => void = () => {}) =>
    atClick(nth, () => harness.server.answer(() => { harness.windows.closeOpenWindow(); also(); }));
  const remaining = async () => (await openGrants(data, bot.username, GRANT_NOW)).map((row) => row.remaining);
  const clicks = () => container.moves;
  const clientAdded = listenersAddedSince(harness.bot._client);
  const botAdded = listenersAddedSince(harness.bot);
  /** The listeners a call left behind: a click's answer watch and a resync's wait. */
  const listening = () => clientAdded("set_cursor_item") + botAdded("setWindowItems:0");
  return { ...built, atClick, closeAfterClick, remaining, clicks, listening };
}

/** Each transfer of a withdraw's result as `[item, requested, transferred]`; fails when the result holds no transfers. */
function transfersOf(result: UseContainerResult) {
  if (result.status === "failed" && result.container === undefined) assert.fail(`no container evidence: ${result.error}`);
  const evidence = result.container!;
  if (evidence.operation !== "withdraw") assert.fail("expected withdraw evidence");
  return evidence.transfers.map(({ item, requested, transferred }) => [item, requested, transferred]);
}

atEachRate("grant 3 of a stack of 64, the server closes after the pick-up: 64 got, over the grant; the next withdraw is refused and the 64 go into the bot's own barrel", async (t, ticksPerSecond) => {
  const { data, bot, harness, use, carried, closeAfterClick, remaining, listening } = await arranged(t, ticksPerSecond);
  recordPlacedContainer(data, { username: bot.username, game: { dimension: "overworld" } }, { name: "barrel", position: AT_BARREL }, familyIndexOf(bot));
  closeAfterClick(1);

  const result = await use(WITHDRAW_BREAD(3));

  assert.equal(carried("bread"), 64);
  assert.equal(result.status, "partial");
  assert.deepEqual(transfersOf(result), [["bread", 3, 64]]);
  assert.equal(errorOf(result), `${closed("64 bread")} ${over("64 bread", 3, GIVEN_BACK)}`);
  assert.deepEqual(await remaining(), []);
  assert.equal(listening(), 0);

  assert.equal(errorOf(await use(WITHDRAW_BREAD(1))), notYours("Theo"));
  const deposit = await use({ operation: "deposit", ...AT_BARREL, items: [{ itemName: "bread", count: 64 }] });
  assert.equal(deposit.status, "succeeded");
  assert.equal(carried("bread"), 0);
  assert.deepEqual(harness.windows.containerStacks("3,64,0"), [bread(64)]);
});

const withinGrant = [
  { name: "a stack of exactly 3 on a grant of 3", stack: 3, grant: 3, left: [] },
  { name: "a stack of 8 on a grant of 10", stack: 8, grant: 10, left: [2] },
];
for (const { name, stack, grant, left } of withinGrant) {
  atEachRate(`withdraw 3 from ${name}, the same close: the bot got the stack and no over-grant is said`, async (t, ticksPerSecond) => {
    const { use, carried, closeAfterClick, remaining } = await arranged(t, ticksPerSecond, { contents: [bread(stack)], grant });
    closeAfterClick(1);

    const result = await use(WITHDRAW_BREAD(3));

    assert.equal(carried("bread"), stack);
    assert.equal(result.status, "partial");
    assert.deepEqual(transfersOf(result), [["bread", 3, stack]]);
    assert.equal(errorOf(result), closed(`${stack} bread`));
    assert.deepEqual(await remaining(), left);
  });
}

atEachRate("the server closes before the pick-up lands: nothing was got, and the grant stays spent", async (t, ticksPerSecond) => {
  const { harness, use, carried, atClick, remaining } = await arranged(t, ticksPerSecond);
  atClick(1, () => harness.windows.closeOpenWindow());

  const result = await use(WITHDRAW_BREAD(3));

  assert.equal(carried("bread"), 0);
  assert.equal(result.status, "failed");
  assert.deepEqual(transfersOf(result), [["bread", 3, 0]]);
  assert.match(errorOf(result) ?? "", /^\[CONTAINER_BATCH_INCOMPLETE\]/);
  assert.ok(errorOf(result)!.endsWith(closed("nothing")), errorOf(result)!);
  assert.deepEqual(await remaining(), []);
});

for (const grant of [3, 10]) {
  atEachRate(`a full chest refills the slot taken from, grant ${grant}: the rest goes to the inventory, over the grant, and the next take is refused`, async (t, ticksPerSecond) => {
    const { container, harness, use, carried, atClick, remaining } = await arranged(t, ticksPerSecond, { contents: FULL_CHEST, grant });
    atClick(1, () => harness.server.answer(() => (container.contents = FULL_CHEST)));

    const result = await use(WITHDRAW_BREAD(3));

    assert.equal(carried("bread"), 64);
    assert.equal(result.status, "partial");
    assert.deepEqual(transfersOf(result), [["bread", 3, 64]]);
    assert.equal(errorOf(result), over("64 bread", grant, NO_ROOM));
    assert.deepEqual(await remaining(), []);
    assert.equal(errorOf(await use(WITHDRAW_BREAD(1))), notYours("Theo"));
  });
}

atEachRate("the owner swaps the bread for cobblestone before the pick-up lands, then the close: the result names the cobblestone the bot was not let take", async (t, ticksPerSecond) => {
  const { container, harness, use, carried, atClick, remaining } = await arranged(t, ticksPerSecond);
  atClick(1, () => {
    container.contents = [{ slot: 0, name: "cobblestone", count: 64 }];
    harness.server.answer(() => harness.windows.closeOpenWindow());
  });

  const result = await use(WITHDRAW_BREAD(3));

  assert.equal(carried("cobblestone"), 64);
  assert.equal(carried("bread"), 0);
  const notLet = `[CONTAINER_OVER_GRANT] you got 64 cobblestone, which "Theo" did not let you take: ${GIVEN_BACK}. That grant is used up.`;
  assert.ok(errorOf(result)!.endsWith(`${closed("64 cobblestone")} ${notLet}`), errorOf(result)!);
  assert.deepEqual(await remaining(), []);
});

const pickedUpMidTake = [
  { name: "on Theo's grant of 3", contents: [bread(64)], grant: 3, picked: 2 },
  { name: "from the bot's own chest", contents: [bread(8)], grant: null, picked: 1 },
];
for (const { name, contents, grant, picked } of pickedUpMidTake) {
  atEachRate(`bread picked up from the floor mid-take ${name}, window open: counted in what the bot got, succeeded, no over-grant said`, async (t, ticksPerSecond) => {
    const { bot, harness, use, carried, atClick } = await arranged(t, ticksPerSecond, { contents, grant });
    atClick(1, () => harness.windows.setPlayerSlot(9, itemOf(bot.registry, "bread", picked)));

    const result = await use(WITHDRAW_BREAD(3));

    assert.equal(carried("bread"), 3 + picked);
    assert.equal(result.status, "succeeded");
    assert.deepEqual(transfersOf(result), [["bread", 3, 3 + picked]]);
  });
}

atEachRate("from the bot's own chest, the server closes with the bread in hand: both items are counted from the inventory", async (t, ticksPerSecond) => {
  const contents = [{ slot: 0, name: "cobblestone", count: 10 }, bread(8, 1)];
  const { use, carried, closeAfterClick } = await arranged(t, ticksPerSecond, { contents, grant: null });
  closeAfterClick(3);

  const result = await use({ operation: "withdraw", ...AT_CHEST, items: [{ itemName: "cobblestone", count: 10 }, { itemName: "bread", count: 8 }] });

  assert.deepEqual([carried("cobblestone"), carried("bread")], [10, 8]);
  assert.equal(result.status, "partial");
  assert.deepEqual(transfersOf(result), [["cobblestone", 10, 10], ["bread", 8, 8]]);
  assert.equal(errorOf(result), closed("10 cobblestone, 8 bread"));
});

atEachRate("another player takes the 8 bread before the pick-up lands: the bot got none, whatever the chest lost", async (t, ticksPerSecond) => {
  const { container, use, carried, atClick } = await arranged(t, ticksPerSecond, { contents: [bread(8)], grant: null });
  atClick(1, () => (container.contents = []));

  const result = await use(WITHDRAW_BREAD(8));

  assert.equal(carried("bread"), 0);
  assert.equal(result.status, "failed");
  assert.deepEqual(transfersOf(result), [["bread", 8, 0]]);
  assert.match(errorOf(result) ?? "", /bread 0\/8 \(\[CONTAINER_TRANSFER_FAILED\] Could not withdraw: The server took none of the bread/);
});

atEachRate("the server closes and stops: the count is unknown and none is stated, the grant is used up, and once it runs again an inspect reads the chest", async (t, ticksPerSecond) => {
  const { data, harness, use, closeAfterClick, remaining, listening } = await arranged(t, ticksPerSecond, { grant: 10 });
  closeAfterClick(1, () => harness.server.stop());

  const result = await use(WITHDRAW_BREAD(3));

  assert.equal(result.status, "failed");
  assert.equal(result.container, undefined);
  assert.equal(errorOf(result), UNCONFIRMED_CLOSE);
  assert.deepEqual(await remaining(), []);
  assert.equal(listening(), 0);

  harness.server.resume();
  const inspected = await use({ operation: "inspect", ...AT_CHEST });

  assert.equal(inspected.status, "succeeded");
  assert.deepEqual(data.read("SELECT item_name, item_count FROM observed_container_items"), []);
});

atEachRate("a put-back finds no room and the server stops: the bot's own close is not answered, and the count is unknown", async (t, ticksPerSecond) => {
  const { container, harness, use, atClick, remaining, listening } = await arranged(t, ticksPerSecond, { contents: FULL_CHEST, grant: 10 });
  atClick(1, () => harness.server.answer(() => (container.contents = FULL_CHEST)));
  atClick(2, () => harness.server.stop());

  const result = await use(WITHDRAW_BREAD(3));

  assert.equal(result.status, "failed");
  assert.equal(result.container, undefined);
  assert.equal(errorOf(result), UNCONFIRMED_OWN_CLOSE);
  assert.deepEqual(await remaining(), []);
  assert.equal(listening(), 0);
});

atEachRate("a click a stopped server never answers, window open: the counts stand with a warning, the whole grant is used up and nothing more is sent", async (t, ticksPerSecond) => {
  const { harness, use, carried, atClick, remaining, clicks, listening } = await arranged(t, ticksPerSecond, { contents: [bread(1)], grant: 10 });
  atClick(2, () => harness.server.stop());

  const result = await use(WITHDRAW_BREAD(3));

  assert.equal(carried("bread"), 1);
  assert.equal(result.status, "partial");
  assert.deepEqual(transfersOf(result), [["bread", 3, 1]]);
  assert.ok(errorOf(result)!.endsWith(` ${UNANSWERED_CLICK}`), errorOf(result)!);
  assert.deepEqual(await remaining(), []);
  assert.equal(clicks(), 2);
  assert.equal(listening(), 0);
});

atEachRate("a reflex cuts in as the server closes: the call rejects, and the resumed attempt reports the 64 got and both sentences", async (t, ticksPerSecond) => {
  const { data, bot, dependencies, settled, carried, closeAfterClick, remaining, listening } = await arranged(t, ticksPerSecond);
  const owner = new AbortController();
  closeAfterClick(1, () => owner.abort(new Error("hunger reflex")));
  const run = beginUseContainer(bot, data, WITHDRAW_BREAD(3), undefined, dependencies);

  await assert.rejects(settled(run({ signal: owner.signal })), /hunger reflex/);
  assert.equal(carried("bread"), 64);
  assert.deepEqual(await remaining(), []);
  const resumed = await settled(run({ signal: new AbortController().signal }));

  assert.equal(resumed.status, "partial");
  assert.deepEqual(transfersOf(resumed), [["bread", 3, 64]]);
  assert.equal(errorOf(resumed), `${closedEarlier("64 bread")} ${over("64 bread", 3, GIVEN_BACK)}`);
  assert.equal(listening(), 0);
});

// What the code does now, no spec decides it: the read after a throw is made only on a window still open, so the store
// keeps the opening's read, which the chest no longer holds.
atEachRate("a reflex cuts in as the server closes during the compaction: the call rejects, the chest is left with 10 of its 84 items and the store, not read again, still says 84 (the join of main's store read after a throw and the collaboration track's closed window that is never read)", async (t, ticksPerSecond) => {
  const cobble = (slot: number): ContainerStack => ({ slot, name: "cobblestone", count: 10 });
  const { data, bot, container, dependencies, settled, carried, closeAfterClick } = await arranged(t, ticksPerSecond, { contents: [bread(64), cobble(1), cobble(5)], grant: null });
  const owner = new AbortController();
  // The stack of bread is the first two clicks; the third is the compaction's pick-up of a partial stack of cobblestone.
  closeAfterClick(3, () => owner.abort(new Error("hunger reflex")));
  const run = beginUseContainer(bot, data, WITHDRAW_BREAD(64), undefined, dependencies);

  await assert.rejects(settled(run({ signal: owner.signal })), /hunger reflex/);

  // The stack in hand at the close went to the bot.
  assert.deepEqual([carried("bread"), carried("cobblestone"), container.contents], [64, 10, [cobble(1)]]);
  assert.deepEqual(data.read("SELECT SUM(item_count) AS held FROM observed_container_slots"), [{ held: 84 }]);
});

atEachRate("a resumed attempt refused at the reserve after it got bread says each thing as its own sentence, and points at no contents", async (t, ticksPerSecond) => {
  const { data, bot, container, dependencies, settled, closeAfterClick } = await arranged(t, ticksPerSecond);
  const owner = new AbortController();
  closeAfterClick(1, () => owner.abort(new Error("hunger reflex")));
  const run = beginUseContainer(bot, data, WITHDRAW_BREAD(3), undefined, dependencies);
  await assert.rejects(settled(run({ signal: owner.signal })), /hunger reflex/);
  // the owner puts bread back: the chest lost nothing since the request opened it, so the whole request is owed again
  container.contents = [bread(64)];

  const resumed = await settled(run({ signal: new AbortController().signal }));

  assert.equal(errorOf(resumed), `${notYours("Theo")}. ${already("64 bread")} ${closedEarlier("64 bread")} ${over("64 bread", 3, GIVEN_BACK)}`);
});

atEachRate("the chest is gone when the cut withdraw resumes: the refusal says what the bot had already got", async (t, ticksPerSecond) => {
  const { data, bot, harness, dependencies, settled, closeAfterClick } = await arranged(t, ticksPerSecond);
  const owner = new AbortController();
  closeAfterClick(1, () => owner.abort(new Error("hunger reflex")));
  const run = beginUseContainer(bot, data, WITHDRAW_BREAD(3), undefined, dependencies);
  await assert.rejects(settled(run({ signal: owner.signal })), /hunger reflex/);
  harness.world.setCell(new Vec3(1, 64, 1), "air");

  const resumed = await settled(run({ signal: new AbortController().signal }));

  assert.equal(resumed.status, "failed");
  const error = errorOf(resumed)!;
  assert.match(error, /^\[CONTAINER_NOT_PRESENT\]/);
  assert.ok(error.endsWith(` ${already("64 bread")} ${closedEarlier("64 bread")} ${over("64 bread", 3, GIVEN_BACK)}`), error);
});

atEachRate("a reflex cuts in as the server closes and stops: the resumed attempt answers that the count is unknown and takes nothing", async (t, ticksPerSecond) => {
  const { data, bot, harness, dependencies, settled, closeAfterClick, clicks } = await arranged(t, ticksPerSecond, { grant: 10 });
  const owner = new AbortController();
  closeAfterClick(1, () => {
    harness.server.stop();
    owner.abort(new Error("hunger reflex"));
  });
  const run = beginUseContainer(bot, data, WITHDRAW_BREAD(3), undefined, dependencies);
  await assert.rejects(settled(run({ signal: owner.signal })), /hunger reflex/);
  const packets = harness.server.packets.length;
  const sent = clicks();

  const resumed = await settled(run({ signal: new AbortController().signal }));

  assert.equal(resumed.status, "failed");
  assert.equal(errorOf(resumed), UNCONFIRMED_CLOSE);
  assert.equal(clicks(), sent);
  assert.equal(harness.server.packets.length, packets, "the container is not opened again");
});

const afterClose = [
  { name: "still standing keeps the row read at its opening", cell: null, rows: [{ item_name: "bread", item_count: 64 }] },
  { name: "gone is forgotten", cell: "air", rows: [] },
] as const;
for (const { name, cell, rows } of afterClose) {
  atEachRate(`a chest ${name} after the server closed its window`, async (t, ticksPerSecond) => {
    const { data, harness, use, closeAfterClick } = await arranged(t, ticksPerSecond);
    closeAfterClick(1, () => void (cell !== null && harness.world.setCell(new Vec3(1, 64, 1), cell)));

    await use(WITHDRAW_BREAD(3));

    assert.deepEqual(data.read("SELECT item_name, item_count FROM observed_container_items"), rows);
  });
}

atEachRate("an organize whose window the server closes after 2 bread were picked up into it: the bot's inventory shows them and a torch that arrives next", async (t, ticksPerSecond) => {
  const { bot, harness, use, carried, atClick } = await arranged(t, ticksPerSecond, { contents: [{ slot: 3, name: "cobblestone", count: 3 }], grant: null });
  // closed while the first click is written, so before the action goes on: a queued close would come after it ended
  atClick(1, () => {
    harness.windows.setPlayerSlot(9, itemOf(bot.registry, "bread", 2));
    harness.windows.closeOpenWindow();
    harness.windows.setPlayerSlot(10, itemOf(bot.registry, "torch", 1));
  });

  await use({ operation: "organize", ...AT_CHEST, itemOrder: ["cobblestone"] });

  assert.equal(carried("bread"), 2);
  assert.equal(carried("torch"), 1);
});

atEachRate("the inventory resend is waited for up to CLICK_WALL_MS: answered just inside it counts, just past it does not", async (t, ticksPerSecond) => {
  const { harness, dependencies } = await arranged(t, ticksPerSecond);
  for (const [answeredAfterMs, synced] of [[CLICK_WALL_MS - 100, true], [CLICK_WALL_MS + 100, false]] as const) {
    harness.server.stop();
    const resync = resyncInventory(harness.bot, dependencies.waitTiming);
    await harness.clock.advance(answeredAfterMs);
    harness.server.resume();

    assert.equal(await harness.clock.settle(resync, 1_000), synced);
  }
});

