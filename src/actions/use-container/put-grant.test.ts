// A deposit in another owner's chest under its `put` grant: what it lets in, and what it keeps of the grant.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { openGrants, setGrant } from "../../bot-data/index.js";
import { GRANT_NOW, NOT_PUT, atEachRate, claimsHeldBy, errorOf, notYours } from "../../test-support/chest-grant-scene.js";
import type { ContainerStack } from "../../test-support/fake-bot/index.js";
import { scene } from "../../test-support/use-container-scene.js";
import { beginUseContainer } from "./use-container.js";

const DEPOSIT = (count: number) => ({ operation: "deposit" as const, x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count }] });
const COBBLE = (count: number, slot = 0): ContainerStack => ({ slot, name: "cobblestone", count });

test("Theo's put grant lets this bot leave exactly those items in Theo's chest: not more, not another kind, and nothing comes out on it", async (t) => {
  const { data, bot, use } = scene(t, { contents: [{ slot: 0, name: "cobblestone", count: 4 }], carried: { cobblestone: 5, stone: 1 } });
  await claimsHeldBy(data, bot, "Theo");
  await setGrant(data, bot.username, "Theo", "put", [{ itemName: "cobblestone", count: 2 }], GRANT_NOW + 60_000);

  // Changed (spec D3): a refusal names what the grant still allows, so the grant of 2 says so; it was NOT_PUT before.
  assert.equal(errorOf(await use(DEPOSIT(3))), `you may put 2 cobblestone in "Theo"'s chest`, "one more than granted");
  assert.equal(errorOf(await use({ operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "stone", count: 1 }] })), NOT_PUT, "a kind it does not name");
  assert.equal(errorOf(await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 1 }] })), notYours("Theo"), "a put grant takes nothing out");
  assert.equal(errorOf(await use({ operation: "organize", x: 1, y: 64, z: 1, itemOrder: ["cobblestone"] })), NOT_PUT, "nor sorts it");
  assert.equal((await use(DEPOSIT(2))).status, "succeeded");
});

/** Theo's put grant of 3 cobblestone for this bot, with 10 cobblestone carried and the chest at CELL holding `contents`. */
async function putGranted(t: TestContext, ticksPerSecond: number, contents: readonly ContainerStack[] = []) {
  const built = scene(t, { ticksPerSecond, contents, carried: { cobblestone: 10 } });
  await claimsHeldBy(built.data, built.bot, "Theo");
  await setGrant(built.data, built.bot.username, "Theo", "put", [{ itemName: "cobblestone", count: 3 }], GRANT_NOW + 60_000);
  const remaining = async () => (await openGrants(built.data, built.bot.username, GRANT_NOW)).map((grant) => grant.remaining);
  const inChest = () => built.container.contents.reduce((total, stack) => (stack.name === "cobblestone" ? total + stack.count : total), 0);
  return { ...built, remaining, inChest };
}

atEachRate("Theo's put grant of 3 cobblestone: a deposit of 5 is refused naming the 3, a deposit of 3 goes in, and the next is refused as not yours", async (t, ticksPerSecond) => {
  const { use, carried, inChest, remaining } = await putGranted(t, ticksPerSecond);

  assert.equal(errorOf(await use(DEPOSIT(5))), `you may put 3 cobblestone in "Theo"'s chest`);
  assert.equal(carried("cobblestone"), 10);
  assert.deepEqual(await remaining(), [3]);

  assert.equal((await use(DEPOSIT(3))).status, "succeeded");
  assert.equal(inChest(), 3);
  assert.equal(carried("cobblestone"), 7);
  assert.deepEqual(await remaining(), []);

  assert.equal(errorOf(await use(DEPOSIT(1))), NOT_PUT);
  assert.equal(carried("cobblestone"), 7);
});

atEachRate("a put of 3 into a chest with room for 1: the chest takes 1, the 2 go back to the bot, and the grant keeps 2", async (t, ticksPerSecond) => {
  // 26 dirt stacks and 63 cobblestone: one more cobblestone fits, so the put stops after the first item.
  const full = [...Array.from({ length: 26 }, (_, slot): ContainerStack => ({ slot, name: "dirt", count: 64 })), COBBLE(63, 26)];
  const { use, carried, inChest, remaining } = await putGranted(t, ticksPerSecond, full);

  const result = await use(DEPOSIT(3));

  assert.equal(result.status, "partial");
  assert.equal(carried("cobblestone"), 9);
  assert.equal(inChest(), 64, "the chest's stack of 63 took one more");
  assert.deepEqual(await remaining(), [2]);
});

atEachRate("a corrected answer on the deposit's second click: the chest's stack is read again, and the grant counts the 3 the bot put", async (t, ticksPerSecond) => {
  const { harness, use, carried, inChest, container, remaining } = await putGranted(t, ticksPerSecond, [COBBLE(5)]);
  let corrected = 0;
  harness.bot._client.on("window_items", () => void corrected++);
  let clicks = 0;
  harness.windows.onClickReceived(() => {
    clicks += 1;
    if (clicks === 2) container.contents = [COBBLE(5, 1)];
  });

  const result = await use(DEPOSIT(3));

  assert.ok(corrected > 1, "the server resent the window after a click it found stale");
  assert.equal(result.status, "succeeded");
  assert.equal(carried("cobblestone"), 7);
  assert.equal(inChest(), 8, "the chest holds its 5 and the 3 the bot put");
  assert.deepEqual(await remaining(), []);
});

atEachRate("another player adds 5 to the chest while the bot puts 3: the 5 are not spent from the bot's put grant of 10", async (t, ticksPerSecond) => {
  const built = scene(t, { ticksPerSecond, contents: [COBBLE(5)], carried: { cobblestone: 10 } });
  await claimsHeldBy(built.data, built.bot, "Theo");
  await setGrant(built.data, built.bot.username, "Theo", "put", [{ itemName: "cobblestone", count: 10 }], GRANT_NOW + 60_000);
  let clicks = 0;
  built.harness.windows.onClickReceived(() => {
    clicks += 1;
    if (clicks === 1) built.container.contents = [COBBLE(10)];
  });

  const result = await built.use(DEPOSIT(3));

  assert.equal(result.status, "succeeded");
  if (result.status !== "succeeded" || result.container.operation !== "deposit") assert.fail("expected deposit evidence");
  assert.equal(result.container.transfers[0]?.transferred, 3);
  assert.equal(built.container.contents.find((stack) => stack.name === "cobblestone")?.count, 13, "the other player's 10 and the bot's 3");
  assert.equal(built.carried("cobblestone"), 7);
  assert.deepEqual(await openGrants(built.data, built.bot.username, GRANT_NOW).then((grants) => grants.map((grant) => grant.remaining)), [7]);
});

// Under a grant the first click picks the stack up and is waited for; the second places the one item the chest has room for.
for (const { click, at, put } of [{ click: 1, at: "picking the stack up", put: 0 }, { click: 2, at: "placing", put: 1 }]) {
  atEachRate(`a put of 3 into a chest with room for 1, the server stopping on the click ${at}: that click is waited for, ${put} is said put in, and the grant stays spent`, async (t, ticksPerSecond) => {
    const full = [...Array.from({ length: 26 }, (_, slot): ContainerStack => ({ slot, name: "dirt", count: 64 })), COBBLE(63, 26)];
    const { harness, use, remaining } = await putGranted(t, ticksPerSecond, full);
    let received = 0;
    harness.windows.onClickReceived(() => void (++received === click && harness.server.stop()));

    const result = await use(DEPOSIT(3));

    if (result.status === "succeeded" || result.container?.operation !== "deposit") assert.fail(`expected deposit evidence: ${JSON.stringify(result)}`);
    assert.equal(result.container.transfers[0]?.transferred, put);
    assert.match(errorOf(result)!, /did not answer the (?:last )?click/u);
    assert.deepEqual(await remaining(), []);
  });
}

atEachRate("a deposit a reflex cuts in two: the cut attempt keeps its reserve spent, and the resumed attempt is refused without moving more", async (t, ticksPerSecond) => {
  const { data, bot, harness, dependencies, settled, carried, container, inChest, remaining } = await putGranted(t, ticksPerSecond);
  const owner = new AbortController();
  let received = 0;
  harness.windows.onClickReceived(() => void (++received === 2 && owner.abort(new Error("hunger reflex"))));
  const run = beginUseContainer(bot, data, DEPOSIT(3), undefined, dependencies);
  await assert.rejects(settled(run({ signal: owner.signal })), /hunger reflex/);
  // The second click was written when the reflex cut in: it is in doubt, so the reserve is not given back.
  assert.deepEqual(await remaining(), []);

  const movesBefore = container.moves;
  const resumed = await settled(run({ signal: new AbortController().signal }));

  assert.equal(resumed.status, "partial");
  // Changed (master's decision, task review of Task 17 item 3): the refusal says a reflex cut the deposit, so a caller
  // reads it as the body being taken.
  assert.equal(errorOf(resumed), `[CONTAINER_PUT_CUT] a reflex cut in on this deposit, and the leave it had set aside stays used: ${NOT_PUT}`);
  if (resumed.status !== "partial" || resumed.container.operation !== "deposit") assert.fail("expected deposit evidence");
  assert.equal(resumed.container.transfers[0]?.transferred, 1, "the cut attempt's one item is counted");
  assert.equal(inChest(), 1);
  assert.equal(container.moves, movesBefore, "the resumed attempt sends no click");
  assert.equal(carried("cobblestone"), 9, "the one item the cut attempt put in is the only one that left");
  assert.deepEqual(await remaining(), []);
});
