import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { openGrants } from "../../bot-data/operations/chest-grants.js";
import { containerKey } from "../../bot-data/container-observations.js";
import { recordContainerOp, recordPlacedContainerOp } from "../../bot-data/operations/places.js";
import { SignMemory } from "../../bot-data/sign-claims.js";
import { type SignObservation } from "../../bot-data/sign-observations.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { createFakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { setSignClaimsProvider } from "../../world/claim-provider.js";
import type { SignClaim } from "../../world/sign-claim.js";
import { roomClaim } from "../../test-support/room-claim.js";
import { guardedBreak, type Position3 } from "../../world/chest-owner.js";
import { plotBox } from "../../world/plots.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { ownerGate } from "../use-container/container-owner.js";
import { parseUseContainerRequest } from "../use-container/contract.js";
import { createChestAccessAction } from "./chest-access.js";
import { parseChestAccessRequest } from "./contract.js";

/** The clock the action's grants and expiries read: 10:00 UTC. */
const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const BEFORE_NOW = "2026-12-23T09:00:00.000Z";
const AFTER_NOW = "2026-12-23T09:30:00.000Z";
const CELL = { x: 1, y: 64, z: 1 };
const KEY = containerKey({ dimension: "overworld", ...CELL });
const SEEN = new Date("2026-12-23T10:00:00.000Z");

/** A claim's box from [x, y, z] to [x, y, z], both ends in. */
type Box = readonly [number, number, number, number, number, number];

function claimOver(owner: string, kind: SignClaim["kind"], [x0, y0, z0, x1, y1, z1]: Box, door: SignClaim["door"] = null): SignClaim {
  return { owner, kind, pending: false, min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 }, door };
}

/** A bot "StorageBot" at the origin, a chest at CELL (or the given block), and the world's other cells. */
function world(block: string | { name: string; properties: Record<string, string | boolean> } = "chest", cells: Readonly<Record<string, string | FakeCell>> = {}) {
  const harness = createFakeBot({
    username: "StorageBot",
    position: new Vec3(0, 64, 0),
    cells: { "1,64,1": block as string | FakeCell, ...cells },
  });
  return harness.bot;
}

/** The sign memory of the bot holds `claims`, each on its own sign in `dimension`, read on the store before the call. */
async function claimsOn(data: ReturnType<typeof temporaryBotData>, bot: ReturnType<typeof world>, claims: readonly SignClaim[], dimension = "overworld"): Promise<void> {
  const memory = new SignMemory(data, bot.username);
  claims.forEach((claim, index) => {
    const sign: SignObservation = {
      dimension, position: { x: 0, y: 65, z: -2 - index }, block: "oak_sign",
      front: [claim.owner, "", "", ""], back: ["", "", "", ""],
    };
    memory.record(sign, claim, SEEN);
  });
  await memory.settled();
  setSignClaimsProvider(bot, () => memory);
}

/** The report of the chest at CELL, observed at `observedAt`, by `by`, with one cobblestone stack of `count`. */
function report(overrides: Record<string, unknown> = {}) {
  return {
    operation: "report",
    dimension: "overworld",
    x: 1,
    y: 64,
    z: 1,
    block_name: "chest",
    slot_count: 27,
    contents: [{ slot: 0, item: "cobblestone", count: 4 }],
    by: "Ayla",
    observed_at: AFTER_NOW,
    ...overrides,
  };
}

function observedRows(data: ReturnType<typeof temporaryBotData>, key = KEY) {
  return data.read("SELECT block_name, slot_count, contents_json, observed_by_bot_id, observed_at FROM observed_containers WHERE container_key = ?", key);
}

test("parses each operation into its own typed request", () => {
  assert.deepEqual(
    parseChestAccessRequest({ operation: "grant", owner: "Theo", kind: "take", items: [{ item_name: "cobblestone", count: 2 }], minutes: 5 }),
    { operation: "grant", owner: "Theo", kind: "take", items: [{ itemName: "cobblestone", count: 2 }], minutes: 5 },
  );
  assert.deepEqual(parseChestAccessRequest({ operation: "revoke", owner: "Theo" }), { operation: "revoke", owner: "Theo" });
  assert.deepEqual(parseChestAccessRequest(report({ observed_at: "2026-12-23T09:30:00Z" })), {
    operation: "report",
    dimension: "overworld",
    x: 1,
    y: 64,
    z: 1,
    blockName: "chest",
    slotCount: 27,
    contents: [{ slot: 0, item: "cobblestone", count: 4 }],
    by: "Ayla",
    observedAt: AFTER_NOW,
  });
});

test("refuses a grant outside its bounds, a duplicate item and a field of another operation", () => {
  const take = { operation: "grant", owner: "Theo", kind: "take", items: [{ item_name: "cobblestone", count: 1 }], minutes: 1 };
  const refused: Record<string, unknown>[] = [
    { ...take, items: [] },
    { ...take, items: [0, 1, 2].map((n) => ({ item_name: `item${n}`, count: 1 })) },
    { ...take, items: [{ item_name: "cobblestone", count: 0 }] },
    { ...take, items: [{ item_name: "cobblestone", count: 65 }] },
    { ...take, items: [{ item_name: "cobblestone", count: 1 }, { item_name: "cobblestone", count: 2 }] },
    { ...take, minutes: 0 },
    { ...take, minutes: 61 },
    { ...take, kind: "give" },
    { ...take, kind: "put", items: [0, 1, 2, 3, 4].map((n) => ({ item_name: `item${n}`, count: 1 })) },
    { ...take, kind: "put", items: [{ item_name: "cobblestone", count: 257 }] },
    { ...take, owner: undefined },
    { ...take, owner: "  " },
    { ...take, owner: "a".repeat(65) },
    { ...take, x: 1 },
    { operation: "revoke", owner: "Theo", minutes: 1 },
    { operation: "revoke", owner: "  " },
  ];
  for (const input of refused) assert.throws(() => parseChestAccessRequest(input), `refused: ${JSON.stringify(input)}`);
  const edges: Record<string, unknown>[] = [
    { ...take, items: [{ item_name: "cobblestone", count: 64 }, { item_name: "stone", count: 1 }], minutes: 60 },
    { ...take, minutes: 1, owner: "a".repeat(64) },
    // A put grant is one side of a trade: up to 4 entries of up to 64 each, those of one item summed.
    { ...take, kind: "put", items: [{ item_name: "cobblestone", count: 64 }, ...[1, 2, 3].map((n) => ({ item_name: `item${n}`, count: 1 }))] },
    { ...take, kind: "put", items: [{ item_name: "cobblestone", count: 256 }] },
    { operation: "revoke", owner: "Theo", kind: "put" },
  ];
  for (const input of edges) assert.doesNotThrow(() => parseChestAccessRequest(input), `accepted: ${JSON.stringify(input)}`);
});

test("refuses a report outside its bounds and accepts each bound's edge", () => {
  const refused: Record<string, unknown>[] = [
    report({ slot_count: -1 }),
    report({ contents: Array.from({ length: 201 }, () => ({ slot: 0, item: "cobblestone", count: 1 })) }),
    report({ by: "  " }),
    report({ by: "b".repeat(65) }),
    report({ dimension: "" }),
    report({ observed_at: "not a time" }),
  ];
  for (const input of refused) assert.throws(() => parseChestAccessRequest(input), `refused: ${JSON.stringify(input)}`);
  const edges: Record<string, unknown>[] = [
    report({ slot_count: 0 }),
    report({ contents: Array.from({ length: 200 }, () => ({ slot: 0, item: "cobblestone", count: 1 })) }),
    report({ by: "b".repeat(64) }),
  ];
  for (const input of edges) assert.doesNotThrow(() => parseChestAccessRequest(input), `accepted: ${JSON.stringify(input)}`);
});

test("grant: the owner's take is open to the asker until its minutes end, counted per item", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const action = createChestAccessAction(world(), data, { wallNow: () => new Date(NOW) });

  const result = await action.execute(action.parse({
    operation: "grant", owner: "Theo", kind: "take", items: [{ item_name: "cobblestone", count: 3 }], minutes: 10,
  }), {});

  assert.deepEqual(result, {
    status: "succeeded", operation: "grant", owner: "Theo", items: [{ itemName: "cobblestone", count: 3 }],
    expiresAt: "2026-12-23T10:10:00.000Z", stored: [], keptNewer: [],
  });
  const open = await openGrants(data, "StorageBot", NOW);
  assert.deepEqual(open.map(({ owner, operation, itemName, remaining }) => ({ owner, operation, itemName, remaining })), [
    { owner: "theo", operation: "take", itemName: "cobblestone", remaining: 3 },
  ]);
  assert.equal((await openGrants(data, "StorageBot", NOW + 10 * 60_000)).length, 0, "closed at its end time");
});

test("grant: a put at its fullest, one item filling a whole trade side, is one row of 256", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const action = createChestAccessAction(world(), data, { wallNow: () => new Date(NOW) });

  const result = await action.execute(action.parse({ operation: "grant", owner: "Theo", kind: "put", items: [{ item_name: "cobblestone", count: 256 }], minutes: 10 }), {});

  assert.equal(result.status, "succeeded");
  assert.deepEqual((await openGrants(data, "StorageBot", NOW)).map(({ operation, itemName, remaining }) => [operation, itemName, remaining]), [["put", "cobblestone", 256]]);
});

test("revoke: ends the grants of that owner only", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const action = createChestAccessAction(world(), data, { wallNow: () => new Date(NOW) });
  await action.execute(action.parse({ operation: "grant", owner: "Theo", kind: "take", items: [{ item_name: "cobblestone", count: 3 }], minutes: 10 }), {});
  await action.execute(action.parse({ operation: "grant", owner: "Ayla", kind: "take", items: [{ item_name: "stone", count: 2 }], minutes: 10 }), {});

  const result = await action.execute(action.parse({ operation: "revoke", owner: "Theo" }), {});

  assert.equal(result.status, "succeeded");
  assert.deepEqual((await openGrants(data, "StorageBot", NOW)).map((grant) => grant.owner), ["ayla"]);
});

test("revoke with a kind ends that owner's grants of the kind only: a loan taken from them stays when a put ends", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const action = createChestAccessAction(world(), data, { wallNow: () => new Date(NOW) });
  const grant = (kind: string, item: string) => action.execute(action.parse({ operation: "grant", owner: "Theo", kind, items: [{ item_name: item, count: 3 }], minutes: 10 }), {});
  await grant("take", "cobblestone");
  await grant("put", "bread");

  await action.execute(action.parse({ operation: "revoke", owner: "Theo", kind: "put" }), {});

  assert.deepEqual((await openGrants(data, "StorageBot", NOW)).map(({ operation, itemName }) => [operation, itemName]), [["take", "cobblestone"]]);
});

test("report: refused when no claim of the bot holds the chest and the bot did not place it", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const action = createChestAccessAction(world(), data, { wallNow: () => new Date(NOW) });

  const result = await action.execute(action.parse(report()), {});

  assert.equal(result.status, "failed");
  assert.equal(result.error, "no claim of yours holds the chest at 1 64 1 and you did not place it: nothing reported");
  assert.equal(observedRows(data).length, 0);
});

test("report: refused on another owner's chest, and nothing is stored", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const bot = world();
  await claimsOn(data, bot, [roomClaim("Theo")]);
  const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });

  const result = await action.execute(action.parse(report()), {});

  assert.equal(result.status, "failed");
  assert.equal(result.error, 'the chest at 1 64 1 is "Theo"\'s: only its owner can report it');
  assert.equal(observedRows(data).length, 0);
});

test("report: refused when another owner's container stands above the chest", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const bot = world("chest", { "1,65,1": "chest" });
  await claimsOn(data, bot, [claimOver("StorageBot", "area", [0, 64, 0, 2, 64, 2]), claimOver("Theo", "structure", [0, 65, 0, 2, 65, 2])]);
  const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });

  const result = await action.execute(action.parse(report()), {});

  assert.equal(result.status, "failed");
  assert.equal(result.error, 'the chest at 1 64 1 is "Theo"\'s: only its owner can report it');
  assert.equal(observedRows(data).length, 0);
});

test("report: the bot's own claim box holds the chest only inside its faces", async (t) => {
  const outside: [string, Box][] = [
    ["min x", [2, 63, 0, 4, 66, 2]], ["max x", [-2, 63, 0, 0, 66, 2]],
    ["min y", [0, 65, 0, 2, 66, 2]], ["max y", [0, 60, 0, 2, 63, 2]],
    ["min z", [0, 63, 2, 2, 66, 4]], ["max z", [0, 63, -2, 2, 66, 0]],
  ];
  for (const [face, box] of outside) {
    const data = temporaryBotData({ closeAfter: t });
    const bot = world();
    await claimsOn(data, bot, [claimOver("StorageBot", "structure", box)]);
    const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });

    const result = await action.execute(action.parse(report()), {});

    assert.equal(result.status, "failed", `one block outside the ${face}`);
  }
  const data = temporaryBotData({ closeAfter: t });
  const bot = world();
  await claimsOn(data, bot, [claimOver("StorageBot", "structure", [1, 64, 1, 3, 66, 3])]);
  const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });
  const onFace = await action.execute(action.parse(report()), {});
  assert.deepEqual(onFace.stored, [CELL], "the chest on the box's corner is held");
});

test("report: the home plot of the bot's own door holds the chest outside its box", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const bot = world();
  await claimsOn(data, bot, [claimOver("StorageBot", "area", [10, 63, 10, 12, 66, 12], CELL)]);
  const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });

  const result = await action.execute(action.parse(report()), {});

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.stored, [CELL]);
});

test("report: stored under the bot's own claim, with the asker as observer", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const bot = world();
  await claimsOn(data, bot, [roomClaim("StorageBot")]);
  const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });

  const result = await action.execute(action.parse(report()), {});

  assert.deepEqual(result, { status: "succeeded", operation: "report", owner: null, items: [], expiresAt: null, stored: [CELL], keptNewer: [] });
  assert.deepEqual(observedRows(data), [{
    block_name: "chest", slot_count: 27, contents_json: JSON.stringify([{ slot: 0, item: "cobblestone", count: 4 }]),
    observed_by_bot_id: "Ayla", observed_at: AFTER_NOW,
  }]);
});

// Reports of the chest at CELL under Theo's sign, with Theo's village warehouse plot (overworld) over it: judged as use_container judges it.
const WAREHOUSE_REPORTS = [
  { name: "a member's own chest is stored, as use_container takes it", placed: true, dimension: "overworld", stored: [CELL], error: null },
  { name: "a chest this bot did not place is refused as not held, not as Theo's", placed: false, dimension: "overworld", stored: [], error: "no claim of yours holds the chest at 1 64 1 and you did not place it: nothing reported" },
  { name: "the overworld plot opens no chest of the nether, Theo's stays his", placed: false, dimension: "the_nether", stored: [], error: 'the chest at 1 64 1 is "Theo"\'s: only its owner can report it' },
];

for (const { name, placed, dimension, stored, error } of WAREHOUSE_REPORTS) {
  test(`report in Theo's village warehouse: ${name}`, async (t) => {
    const data = temporaryBotData({ closeAfter: t });
    const bot = world();
    await claimsOn(data, bot, [roomClaim("Theo")], dimension);
    const centre = { x: 1, y: 64, z: 1 };
    setProtectedRegionsProvider(bot, () => [{ regionId: 4, dimension: "overworld", owner: "Theo", label: "warehouse", village: true, ...plotBox("warehouse", centre), plot: { kind: "warehouse", centre } }]);
    if (placed) {
      await data.run(recordPlacedContainerOp, {
        key: KEY, location: { dimension: "overworld", ...CELL }, blockName: "chest", botId: "StorageBot", placedAt: BEFORE_NOW,
      });
    }
    const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });

    const result = await action.execute(action.parse(report({ dimension })), {});

    assert.equal(result.status === "failed" ? result.error : null, error, JSON.stringify(result));
    assert.deepEqual(result.stored, stored);
    assert.equal(observedRows(data, containerKey({ dimension, ...CELL })).length, stored.length);
  });
}

test("report: a container the bot placed itself is stored when no claim names it", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const bot = world();
  await data.run(recordPlacedContainerOp, {
    key: KEY, location: { dimension: "overworld", ...CELL }, blockName: "chest", botId: "StorageBot", placedAt: BEFORE_NOW,
  });
  const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });

  const result = await action.execute(action.parse(report()), {});

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.stored, [CELL]);
  assert.equal(observedRows(data).length, 1);
});

test("report: an older observation than the stored row is kept out, the row stays", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const bot = world();
  await claimsOn(data, bot, [roomClaim("StorageBot")]);
  const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });
  await action.execute(action.parse(report()), {});

  const result = await action.execute(action.parse(report({ observed_at: BEFORE_NOW, contents: [] })), {});

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.stored, []);
  assert.deepEqual(result.keptNewer, [CELL]);
  const [row] = observedRows(data);
  assert.equal(row?.observed_at, AFTER_NOW, "the newer row is unchanged");
  assert.equal(row?.contents_json, JSON.stringify([{ slot: 0, item: "cobblestone", count: 4 }]));
});

test("report: an observation at the stored row's own time is stored, not kept", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const bot = world();
  await claimsOn(data, bot, [roomClaim("StorageBot")]);
  const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });
  await action.execute(action.parse(report()), {});

  const result = await action.execute(action.parse(report({ contents: [] })), {});

  assert.deepEqual(result.stored, [CELL]);
  assert.deepEqual(result.keptNewer, []);
  assert.equal(observedRows(data)[0]?.contents_json, "[]");
});

test("report: an aborted call writes nothing", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const bot = world();
  await claimsOn(data, bot, [roomClaim("StorageBot")]);
  const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });

  await assert.rejects(action.execute(action.parse(report()), { signal: AbortSignal.abort() }));

  assert.equal(observedRows(data).length, 0);
});

test("report: another dimension is stored under that dimension, judged by its claims", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const bot = world();
  await claimsOn(data, bot, [roomClaim("StorageBot")], "the_nether");
  const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });

  const result = await action.execute(action.parse(report({ dimension: "the_nether" })), {});

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.stored, [CELL]);
  assert.equal(observedRows(data, containerKey({ dimension: "the_nether", ...CELL })).length, 1);
  assert.equal(observedRows(data).length, 0, "the overworld cell is not written");
});

test("report: a double chest's other half is written only when it already has a row", async (t) => {
  const left = { name: "chest", properties: { type: "left", facing: "north", waterlogged: false } };
  const right = { name: "chest", properties: { type: "right", facing: "north", waterlogged: false } };
  const otherKey = containerKey({ dimension: "overworld", x: 2, y: 64, z: 1 });

  const withRow = temporaryBotData({ closeAfter: t });
  const bot = world(left, { "2,64,1": right });
  await claimsOn(withRow, bot, [roomClaim("StorageBot")]);
  await withRow.run(recordContainerOp, {
    key: otherKey,
    observation: { dimension: "overworld", x: 2, y: 64, z: 1, blockName: "chest", slotCount: 27, contents: [], observedByBotId: "Ayla", observedAt: BEFORE_NOW },
  });
  const action = createChestAccessAction(bot, withRow, { wallNow: () => new Date(NOW) });
  const both = await action.execute(action.parse(report()), {});
  assert.deepEqual(both.stored, [CELL, { x: 2, y: 64, z: 1 }]);
  assert.equal(observedRows(withRow, otherKey)[0]?.observed_at, AFTER_NOW, "the other half takes the same observation");

  const withoutRow = temporaryBotData({ closeAfter: t });
  const alone = world(left, { "2,64,1": right });
  await claimsOn(withoutRow, alone, [roomClaim("StorageBot")]);
  const single = createChestAccessAction(alone, withoutRow, { wallNow: () => new Date(NOW) });
  const one = await single.execute(single.parse(report()), {});
  assert.deepEqual(one.stored, [CELL]);
  assert.equal(observedRows(withoutRow, otherKey).length, 0, "no row is created for the other half");
});

/** The owner a refusal, an error or a break guard names (`is "Theo"'s ...`), or null when it names none. */
const ownerNamed = (text: string | null | undefined): string | null => text?.match(/is "([^"]+)"'s/)?.[1] ?? null;

/** A plot of Theo's door: its home plot covers the cell at 1 64 1 (10 blocks each way from the door at -9 64 1). */
const PLOT_DOOR = { x: -9, y: 64, z: 1 };
/** An area far from every cell the table asks about: only the door's plot can hold them. */
const FAR_AREA: Box = [100, 60, 100, 101, 61, 101];
const ABOVE_CELL = { x: 1, y: 65, z: 1 };

/**
 * One world of the owner table: the chest at CELL (or `block`), the containers `cells` beside it, the claims, and the
 * cells this bot placed. `owner` is the other owner each caller must name; `breaks`, when set, is the break guard's
 * answer, which reads no store and so judges a cell this bot placed as not placed (plan 2026-12-23-collab-s2a-chests Task 2,
 * synchronous).
 */
interface OwnerCase {
  readonly name: string;
  readonly block?: { name: string; properties: Record<string, string | boolean> };
  readonly cells?: Readonly<Record<string, string>>;
  readonly claims: readonly SignClaim[];
  readonly placed?: readonly Position3[];
  readonly owner: string | null;
  readonly breaks?: string | null;
}

const OWNER_CASES: readonly OwnerCase[] = [
  { name: "no claim", claims: [], owner: null },
  { name: "the bot's own sign", claims: [roomClaim("StorageBot")], owner: null },
  { name: "another's sign", claims: [roomClaim("Theo")], owner: "Theo" },
  { name: "another's home plot", claims: [claimOver("Theo", "area", FAR_AREA, PLOT_DOOR)], owner: "Theo" },
  {
    name: "the other half of a double chest",
    block: { name: "chest", properties: { type: "left", facing: "north", waterlogged: false } },
    claims: [claimOver("Theo", "structure", [2, 63, 0, 2, 66, 2])],
    owner: "Theo",
  },
  { name: "a container above another's chest", cells: { "1,65,1": "chest" }, claims: [claimOver("Theo", "structure", [0, 65, 0, 2, 65, 2])], owner: "Theo" },
  {
    name: "the bot's own chest on a neighbour's plot",
    claims: [claimOver("Theo", "area", FAR_AREA, PLOT_DOOR)],
    placed: [CELL],
    owner: null,
    breaks: "Theo",
  },
  {
    name: "the bot's own chest above, on a neighbour's area",
    cells: { "1,65,1": "chest" },
    claims: [claimOver("Theo", "area", [0, 65, 0, 2, 65, 2])],
    placed: [ABOVE_CELL],
    owner: null,
    breaks: "Theo",
  },
];

for (const row of OWNER_CASES) {
  test(`the owner of the chest, ${row.name}: the gate, the report and the break guard name the same owner`, async (t) => {
    const data = temporaryBotData({ closeAfter: t });
    const bot = world(row.block ?? "chest", row.cells);
    await claimsOn(data, bot, row.claims);
    for (const cell of row.placed ?? []) {
      await data.run(recordPlacedContainerOp, {
        key: containerKey({ dimension: "overworld", ...cell }), location: { dimension: "overworld", ...cell }, blockName: "chest", botId: "StorageBot", placedAt: BEFORE_NOW,
      });
    }
    const deposit = parseUseContainerRequest({ operation: "deposit", x: CELL.x, y: CELL.y, z: CELL.z, items: [{ item_name: "cobblestone", count: 1 }] });
    if (deposit.operation === "inspect") assert.fail("a deposit request parses as a deposit");
    const gate = await ownerGate(bot, data, deposit, bot.blockAt(new Vec3(CELL.x, CELL.y, CELL.z))!, true, NOW);
    const action = createChestAccessAction(bot, data, { wallNow: () => new Date(NOW) });
    const reported = await action.execute(action.parse(report()), {});
    const breaks = guardedBreak(bot, CELL);

    assert.equal("refusal" in gate ? ownerNamed(gate.refusal) : null, row.owner, "the gate");
    assert.equal(reported.status === "failed" ? ownerNamed(reported.error) : null, row.owner, "the report");
    assert.equal(ownerNamed(breaks), row.breaks === undefined ? row.owner : row.breaks, "the break guard");
  });
}
