// What a take grant of another owner's chest pays a withdraw, and what a cut or unanswered attempt keeps spent.
import assert from "node:assert/strict";
import test from "node:test";
import { openGrants } from "../../bot-data/index.js";
import { BREAD, GRANT_NOW, NOT_PUT, WITHDRAW_BREAD, atEachRate, claimsHeldBy, errorOf, notYours, takeGrant } from "../../test-support/chest-grant-scene.js";
import { scene } from "../../test-support/use-container-scene.js";
import { beginUseContainer } from "./use-container.js";

test("a take grant of 3 bread from Theo's chest: asking for 5 is refused whole, naming the 3 left, and no click is sent", async (t) => {
  const { data, bot, container, use } = scene(t, { contents: BREAD });
  await claimsHeldBy(data, bot, "Theo");
  await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 3 }]);

  const result = await use(WITHDRAW_BREAD(5));

  assert.equal(errorOf(result), `you may take 3 bread from "Theo"`);
  assert.equal(container.moves, 0);
});

atEachRate("a take grant of 3 bread: withdrawing 3 moves 3 and spends the grant, so the next withdraw is refused as not yours", async (t, ticksPerSecond) => {
  const { data, bot, carried, use } = scene(t, { ticksPerSecond, contents: BREAD, carried: {} });
  await claimsHeldBy(data, bot, "Theo");
  await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 3 }]);

  const first = await use(WITHDRAW_BREAD(3));
  assert.equal(first.status, "succeeded");
  assert.equal(carried("bread"), 3);
  assert.deepEqual(await openGrants(data, bot.username, GRANT_NOW), []);

  const second = await use(WITHDRAW_BREAD(3));
  assert.equal(errorOf(second), notYours("Theo"));
  assert.equal(carried("bread"), 3);
});

atEachRate("a take grant of 3 bread from a chest of 2: the attempt moves 2 and gives 1 back, so the grant keeps 1", async (t, ticksPerSecond) => {
  const { data, bot, carried, use } = scene(t, {
    ticksPerSecond,
    contents: [{ slot: 0, name: "bread", count: 2 }],
    carried: {},
  });
  await claimsHeldBy(data, bot, "Theo");
  await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 3 }]);

  const result = await use(WITHDRAW_BREAD(3));

  assert.equal(result.status, "partial");
  assert.equal(carried("bread"), 2);
  assert.deepEqual((await openGrants(data, bot.username, GRANT_NOW)).map(({ remaining }) => remaining), [1]);
});

atEachRate("a take grant of 3 bread with a full inventory: the attempt is refused before any click, with the inventory message, and the grant gives its 3 back", async (t, ticksPerSecond) => {
  // 35 stacks of cobblestone and one of 63 bread fill the inventory: the withdraw finds no empty slot and sends no click.
  const { data, bot, container, carried, use } = scene(t, { ticksPerSecond, contents: BREAD, carried: { cobblestone: 35 * 64, bread: 63 } });
  await claimsHeldBy(data, bot, "Theo");
  await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 3 }]);

  const result = await use(WITHDRAW_BREAD(3));

  assert.equal(result.status, "failed");
  assert.match(errorOf(result) ?? "", /inventory is full/);
  assert.equal(container.moves, 0);
  assert.equal(carried("bread"), 63);
  // A clean refusal gives the whole reservation back (spec D3): the grant still holds its 3 bread.
  const grants = await openGrants(data, bot.username, GRANT_NOW);
  assert.deepEqual(grants.map(({ itemName, remaining }) => ({ itemName, remaining })), [{ itemName: "bread", remaining: 3 }]);
});

atEachRate("Ayla's grant does not open Theo's chest, and Theo's take grant allows no deposit or organize, only a withdraw", async (t, ticksPerSecond) => {
  const { data, bot, container, carried, use } = scene(t, { ticksPerSecond, contents: BREAD, carried: {} });
  await claimsHeldBy(data, bot, "Theo");
  await takeGrant(data, bot, "Ayla", [{ itemName: "bread", count: 3 }]);

  const withdrawal = await use(WITHDRAW_BREAD(2));
  assert.equal(errorOf(withdrawal), notYours("Theo"));
  assert.equal(container.opened, false);

  await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 3 }]);
  const deposit = await use({ operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "bread", count: 1 }] });
  assert.equal(errorOf(deposit), NOT_PUT);
  const organize = await use({ operation: "organize", x: 1, y: 64, z: 1, itemOrder: ["bread"] });
  assert.equal(errorOf(organize), NOT_PUT);
  assert.equal(container.opened, false);

  // The arm that must stay green: Theo's grant still pays a withdraw of 1.
  const allowed = await use(WITHDRAW_BREAD(1));
  assert.equal(allowed.status, "succeeded");
  assert.equal(carried("bread"), 1);
});

atEachRate("a take grant of 3 bread: a withdraw whose click a stopped server never answers gives nothing back", async (t, ticksPerSecond) => {
  // Three stacks of one bread: each stack is two clicks, so clicks are still to come when the server stops after the second.
  const { data, bot, harness, use, carried } = scene(t, {
    ticksPerSecond,
    contents: [0, 1, 2].map((slot) => ({ slot, name: "bread", count: 1 })),
    carried: {},
  });
  await claimsHeldBy(data, bot, "Theo");
  await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 3 }]);
  let received = 0;
  harness.windows.onClickReceived(() => void (++received === 2 && harness.server.stop()));

  const result = await use(WITHDRAW_BREAD(3));

  assert.match(errorOf(result) ?? "", /did not answer the click/);
  // One stack of the three moved before the stop; the grant keeps nothing for it.
  assert.equal(result.status, "partial");
  assert.equal(carried("bread"), 1);
  assert.deepEqual(await openGrants(data, bot.username, GRANT_NOW), []);
});

atEachRate("a take grant of 3 bread from one stack: a click the stopped server never answers keeps its share spent", async (t, ticksPerSecond) => {
  // One stack of one bread: the pick-up and the put-down are two clicks; the server stops after the second, so the second is never answered.
  const { data, bot, harness, use, carried } = scene(t, { ticksPerSecond, contents: [{ slot: 0, name: "bread", count: 1 }], carried: {} });
  await claimsHeldBy(data, bot, "Theo");
  await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 3 }]);
  let received = 0;
  harness.windows.onClickReceived(() => void (++received === 2 && harness.server.stop()));

  const result = await use(WITHDRAW_BREAD(3));

  assert.match(errorOf(result) ?? "", /did not answer the click/);
  assert.equal(result.status, "partial");
  assert.equal(carried("bread"), 1);
  // The unanswered click is in doubt: the grant keeps its 1 spent (3 reserved, 1 moved, 2 would be wrong to return).
  assert.deepEqual(await openGrants(data, bot.username, GRANT_NOW), []);
});

atEachRate("a take grant of 3 bread: the owner adds bread to the chest during the withdraw, and the settle gives nothing back for it",async (t, ticksPerSecond) => {
  const { data, bot, container, harness, use } = scene(t, { ticksPerSecond, contents: BREAD, carried: {} });
  await claimsHeldBy(data, bot, "Theo");
  await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 3 }]);
  let received = 0;
  harness.windows.onClickReceived(() => {
    if (++received === 1) container.contents = [...BREAD, { slot: 1, name: "bread", count: 4 }];
  });

  await use(WITHDRAW_BREAD(3));

  // The inventory gained what the grant paid: only the chest's own loss counts, and the owner's deposit hides none of it.
  assert.deepEqual(await openGrants(data, bot.username, GRANT_NOW), []);
});

atEachRate("a take grant of 3 bread: a withdraw a reflex splits reports what moved, and the resumed attempt is refused without growing the grant", async (t, ticksPerSecond) => {
  const { data, bot, harness, dependencies, settled, carried } = scene(t, { ticksPerSecond, contents: BREAD, carried: {} });
  await claimsHeldBy(data, bot, "Theo");
  await takeGrant(data, bot, "Theo", [{ itemName: "bread", count: 3 }]);
  const owner = new AbortController();
  let received = 0;
  harness.windows.onClickReceived(() => void (++received === 2 && owner.abort(new Error("hunger reflex"))));
  const run = beginUseContainer(bot, data, WITHDRAW_BREAD(3), undefined, dependencies);
  await assert.rejects(settled(run({ signal: owner.signal })), /hunger reflex/);
  // The second click was written when the reflex cut in: it is in doubt, so the grant keeps nothing for the cut attempt.
  assert.deepEqual(await openGrants(data, bot.username, GRANT_NOW), []);

  const resumed = await settled(run({ signal: new AbortController().signal }));

  assert.equal(resumed.status, "partial");
  assert.ok(carried("bread") >= 1 && carried("bread") <= 3);
  assert.deepEqual(await openGrants(data, bot.username, GRANT_NOW), []);
});
