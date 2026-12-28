// What a deposit says it put in: counted from the bot's own side, whatever others do to the chest and the floor meanwhile.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { Vec3 } from "vec3";
import { openGrants, setGrant } from "../../bot-data/index.js";
import { holdBotDataRuns } from "../../test-support/bot-data.js";
import { GRANT_NOW, NOT_PUT, atEachRate,claimsHeldBy, errorOf } from "../../test-support/chest-grant-scene.js";
import { listenersAddedSince } from "../../test-support/fake-bot/listener-counts.js";
import { type ContainerStack, itemOf } from "../../test-support/fake-bot/index.js";
import { scene } from "../../test-support/use-container-scene.js";
import type { UseContainerResult } from "./contract.js";
import { beginUseContainer } from "./use-container.js";

const cobble = (count: number, slot = 0): ContainerStack => ({ slot, name: "cobblestone", count });
const DEPOSIT = (count: number) => ({ operation: "deposit" as const, x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count }] });
/** The two chests a deposit meets: one nobody claims (a plain deposit), and Theo's under a put grant of 3. */
const CHESTS = [{ name: "into nobody's chest", grant: null }, { name: "into Theo's chest under a put grant of 3", grant: 3 }] as const;

const UNANSWERED_CLICK =
  "[CONTAINER_COUNT_UNCONFIRMED] the server did not answer the last click, so what moved may differ from these counts: check what you carry before moving more.";
const UNCONFIRMED_CLOSE =
  "[CONTAINER_COUNT_UNCONFIRMED] the server closed the chest window during the deposit and did not resend your inventory: how much you put in is unknown. Check what you carry before putting more.";
const UNCONFIRMED_OWN_CLOSE =
  "[CONTAINER_COUNT_UNCONFIRMED] the chest window was closed with a stack in your hand and the server did not resend your inventory: how much you put in is unknown. Check what you carry before putting more.";
const CUT = "[CONTAINER_PUT_CUT] a reflex cut in on this deposit, and the leave it had set aside stays used: ";

interface Arrangement {
  readonly contents?: readonly ContainerStack[];
  /** Theo's claim holds the chest and this much cobblestone may be put in; null: the chest is nobody's. */
  readonly grant?: number | null;
  readonly carried?: number;
}

/** The bot beside the chest with cobblestone to put in, and the means to act as the server during the deposit. */
async function arranged(t: TestContext, ticksPerSecond: number, { contents = [], grant = null, carried = 10 }: Arrangement = {}) {
  const built = scene(t, { ticksPerSecond, contents, carried: { cobblestone: carried } });
  const { bot, data, harness, container } = built;
  if (grant !== null) {
    await claimsHeldBy(data, bot, "Theo");
    await setGrant(data, bot.username, "Theo", "put", [{ itemName: "cobblestone", count: grant }], GRANT_NOW + 60_000);
  }
  /** Run `change` as the bot's `nth` click is written: before the server applies that click unless `change` queues an answer. */
  const atClick = (nth: number, change: () => void) => {
    let received = 0;
    harness.windows.onClickReceived(() => void (++received === nth && change()));
  };
  const remaining = async () => (await openGrants(data, bot.username, GRANT_NOW)).map((row) => row.remaining);
  const inChest = () => container.contents.reduce((total, stack) => (stack.name === "cobblestone" ? total + stack.count : total), 0);
  /**
   * The bot takes `count` cobblestone off the floor, into the empty slot 30, the window open: `collect`, the window's slot
   * (contract check `window-pickup-answers`). `collector`: who the packet names. Written by hand, so it lands as the click does.
   */
  const floorPickUp = (count: number, collector = harness.bot.entity) => {
    const item = harness.entities.spawn({ name: "item", position: new Vec3(20, 64, 0), item: { name: "cobblestone", count }, pickupDelayTicks: 1_000_000 });
    harness.entities.takenBy(collector, item, count);
    if (collector === harness.bot.entity) harness.windows.setPlayerSlot(30, itemOf(bot.registry, "cobblestone", count));
  };
  return { ...built, atClick, remaining, inChest, floorPickUp };
}

/** The deposit's `[item, requested, transferred]`; fails when the result holds no transfers. */
function transfersOf(result: UseContainerResult) {
  if (result.status === "failed" && result.container === undefined) assert.fail(`no container evidence: ${result.error}`);
  const evidence = result.container!;
  if (evidence.operation !== "deposit") assert.fail("expected deposit evidence");
  return evidence.transfers.map(({ item, requested, transferred }) => [item, requested, transferred]);
}

interface Meanwhile {
  readonly what: string;
  /** What happens as the bot picks its stack up, before the first item lands. */
  readonly happens: (scene: Awaited<ReturnType<typeof arranged>>) => void;
  /** What the chest and the bag hold after a deposit of 3 from 10 carried into a chest of 5. */
  readonly chest: number;
  readonly bag: number;
}

const MEANWHILE: readonly Meanwhile[] = [
  { what: "the owner takes 2 out", happens: ({ container }) => (container.contents = [cobble(3)]), chest: 6, bag: 7 },
  { what: "another player adds 5", happens: ({ container }) => (container.contents = [cobble(10)]), chest: 13, bag: 7 },
  { what: "the bot picks 3 of it up off the floor", happens: ({ floorPickUp }) => floorPickUp(3), chest: 8, bag: 10 },
  {
    what: "the owner takes 2 out and the bot picks 2 up",
    happens: ({ container, floorPickUp }) => {
      container.contents = [cobble(3)];
      floorPickUp(2);
    },
    chest: 6,
    bag: 9,
  },
  { what: "a zombie picks 3 up off the floor", happens: ({ floorPickUp, harness }) => floorPickUp(3, harness.entities.spawn({ name: "zombie", position: new Vec3(8, 64, 0) })), chest: 8, bag: 7 },
];

for (const { name, grant } of CHESTS) {
  for (const { what, happens, chest, bag } of MEANWHILE) {
    atEachRate(`a deposit of 3 ${name} while ${what}: exactly 3 go in and the result says 3`, async (t, ticksPerSecond) => {
      const built = await arranged(t, ticksPerSecond, { contents: [cobble(5)], grant });
      const { use, carried, atClick, inChest, remaining, harness } = built;
      const listening = listenersAddedSince(harness.bot);
      atClick(1, () => happens(built));

      const result = await use(DEPOSIT(3));

      assert.equal(inChest(), chest, "the chest holds the 3 the bot put beside what others did");
      assert.equal(carried("cobblestone"), bag);
      assert.equal(result.status, "succeeded", errorOf(result) ?? "");
      assert.deepEqual(transfersOf(result), [["cobblestone", 3, 3]]);
      assert.deepEqual(await remaining(), []);
      assert.equal(listening("playerCollect"), 0);
    });
  }

  // A floor stack bigger than the room left joins the stack put back in part: the slot alone is sent, no `collect`
  // (contract check `item-pickup-after-delay`).
  atEachRate(`a deposit of 3 ${name} from a full bag, part of a floor stack joining the rest just put back: 3 go in and the result says 3`, async (t, ticksPerSecond) => {
    const { harness, bot, use, carried, atClick, inChest, remaining } = await arranged(t, ticksPerSecond, { grant });
    for (let slot = 9; slot <= 44; slot += 1) harness.windows.setPlayerSlot(slot, itemOf(bot.registry, slot === 9 ? "cobblestone" : "dirt", slot === 9 ? 62 : 64));
    // Take, three single items, then the put-back: the fifth click.
    atClick(5, () => harness.server.answer(() => harness.windows.setPlayerSlot(9, itemOf(bot.registry, "cobblestone", 64))));

    const result = await use(DEPOSIT(3));

    assert.equal(inChest(), 3);
    assert.equal(carried("cobblestone"), 64);
    assert.equal(result.status, "succeeded", errorOf(result) ?? "");
    assert.deepEqual(transfersOf(result), [["cobblestone", 3, 3]]);
    assert.deepEqual(await remaining(), []);
  });

  // A part of a floor stack joins the bag with no `collect`: it makes a click stale, and the bot's own tally misses what left.
  atEachRate(`a deposit of 3 ${name} with room for 1, a floor pick-up it cannot see making a click stale: the 1 that went in is said`, async (t, ticksPerSecond) => {
    const full = [...Array.from({ length: 26 }, (_, slot) => ({ slot, name: "dirt", count: 64 })), cobble(63, 26)];
    const { harness, bot, use, atClick, inChest, remaining } = await arranged(t, ticksPerSecond, { contents: full, grant });
    atClick(2, () => harness.windows.setPlayerSlot(10, itemOf(bot.registry, "cobblestone", 5)));

    const result = await use(DEPOSIT(3));

    assert.equal(inChest(), 64);
    assert.deepEqual(transfersOf(result), [["cobblestone", 3, 1]], errorOf(result) ?? "");
    assert.deepEqual(await remaining(), grant === null ? [] : [2]);
  });

  atEachRate(`a deposit of 3 ${name}, the server closing the window once every click landed: 3 are said put in`, async (t, ticksPerSecond) => {
    const { harness, use, carried, atClick, inChest } = await arranged(t, ticksPerSecond, { grant });
    // Take, three single items, then the put-back: the fifth click.
    atClick(5, () => harness.server.answer(() => harness.windows.closeOpenWindow()));

    const result = await use(DEPOSIT(3));

    assert.equal(inChest(), 3);
    assert.equal(carried("cobblestone"), 7);
    assert.deepEqual(transfersOf(result), [["cobblestone", 3, 3]]);
  });

  atEachRate(`a deposit of 3 ${name}, the chest destroyed as it ends: it is said, the 3 are said put in, and the chest is forgotten`, async (t, ticksPerSecond) => {
    const { data, harness, use, atClick } = await arranged(t, ticksPerSecond, { grant });
    // Take, three single items, then the put-back: the fifth click.
    atClick(5, () => harness.server.answer(() => harness.world.setCell(new Vec3(1, 64, 1), "air")));

    const result = await use(DEPOSIT(3));

    assert.equal(result.status, "partial", errorOf(result) ?? "");
    assert.equal(errorOf(result), "[CONTAINER_WINDOW_CLOSED] the server closed the chest window during the deposit: you had put in 3 cobblestone. The contents listed are from when it opened: look at the chest again (it may be gone) before putting more.");
    assert.deepEqual(transfersOf(result), [["cobblestone", 3, 3]]);
    assert.deepEqual(data.read("SELECT item_name, item_count FROM observed_container_items"), []);
  });

  // The pick-up raises the state id, so the click in the air is stale: applied all the same, answered by the whole window.
  atEachRate(`a deposit of 3 ${name} from a full bag while a pick-up fills another stack: 3 are said put in`, async (t, ticksPerSecond) => {
    const { harness, bot, use, atClick, inChest, remaining } = await arranged(t, ticksPerSecond, { grant });
    for (let slot = 9; slot <= 44; slot += 1) harness.windows.setPlayerSlot(slot, itemOf(bot.registry, slot === 9 || slot === 10 ? "cobblestone" : "dirt", slot === 9 ? 10 : slot === 10 ? 61 : 64));
    atClick(1, () => harness.server.answer(() => harness.windows.setPlayerSlot(10, itemOf(bot.registry, "cobblestone", 64))));

    const result = await use(DEPOSIT(3));

    assert.equal(inChest(), 3);
    assert.equal(result.status, "succeeded", errorOf(result) ?? "");
    assert.deepEqual(transfersOf(result), [["cobblestone", 3, 3]]);
    assert.deepEqual(await remaining(), []);
  });

  // No answer in time, then the server runs again: the bag it resends after the close is the count, not the client's guess.
  for (const { how, start, put } of [{ how: "takes the clicks", start: 5, put: 3 }, { how: "refuses them (the stack filled meanwhile)", start: 61, put: 0 }] as const) {
    atEachRate(`a deposit of 3 ${name}, the server silent on its click then back and it ${how}: ${put} are said put in, confirmed`, async (t, ticksPerSecond) => {
      const { harness, container, use, carried, atClick } = await arranged(t, ticksPerSecond, { contents: [cobble(start)], grant });
      atClick(2, () => {
        harness.server.stop();
        if (put === 0) container.contents = [cobble(64), ...Array.from({ length: 26 }, (_, index) => ({ slot: index + 1, name: "dirt", count: 64 }))];
      });
      harness.server.onPacket("close_window", () => harness.server.resume());

      const result = await use(DEPOSIT(3));

      assert.equal(carried("cobblestone"), 10 - put);
      assert.deepEqual(transfersOf(result), [["cobblestone", 3, put]]);
      assert.doesNotMatch(errorOf(result) ?? "", /CONTAINER_COUNT_UNCONFIRMED/u);
    });
  }

  atEachRate(`a deposit of 3 ${name}, the server stopped with its second click in the air: the result says all that left the bag, unconfirmed`, async (t, ticksPerSecond) => {
    const { harness, use, carried, atClick, remaining } = await arranged(t, ticksPerSecond, { contents: [cobble(5)], grant });
    const listening = listenersAddedSince(harness.bot);
    atClick(2, () => harness.server.stop());

    const result = await use(DEPOSIT(3));

    assert.equal(carried("cobblestone"), 7);
    assert.equal(result.status, "partial");
    assert.deepEqual(transfersOf(result), [["cobblestone", 3, 3]]);
    assert.equal(errorOf(result), UNANSWERED_CLICK);
    assert.deepEqual(await remaining(), []);
    assert.equal(listening("playerCollect"), 0);
  });

  atEachRate(`a deposit of 3 ${name}, the server closes the window and stops: how much went in is said unknown`, async (t, ticksPerSecond) => {
    const { harness, use, atClick, remaining } = await arranged(t, ticksPerSecond, { grant });
    const listening = listenersAddedSince(harness.bot);
    atClick(1, () => harness.server.answer(() => {
      harness.windows.closeOpenWindow();
      harness.server.stop();
    }));

    const result = await use(DEPOSIT(3));

    assert.equal(result.status, "failed");
    assert.equal(errorOf(result), UNCONFIRMED_CLOSE);
    assert.deepEqual(await remaining(), []);
    assert.equal(listening("playerCollect"), 0);
  });
}

atEachRate("a deposit whose put-back finds no room and the server stops: the bot's own close is not answered, and how much went in is said unknown", async (t, ticksPerSecond) => {
  // 27 full stacks of dirt but one slot of cobblestone with room for 3; the bag's every other slot is filled as the stack is
  // picked up, so what is left in hand has nowhere to go.
  const chest = [...Array.from({ length: 26 }, (_, slot): ContainerStack => ({ slot, name: "dirt", count: 64 })), cobble(61, 26)];
  const { harness, bot, use, atClick } = await arranged(t, ticksPerSecond, { contents: chest });
  atClick(1, () => harness.server.answer(() => {
    for (let slot = 9; slot <= 44; slot += 1) harness.windows.setPlayerSlot(slot, itemOf(bot.registry, "dirt", 64));
  }));
  // The clicks are answered; the server stops as the bot closes the window, so the inventory is never resent.
  harness.server.onPacket("close_window", () => harness.server.stop());

  const result = await use(DEPOSIT(3));

  assert.equal(result.status, "failed");
  assert.equal(errorOf(result), UNCONFIRMED_OWN_CLOSE);
});

atEachRate("a put of 3 whose destination is emptied under the click: the whole 64 go in, and the result says them and that they pass the grant", async (t, ticksPerSecond) => {
  const { container, use, carried, atClick, inChest, remaining } = await arranged(t, ticksPerSecond, { contents: [cobble(61)], grant: 3, carried: 64 });
  // The second click is written, not yet applied: the client planned 3 onto a stack of 61 that is gone.
  atClick(2, () => (container.contents = []));

  const result = await use(DEPOSIT(3));

  assert.equal(inChest(), 64);
  assert.equal(carried("cobblestone"), 0);
  assert.equal(result.status, "partial");
  assert.deepEqual(transfersOf(result), [["cobblestone", 3, 64]]);
  assert.ok(
    errorOf(result)!.endsWith('[CONTAINER_OVER_GRANT] you put 64 cobblestone in, more than the 3 "Theo" let you put: that is what your inventory gave up during the deposit. That grant is used up.'),
    errorOf(result)!,
  );
  assert.deepEqual(await remaining(), []);
});

/** What another player left in the chest's one stack of 61 as the bot's click to add 3 was on its way. */
const FILLED = [
  { to: 64, took: 0, chest: 64, bag: 10, status: "failed", left: [3] },
  // The server takes 1 of the 3 there; the other 2 go onto the next slot with the next stack.
  { to: 63, took: 1, chest: 66, bag: 7, status: "succeeded", left: [] },
] as const;
/** How the bot hears of it: the slot told before the click lands (the whole window comes back), or not yet (only the hand). */
const HEARD = [
  { how: "told before the click lands", fill: ({ atClick, container }: Awaited<ReturnType<typeof arranged>>, to: number) => atClick(2, () => (container.contents = [cobble(to)])) },
  // The chest holds the filled stack from the start and the bot's copy of its window still says 61.
  { how: "not told yet", fill: ({ bot }: Awaited<ReturnType<typeof arranged>>) => bot.once("windowOpen", (window) => void (window.slots[0]!.count = 61)) },
] as const;

for (const { name, grant } of CHESTS) {
  // The grant differs only in what it has left: one way of hearing it is enough there.
  for (const { how, fill } of grant === null ? HEARD : [HEARD[0]]) {
    for (const { to, took, chest, bag, status, left } of FILLED) {
      atEachRate(`a deposit of 3 ${name}, its stack of 61 filled to ${to} by another player, ${how}: only what left the bag is said put in (${took} there)`, async (t, ticksPerSecond) => {
        const built = await arranged(t, ticksPerSecond, { contents: [cobble(how === "not told yet" ? to : 61)], grant });
        const { use, carried, inChest, remaining } = built;
        fill(built, to);

        const result = await use(DEPOSIT(3));

        assert.equal(inChest(), chest);
        assert.equal(carried("cobblestone"), bag);
        assert.equal(result.status, status, errorOf(result) ?? "");
        assert.deepEqual(transfersOf(result), [["cobblestone", 3, 10 - bag]]);
        assert.deepEqual(await remaining(), grant === null ? [] : [...left]);
      });
    }
  }

  atEachRate(`a deposit of 3 ${name}, the server closing the window before any click lands: nothing is said put in`, async (t, ticksPerSecond) => {
    const { harness, use, carried, atClick, inChest, remaining } = await arranged(t, ticksPerSecond, { grant });
    atClick(2, () => harness.windows.closeOpenWindow());

    const result = await use(DEPOSIT(3));

    assert.equal(inChest(), 0);
    assert.equal(carried("cobblestone"), 10);
    assert.equal(result.status, "failed", errorOf(result) ?? "");
    assert.deepEqual(transfersOf(result), [["cobblestone", 3, 0]]);
    // The clicks were never answered for: the reserve stays spent.
    assert.deepEqual(await remaining(), []);
  });
}

/** A deposit of the 10 cobblestone carried, as 3 more off the floor join that stack before the bot's pick-up click lands. */
const JOINED = [
  // Nothing bounds a plain deposit: the 13 the server took in hand go down with the one click.
  { name: "into nobody's chest", grant: null, inChestAfter: 13, bagAfter: 0 },
  // A granted put places only once the hand is known: the 3 more stay with the bot.
  { name: "into Theo's chest under a put grant of 10", grant: 10, inChestAfter: 10, bagAfter: 3 },
] as const;

for (const { name, grant, inChestAfter, bagAfter } of JOINED) {
  atEachRate(`a floor pick-up joins the stack a deposit of 10 ${name} picks up: the result counts what the chest got`, async (t, ticksPerSecond) => {
    const { bot, harness, use, carried, atClick, inChest, remaining } = await arranged(t, ticksPerSecond, { grant });
    const source = bot.inventory.slots.findIndex((stack) => stack?.name === "cobblestone");
    atClick(1, () => {
      const item = harness.entities.spawn({ name: "item", position: new Vec3(20, 64, 0), item: { name: "cobblestone", count: 3 }, pickupDelayTicks: 1_000_000 });
      harness.entities.takenBy(harness.bot.entity, item, 3);
      harness.windows.setPlayerSlot(source, itemOf(bot.registry, "cobblestone", 13));
    });

    const result = await use(DEPOSIT(10));

    assert.equal(result.status, "succeeded", errorOf(result) ?? "");
    assert.equal(inChest(), inChestAfter);
    assert.equal(carried("cobblestone"), bagAfter);
    assert.deepEqual(transfersOf(result), [["cobblestone", 10, inChestAfter]]);
    assert.deepEqual(await remaining(), []);
  });
}

atEachRate("a plain deposit of 100 from two stacks, the server closing the window once the second stack's click landed: 100 are said put in", async (t, ticksPerSecond) => {
  const { harness, use, carried, atClick, inChest } = await arranged(t, ticksPerSecond, { carried: 100 });
  atClick(4, () => harness.server.answer(() => harness.windows.closeOpenWindow()));

  const result = await use(DEPOSIT(100));

  assert.equal(inChest(), 100);
  assert.equal(carried("cobblestone"), 0);
  assert.deepEqual(transfersOf(result), [["cobblestone", 100, 100]]);
});

atEachRate("a plain deposit of 100 from two stacks: each stack counts its own items, 100 in all", async (t, ticksPerSecond) => {
  const { use, carried, inChest } = await arranged(t, ticksPerSecond, { carried: 100 });

  const result = await use(DEPOSIT(100));

  assert.equal(inChest(), 100);
  assert.equal(carried("cobblestone"), 0);
  assert.equal(result.status, "succeeded", errorOf(result) ?? "");
  assert.deepEqual(transfersOf(result), [["cobblestone", 100, 100]]);
});

atEachRate("a plain deposit of two kinds, another player adding cobblestone meanwhile: each kind counts its own", async (t, ticksPerSecond) => {
  const { harness, bot, use, carried, atClick, container } = await arranged(t, ticksPerSecond, { contents: [cobble(5)] });
  harness.windows.setPlayerSlot(20, itemOf(bot.registry, "dirt", 8));
  atClick(1, () => (container.contents = [cobble(10)]));

  const result = await use({ operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 3 }, { itemName: "dirt", count: 2 }] });

  assert.equal(carried("cobblestone"), 7);
  assert.equal(carried("dirt"), 6);
  assert.equal(result.status, "succeeded", errorOf(result) ?? "");
  assert.deepEqual(transfersOf(result), [["cobblestone", 3, 3], ["dirt", 2, 2]]);
});

// An off-hand stack takes a pick-up first (`Inventory.add`), and the chest window does not show that slot: nothing tells
// the bot its off hand grew, so the count must not take those for items that stayed in the bag it counts.
atEachRate("a put of 3 while the bot picks 6 up, 4 of them into its off-hand stack: 3 are said put in, not 7", async (t, ticksPerSecond) => {
  const built = await arranged(t, ticksPerSecond, { contents: [cobble(5)], grant: 3 });
  const { harness, bot, use, carried, atClick, container, remaining } = built;
  harness.windows.setPlayerSlot(45, itemOf(bot.registry, "cobblestone", 60));
  atClick(1, () => {
    container.contents = [cobble(3)];
    const item = harness.entities.spawn({ name: "item", position: new Vec3(20, 64, 0), item: { name: "cobblestone", count: 6 }, pickupDelayTicks: 1_000_000 });
    harness.entities.takenBy(harness.bot.entity, item, 6);
    harness.windows.setPlayerSlot(30, itemOf(bot.registry, "cobblestone", 2));
  });

  const result = await use(DEPOSIT(3));

  assert.equal(carried("cobblestone"), 9);
  assert.equal(result.status, "succeeded", errorOf(result) ?? "");
  assert.deepEqual(transfersOf(result), [["cobblestone", 3, 3]]);
  assert.deepEqual(await remaining(), []);
});

/** A deposit of 3 a reflex cuts as the bot's second click (the first item) is written; `resume` runs the next attempt. */
async function cutAtFirstItem(t: TestContext, ticksPerSecond: number, grant: number | null) {
  const built = await arranged(t, ticksPerSecond, { grant });
  const owner = new AbortController();
  const listening = listenersAddedSince(built.harness.bot);
  built.atClick(2, () => owner.abort(new Error("hunger reflex")));
  const run = beginUseContainer(built.bot, built.data, DEPOSIT(3), undefined, built.dependencies);
  await assert.rejects(built.settled(run({ signal: owner.signal })), /hunger reflex/);
  assert.equal(listening("playerCollect"), 0);
  return { ...built, resume: () => built.settled(run({ signal: new AbortController().signal })) };
}

atEachRate("a plain deposit a reflex cut, with 2 picked up before it resumes: the resumed attempt puts only the 2 still owed", async (t, ticksPerSecond) => {
  const { addCarried, carried, inChest, resume } = await cutAtFirstItem(t, ticksPerSecond, null);
  addCarried("cobblestone", 2);

  const result = await resume();

  assert.equal(inChest(), 3);
  assert.equal(carried("cobblestone"), 9);
  assert.equal(result.status, "succeeded", errorOf(result) ?? "");
  assert.deepEqual(transfersOf(result), [["cobblestone", 3, 3]]);
});

atEachRate("a plain deposit a reflex cut, its item taken out again before it resumes: the resumed attempt does not put it twice", async (t, ticksPerSecond) => {
  const { container, carried, inChest, resume } = await cutAtFirstItem(t, ticksPerSecond, null);
  container.contents = [];

  const result = await resume();

  assert.equal(inChest(), 2);
  assert.equal(carried("cobblestone"), 7);
  assert.deepEqual(transfersOf(result), [["cobblestone", 3, 3]]);
});

atEachRate("a put a reflex cuts before its first click: the resumed attempt says it was cut, and nothing went in", async (t, ticksPerSecond) => {
  const { data, bot, harness, dependencies, settled, container, carried, remaining } = await arranged(t, ticksPerSecond, { grant: 3 });
  // Hold the grant's reserve: the reflex cuts in between the reserve and the first click.
  const reserve = holdBotDataRuns(data, { name: "chest-grant-reserve" } as Parameters<typeof holdBotDataRuns>[1]);
  const owner = new AbortController();
  const run = beginUseContainer(bot, data, DEPOSIT(3), undefined, dependencies);
  const cut = run({ signal: owner.signal });
  // A run that ends without reserving fails the assert below instead of hanging here.
  let ended = false;
  const end = (): void => void (ended = true);
  void cut.then(end, end);
  while (reserve.calls === 0 && !ended) await harness.clock.advance(50);
  assert.equal(reserve.calls, 1);
  owner.abort(new Error("hunger reflex"));
  reserve.release();
  await assert.rejects(settled(cut), /hunger reflex/);
  assert.equal(container.moves, 0);
  assert.deepEqual(await remaining(), []);

  const resumed = await settled(run({ signal: new AbortController().signal }));

  assert.equal(resumed.status, "failed");
  assert.equal(errorOf(resumed), `${CUT}${NOT_PUT}`);
  assert.deepEqual(alreadyPutOf(resumed), [], "a caller reads that nothing went in, whatever the bag has lost since");
  assert.equal(carried("cobblestone"), 10);
});

/** What a refused deposit says its earlier attempts put in. */
const alreadyPutOf = (result: UseContainerResult) => (result.status === "failed" ? result.alreadyPut : assert.fail(`not a refusal: ${result.status}`));

// The refusal of a resumed deposit, whatever refuses it, says a reflex cut it (a caller counts no try against it) and
// carries what went in (a caller counts goods by it, not by a bag the reflex may have eaten from).
for (const [whose, grant, cut] of [["under a put grant", 3, CUT], ["into nobody's chest", null, "[CONTAINER_PUT_CUT] a reflex cut in on this deposit: "]] as const) {
  atEachRate(`a deposit ${whose} a reflex cut, its chest gone when it resumes: the refusal says it was cut and what had already gone in`, async (t, ticksPerSecond) => {
    const { harness, resume, addCarried } = await cutAtFirstItem(t, ticksPerSecond, grant);
    addCarried("cobblestone", -2);
    harness.world.setCell(new Vec3(1, 64, 1), "stone");

    const result = await resume();

    assert.equal(result.status, "failed");
    assert.ok(errorOf(result)!.startsWith(`${cut}[CONTAINER_NOT_PRESENT]`), errorOf(result)!);
    assert.match(errorOf(result)!, /\. Before this stop the deposit had already put in 1 cobblestone\.$/);
    assert.deepEqual(alreadyPutOf(result), [{ item: "cobblestone", transferred: 1 }]);
  });
}

atEachRate("a deposit refused at its first attempt says no cut and carries no count", async (t, ticksPerSecond) => {
  const { harness, use } = await arranged(t, ticksPerSecond);
  harness.world.setCell(new Vec3(1, 64, 1), "stone");

  const result = await use(DEPOSIT(3));

  assert.ok(errorOf(result)!.startsWith("[CONTAINER_NOT_PRESENT]"), errorOf(result)!);
  assert.equal(alreadyPutOf(result), undefined);
});
