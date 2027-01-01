// A take grant never yields more than its count: the server's answer correcting what a click predicted, and the grant replaced or revoked under a running withdraw.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { openGrants, revokeGrants } from "../../bot-data/index.js";
import { BREAD, GRANT_NOW, WITHDRAW_BREAD, atEachRate, claimsHeldBy, errorOf, notYours, takeGrant } from "../../test-support/chest-grant-scene.js";
import { listenersAddedSince } from "../../test-support/fake-bot/listener-counts.js";
import type { ContainerStack } from "../../test-support/fake-bot/index.js";
import { scene } from "../../test-support/use-container-scene.js";
import { beginUseContainer } from "./use-container.js";

const bread = (count: number, slot = 0): ContainerStack => ({ slot, name: "bread", count });

/** The bot with nothing, beside Theo's chest holding `contents`, with Theo's take grant of 3 bread. */
async function granted(t: TestContext, ticksPerSecond: number, contents: readonly ContainerStack[] = BREAD) {
  const built = scene(t, { ticksPerSecond, contents, carried: {} });
  await claimsHeldBy(built.data, built.bot, "Theo");
  await takeGrant(built.data, built.bot, "Theo", [{ itemName: "bread", count: 3 }]);
  /** Run `change` as the bot's `nth` click is written, so before the server applies that click. */
  const atClick = (nth: number, change: () => void) => {
    let received = 0;
    built.harness.windows.onClickReceived(() => void (++received === nth && change()));
  };
  const remaining = async () => (await openGrants(built.data, built.bot.username, GRANT_NOW)).map((grant) => grant.remaining);
  const inChest = () => built.container.contents.reduce((total, stack) => total + stack.count, 0);
  const added = listenersAddedSince(built.harness.bot._client);
  /** The click-answer listeners the call left behind. */
  const listening = () => added("set_cursor_item");
  return { ...built, atClick, remaining, inChest, listening };
}

atEachRate("the owner adds bread to the stack before the pick-up lands: the set_slot corrects what the hand holds, and the bot still takes only 3", async (t, ticksPerSecond) => {
  const { bot, container, carried, use, atClick, remaining, inChest, listening } = await granted(t, ticksPerSecond, [bread(3)]);
  let corrected = 0;
  bot._client.on("set_slot", (packet: { slot: number }) => void (packet.slot === 0 && corrected++));
  // The bot read 3 in the stack, so it would put the whole stack down: the server's stack holds 8.
  atClick(1, () => (container.contents = [bread(8)]));

  await use(WITHDRAW_BREAD(3));

  assert.ok(corrected > 0, "the server's set_slot of the chest slot reached the bot");
  assert.equal(carried("bread"), 3);
  assert.equal(inChest(), 5);
  assert.deepEqual(await remaining(), []);
  assert.equal(listening(), 0);
});

atEachRate("two window_items correct a pick-up and a put-down: the bot carries the 2 the chest had for it, and the grant keeps 1", async (t, ticksPerSecond) => {
  const { bot, container, harness, carried, use, remaining } = await granted(t, ticksPerSecond, [bread(2)]);
  let resyncs = 0;
  // The window's first `window_items` is its opening; each later one answers a click the server found stale.
  harness.bot._client.on("window_items", () => void resyncs++);
  let received = 0;
  harness.windows.onClickReceived(() => {
    received += 1;
    if (received === 1) container.contents = [bread(1), bread(1, 1)];
    if (received === 2) container.contents = [bread(7, 1)];
  });

  await use(WITHDRAW_BREAD(3));

  assert.equal(resyncs - 1, 2, "two clicks were stale");
  assert.equal(bot.currentWindow, null);
  assert.equal(carried("bread"), 2);
  // The owner put 6 in meanwhile, so the chest lost nothing on the whole: what the bot gained is what counts.
  assert.deepEqual(await remaining(), [1]);
});

/** How the owner takes the bread out of slot 0 before the pick-up lands, the chest keeping it in slot 1. */
const gone = [
  { name: "swaps the bread for cobblestone", left: [{ slot: 0, name: "cobblestone", count: 8 }, bread(3, 1)] },
  { name: "moves the bread out of the slot", left: [bread(3, 1)] },
];
for (const { name, left } of gone) {
  atEachRate(`the owner ${name} before the pick-up lands: the bot takes nothing from that slot`, async (t, ticksPerSecond) => {
    const { container, carried, use, atClick, remaining, listening } = await granted(t, ticksPerSecond, [bread(3)]);
    atClick(1, () => (container.contents = left));

    const result = await use(WITHDRAW_BREAD(3));

    assert.equal(carried("cobblestone"), 0);
    assert.equal(carried("bread"), 0);
    assert.deepEqual(container.contents, left);
    assert.equal(result.status, "failed");
    assert.match(errorOf(result) ?? "", /slot 0 changed before the bot took it/);
    // Clicks were sent and the attempt failed: the doubt keeps the grant spent (spec D3).
    assert.deepEqual(await remaining(), []);
    assert.equal(listening(), 0);
  });
}

/** What the slot holds by the time a cut pick-up lands: the stack the bot read, or one the owner filled up beside a partial stack of it. */
const cutPickUps = [
  { name: "", read: BREAD, landed: BREAD },
  { name: " after the owner filled the slot", read: [bread(3), bread(61, 1)], landed: [bread(64), bread(61, 1)] },
];
for (const { name, read, landed } of cutPickUps) {
  atEachRate(`a reflex cuts the wait for the pick-up's answer${name}: the whole stack goes back`, async (t, ticksPerSecond) => {
    const { data, bot, container, dependencies, settled, carried, atClick, remaining, listening, inChest } = await granted(t, ticksPerSecond, read);
    const owner = new AbortController();
    atClick(1, () => {
      container.contents = landed;
      owner.abort(new Error("hunger reflex"));
    });

    await assert.rejects(settled(beginUseContainer(bot, data, WITHDRAW_BREAD(3), undefined, dependencies)({ signal: owner.signal })), /hunger reflex/);

    assert.equal(carried("bread"), 0);
    assert.equal(inChest(), landed.reduce((total, stack) => total + stack.count, 0));
    assert.deepEqual(await remaining(), []);
    assert.equal(listening(), 0);
  });
}

// Review before the push, chests-runtime S1: the torches were picked up, found no slot and went back with every click
// answered, yet their count stayed spent and the next withdraw was refused "not yours".
atEachRate("a take of bread and torches with one free slot: the torches find no room and go back, their grant stands, and the next withdraw takes them", async (t, ticksPerSecond) => {
  const contents = [bread(3), { slot: 1, name: "torch", count: 8 }];
  const { data, bot, harness, carried, use } = scene(t, { ticksPerSecond, contents, carried: { dirt: 35 * 64 } });
  await claimsHeldBy(data, bot, "Theo");
  await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 3 }, { itemName: "torch", count: 3 }]);
  const remaining = async () => (await openGrants(data, bot.username, GRANT_NOW)).map((grant) => [grant.itemName, grant.remaining]);
  const at = { x: 1, y: 64, z: 1 } as const;

  const result = await use({ operation: "withdraw", ...at, items: [{ itemName: "bread", count: 3 }, { itemName: "torch", count: 3 }] });

  assert.equal(result.status, "partial", errorOf(result) ?? "");
  assert.match(errorOf(result) ?? "", /destination full/);
  assert.deepEqual([carried("bread"), carried("torch")], [3, 0]);
  assert.deepEqual(await remaining(), [["torch", 3]]);

  // The next action the result names: free a slot, then withdraw again.
  harness.windows.setPlayerSlot(10, null);
  const again = await use({ operation: "withdraw", ...at, items: [{ itemName: "torch", count: 3 }] });

  assert.equal(again.status, "succeeded", errorOf(again) ?? "");
  assert.equal(carried("torch"), 3);
  assert.deepEqual(await remaining(), []);
});

atEachRate("a server stopped on the pick-up: the bot carries nothing, the call ends and the grant stays spent", async (t, ticksPerSecond) => {
  const { harness, carried, use, atClick, remaining, listening } = await granted(t, ticksPerSecond);
  atClick(1, () => harness.server.stop());

  const result = await use(WITHDRAW_BREAD(3));

  assert.match(errorOf(result) ?? "", /did not answer the click/);
  assert.equal(carried("bread"), 0);
  assert.deepEqual(await remaining(), []);
  assert.equal(listening(), 0);
});

atEachRate("a reflex during the chest's compaction: a granted take reorganizes nothing, so nothing not granted leaves with the bot", async (t, ticksPerSecond) => {
  const read = [bread(3), { slot: 1, name: "cobblestone", count: 50 }, { slot: 2, name: "cobblestone", count: 30 }];
  const { data, bot, container, dependencies, settled, carried, atClick } = await granted(t, ticksPerSecond, read);
  const owner = new AbortController();
  // The fourth click is the second of a compaction's merge: with no compaction it never comes and the call ends by itself.
  atClick(4, () => owner.abort(new Error("hunger reflex")));

  await settled(beginUseContainer(bot, data, WITHDRAW_BREAD(3), undefined, dependencies)({ signal: owner.signal })).catch(() => {});

  assert.equal(carried("cobblestone"), 0);
  assert.equal(carried("bread"), 3);
  assert.deepEqual(container.contents, read.slice(1));
});

// Between the reserve and the settle of a running withdraw. A chest of 8 gives the attempt's whole 3; a chest of 2 leaves 1
// of the reservation for the settle to give back, to a row that is gone by then.
for (const { stock, taken } of [{ stock: 8, taken: 3 }, { stock: 2, taken: 2 }]) {
  atEachRate(`a new grant of 5 mid-withdraw, chest of ${stock}: the attempt takes ${taken} and the new grant keeps its 5`, async (t, ticksPerSecond) => {
    const { data, bot, carried, use, atClick, remaining } = await granted(t, ticksPerSecond, [bread(stock)]);
    let written: Promise<unknown> | undefined;
    atClick(1, () => (written = takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 5 }])));

    await use(WITHDRAW_BREAD(3));
    await written;

    assert.equal(carried("bread"), taken);
    assert.deepEqual(await remaining(), [5]);
  });
}

atEachRate("a revoke mid-withdraw, chest of 2: the settle gives nothing back to the revoked grant, and the next withdraw is refused as not yours", async (t, ticksPerSecond) => {
  const { data, bot, carried, use, atClick, remaining } = await granted(t, ticksPerSecond, [bread(2)]);
  let revoked: Promise<unknown> | undefined;
  atClick(1, () => (revoked = revokeGrants(data, bot.username, "Theo")));

  await use(WITHDRAW_BREAD(3));
  await revoked;

  assert.equal(carried("bread"), 2);
  assert.deepEqual(await remaining(), []);
  assert.equal(errorOf(await use(WITHDRAW_BREAD(1))), notYours("Theo"));
  assert.equal(carried("bread"), 2);
});
