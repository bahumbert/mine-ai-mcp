// Whose chest `use_container` may open: another owner's, a village warehouse's, the bot's own claim and own placed chest.
import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import test from "node:test";
import { recordPlacedContainer } from "../../bot-data/index.js";
import { SignMemory } from "../../bot-data/sign-claims.js";
import { recordOwnSign } from "../../bot-data/sign-observations.js";
import { NOT_PUT, SEEN, THEO_SIGN, claimsHeldBy, errorOf, notYours } from "../../test-support/chest-grant-scene.js";
import type { FakeCell } from "../../test-support/fake-bot/index.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { roomClaim } from "../../test-support/room-claim.js";
import { CELL, scene } from "../../test-support/use-container-scene.js";
import { setSignClaimsProvider, setSignScanner } from "../../world/claim-provider.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { familyIndexOf } from "../../world/item-families.js";
import type { SignClaim } from "../../world/sign-claim.js";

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
