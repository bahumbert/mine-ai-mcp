// A free house seen by its sign (collaboration S3 D5): which signs a bot's store holds are offered to it, by the door beside
// each (the game's door family, read from the world) and the village land, and the work line with their words.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { observeSign, recordOwnSign, type SqlBotData } from "../../../src/bot-data/index.js";
import type { SignObservation } from "../../../src/bot-data/sign-observations.js";
import { temporaryBotData } from "../../../src/test-support/bot-data.js";
import { plotBox } from "../../../src/world/plots.ts";
import { runtimeOver } from "../chest-claims-testing.ts";
import type { Position, SignClaimFact } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { freeSignLine, readFreeSigns, type FreeSignSources } from "./free-signs.ts";
import type { FreeHouseNote } from "./places-note.ts";
import { DIM, homeAt, plotRow } from "./village-fixtures.test.ts";

const SELF = "Ayla";
const at = (x: number, z: number, y = 64): Position => ({ x, y, z });
/** The host's home; a home plot is 21 wide, so a door 21 blocks off stands beside it. */
const HOST_DOOR = at(0, 0);
const DOOR = at(0, 21);
const FAR_DOOR = at(500, 0);
const WORDS = ["", "Free house", "come and live here", ""] as const;

type Memory = FreeSignSources["memory"];

/** A member of Dirk's village that knows no free house, with the fields given changed. */
const memoryOf = (over: Partial<Memory> = {}): Memory => ({
  areas: [plotRow(1, "home", HOST_DOOR, "Dirk", { village: true })], claims: [], home: null, places: [],
  building: { unfinished: null }, villageFree: { houses: [], ended: [] }, ...over,
});

const signAt = (position: Position, front: readonly string[] = WORDS, dimension = "overworld"): SignObservation => ({
  dimension, position, block: "oak_sign", front: [...front], back: ["", "", "", ""],
});

/** A sign a block beside `door`, at its foot. */
const besides = (door: Position, front: readonly string[] = WORDS) => signAt({ x: door.x + 1, y: door.y, z: door.z + 1 }, front);

/** A bot-data store holding these signs, and a world with these doors (both cells), their block in the game's `doors` tag. */
function seen(t: TestContext, signs: readonly SignObservation[], doors: readonly Position[], block = "oak_door") {
  const data = temporaryBotData({ botId: SELF, closeAfter: t });
  for (const sign of signs) observeSign(data, sign);
  const world = new FakeRuntime();
  world.blockTags = { oak_door: ["doors"] };
  for (const door of doors) for (const up of [0, 1]) world.world.set(`${door.x},${door.y + up},${door.z}`, block);
  return { data, world, query: queryOf(data) };
}

function queryOf(data: SqlBotData): FreeSignSources["query"] {
  const runtime = runtimeOver(data, SELF);
  return (sql) => runtime.queryBotData(sql);
}

const read = (found: ReturnType<typeof seen>, over: Partial<FreeSignSources> = {}) =>
  readFreeSigns({ memory: memoryOf(), self: SELF, dimension: DIM, query: found.query, world: found.world, log: () => undefined, ...over });

test("a sign with an empty first line and words, by a door whose home plot meets the village land, is a free house with its words", async (t) => {
  assert.deepEqual(await read(seen(t, [besides(DOOR)], [DOOR])), [{ door: DOOR, words: ["Free house", "come and live here"] }]);
});

test("no door beside it, a name on line 1, a door off the village land, or a sign blank all over: none", async (t) => {
  assert.deepEqual(await read(seen(t, [besides(DOOR)], [])), [], "no door");
  assert.deepEqual(await read(seen(t, [besides(DOOR, ["Theo", "my house", "", ""])], [DOOR])), [], "a name on line 1");
  assert.deepEqual(await read(seen(t, [besides(FAR_DOOR)], [FAR_DOOR])), [], "off the land");
  assert.deepEqual(await read(seen(t, [besides(DOOR, ["", "", "  ", ""])], [DOOR])), [], "blank all over");
});

test("the door is told by the game's door tag, not by the block's name", async (t) => {
  const found = seen(t, [besides(DOOR)], [DOOR], "cherry_door");
  assert.deepEqual(await read(found), [], "a name ending in _door without the tag");
  found.world.blockTags = { cherry_door: ["doors"] };
  assert.deepEqual((await read(found)).map((sign) => sign.door), [DOOR]);
});

test("a sign far from the village land costs no world read", async (t) => {
  const found = seen(t, [besides(FAR_DOOR)], [FAR_DOOR]);
  assert.deepEqual(await read(found), []);
  assert.equal(found.world.viewReads.box, 0);
});

test("the door is its lower cell, whether the sign stands beside that or the upper one; a sign below the door or three above is not beside it", async (t) => {
  for (const [height, expected] of [[0, [DOOR]], [1, [DOOR]], [2, [DOOR]], [3, []], [-1, []]] as const) {
    const found = seen(t, [signAt({ x: 1, y: DOOR.y + height, z: DOOR.z })], [DOOR]);
    assert.deepEqual((await read(found)).map((sign) => sign.door), expected, `${height} above the door's foot`);
  }
});

test("a door already known is left out: a free house told, the bot's home, a house it left unfinished, one another's sign claims", async (t) => {
  const found = seen(t, [besides(DOOR)], [DOOR]);
  const house: FreeHouseNote = { builder: "Dirk", door: DOOR, facing: "south", ...plotBox("home", DOOR), materials: {} };
  const claim: SignClaimFact = { owner: "Theo", kind: "structure", pending: false, dimension: "overworld", min: DOOR, max: DOOR, sign: DOOR, lines: ["Theo"], door: DOOR };
  const unfinished = { kind: "medieval house", template: "medieval-small", site: { door: DOOR, facing: "south" as const }, part: 1, prepared: true, materials: {} };
  const known: readonly [string, Partial<Memory>][] = [
    ["in the free list", { villageFree: { houses: [house], ended: [] } }],
    ["its home", { home: homeAt(DOOR) }],
    ["a house it remembers", { places: [{ name: "a house", detail: "", house: homeAt(DOOR).house }] }],
    ["its unfinished house", { building: { unfinished } }],
    ["claimed by another's sign", { claims: [claim] }],
  ];
  for (const [why, over] of known) assert.deepEqual(await read(found, { memory: memoryOf(over) }), [], why);
});

test("a door where another holds a village home is no free house, whatever an old sign says", async (t) => {
  const areas = [...memoryOf().areas, plotRow(2, "home", DOOR, "Theo", { village: true })];
  assert.deepEqual(await read(seen(t, [besides(DOOR)], [DOOR]), { memory: memoryOf({ areas }) }), []);
});

test("a sign the bot placed itself, one in another dimension and the warehouse's door are left out", async (t) => {
  const own = seen(t, [], [DOOR]);
  recordOwnSign(own.data, SELF, besides(DOOR));
  assert.deepEqual(await read(own), [], "it placed the sign");
  assert.deepEqual(await read(seen(t, [signAt({ x: 1, y: 64, z: 22 }, WORDS, "the_nether")], [DOOR])), [], "another dimension");
  const warehouse = [...memoryOf().areas, plotRow(4, "warehouse", DOOR, "Dirk", { village: true })];
  assert.deepEqual(await read(seen(t, [besides(DOOR)], [DOOR]), { memory: memoryOf({ areas: warehouse }) }), [], "the warehouse");
});

test("two signs by one door list it once, and only the two free houses nearest the bot are listed, nearest first", async (t) => {
  const doors = [at(16, 21), DOOR, at(-16, 21)];
  const found = seen(t, [besides(doors[0]!), besides(DOOR), signAt({ x: -1, y: 64, z: 21 }, ["", "take it", "", ""]), besides(doors[2]!)], doors);
  found.world.snapshot = { ...found.world.snapshot, position: at(-4, 30) };
  const listed = (await read(found)).map((sign) => sign.door);
  assert.deepEqual(listed, [DOOR, at(-16, 21)], "from (-4, 30) the doors at 0 and -16 are nearer than the one at 16");
});

test("with no village land the signs are not read, and a read that fails is logged and lists none", async (t) => {
  const found = seen(t, [besides(DOOR)], [DOOR]);
  let reads = 0;
  const counting: FreeSignSources["query"] = async (sql) => {
    reads += 1;
    return found.query(sql);
  };
  assert.deepEqual(await read(found, { memory: memoryOf({ areas: [] }), query: counting }), []);
  assert.equal(reads, 0);
  const lines: string[] = [];
  found.world.blocksIn = async () => { throw new Error("view_blocks failed"); };
  assert.deepEqual(await read(found, { log: (line) => lines.push(line) }), []);
  assert.match(lines.join("\n"), /could not read the signs of free houses: .*view_blocks failed/u);
});

test("the work line says each sign's door and words inside quotes, and that the words decide; none with no sign", () => {
  assert.equal(freeSignLine([]), undefined);
  assert.equal(
    freeSignLine([{ door: DOOR, words: ["Free house", 'say "hi"'] }]),
    '- A sign on your village land names no owner, at the door x=0 y=64 z=21: "Free house" "say \\"hi\\"". claim_house takes that house: only if these words offer it.',
  );
  assert.equal(freeSignLine([{ door: DOOR, words: ["a"] }, { door: at(18, 21), words: ["b"] }])?.split("\n").length, 2);
});
