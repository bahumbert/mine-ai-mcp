// What claim_house is offered on, gathered from what a bot keeps and from the signs it has read (collaboration S3 D6).
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { observeSign, recordOwnSign, type SqlBotData } from "../../../src/bot-data/index.js";
import type { SignObservation } from "../../../src/bot-data/sign-observations.js";
import { temporaryBotData } from "../../../src/test-support/bot-data.js";
import { plotBox } from "../../../src/world/plots.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { claimOn, runtimeOver } from "../chest-claims-testing.ts";
import { memoryNote, recall, recallQuery } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import { namingDoorsQuery } from "../runtime-signs.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { readClaimFacts, type ClaimSources } from "./claim-facts.ts";
import { claimOffered } from "./offer.ts";
import type { FreeHouseNote } from "./places-note.ts";
import { DIM, homeAt, plotRow } from "./village-fixtures.test.ts";

const SELF = "Ayla";
const at = (x: number, z: number): Position => ({ x, y: 64, z });
/** The host's home; home plots are 21 wide, so each of the other doors at 21 blocks stands beside it. */
const HOST_DOOR = at(0, 0);
const FREE_DOOR = at(0, 21);
const OWN_DOOR = at(21, 0);
const NAMED_DOOR = at(-21, 0);
const WAREHOUSE_DOOR = at(0, -17);
const FAR_DOOR = at(500, 0);

/** The rows a member of Dirk's village holds: Dirk's home and the plot of the free house Dirk built. */
const villageRows = () => [plotRow(1, "home", HOST_DOOR, "Dirk", { village: true }), plotRow(2, "home", FREE_DOOR, "Dirk", { village: true })];

function freeHouse(builder = "Dirk", door: Position = FREE_DOOR, dimension = DIM): FreeHouseNote {
  const box = plotBox("home", door);
  return { builder, door, facing: "south", min: box.min, max: box.max, template: "medieval-small", size: "small", style: "medieval", materials: {}, dimension };
}

type Memory = ClaimSources["memory"];

/** A member with no house of its own that knows Dirk's free house, with the fields given changed. */
const memoryOf = (over: Partial<Memory> = {}): Memory => ({
  areas: villageRows(), claims: [], home: null, places: [], building: { unfinished: null }, villageFree: { houses: [freeHouse()], ended: [] }, villageClaim: null, ...over,
});

/** The doors claim_house is offered for, with no sign naming the bot unless `over` gives a query. */
async function offered(memory: Memory, over: Partial<ClaimSources> = {}): Promise<readonly Position[]> {
  return claimOffered(await readClaimFacts({ memory, self: SELF, dimension: DIM, pendingMover: false, query: async () => [], world: new FakeRuntime(), log: () => undefined, ...over }));
}

/** An own row of the home plot at `door`, on the land `landId`. */
const ownRow = (door: Position, landId = 1) => ({ ...plotRow(9, "home", door, SELF), landId });

/** The query of a real bot-data store where a sign at `door` names `owner`. */
function signsNaming(t: TestContext, ...claims: readonly (readonly [string, Position])[]): ClaimSources["query"] {
  const data = temporaryBotData({ botId: SELF, closeAfter: t });
  for (const [owner, door] of claims) claimOn(data, owner, plotBox("home", door), door);
  const runtime = runtimeOver(data, SELF);
  return (sql) => runtime.queryBotData(sql);
}

test("a member with no house is offered the free house another built: not its own, not one of another dimension", async () => {
  assert.deepEqual(await offered(memoryOf()), [FREE_DOOR]);
  assert.deepEqual(await offered(memoryOf({ villageFree: { houses: [freeHouse(SELF)], ended: [] } })), []);
  assert.deepEqual(await offered(memoryOf({ villageFree: { houses: [freeHouse("Dirk", FREE_DOOR, "minecraft:the_nether")], ended: [] } })), []);
});

test("with no village row of another, no free house is offered; to a pending mover it is", async () => {
  const stranger = memoryOf({ areas: [] });
  assert.deepEqual(await offered(stranger), []);
  assert.deepEqual(await offered(stranger, { pendingMover: true }), [FREE_DOOR]);
  // A mover holds its host's rows before its own house is on the land: no member yet.
  const mover = await readClaimFacts({ memory: memoryOf(), self: SELF, dimension: DIM, pendingMover: true, query: async () => [], world: new FakeRuntime(), log: () => undefined });
  assert.deepEqual([mover.pendingMover, mover.member], [true, false]);
});

test("a real house on the village land ends the offer of free houses; a temporary one, or a real one off that land, does not", async () => {
  const areas = [...villageRows(), ownRow(OWN_DOOR)];
  assert.deepEqual(await offered(memoryOf({ areas, home: homeAt(OWN_DOOR) })), []);
  assert.deepEqual(await offered(memoryOf({ areas, home: homeAt(OWN_DOOR, { wall: "dirt" }) })), [FREE_DOOR], "a temporary house is no real one");
  const away = memoryOf({ areas: [...villageRows(), ownRow(FAR_DOOR, 2)], home: homeAt(FAR_DOOR) });
  assert.deepEqual(await offered(away, { pendingMover: true }), [FREE_DOOR], "the old home of a mover is not on the land");
  const { house } = homeAt(OWN_DOOR);
  const second = memoryOf({ areas, places: [{ name: "second house", detail: "", own: true, house: { ...house, dimension: DIM } }] });
  assert.deepEqual(await offered(second), [], "an own house that is not the home counts too");
});

// What the code does now, no spec decides it: a house is real or temporary by its blocks against its template's, and the starter mark is not read.
test("a small home of its own on the village land ends the offer of free houses when its walls are its template's oak planks, and does not when they are of dirt (the join of main's small home and the collaboration track's isTemporaryHouse)", async () => {
  const areas = [...villageRows(), ownRow(OWN_DOOR)];
  const smallHome = (wall: string) => {
    const home = homeAt(OWN_DOOR, { wall });
    return { ...home, house: { ...home.house, template: "small-home-europe", starter: true } };
  };
  assert.deepEqual(await offered(memoryOf({ areas, home: smallHome("oak_planks") })), []);
  assert.deepEqual(await offered(memoryOf({ areas, home: smallHome("dirt") })), [FREE_DOOR]);
});

test("a real house with no home plot is on the village land when its plot's ground meets a village plot, as for a sign that names the bot", async () => {
  // Claimed where the store refused its home plot: the home stands, with no row of its own.
  assert.deepEqual(await offered(memoryOf({ home: homeAt(OWN_DOOR) })), []);
  assert.deepEqual(await offered(memoryOf({ home: homeAt(FAR_DOOR) })), [FREE_DOOR], "one that meets no village plot is off the land");
});

test("after a restart the claim note alone offers it again, also once the builder dropped the house", async () => {
  const runtime = new FakeRuntime();
  runtime.notes.push(memoryNote({ kind: "claim", claim: freeHouse() }));
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  await memory.recallMemory();
  assert.deepEqual(memory.villageClaim, freeHouse());
  const dropped = { houses: [], ended: [{ ended: FREE_DOOR, builder: "Dirk" }] };
  const restarted = memoryOf({ areas: [], villageFree: dropped, villageClaim: memory.villageClaim });
  assert.deepEqual(await offered(restarted), [FREE_DOOR]);
  assert.deepEqual(await offered(restarted, { dimension: "minecraft:the_nether" }), [], "the door is of another dimension");
});

test("the claim note is read back by the recall query, the newest one: a finished claim ends the older one", (t) => {
  const data = temporaryBotData({ botId: SELF, closeAfter: t });
  const begun = memoryNote({ kind: "claim", claim: freeHouse() });
  const finished = memoryNote({ kind: "claim", claim: null });
  assert.match(begun.note, /claiming the free house Dirk built.*x=0 y=64 z=21/u);
  assert.match(finished.note, /no claim/u);
  const limits = { places: 4, lately: 4, farms: 4, times: 4 };
  const insert = (context: string, day: string) => data.transaction((database) => {
    database.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES (?, 'memory', ?, ?, 'overworld', 0, 64, 0, NULL)").run(SELF, context, day);
  });
  const recalled = () => recall(data.read(recallQuery(SELF, limits)).map((row) => String((row as { context: string }).context)), limits).villageClaim;
  insert(begun.context, "2026-12-24T00:00:00.000Z");
  assert.deepEqual(recalled(), freeHouse());
  insert(finished.context, "2026-12-25T00:00:00.000Z");
  assert.equal(recalled(), null);
  assert.equal(recall([], limits).villageClaim, null);
});

test("with only the sign, a member is offered the door on the village land that names it, the free house dropped and a house elsewhere or not", async (t) => {
  const query = signsNaming(t, ["ayla", NAMED_DOOR]);
  const dropped = { houses: [], ended: [{ ended: NAMED_DOOR, builder: "Dirk" }] };
  assert.deepEqual(await offered(memoryOf({ villageFree: dropped }), { query }), [NAMED_DOOR], "the name in any case");
  const housed = memoryOf({ villageFree: dropped, areas: [...villageRows(), ownRow(OWN_DOOR)], home: homeAt(OWN_DOOR) });
  assert.deepEqual(await offered(housed, { query }), [NAMED_DOOR]);
});

test("a sign at its home, at a house it remembers, in the warehouse, off the land, of another name or dimension offers nothing", async (t) => {
  const { house } = homeAt(NAMED_DOOR);
  const nothing = async (memory: Memory, claims: readonly (readonly [string, Position])[], why: string, over: Partial<ClaimSources> = {}) =>
    assert.deepEqual(await offered({ ...memory, villageFree: { houses: [], ended: [] } }, { query: signsNaming(t, ...claims), ...over }), [], why);
  const mine = [[SELF, NAMED_DOOR]] as const;
  await nothing(memoryOf({ home: homeAt(NAMED_DOOR, { wall: "dirt" }) }), mine, "its home");
  await nothing(memoryOf({ places: [{ name: "a house", detail: "", house: { ...house, dimension: DIM } }] }), mine, "a house it built");
  const unfinished = { kind: "medieval house", template: "medieval-small", site: { door: NAMED_DOOR, facing: "south" as const }, part: 1, prepared: true, materials: {} };
  await nothing(memoryOf({ building: { unfinished } }), mine, "its unfinished house");
  await nothing(memoryOf({ building: { unfinished: { ...unfinished, site: { door: OWN_DOOR, facing: "south" }, previous: unfinished } } }), mine, "the unfinished house before that one");
  const warehouse = [...villageRows(), plotRow(4, "warehouse", WAREHOUSE_DOOR, "Dirk", { village: true })];
  await nothing(memoryOf({ areas: warehouse }), [[SELF, WAREHOUSE_DOOR]], "the warehouse it built");
  await nothing(memoryOf(), [[SELF, FAR_DOOR]], "off the village land");
  await nothing(memoryOf(), [["Theo", NAMED_DOOR]], "another's name");
  await nothing(memoryOf(), mine, "the sign is in another dimension", { dimension: "minecraft:the_nether" });
});

test("a sign naming it adds its door before the free house and hides none", async (t) => {
  assert.deepEqual(await offered(memoryOf(), { query: signsNaming(t, [SELF, NAMED_DOOR]) }), [NAMED_DOOR, FREE_DOOR]);
});

test("a sign it placed itself (a house it gave up or forgot) offers nothing; one it only read does", async (t) => {
  const none = { houses: [], ended: [] };
  for (const [write, expected] of [[(data: SqlBotData, sign: SignObservation) => recordOwnSign(data, SELF, sign), []], [observeSign, [NAMED_DOOR]]] as const) {
    const data = temporaryBotData({ botId: SELF, closeAfter: t });
    claimOn(data, SELF, plotBox("home", NAMED_DOOR), NAMED_DOOR);
    write(data, { dimension: "overworld", position: NAMED_DOOR, block: "oak_sign", front: [SELF, "", "", ""], back: ["", "", "", ""] });
    const runtime = runtimeOver(data, SELF);
    assert.deepEqual(await offered(memoryOf({ villageFree: none }), { query: (sql) => runtime.queryBotData(sql) }), expected);
  }
});

test("a claim with no door names none, and at most 200 doors are read", (t) => {
  const data = temporaryBotData({ botId: SELF, closeAfter: t });
  for (let n = 0; n < 201; n += 1) claimOn(data, SELF, plotBox("home", at(n, 0)), at(n, 0));
  const doors = () => data.read(namingDoorsQuery(SELF, DIM));
  assert.equal(doors().length, 200);
  data.transaction((database) => database.prepare("UPDATE observed_claims SET door_x = NULL, door_y = NULL, door_z = NULL").run());
  assert.equal(doors().length, 0);
});

test("a bot with a house on the village land, or no member, is read no sign of a free house", async () => {
  const asked: string[] = [];
  const query: ClaimSources["query"] = async (sql) => { asked.push(sql); return []; };
  await offered(memoryOf({ areas: [...villageRows(), ownRow(OWN_DOOR)], home: homeAt(OWN_DOOR) }), { query });
  await offered(memoryOf({ areas: [plotRow(3, "farm", at(0, 0), "Dirk", { village: true })] }), { query });
  assert.deepEqual(asked.filter((sql) => sql.includes("json_extract(front_json")), []);
});

test("the signs are read only with a village row and no claim begun; a failed read is logged and the free house still offered", async () => {
  let reads = 0;
  const counting: ClaimSources["query"] = async () => {
    reads += 1;
    return [];
  };
  await offered(memoryOf({ areas: [] }), { query: counting });
  await offered(memoryOf({ villageClaim: freeHouse() }), { query: counting });
  assert.equal(reads, 0);
  await offered(memoryOf(), { query: counting });
  assert.equal(reads, 2, "the signs that name it, then the signs of free houses");
  const lines: string[] = [];
  const failing: ClaimSources["query"] = async () => { throw new Error("the store is closed"); };
  assert.deepEqual(await offered(memoryOf(), { query: failing, log: (line) => lines.push(line) }), [FREE_DOOR]);
  assert.match(lines.join("\n"), /could not read the signs that name it: .*the store is closed/u);
});
