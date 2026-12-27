import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Vec3 } from "vec3";
import { openGrants, recordContainerObservation, recordPlacedContainer, setGrant } from "../../bot-data/index.js";
import { recordContainerOp } from "../../bot-data/operations/places.js";
import { SignMemory } from "../../bot-data/sign-claims.js";
import { recordOwnSign } from "../../bot-data/sign-observations.js";
import type { Goal } from "../../navigation/index.js";
import { holdBotDataRuns } from "../../test-support/bot-data.js";
import { BREAD, GRANT_NOW, SEEN, THEO_SIGN, WITHDRAW_BREAD, atEachRate, claimsHeldBy, errorOf, notYours, takeGrant } from "../../test-support/chest-grant-scene.js";
import { type ContainerStack, type FakeCell, stackText } from "../../test-support/fake-bot/index.js";
import { observation } from "../../test-support/navigation.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { roomClaim } from "../../test-support/room-claim.js";
import { captureStderr } from "../../test-support/stderr.js";
import { CELL, scene } from "../../test-support/use-container-scene.js";
import { setSignClaimsProvider, setSignScanner } from "../../world/claim-provider.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { familyIndexOf } from "../../world/item-families.js";
import type { SignClaim } from "../../world/sign-claim.js";
import { parseUseContainerRequest } from "./contract.js";
import { type UseContainerDependencies, beginUseContainer, formatUseContainerResult } from "./use-container.js";

/** A chest 10 blocks off, beyond the near walk's range: the tests of a far container put theirs here. */
const FAR_CHEST: Readonly<Record<string, string>> = { "10,64,0": "chest" };

/** Plank walls across the room at `z`, from x 0 to 2, at y 64 and 65: the chest at CELL is not seen through them. */
function wallAtZ(z: number): Readonly<Record<string, string>> {
  return Object.fromEntries([0, 1, 2].flatMap((x) => [64, 65].map((y) => [`${x},${y},${z}`, "oak_planks"])));
}

/** The revision a walk's goal answers to: a static goal's name, a block goal's `block-in-sight:x,y,z:reach`. */
function revisionOf(goal: Goal): string {
  const resolved = goal.resolve(observation());
  return resolved.kind === "active" ? resolved.revision : resolved.kind;
}

type Navigate = UseContainerDependencies["navigate"];
type Walked = Awaited<ReturnType<Navigate>>;

/** A navigate stand-in that records each walk's goal revision in `walks` and answers as `answer` says (a walk that completes, by default). */
function recordingNavigate(walks: string[], answer: () => Walked = () => ({ status: "completed", elapsedMs: 0 })): Navigate {
  return async ({ goal }) => {
    walks.push(revisionOf(goal));
    return answer();
  };
}

/** Planks on every free side of the chest at CELL and above it: no standing place has a clear line to it. */
const BOXED_IN_CHEST: Readonly<Record<string, string>> = {
  "0,64,1": "oak_planks",
  "2,64,1": "oak_planks",
  "1,64,0": "oak_planks",
  "1,64,2": "oak_planks",
  "1,65,1": "oak_planks",
};

test("parses bulk transfers and item ordering into an exhaustive domain union", () => {
  assert.deepEqual(parseUseContainerRequest({ x: 1, y: 64, z: 2 }), {
    operation: "inspect",
    x: 1,
    y: 64,
    z: 2,
  });
  assert.deepEqual(
    parseUseContainerRequest({
      operation: "deposit",
      x: 1,
      y: 64,
      z: 2,
      items: [
        { item_name: "Cobblestone", count: 2 },
        { item_name: "cobblestone", count: 3 },
      ],
    }),
    { operation: "deposit", x: 1, y: 64, z: 2, items: [{ itemName: "cobblestone", count: 5 }] },
  );
  assert.deepEqual(
    parseUseContainerRequest({
      operation: "organize",
      x: 1,
      y: 64,
      z: 2,
      item_order: ["Oak Log", "Cobblestone"],
    }),
    { operation: "organize", x: 1, y: 64, z: 2, itemOrder: ["oak_log", "cobblestone"] },
  );
  assert.throws(() => parseUseContainerRequest({ operation: "withdraw", x: 1, y: 64, z: 2 }), /requires items/);
  assert.throws(
    () =>
      parseUseContainerRequest({
        operation: "deposit",
        x: 1,
        y: 64,
        z: 2,
        item_name: "cobblestone",
        count: 1,
      }),
    /Unrecognized keys/,
  );
  assert.throws(
    () =>
      parseUseContainerRequest({
        operation: "organize",
        x: 1,
        y: 64,
        z: 2,
        item_order: ["cobblestone", "Cobblestone"],
      }),
    /requires each item once/,
  );
});

test("inspect records the complete slot layout and closes the window", async (t) => {
  const { data, container, use } = scene(t, {
    contents: [
      { slot: 2, name: "cobblestone", count: 12 },
      { slot: 8, name: "oak_log", count: 3 },
    ],
  });
  const result = await use({ operation: "inspect", x: 1, y: 64, z: 1 });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.container.contents, [
    { slot: 2, item: "cobblestone", count: 12 },
    { slot: 8, item: "oak_log", count: 3 },
  ]);
  assert.equal(container.closed, true);
  assert.deepEqual(data.read("SELECT slot, item_name, item_count FROM observed_container_slots ORDER BY slot"), [
    { slot: 2, item_name: "cobblestone", item_count: 12 },
    { slot: 8, item_name: "oak_log", item_count: 3 },
  ]);
  assert.match(formatUseContainerResult(result), /\[2\] cobblestone x12/);
});

test("cancellation propagates from navigation, and from observation with the opened window closed", async (t) => {
  const observing = scene(t);
  const observeStop = new AbortController();
  await assert.rejects(
    observing.use(
      { operation: "inspect", x: 1, y: 64, z: 1 },
      { signal: observeStop.signal },
      {
        ...observing.dependencies,
        now: () => {
          observeStop.abort(new Error("observation cancelled"));
          return new Date("2026-08-24T00:00:00.000Z");
        },
      },
    ),
    /observation cancelled/,
  );
  assert.equal(observing.container.closed, true, "an opened container must not be left open");

  const routing = scene(t, { cells: FAR_CHEST });
  const routeStop = new AbortController();
  await assert.rejects(
    routing.use(
      { operation: "inspect", x: 10, y: 64, z: 0 },
      { signal: routeStop.signal },
      {
        ...routing.dependencies,
        navigate: async () => {
          routeStop.abort(new Error("action cancelled"));
          throw routeStop.signal.reason;
        },
      },
    ),
    /action cancelled/,
  );
});

test("a stop before the container is opened is reported as what was actually observed", async (t) => {
  const stopping = scene(t, { cells: FAR_CHEST });
  const stopped = await stopping.use(
    { operation: "inspect", x: 10, y: 64, z: 0 },
    {},
    {
      ...stopping.dependencies,
      navigate: async () => ({ status: "stopped", reason: "no path", elapsedMs: 12 }),
    },
  );
  assert.equal(stopped.status, "failed");
  assert.match(stopped.error, /stopped after 12 ms: no path/);

  const locked = scene(t);
  locked.bot.openContainer = async () => {
    throw new Error("container is locked");
  };
  const refused = await locked.use({ operation: "inspect", x: 1, y: 64, z: 1 });
  assert.equal(refused.status, "failed");
  assert.match(refused.error, /CONTAINER_OPEN_FAILED.*container is locked/);
});

const depositRows = [
  {
    name: "every requested item is carried",
    carried: { cobblestone: 3, oak_log: 2 },
    contents: [{ slot: 0, name: "cobblestone", count: 5 }],
    status: "succeeded",
    transfers: [
      { status: "succeeded", item: "cobblestone", requested: 3, transferred: 3 },
      { status: "succeeded", item: "oak_log", requested: 2, transferred: 2 },
    ],
    stored: [
      { item_name: "cobblestone", item_count: 8 },
      { item_name: "oak_log", item_count: 2 },
    ],
  },
  {
    name: "only part of one requested item is carried",
    carried: { cobblestone: 2 },
    contents: [],
    status: "partial",
    transfers: [
      { status: "partial", item: "cobblestone", requested: 3, transferred: 2 },
      { status: "failed", item: "oak_log", requested: 2, transferred: 0 },
    ],
    stored: [{ item_name: "cobblestone", item_count: 2 }],
  },
] as const;

test("a chest within 4.5 blocks behind a wall is not opened from outside: the bot walks in first", async (t) => {
  const walking = scene(t, { cells: wallAtZ(0), position: new Vec3(1.5, 64, -1.5) });
  const walks: string[] = [];
  const movementOptions: unknown[] = [];
  const result = await walking.use(
    { operation: "inspect", x: 1, y: 64, z: 1 },
    {},
    {
      ...walking.dependencies,
      createMovements: (bot, options) => {
        movementOptions.push(options);
        return walking.dependencies.createMovements(bot, options);
      },
      navigate: recordingNavigate(walks, () => {
        walking.bot.entity.position = new Vec3(1.5, 64, 2.5);
        return { status: "completed", elapsedMs: 0 };
      }),
    },
  );
  assert.deepEqual(walks, ["block-in-sight:1,64,1:4.5"], "the walk goes to a place that sees the chest, through the room");
  assert.deepEqual(movementOptions, [{ allowDigging: false }], "the sight walk never digs: a wall is walked around, not cut");
  assert.equal(result.status, "succeeded");
  assert.equal(walking.container.opened, true, "the window is opened once the chest is in sight");
});

test("a sight walk that ends without sight is refused CONTAINER_NOT_IN_SIGHT, nothing is opened, and the next call after it succeeds", async (t) => {
  const stuck = scene(t, { cells: wallAtZ(0), position: new Vec3(1.5, 64, -1.5) });
  const walks: string[] = [];
  const stopped = await stuck.use(
    { operation: "inspect", x: 1, y: 64, z: 1 },
    {},
    { ...stuck.dependencies, navigate: recordingNavigate(walks, () => ({ status: "stopped", reason: "no path", elapsedMs: 12 })) },
  );
  assert.equal(stopped.status, "failed");
  assert.match(stopped.error, /^\[CONTAINER_NOT_IN_SIGHT\] A place that sees the container at 1 64 1 exists, but the walk there, from 1 64 -2, ended without sight:/);
  assert.match(stopped.error, /no path/);
  assert.equal(stuck.container.opened, false, "a refused container is never opened");
  assert.deepEqual(walks, ["block-in-sight:1,64,1:4.5"]);

  const opened = await stuck.use(
    { operation: "inspect", x: 1, y: 64, z: 1 },
    {},
    {
      ...stuck.dependencies,
      navigate: recordingNavigate(walks, () => {
        stuck.bot.entity.position = new Vec3(1.5, 64, 2.5);
        return { status: "completed", elapsedMs: 0 };
      }),
    },
  );
  assert.equal(opened.status, "succeeded");
  assert.equal(walks.length, 2, "the second call walks again, to the same sight goal");
});

test("a boxed-in chest is refused, nothing is opened, and the next call after opening the cell above succeeds", async (t) => {
  const boxed = scene(t, { cells: BOXED_IN_CHEST });
  const walks: string[] = [];
  const recording = { ...boxed.dependencies, navigate: recordingNavigate(walks) };
  const refused = await boxed.use({ operation: "inspect", x: 1, y: 64, z: 1 }, {}, recording);
  assert.equal(refused.status, "failed");
  assert.match(refused.error, /^\[CONTAINER_NOT_IN_SIGHT\] No place/);
  assert.equal(boxed.container.opened, false, "a refused container is never opened");
  assert.deepEqual(walks, [], "no standing place sees the chest: no walk");
  assert.ok(boxed.bot.entity.position.equals(new Vec3(0, 64, 0)), "the bot stands where it was");

  boxed.harness.world.setCell(new Vec3(1, 65, 1), "air");
  const opened = await boxed.use({ operation: "inspect", x: 1, y: 64, z: 1 }, {}, recording);
  assert.equal(opened.status, "succeeded");
  assert.equal(boxed.container.opened, true);
  assert.deepEqual(walks, [], "the chest is in sight from where the bot stands: no walk");
});

test("bulk deposit reports the transfer observed for each requested item", async (t) => {
  for (const row of depositRows) {
    const { data, use } = scene(t, { block: "barrel", contents: row.contents, carried: row.carried });
    const result = await use({
      operation: "deposit",
      x: 1,
      y: 64,
      z: 1,
      items: [
        { itemName: "cobblestone", count: 3 },
        { itemName: "oak_log", count: 2 },
      ],
    });

    assert.equal(result.status, row.status, row.name);
    if (result.container.operation !== "deposit") assert.fail(`${row.name}: expected deposit evidence`);
    assert.deepEqual(
      result.container.transfers.map(({ status, item, requested, transferred }) => ({
        status,
        item,
        requested,
        transferred,
      })),
      row.transfers,
      row.name,
    );
    assert.deepEqual(
      data.read("SELECT item_name, item_count FROM observed_container_items ORDER BY item_name"),
      row.stored,
      row.name,
    );
  }
});

test("settles an observed partial deposit after the transfer fails mid-way", async (t) => {
  // A barrel full but for room for 2 more cobblestone: the third item has nowhere to go.
  const full = [...Array.from({ length: 26 }, (_, slot): ContainerStack => ({ slot, name: "dirt", count: 64 })), { slot: 26, name: "cobblestone", count: 62 }];
  const { data, use, carried } = scene(t, { block: "barrel", contents: full, carried: { cobblestone: 10 } });
  const result = await use({ operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 3 }] });

  assert.equal(result.status, "partial");
  if (result.container.operation !== "deposit") assert.fail("expected deposit evidence");
  assert.equal(result.container.transfers[0]?.transferred, 2);
  const transfer = result.container.transfers[0];
  if (!transfer || transfer.status === "succeeded") assert.fail("expected an incomplete transfer");
  assert.match(transfer.error, /CONTAINER_TRANSFER_FAILED.*destination full/);
  assert.equal(data.read("SELECT item_count FROM observed_container_items WHERE item_name = 'cobblestone'")[0]?.item_count, 64);
  assert.equal(carried("cobblestone"), 8, "the third item went back to the inventory");
});

test("bulk withdrawal compacts what remains and reports missing requested items", async (t) => {
  const { data, use } = scene(t, {
    contents: [
      { slot: 0, name: "cobblestone", count: 64 },
      { slot: 4, name: "cobblestone", count: 6 },
      { slot: 5, name: "oak_log", count: 60 },
      { slot: 8, name: "oak_log", count: 10 },
    ],
  });
  const result = await use({
    operation: "withdraw",
    x: 1,
    y: 64,
    z: 1,
    items: [
      { itemName: "cobblestone", count: 2 },
      { itemName: "dirt", count: 1 },
    ],
  });

  assert.equal(result.status, "partial");
  if (result.container.operation !== "withdraw") assert.fail("expected withdraw evidence");
  assert.deepEqual(
    result.container.transfers.map(({ status, item, transferred }) => ({ status, item, transferred })),
    [
      { status: "succeeded", item: "cobblestone", transferred: 2 },
      { status: "failed", item: "dirt", transferred: 0 },
    ],
  );
  // Mineflayer's transfer on a server (contract `chest-open-take-close`): it picks the first stack up, puts the 2 down and puts the rest back, merging into the other stack, so the 4 left over sit in the first slot.
  assert.deepEqual(result.container.contents, [
    { slot: 0, item: "cobblestone", count: 4 },
    { slot: 4, item: "cobblestone", count: 64 },
    { slot: 5, item: "oak_log", count: 64 },
    { slot: 8, item: "oak_log", count: 6 },
  ]);
  assert.equal(
    data.read("SELECT item_count FROM observed_container_items WHERE item_name = 'cobblestone'")[0]?.item_count,
    68,
  );
});

/** The stacks the bot carries as these rows read them, by name: `oak_log x3`, a renamed one with its custom name. */
function inventoryStacks(bot: Bot): string[] {
  return bot.inventory.items().map((item) => stackText(item)!);
}

test("a deposit does not merge into a renamed stack of the same item: the plain stack goes to an empty slot and the renamed one keeps its 5", async (t) => {
  const { container, use, carried } = scene(t, { contents: [{ slot: 0, name: "renamed_first_cobblestone", count: 5 }], carried: { cobblestone: 10 } });
  const result = await use({ operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 10 }] });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(container.contents, [{ slot: 0, name: "renamed_first_cobblestone", count: 5 }, { slot: 1, name: "cobblestone", count: 10 }]);
  assert.equal(carried("cobblestone"), 0);
});

test("a withdrawal by name takes the plain stacks first, then the renamed one, as separate stacks in the inventory", async (t) => {
  const { container, bot, use } = scene(t, { contents: [{ slot: 0, name: "renamed_first_cobblestone", count: 5 }, { slot: 1, name: "cobblestone", count: 4 }], carried: {} });
  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 6 }] });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(inventoryStacks(bot).sort(), ['cobblestone x2 "first"', "cobblestone x4"]);
  assert.deepEqual(container.contents, [{ slot: 0, name: "renamed_first_cobblestone", count: 3 }]);
});

test("a transfer that ends with another player's stack in hand: the close gives it to the inventory, and the next deposit of that item completes", async (t) => {
  const filler = Array.from({ length: 26 }, (_, slot): ContainerStack => ({ slot: slot + 1, name: "dirt", count: 64 }));
  const scenery = scene(t, { contents: [{ slot: 0, name: "cobblestone", count: 10 }, ...filler], carried: {} });
  let received = 0;
  // The chest is full, and another player puts an oak log stack on slot 0 as soon as our stack was picked up: the 2 left over cannot go back there.
  scenery.harness.windows.onClickReceived(() => {
    if (++received === 1) scenery.harness.server.answer(() => scenery.harness.windows.setContainerStacks(CELL, [{ slot: 0, name: "oak_log", count: 3 }, ...filler]));
  });
  const first = await scenery.use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 8 }] });

  assert.equal(first.status, "succeeded", "the 8 moved whatever the hand was left holding");
  assert.equal(scenery.carried("cobblestone"), 8);
  assert.equal(scenery.carried("oak_log"), 3, "the stack in hand went to the inventory when the window closed");
  scenery.container.contents = scenery.container.contents.filter(({ slot }) => slot !== 5); // another player makes room
  const second = await scenery.use({ operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "oak_log", count: 3 }] });

  assert.equal(second.status, "succeeded");
  assert.equal(scenery.carried("oak_log"), 0);
  assert.equal(scenery.container.contents.find(({ name }) => name === "oak_log")?.count, 3);
});

const organizeRows = [
  {
    name: "fragmented stacks compact into the requested item order",
    contents: [
      { slot: 0, name: "cobblestone", count: 40 },
      { slot: 3, name: "oak_log", count: 2 },
      { slot: 8, name: "cobblestone", count: 30 },
    ],
    itemOrder: ["oak_log", "cobblestone"],
    matchedSlots: 3,
    organized: [
      { slot: 0, item: "oak_log", count: 2 },
      { slot: 1, item: "cobblestone", count: 64 },
      { slot: 2, item: "cobblestone", count: 6 },
    ],
  },
  {
    name: "fragments of one item pack into a single full stack",
    contents: [
      { slot: 0, name: "cobblestone", count: 12 },
      { slot: 3, name: "cobblestone", count: 5 },
      { slot: 8, name: "cobblestone", count: 47 },
    ],
    itemOrder: ["cobblestone"],
    matchedSlots: 1,
    organized: [{ slot: 0, item: "cobblestone", count: 64 }],
  },
  {
    // Stacks of one item the server will never merge: a custom name, an enchantment, nothing.
    name: "incompatible variants of one item stay in separate stacks",
    contents: [
      { slot: 3, name: "renamed_first_cobblestone", count: 5 },
      { slot: 8, name: "renamed_second_cobblestone", count: 7 },
      { slot: 10, name: "cobblestone", count: 4 },
      { slot: 12, name: "enchanted_cobblestone", count: 3 },
    ],
    itemOrder: ["cobblestone"],
    matchedSlots: 4,
    organized: [
      { slot: 0, item: "cobblestone", count: 5 },
      { slot: 1, item: "cobblestone", count: 7 },
      { slot: 2, item: "cobblestone", count: 4 },
      { slot: 3, item: "cobblestone", count: 3 },
    ],
    server: [
      { slot: 0, name: "renamed_first_cobblestone", count: 5 },
      { slot: 1, name: "renamed_second_cobblestone", count: 7 },
      { slot: 2, name: "cobblestone", count: 4 },
      { slot: 3, name: "enchanted_cobblestone", count: 3 },
    ],
  },
  {
    // The planks go first, onto the renamed stack's slot; the renamed stack then wants the plain one's slot, which the client would predict as a merge.
    name: "a stack moves onto the slot of another variant of its item through a buffer slot, never a click onto it",
    contents: [
      { slot: 0, name: "renamed_first_cobblestone", count: 5 },
      { slot: 1, name: "cobblestone", count: 4 },
      { slot: 2, name: "oak_planks", count: 3 },
    ],
    itemOrder: ["oak_planks", "cobblestone"],
    matchedSlots: 3,
    organized: [
      { slot: 0, item: "oak_planks", count: 3 },
      { slot: 1, item: "cobblestone", count: 5 },
      { slot: 2, item: "cobblestone", count: 4 },
    ],
    server: [
      { slot: 0, name: "oak_planks", count: 3 },
      { slot: 1, name: "renamed_first_cobblestone", count: 5 },
      { slot: 2, name: "cobblestone", count: 4 },
    ],
  },
  {
    name: "an empty order organizes an empty container",
    contents: [],
    itemOrder: [],
    matchedSlots: 0,
    organized: [],
  },
] as const;

test("organize lays the container out as planned, preserving every stack it moved", async (t) => {
  for (const row of organizeRows) {
    const scenery = scene(t, { contents: row.contents });
    const result = await scenery.use({
      operation: "organize",
      x: 1,
      y: 64,
      z: 1,
      itemOrder: [...row.itemOrder],
    });

    assert.equal(result.status, "succeeded", row.name);
    if (result.container.operation !== "organize") assert.fail(`${row.name}: expected organize evidence`);
    assert.deepEqual(result.container.contents, row.organized, row.name);
    // Planned stacks observed in place afterwards, not slots the plan touched.
    assert.equal(result.container.matchedSlots, row.matchedSlots, row.name);
    assert.deepEqual(result.container.plannedContents, result.container.contents, row.name);
    assert.equal(result.container.contentsPreserved, true, row.name);
    assert.equal(result.container.playerInventoryPreserved, true, row.name);
    assert.equal(result.container.cursorEmpty, true, row.name);
    // The server's own chest, where a variant has its name: a merge the server refused would show here.
    if ("server" in row) assert.deepEqual(scenery.container.contents, row.server, `${row.name}: the server's layout`);
  }
});

test("organize rejects an order that does not name the observed items exactly once", async (t) => {
  const { container, use } = scene(t, { contents: [{ slot: 0, name: "cobblestone", count: 4 }] });
  const result = await use({ operation: "organize", x: 1, y: 64, z: 1, itemOrder: ["oak_log"] });

  assert.equal(result.status, "failed");
  assert.match(result.error, /CONTAINER_ITEM_ORDER_MISMATCH/);
  assert.equal(container.moves, 0);
});

test("a deposit still reports what the game did when the store refuses the container's memory, and the refusal is logged once", async (t) => {
  const lines = captureStderr(t);
  const { data, container, use } = scene(t, { contents: [{ slot: 0, name: "cobblestone", count: 5 }], carried: { cobblestone: 3 } });
  holdBotDataRuns(data, recordContainerOp, { fail: new Error("disk full") }).release();

  const result = await use({ operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 3 }] });

  assert.equal(result.status, "succeeded");
  if (result.container.operation !== "deposit") assert.fail("expected deposit evidence");
  assert.deepEqual(result.container.transfers.map(({ status, transferred }) => ({ status, transferred })), [{ status: "succeeded", transferred: 3 }]);
  assert.equal(container.contents.find((stack) => stack.name === "cobblestone")?.count, 8, "the chest holds what the game moved into it");
  assert.equal(data.read("SELECT COUNT(*) AS count FROM observed_containers")[0]?.count, 0, "the memory write was lost");
  assert.deepEqual(lines.filter((line) => line.includes("recordContainer")), ["[minecraft-bot-data] recordContainer failed: disk full\n"]);
});

for (const block of ["stone", "air"]) {
  test(`a loaded ${block} where a chest was remembered: CONTAINER_NOT_PRESENT, the memory row removed for that exact location, no walk, nothing opened`, async (t) => {
    const { data, use, dependencies, container } = scene(t, { block });
    recordContainerObservation(data, {
      dimension: "overworld",
      x: 1,
      y: 64,
      z: 1,
      blockName: "chest",
      slotCount: 27,
      contents: [{ slot: 0, item: "cobblestone", count: 4 }],
      observedByBotId: "StorageBot",
      observedAt: "2026-08-24T00:00:00.000Z",
    });
    const walks: string[] = [];
    const result = await use({ operation: "inspect", x: 1, y: 64, z: 1 }, {}, { ...dependencies, navigate: recordingNavigate(walks) });

    assert.equal(result.status, "failed");
    assert.match(result.error, /CONTAINER_NOT_PRESENT/);
    assert.deepEqual(walks, [], "a block that is not a container has nothing to walk to");
    assert.equal(container.opened, false);
    assert.equal(data.read("SELECT COUNT(*) AS count FROM observed_containers")[0]?.count, 0);
  });
}

test("a chest the bot placed and found gone is forgotten as a placed container too", async (t) => {
  const { data, bot, use } = scene(t, { block: "stone" });
  const families = familyIndexOf(bot);
  recordPlacedContainer(data, { username: "Builder", game: { dimension: "overworld" } }, { name: "chest", position: { x: 1, y: 64, z: 1 } }, families);
  recordPlacedContainer(data, { username: "Builder", game: { dimension: "overworld" } }, { name: "chest", position: { x: 5, y: 64, z: 5 } }, families);

  const result = await use({ operation: "inspect", x: 1, y: 64, z: 1 });

  assert.equal(result.status, "failed");
  assert.deepEqual(data.read("SELECT container_key FROM placed_containers"), [{ container_key: "overworld|5|64|5" }]);
});

/** Theo's sign, beside the scene's chest at CELL. */
test("another owner's chest: withdraw, deposit and organize are refused before the window opens, and no click is sent", async (t) => {
  const { data, bot, container, use } = scene(t, { contents: [{ slot: 0, name: "cobblestone", count: 4 }] });
  await claimsHeldBy(data, bot, "Theo");
  const requests: Parameters<typeof use>[0][] = [
    { operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] },
    { operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] },
    { operation: "organize", x: 1, y: 64, z: 1, itemOrder: ["cobblestone"] },
  ];
  for (const request of requests) {
    const result = await use(request);
    assert.equal(result.status, "failed", `${request.operation}: refused`);
    // Asking Theo gets a take, never a put: only a withdraw's refusal says to ask.
    assert.equal(errorOf(result), request.operation === "withdraw" ? notYours("Theo") : NOT_PUT, `${request.operation}: the refusal names Theo`);
    assert.equal(container.opened, false, `${request.operation}: the window never opens`);
    assert.equal(container.moves, 0, `${request.operation}: no click is sent`);
  }
});

const NOT_PUT ='the chest at 1 64 1 is "Theo"\'s, not yours: nothing is put in it or sorted; use a chest of your own, or give them the items';
const DEPOSIT = (count: number) => ({ operation: "deposit" as const, x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count }] });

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

const COBBLE = (count: number, slot = 0): ContainerStack => ({ slot, name: "cobblestone", count });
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

atEachRate("the owner takes 2 out of the chest while the bot puts 3 in: the chest's loss adds nothing to the grant", async (t, ticksPerSecond) => {
  const { use, carried, remaining, harness, container } = await putGranted(t, ticksPerSecond, [COBBLE(5)]);
  let clicks = 0;
  // Before the first click lands the owner has taken 2 of the 5: the chest now holds 3.
  harness.windows.onClickReceived(() => {
    clicks += 1;
    if (clicks === 1) container.contents = [COBBLE(3)];
  });

  const result = await use(DEPOSIT(3));

  assert.equal(result.status, "succeeded");
  assert.equal(carried("cobblestone"), 7);
  // The bot put 3 in: what it gave is what counts, so nothing comes back to the grant.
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

atEachRate("a server stopped on the deposit's first click: the result says the count is unconfirmed, and the grant stays spent", async (t, ticksPerSecond) => {
  const { harness, use, remaining } = await putGranted(t, ticksPerSecond, [COBBLE(5)]);
  harness.windows.onClickReceived(() => harness.server.stop());

  const result = await use(DEPOSIT(3));

  // Nothing is confirmed moved, so the result is not a success, and it says the count is unconfirmed.
  assert.notEqual(result.status, "succeeded");
  assert.match(errorOf(result) ?? "", /CONTAINER_COUNT_UNCONFIRMED/);
  assert.deepEqual(await remaining(), []);
});

atEachRate("a put of 3 into a chest with room for 1, and a stopped server: the answer to the click that failed is waited for, and the grant stays spent", async (t, ticksPerSecond) => {
  const full = [...Array.from({ length: 26 }, (_, slot): ContainerStack => ({ slot, name: "dirt", count: 64 })), COBBLE(63, 26)];
  const { harness, use, remaining } = await putGranted(t, ticksPerSecond, full);
  harness.windows.onClickReceived(() => harness.server.stop());

  await use(DEPOSIT(3));

  assert.deepEqual(await remaining(), []);
});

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

/** Theo's village warehouse around the scene's chest at CELL (x 1, y 64, z 1): its members may use the chest (collaboration S3). */
const VILLAGE_WAREHOUSE = protectedRegion({
  regionId: 4, dimension: "overworld", min: { x: -6, y: 60, z: -6 }, max: { x: 6, y: 74, z: 6 }, owner: "Theo", label: "Theo's warehouse",
  village: true, plot: { kind: "warehouse", centre: { x: 0, y: 64, z: 0 } }, landId: null,
});
const MEMBER_REQUESTS = [
  { operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] },
  { operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] },
  { operation: "organize", x: 1, y: 64, z: 1, itemOrder: ["cobblestone"] },
] as const;

test("a village warehouse of Theo's, with Theo's sign on its chest: a member withdraws, deposits and organizes", async (t) => {
  for (const request of MEMBER_REQUESTS) {
    const { data, bot, use } = scene(t, { contents: [{ slot: 0, name: "cobblestone", count: 4 }], carried: { cobblestone: 2 } });
    await claimsHeldBy(data, bot, "Theo");
    setProtectedRegionsProvider(bot, () => [VILLAGE_WAREHOUSE]);
    const result = await use(request);
    assert.equal(result.status, "succeeded", `${request.operation}: the village warehouse's chest is nobody's`);
  }
});

test("another owner's chest: inspect still succeeds, looking takes nothing", async (t) => {
  const { data, bot, use } = scene(t, { contents: [{ slot: 0, name: "cobblestone", count: 4 }] });
  await claimsHeldBy(data, bot, "Theo");

  const result = await use({ operation: "inspect", x: 1, y: 64, z: 1 });

  assert.equal(result.status, "succeeded");
});

test("the bot's own claim: withdraw succeeds as before", async (t) => {
  const { data, bot, use, carried } = scene(t, { contents: [{ slot: 0, name: "cobblestone", count: 4 }], carried: {} });
  await claimsHeldBy(data, bot, "StorageBot");

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(result.status, "succeeded");
  assert.equal(carried("cobblestone"), 2);
});

test("a sign whose text arrives after the watch's last scan still refuses the withdraw", async (t) => {
  const { data, bot, container, use } = scene(t, { contents: [{ slot: 0, name: "cobblestone", count: 4 }] });
  // No sign is known when the call starts: the scan the refusal runs reads it.
  const memory = new SignMemory(data, bot.username);
  await memory.settled();
  setSignClaimsProvider(bot, () => memory);
  setSignScanner(bot, () => memory.record(THEO_SIGN, roomClaim("Theo"), SEEN));

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(errorOf(result), notYours("Theo"));
  assert.equal(container.opened, false);
});

/** A claim of an area (no door), the box `min` to `max`, owned by `owner`. */
const areaOf = (owner: string, min: { x: number; y: number; z: number }, max: { x: number; y: number; z: number }): SignClaim => ({
  owner, kind: "area", pending: false, min, max, door: null,
});
/** Records a container the bot `username` placed at each cell `"x,y,z"`, as a placement the world confirmed. */
function placedAt(data: ReturnType<typeof scene>["data"], bot: Bot, username: string, ...cells: string[]): void {
  for (const cell of cells) {
    const [x, y, z] = cell.split(",").map(Number) as [number, number, number];
    recordPlacedContainer(data, { username, game: { dimension: "overworld" } }, { name: "chest", position: { x, y, z } }, familyIndexOf(bot));
  }
}
/** A double chest at CELL and 2,64,1: the left half at CELL facing north, its right half at 2,64,1. */
const LEFT_HALF: FakeCell = { name: "chest", properties: { type: "left", facing: "north", waterlogged: false } };
const RIGHT_HALF: FakeCell = { name: "chest", properties: { type: "right", facing: "north", waterlogged: false } };
const RIGHT_CELL = "2,64,1";
const STACK = [{ slot: 0, name: "cobblestone", count: 4 }];

test("a double chest whose right half is another owner's area: this bot's placed left half does not clear it", async (t) => {
  const { data, bot, container, use } = scene(t, { block: LEFT_HALF, cells: { [RIGHT_CELL]: RIGHT_HALF }, contents: STACK });
  await claimsHeldBy(data, bot, "Theo", areaOf("Theo", { x: 0, y: 63, z: 0 }, { x: 3, y: 66, z: 2 }));
  placedAt(data, bot, "StorageBot", CELL);

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(errorOf(result), notYours("Theo"));
  assert.equal(container.opened, false);
});

test("a double chest whose both halves this bot placed: the withdraw succeeds", async (t) => {
  const { data, bot, carried, use } = scene(t, { block: LEFT_HALF, cells: { [RIGHT_CELL]: RIGHT_HALF }, contents: STACK, carried: {} });
  await claimsHeldBy(data, bot, "Theo", areaOf("Theo", { x: 0, y: 63, z: 0 }, { x: 3, y: 66, z: 2 }));
  placedAt(data, bot, "StorageBot", CELL, RIGHT_CELL);

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(result.status, "succeeded");
  assert.equal(carried("cobblestone"), 2);
});

test("a chest above the chest at CELL, owned by another, refuses the withdraw at CELL", async (t) => {
  const { data, bot, use } = scene(t, { contents: STACK, cells: { "1,65,1": "chest" } });
  await claimsHeldBy(data, bot, "Theo", areaOf("Theo", { x: 0, y: 65, z: 0 }, { x: 2, y: 66, z: 2 }));

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(errorOf(result), notYours("Theo"));
});

test("a chest in another owner's area over CELL: the withdraw succeeds when this bot placed CELL", async (t) => {
  const { data, bot, use } = scene(t, { contents: STACK });
  await claimsHeldBy(data, bot, "Theo", areaOf("Theo", { x: 0, y: 63, z: 0 }, { x: 2, y: 66, z: 2 }));
  placedAt(data, bot, "StorageBot", CELL);

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(result.status, "succeeded");
});

test("a chest in another owner's area over CELL: the withdraw is refused when only another bot placed CELL", async (t) => {
  const { data, bot, use } = scene(t, { contents: STACK });
  await claimsHeldBy(data, bot, "Theo", areaOf("Theo", { x: 0, y: 63, z: 0 }, { x: 2, y: 66, z: 2 }));
  placedAt(data, bot, "Builder", CELL);

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(errorOf(result), notYours("Theo"));
});

test("two stacked chests this bot placed inside another owner's area: the withdraw at the lower one succeeds", async (t) => {
  const { data, bot, use } = scene(t, { contents: STACK, cells: { "1,65,1": "chest" } });
  await claimsHeldBy(data, bot, "Theo", areaOf("Theo", { x: 0, y: 63, z: 0 }, { x: 2, y: 66, z: 2 }));
  placedAt(data, bot, "StorageBot", CELL, "1,65,1");

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(result.status, "succeeded");
});

test("a double chest whose right half lies in another owner's area, its left half outside: refused", async (t) => {
  const { data, bot, container, use } = scene(t, { block: LEFT_HALF, cells: { [RIGHT_CELL]: RIGHT_HALF }, contents: STACK });
  await claimsHeldBy(data, bot, "Theo", areaOf("Theo", { x: 2, y: 63, z: 0 }, { x: 3, y: 66, z: 2 }));

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(errorOf(result), notYours("Theo"));
  assert.equal(container.opened, false);
});

test("a double chest's right half under another owner's chest at 2,65,1: the withdraw at CELL is refused", async (t) => {
  const { data, bot, container, use } = scene(t, { block: LEFT_HALF, cells: { [RIGHT_CELL]: RIGHT_HALF, "2,65,1": "chest" }, contents: STACK });
  await claimsHeldBy(data, bot, "Theo", areaOf("Theo", { x: 2, y: 65, z: 0 }, { x: 3, y: 66, z: 2 }));

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(errorOf(result), notYours("Theo"));
  assert.equal(container.opened, false);
});

test("a sign this bot placed for Theo is still Theo's: the withdraw is refused", async (t) => {
  const { data, bot, container, use } = scene(t, { contents: STACK });
  recordOwnSign(data, bot.username, THEO_SIGN);
  const memory = new SignMemory(data, bot.username);
  memory.record(THEO_SIGN, roomClaim("Theo"), SEEN);
  await memory.settled();
  setSignClaimsProvider(bot, () => memory);
  const [claim] = memory.all("overworld");
  assert.equal(claim?.placedBy, "StorageBot");
  assert.equal(claim?.own, false);

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(errorOf(result), notYours("Theo"));
  assert.equal(container.opened, false);
});

test("an owner line that is not a player name is refused without the ask", async (t) => {
  const { data, bot, use } = scene(t, { contents: [{ slot: 0, name: "cobblestone", count: 4 }] });
  await claimsHeldBy(data, bot, "Theo's shop");

  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "cobblestone", count: 2 }] });

  assert.equal(errorOf(result), `the chest at 1 64 1 is "Theo's shop"'s, not yours`);
});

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
