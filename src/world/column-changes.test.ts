import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, listenersAddedSince, type FakeBot } from "../test-support/fake-bot/index.js";
import { caveReader } from "./cave.js";
import { columnRevision, columnRevisionsHeld } from "./column-changes.js";

/**
 * The client's `unload_chunk` for a chunk, by chunk coordinates. The fake keeps the column (the client drops it,
 * `blocks.js:242`), so a later read stands for the chunk sent again.
 */
function unload(bot: FakeBot, chunkX: number, chunkZ: number): void {
  bot._client.emit("unload_chunk", { chunkX, chunkZ });
}

test("a long walk through changing chunks holds only the chunks still loaded, and none nobody asked about", () => {
  const { bot, world } = createFakeBot({ groundY: 63 });
  assert.equal(columnRevisionsHeld(bot), 0);
  world.setCell(new Vec3(-1, 64, 0), "stone");
  assert.equal(columnRevisionsHeld(bot), 0, "a chunk nobody asked about");
  for (let chunk = 0; chunk <= 8; chunk++) {
    columnRevision(bot)(16 * chunk, 0);
    for (let i = 0; i < 16; i++) world.setCell(new Vec3(16 * chunk + i, 64, 0), "stone");
    assert.equal(columnRevisionsHeld(bot), 17, `chunk ${chunk}: 1 chunk and 16 columns`);
    unload(bot, chunk, 0);
    assert.equal(columnRevisionsHeld(bot), 0, `chunk ${chunk} after its unload`);
  }
});

test("a revision changes with its column, its chunk's unload and a respawn, and with nothing else", () => {
  const cases = [
    { column: [0, 0], neighbour: [1, 0], sharesX: [0, 5], sharesZ: [5, 0] },
    { column: [-1, -17], neighbour: [-2, -17], sharesX: [-1, 5], sharesZ: [5, -2] },
  ] as const;
  for (const { column: [x, z], neighbour: [nx, nz], sharesX: [ax, az], sharesZ: [bx, bz] } of cases) {
    const { bot, world } = createFakeBot({ groundY: 63 });
    const revision = columnRevision(bot);
    const seen = [revision(x, z)];
    assert.equal(revision(x, z), seen[0]);
    world.setCell(new Vec3(nx, 64, nz), "stone");
    assert.equal(revision(x, z), seen[0], "neighbour column");
    unload(bot, ax, az);
    assert.equal(revision(x, z), seen[0], "chunk sharing only x");
    unload(bot, bx, bz);
    assert.equal(revision(x, z), seen[0], "chunk sharing only z");
    world.setCell(new Vec3(x, 64, z), "stone");
    const changed = revision(x, z);
    assert.notEqual(changed, seen[0], "own column");
    unload(bot, x >> 4, z >> 4);
    const afterUnload = revision(x, z);
    assert.ok(!seen.concat(changed).includes(afterUnload), "own chunk's unload");
    seen.push(changed, afterUnload);
    bot.emit("respawn");
    const afterRespawn = revision(x, z);
    assert.ok(!seen.includes(afterRespawn), "respawn");
  }
});

test("a column of an unloaded chunk stores nothing, and its revision ends at any unload, at a respawn and when the chunk loads", () => {
  const { bot, world } = createFakeBot({ groundY: 63, loadedColumns: [] });
  const revision = columnRevision(bot);
  const first = revision(0, 0);
  assert.equal(columnRevisionsHeld(bot), 0);
  unload(bot, 5, 5);
  const afterUnload = revision(0, 0);
  assert.notEqual(afterUnload, first, "unload of another chunk");
  bot.emit("respawn");
  const afterRespawn = revision(0, 0);
  assert.notEqual(afterRespawn, afterUnload, "respawn");
  assert.equal(columnRevisionsHeld(bot), 0);
  world.setCell(new Vec3(0, 64, 0), "stone");
  assert.notEqual(revision(0, 0), afterRespawn, "chunk loaded");
});

test("a cave reader answers the same after its chunk was forgotten, and sees what changed meanwhile", () => {
  const { bot, world } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
  const reader = caveReader(bot, { readsPerScan: 100_000 });
  const answers = () => [reader.inCave(new Vec3(0, 64, 0)), reader.caveTarget(new Vec3(1, 66, 0)), reader.surfaceAt(0, 0)];
  assert.deepEqual(answers(), [true, true, 70]);
  unload(bot, 0, 0);
  reader.beginScan();
  assert.deepEqual(answers(), [true, true, 70]);
  unload(bot, 0, 0);
  world.setCell(new Vec3(0, 64, 0), "stone");
  reader.beginScan();
  assert.deepEqual(answers(), [false, false, 70]);
});

test("all readers of a bot share one set of listeners", () => {
  const cases: ((bot: FakeBot) => unknown)[] = [
    (bot) => columnRevision(bot),
    (bot) => columnRevisionsHeld(bot),
  ];
  for (const first of cases) {
    const { bot } = createFakeBot({ groundY: 63 });
    const added = listenersAddedSince(bot);
    const addedClient = listenersAddedSince(bot._client);
    first(bot);
    columnRevision(bot);
    columnRevisionsHeld(bot);
    caveReader(bot);
    caveReader(bot);
    assert.equal(added("blockUpdate"), 1);
    assert.equal(added("respawn"), 1);
    assert.equal(addedClient("unload_chunk"), 1);
  }
});
