import assert from "node:assert/strict";
import test from "node:test";
import { recallShelter, recallWallBuilt, shelterNotesQuery, staleShelterNotes, staleWallBuiltNotes, wallBuiltNotesQuery, wallCellsQuery } from "./apart-notes.ts";
import { activityNotesQuery, memoryNote, recall, recallQuery, sameHerdSpot, staleActivityNotes, type KnownFarm, type KnownHerd, type KnownPen } from "./memory.ts";
import { QUERY_BOT_DATA_MAX_RESULT_BYTES } from "../../src/bot-data/query-result.ts";
import { WALL_BUILT_MAX_CELLS } from "./village/notes.ts";
import type { HomeRecord, KnownPlace } from "./mind.ts";
import { visitHouses } from "./agent/claim-visit.ts";
import type { Position } from "./runtime-client.ts";
import { contextFor } from "./skills/skill-fixtures.test.ts";
import { FakeRuntime } from "./testing.ts";
import { newRelation } from "./relations/record.ts";
import type { Relation } from "./relations/types.ts";
import { temporaryBotData } from "../../src/test-support/bot-data.js";

const LIMITS = { places: 8, lately: 5, farms: 4, times: 3 };

const HOME: HomeRecord = {
  name: "the small medieval house you built", door: { x: 0, y: 64, z: 2 }, facing: "north", dimension: "overworld",
  min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 },
  house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt" } },
};

test("a home is remembered as a sentence and as data the brain reads back", () => {
  const { note, context } = memoryNote({ kind: "home", home: HOME });
  assert.equal(note, "My home is the small medieval house you built, door 0 64 2 facing north in overworld.");
  assert.deepEqual(recall([context], LIMITS).home, HOME);
  assert.equal(recall([], LIMITS).home, null);
});

test("recall keeps its own houses past newer places, at most eight places in all", () => {
  const house = (x: number) => ({ name: "the small medieval house you built", detail: `door ${x} 64 2 facing north`, own: true, house: { ...HOME.house, door: { x, y: 64, z: 2 } } });
  const huts = Array.from({ length: 9 }, (_, index) => ({ name: `hut ${index}`, detail: "north" }));
  const contexts = [house(0), house(40), ...huts].map((place) => memoryNote({ kind: "place", place }).context);
  const { places } = recall(contexts.toReversed(), LIMITS);
  assert.deepEqual(places.map((place) => place.own === true ? place.house?.door.x : place.name), [0, 40, ...[3, 4, 5, 6, 7, 8].map((index) => `hut ${index}`)]);
});

// It is no own house, yet what tells the bot its own warehouse stands once no card does (`ownStandingWarehouse`).
test("the warehouse it built is kept past newer places, in recall and through recallQuery", (t) => {
  const data = temporaryBotData({ botId: "Ayla", closeAfter: t });
  const built = { name: "the shared warehouse of Ayla", detail: "door 0 64 2 facing north", house: { ...HOME.house, door: { x: 0, y: 64, z: 2 }, as: "warehouse" as const } };
  const huts = Array.from({ length: 9 }, (_, index) => ({ name: `hut ${index}`, detail: "north" }));
  const contexts = [built, ...huts].map((place) => memoryNote({ kind: "place", place }).context);
  data.transaction((database) => {
    const insert = database.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES ('Ayla', 'memory', ?, '2026-12-28T00:00:00.000Z', 'overworld', 0, 64, 0, NULL)");
    for (const context of contexts) insert.run(context);
  });
  const rows = data.transaction((database) => database.prepare(recallQuery("Ayla", LIMITS)).all()).map((row) => String(Object.values(row)[1]));
  for (const read of [rows, contexts.toReversed()]) assert.equal(recall(read, LIMITS).places.filter((place) => place.house?.as === "warehouse").length, 1);
});

test("the home note comes back through recallQuery, past nine newer place notes", (t) => {
  const data = temporaryBotData({ botId: "Ayla", closeAfter: t });
  const older = { ...HOME, name: "the old house" };
  const places = Array.from({ length: 9 }, (_, index) => memoryNote({ kind: "place", place: { name: `hut ${index}`, detail: "north" } }).context);
  const contexts = [memoryNote({ kind: "home", home: older }).context, memoryNote({ kind: "home", home: HOME }).context, ...places];
  data.transaction((database) => {
    const insert = database.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES ('Ayla', 'memory', ?, '2026-12-11T00:00:00.000Z', 'overworld', 0, 64, 0, NULL)");
    for (const context of contexts) insert.run(context);
  });
  assert.match(recallQuery("Ayla", LIMITS), /brain memory: home /u);
  const rows = data.transaction((database) => database.prepare(recallQuery("Ayla", LIMITS)).all());
  assert.deepEqual(recall(rows.map((row) => String(Object.values(row)[1])), LIMITS).home, HOME, "the second home is the latest one");
});

test("a village note says the pending move and comes back as data, the last one kept", () => {
  const pending = { partner: "Ayla", role: "mover" as const, door: { x: 1, y: 64, z: 2 }, at: "2026-12-23T10:00:00.000Z" };
  const { note, context } = memoryNote({ kind: "village", pending, refusedBy: null });
  assert.match(note, /Ayla/u, "the partner is named in the sentence");
  assert.deepEqual(recall([context], LIMITS).village, { pending, refusedBy: null });
  const older = memoryNote({ kind: "village", pending: null, refusedBy: { partner: "Theo", at: "2026-12-23T09:00:00.000Z" } }).context;
  assert.deepEqual(recall([context, older], LIMITS).village, { pending, refusedBy: null }, "the first row read is the latest");
  assert.equal(recall([], LIMITS).village, null);
});

test("a village note keeps the numbers of a refusal by vote and the mark of a voted move; an older note without them recalls", () => {
  const refusedBy = { partner: "Theo", at: "2026-12-23T09:00:00.000Z", yes: 1, no: 2 };
  const pending = { partner: "Ayla", role: "host" as const, door: null, at: "2026-12-23T10:00:00.000Z", voted: true as const };
  assert.deepEqual(recall([memoryNote({ kind: "village", pending, refusedBy }).context], LIMITS).village, { pending, refusedBy });
  const older = { partner: "Theo", at: "2026-12-23T09:00:00.000Z" };
  assert.deepEqual(recall([memoryNote({ kind: "village", pending: null, refusedBy: older }).context], LIMITS).village, { pending: null, refusedBy: older });
  const none = { ...older, yes: 0, no: 0 };
  assert.deepEqual(recall([memoryNote({ kind: "village", pending: null, refusedBy: none }).context], LIMITS).village, { pending: null, refusedBy: none });
  assert.equal(recall([memoryNote({ kind: "village", pending: null, refusedBy: { ...older, yes: -1, no: 0 } }).context], LIMITS).village, null, "a count below none is no village note");
});

test("the village note comes back through recallQuery, past nine newer place notes", (t) => {
  const data = temporaryBotData({ botId: "Ayla", closeAfter: t });
  const pending = { partner: "Theo", role: "host" as const, door: null, at: "2026-12-23T10:00:00.000Z" };
  const places = Array.from({ length: 9 }, (_, index) => memoryNote({ kind: "place", place: { name: `hut ${index}`, detail: "north" } }).context);
  const contexts = [memoryNote({ kind: "village", pending, refusedBy: null }).context, ...places];
  data.transaction((database) => {
    const insert = database.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES ('Ayla', 'memory', ?, '2026-12-23T00:00:00.000Z', 'overworld', 0, 64, 0, NULL)");
    for (const context of contexts) insert.run(context);
  });
  const rows = data.transaction((database) => database.prepare(recallQuery("Ayla", LIMITS)).all());
  assert.deepEqual(recall(rows.map((row) => String(Object.values(row)[1])), LIMITS).village, { pending, refusedBy: null });
});

test("the help and haul notes come back after a restart as data, the newest of each, past nine newer place notes; none: null (spec S2b D6, D8)", (t) => {
  const data = temporaryBotData({ botId: "Ayla", closeAfter: t });
  const haul = { kind: "haul" as const, oldDoor: { x: 1, y: 64, z: 2 }, carried: [{ item: "bread", count: 3 }], released: { doors: [], centres: [] } };
  const contexts = [
    memoryNote({ kind: "help", covered: { mining: "Theo" } }).context,
    memoryNote({ kind: "haul", oldDoor: null, carried: [], released: { doors: [], centres: [] } }).context,
    memoryNote({ kind: "help", covered: { woodcutting: "Dirk" } }).context,
    memoryNote(haul).context,
    ...Array.from({ length: 9 }, (_, index) => memoryNote({ kind: "place", place: { name: `hut ${index}`, detail: "north" } }).context),
  ];
  data.transaction((database) => {
    const insert = database.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES ('Ayla', 'memory', ?, '2026-12-23T00:00:00.000Z', 'overworld', 0, 64, 0, NULL)");
    for (const context of contexts) insert.run(context);
  });
  const rows = data.transaction((database) => database.prepare(recallQuery("Ayla", LIMITS)).all());
  const recalled = recall(rows.map((row) => String(Object.values(row)[1])), LIMITS);
  assert.deepEqual(recalled.help, { kind: "help", covered: { woodcutting: "Dirk" } });
  assert.deepEqual(recalled.haul, haul);
  assert.deepEqual([recall([], LIMITS).help, recall([], LIMITS).haul], [null, null]);
});

// The store cuts a long answer from its end: every house of its own is read, so these notes are ordered before them.
test("the pending move, its haul, a claim, the village's places and the house left unfinished are read before any house of its own, more houses than the answer holds included", (t) => {
  const data = temporaryBotData({ botId: "Ayla", closeAfter: t });
  const pending = { partner: "Theo", role: "mover" as const, door: null, at: "2026-12-23T10:00:00.000Z" };
  const single = [
    memoryNote({ kind: "village", pending, refusedBy: null }),
    memoryNote({ kind: "haul", oldDoor: { x: 1, y: 64, z: 2 }, carried: [], released: { doors: [], centres: [] } }),
    memoryNote({ kind: "claim", claim: null }),
    memoryNote({ kind: "village_places", warehouse: null }),
    memoryNote({ kind: "unfinished_house", house: { kind: "small medieval house", site: { door: { x: 4, y: 64, z: 2 }, facing: "north" }, part: 2 } }),
  ].map((made) => made.context);
  const houses = Array.from({ length: 120 }, (_, index) => memoryNote({ kind: "place", place: { name: `hut ${index}`, detail: "built", own: true, house: { size: "small", style: "medieval", door: { x: index * 30, y: 64, z: 0 }, facing: "south", materials: {}, dimension: "overworld" } } }).context);
  data.transaction((database) => {
    const insert = database.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES ('Ayla', 'memory', ?, '2026-12-23T00:00:00.000Z', 'overworld', 0, 64, 0, NULL)");
    for (const context of [...single, ...houses]) insert.run(context);
  });
  const rows = data.transaction((database) => database.prepare(recallQuery("Ayla", LIMITS)).all()).map((row) => String(Object.values(row)[1]));
  assert.deepEqual(rows.slice(0, single.length).sort(), [...single].sort());
});

const WAREHOUSE = { builder: "Dirk", door: { x: 21, y: 64, z: 0 }, min: { x: 15, y: 63, z: -6 }, max: { x: 27, y: 70, z: 6 }, facing: "south" as const, ready: true, template: "store", stock: [{ item: "oak_planks", count: 3 }], source: "told" as const };

test("village_places: the warehouse note comes back as data with its template and stock; a null one clears it", () => {
  const { note, context } = memoryNote({ kind: "village_places", warehouse: WAREHOUSE });
  assert.match(note, /Dirk/u, "the builder is named in the sentence");
  assert.deepEqual(recall([context], LIMITS).villagePlaces, WAREHOUSE);
  const cleared = memoryNote({ kind: "village_places", warehouse: null }).context;
  assert.equal(recall([cleared, context], LIMITS).villagePlaces, null, "the newest row read, a null one, clears the warehouse");
  assert.deepEqual(recall([context, cleared], LIMITS).villagePlaces, WAREHOUSE, "the first row read is the latest");
  assert.equal(recall([], LIMITS).villagePlaces, null);
  const door = { x: 21, y: 64, z: 0 };
  const gone = { ended: door, builder: "Dirk" };
  const ended = memoryNote({ kind: "village_places", warehouse: null, ended: gone }).context;
  assert.deepEqual(recall([ended, context], LIMITS).villageWarehouseEnded, [gone], "the warehouse that ended is still passed on after a restart, saved in the one slot of before");
  assert.deepEqual(recall([context, ended], LIMITS).villageWarehouseEnded, [], "a newer note with no end holds none");
  const both = [gone, { ended: door, builder: "Ayla" }];
  const list = memoryNote({ kind: "village_places", warehouse: WAREHOUSE, warehouseEnded: both }).context;
  assert.deepEqual(recall([list], LIMITS).villageWarehouseEnded, both, "every end comes back, beside the warehouse noted");
});

test("village_places: through recallQuery the newest note is read, a told warehouse over an older cleared one", (t) => {
  const data = temporaryBotData({ botId: "Ayla", closeAfter: t });
  const cleared = memoryNote({ kind: "village_places", warehouse: null }).context;
  const told = memoryNote({ kind: "village_places", warehouse: WAREHOUSE }).context;
  const places = Array.from({ length: 9 }, (_, index) => memoryNote({ kind: "place", place: { name: `hut ${index}`, detail: "north" } }).context);
  data.transaction((database) => {
    const insert = database.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES ('Ayla', 'memory', ?, ?, 'overworld', 0, 64, 0, NULL)");
    insert.run(cleared, "2026-12-23T00:00:00.000Z");
    insert.run(told, "2026-12-24T00:00:00.000Z");
    for (const context of places) insert.run(context, "2026-12-22T00:00:00.000Z");
  });
  const rows = data.transaction((database) => database.prepare(recallQuery("Ayla", LIMITS)).all());
  assert.deepEqual(recall(rows.map((row) => String(Object.values(row)[1])), LIMITS).villagePlaces, WAREHOUSE, "the newer told note is the one read");
});

test("a host's village note says the mover comes beside its land, a refusal names the partner without a move", () => {
  const pending = { partner: "Theo", role: "host" as const, door: null, at: "2026-12-23T10:00:00.000Z" };
  const { note, context } = memoryNote({ kind: "village", pending, refusedBy: null });
  assert.match(note, /they move beside my land/u, "the host's sentence is not the mover's");
  assert.equal(recall([context.replace('"host"', '"guest"')], LIMITS).village, null, "an unknown role is no village note");
  const refused = memoryNote({ kind: "village", pending: null, refusedBy: { partner: "Theo", at: "2026-12-23T09:00:00.000Z" } }).note;
  assert.match(refused, /Theo/u);
  assert.doesNotMatch(refused, /beside them/u, "a refused offer agreed no move");
});

test("a home that was moved to keeps its mark through the memory", () => {
  const moved: HomeRecord = { ...HOME, moved: true };
  const { context } = memoryNote({ kind: "home", home: moved });
  assert.deepEqual(recall([context], LIMITS).home, moved);
  assert.equal(recall([memoryNote({ kind: "home", home: HOME }).context], LIMITS).home?.moved, undefined, "a home never moved has no mark");
});

/** A place note of an own house at `door`. */
function houseNote(door: Position, extra: Partial<NonNullable<KnownPlace["house"]>> = {}, detail = "built"): KnownPlace {
  return { name: "the small medieval house you built", detail, own: true, house: { ...HOME.house, door, dimension: "overworld", ...extra } };
}

/** What the next brain recalls of these place notes, given newest first. */
const recalledPlaces = (...places: readonly KnownPlace[]) => recall(places.map((place) => memoryNote({ kind: "place", place }).context), LIMITS).places;

test("a house built for a village move keeps its mark through the memory, as a place and as the home", () => {
  const place = houseNote({ x: 0, y: 64, z: 2 }, { forMove: true });
  assert.deepEqual(recalledPlaces(place), [place]);
  const home: HomeRecord = { ...HOME, house: { ...HOME.house, forMove: true } };
  assert.deepEqual(recall([memoryNote({ kind: "home", home }).context], LIMITS).home, home);
});

test("two houses of one name at two doors are two places after a restart, and both are visited for their claim", () => {
  const first = houseNote({ x: 0, y: 64, z: 2 });
  const second = houseNote({ x: 40, y: 64, z: 2 });
  const places = recalledPlaces(second, first);
  assert.deepEqual(places, [first, second]);
  assert.deepEqual(visitHouses(contextFor(new FakeRuntime(), { self: "Dirk" }), places).map((house) => house.door), [first.house!.door, second.house!.door]);
});

test("after a restart the newer of two notes counts: of one door for a house, of one name for any other place", () => {
  const older = houseNote({ x: 0, y: 64, z: 2 });
  const newer = houseNote({ x: 0, y: 64, z: 2 }, { dimension: "minecraft:overworld" }, "improved");
  assert.deepEqual(recalledPlaces(newer, older), [newer], "one door, whichever way its dimension is written");
  const field: KnownPlace = { name: "the field", detail: "north" };
  assert.deepEqual(recalledPlaces({ ...field, detail: "south" }, field), [{ ...field, detail: "south" }]);
});

// What the code does now, no spec decides it: every house's note is told by its door, but only a house of the bot's own is kept past the newest places.
test("two free houses of one name at two doors are two places after a restart, and once newer places fill the limit both are dropped where a house of its own stays (the join of main's own houses kept past the place limit and the collaboration track's free houses)", () => {
  const free = (x: number): KnownPlace => ({ name: "the small medieval house you built, free for a newcomer", detail: "built", house: { ...HOME.house, door: { x, y: 64, z: 2 }, dimension: "overworld", as: "free", owner: "Dirk" } });
  const [first, second, own] = [free(0), free(40), houseNote({ x: 80, y: 64, z: 2 })];
  assert.deepEqual(recalledPlaces(second, first), [first, second]);
  // The house of its own and 7 fields are the 8 places kept: both free houses are older than all of them.
  const fields = Array.from({ length: LIMITS.places - 1 }, (_, index): KnownPlace => ({ name: `field ${index}`, detail: "" }));
  assert.deepEqual(recalledPlaces(...fields.toReversed(), own, second, first), [own, ...fields]);
});

test("house claim metadata accepts absent or one-character owner/dimension and skips empty strings", () => {
  for (const field of ["owner", "dimension"]) for (const value of [undefined, "A", ""]) for (const kind of ["place", "unfinished_house"] as const) {
    const fields = value === undefined ? {} : { [field]: value };
    const house = { size: "small" as const, style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north" as const, materials: {}, ...fields };
    const place = { name: "my house", detail: "", house };
    const unfinished = { kind: "small medieval house", site: { door: house.door, facing: house.facing }, part: 0, ...fields };
    const note = kind === "place" ? memoryNote({ kind, place }) : memoryNote({ kind, house: unfinished });
    const recalled = recall([note.context], LIMITS);
    assert.deepEqual(kind === "place" ? recalled.places : recalled.unfinished, value === "" ? kind === "place" ? [] : null : kind === "place" ? [place] : unfinished, `${kind}.${field}=${JSON.stringify(value)}`);
  }
});

const farm = (overrides: Partial<KnownFarm> = {}): KnownFarm => ({
  crop: "wheat_seeds", size: 9, centre: { x: 10, y: 63, z: -5 }, madeAt: "2026-10-02T20:00:00.000Z",
  tendedAt: "2026-10-02T20:00:00.000Z", state: { planted: 80, ripe: 0, empty: 0 }, ...overrides,
});

// `farm()` has none of the stage, dry farmland or dimension fields: this is also the note from before they existed
// ("old farm note renders as before").
test("a farm is remembered as a sentence for people and as data the brain reads back", () => {
  const { note, context } = memoryNote({ kind: "farm", farm: farm() });
  assert.equal(note, "My wheat_seeds farm, 9x9 around 10 63 -5: 80 planted, 0 ripe, 0 empty when I last tended it (2026-10-02T20:00:00.000Z).");
  assert.deepEqual(recall([context], LIMITS).farms, [farm()]);
});

test("farm note keeps stage, dry, dimension and firstRipeIn", () => {
  const grown = farm({ state: { planted: 24, ripe: 0, empty: 0, stage: 3, ripeAge: 7, dry: 2, lower: 0, lost: 0 }, dimension: "overworld", firstRipeIn: 0 });
  const { note, context } = memoryNote({ kind: "farm", farm: grown });
  assert.equal(note, "My wheat_seeds farm, 9x9 around 10 63 -5: 24 planted, 0 ripe, 0 empty, at stage 3.0 of 7, 2 dry farmland (grows slower; water within 4 blocks hydrates it) when I last tended it (2026-10-02T20:00:00.000Z).");
  assert.deepEqual(recall([context], LIMITS).farms, [grown]);
  const old = `brain memory: farm ${JSON.stringify({ kind: "farm", farm: { ...farm(), pace: 0.12 } })}`;
  assert.deepEqual(recall([old], LIMITS).farms, [farm()]);
});

test("a farm note with an invalid stage or firstRipeIn is skipped, as any note that does not parse", () => {
  for (const farmOf of [
    { ...farm(), state: { planted: 1, ripe: 0, empty: 0, stage: "high" } },
    { ...farm(), state: { planted: 1, ripe: 0, empty: 0, lower: -1 } },
    { ...farm(), state: { planted: 1, ripe: 0, empty: 0, lost: -1 } },
    farm({ firstRipeIn: -0.1 }),
  ]) {
    const bad = `brain memory: farm ${JSON.stringify({ kind: "farm", farm: farmOf })}`;
    assert.deepEqual(recall([bad], LIMITS).farms, []);
  }
});

test("only the latest note of each farm is kept, at most the limit, oldest first", () => {
  const older = memoryNote({ kind: "farm", farm: farm() }).context;
  const newer = memoryNote({ kind: "farm", farm: farm({ tendedAt: "2026-10-02T21:00:00.000Z", state: { planted: 80, ripe: 30, empty: 0 } }) }).context;
  const other = memoryNote({ kind: "farm", farm: farm({ centre: { x: 40, y: 63, z: 0 }, crop: "carrot" }) }).context;
  // Newest first, as the query returns them.
  const farms = recall([other, newer, older], LIMITS).farms;
  assert.deepEqual(farms.map((known) => [known.crop, known.state.ripe]), [["wheat_seeds", 30], ["carrot", 0]]);
  assert.equal(recall([other, newer, older], { ...LIMITS, farms: 1 }).farms.length, 1);
});

test("the recall query reads farm notes too", () => {
  assert.match(recallQuery("Ayla", LIMITS), /brain memory: farm /u);
});

const herd = (patch: Partial<KnownHerd> = {}): KnownHerd => ({ animal: "cow", x: 100, y: 64, z: 200, dimension: "overworld", bredAt: "2026-12-19T10:00:00.000Z", adultsNear: 2, youngNear: 1, ...patch });
const HERD_LIMITS = { ...LIMITS, herds: 4 };

test("a herd is remembered as a sentence for people and as data the brain reads back", () => {
  const { note, context } = memoryNote({ kind: "herd", ...herd() });
  assert.equal(note, "I bred cow at 100 64 200, overworld (2026-12-19T10:00:00.000Z).");
  assert.deepEqual(recall([context], HERD_LIMITS).herds, [herd()]);
});

test("recallQuery reads herds * 8 rows, and no herd select without the limit", () => {
  assert.match(recallQuery("Ayla", HERD_LIMITS), /brain memory: herd '[^]*LIMIT 32\)/u);
  assert.doesNotMatch(recallQuery("Ayla", LIMITS), /brain memory: herd /u);
  assert.deepEqual(recall([memoryNote({ kind: "herd", ...herd() }).context], LIMITS).herds, [], "no limit, no herd");
});

test("a herd note is read back when its fields are in bounds and is no note when one is not", () => {
  const read = (patch: Partial<KnownHerd>) => recall([memoryNote({ kind: "herd", ...herd(patch) }).context], HERD_LIMITS).herds.length;
  assert.equal(read({ youngNear: 0 }), 1, "no young seen is a herd (the usual case right after a breed)");
  assert.equal(read({ adultsNear: 0 }), 1);
  assert.equal(read({ youngNear: -1 }), 0);
  assert.equal(read({ adultsNear: 1.5 }), 0);
  assert.equal(read({ animal: "" }), 0);
  assert.equal(read({ dimension: "" }), 0);
  assert.equal(read({ bredAt: "last tuesday" }), 0, "a bredAt that is no date");
  assert.deepEqual(recall([memoryNote({ kind: "combat_stance", name: "aggressive" }).context], HERD_LIMITS).herds, [], "an old database with no herd note");
});

test("recall resolves the latest note of each herd spot before the cap of four, and gives them oldest first", () => {
  const note = (patch: Partial<KnownHerd>) => memoryNote({ kind: "herd", ...herd(patch) }).context;
  const kept = (rows: readonly string[]) => recall(rows, HERD_LIMITS).herds.map((one) => [one.animal, one.x, one.adultsNear]);
  // Newest first, as the query returns them. Five notes of one spot lead and a second spot has its only note after them:
  // counting notes before spots would keep the cow only.
  const crowded = [9, 8, 7, 6, 5].map((adultsNear) => note({ adultsNear, x: 100 + adultsNear })).concat(note({ animal: "sheep", x: 0 }));
  assert.deepEqual(kept(crowded), [["sheep", 0, 2], ["cow", 109, 9]], "the newest note of each spot, the older spot first");
  assert.deepEqual(kept([note({ x: 0, adultsNear: 9 }), note({ x: 0, adultsNear: 8 }), note({ x: 100 }), note({ x: 200 }), note({ x: 300 }), note({ x: 400 })]),
    [["cow", 300, 2], ["cow", 200, 2], ["cow", 100, 2], ["cow", 0, 9]], "two notes of x 0 are one spot; the fifth spot is out");
});

test("sameHerdSpot: one animal, one dimension (minecraft: prefix aside), within 16 blocks on all three axes", () => {
  const near = (patch: Partial<KnownHerd>) => sameHerdSpot(herd(), herd(patch));
  assert.equal(near({ x: 116 }), true, "16 blocks");
  assert.equal(near({ x: 117 }), false, "17 blocks");
  assert.equal(near({ x: 84 }), true, "16 blocks the other way");
  assert.equal(near({ y: 80 }), true, "16 up");
  assert.equal(near({ y: 81 }), false, "17 up");
  assert.equal(near({ z: 216 }), true);
  assert.equal(near({ z: 217 }), false);
  assert.equal(near({ x: 111, z: 211 }), true, "15.6 on the diagonal");
  assert.equal(near({ x: 112, z: 212 }), false, "16.97 on the diagonal: the distance is Euclidean, not per axis");
  assert.equal(near({ animal: "pig" }), false);
  assert.equal(near({ dimension: "the_nether" }), false);
  assert.equal(sameHerdSpot(herd({ dimension: "minecraft:overworld" }), herd()), true);
});

test("each step's activity time is remembered and read back oldest first, at most the limit", () => {
  const time = (activity: "farming" | "mining", ended: string) => memoryNote({ kind: "activity_time", time: { activity, ended, minutes: 2.5 } });
  assert.equal(time("farming", "2026-10-03T12:00:00.000Z").note, "I spent 2.5 min farming (until 2026-10-03T12:00:00.000Z).");
  const contexts = ["12:04", "12:03", "12:02", "12:01"].map((clock, index) => time(index % 2 === 0 ? "mining" : "farming", `2026-10-03T${clock}:00.000Z`).context);
  assert.deepEqual(recall(contexts, LIMITS).times.map((record) => record.ended.slice(11, 16)), ["12:02", "12:03", "12:04"]);
  assert.match(recallQuery("Ayla", LIMITS), /brain memory: activity_time /u);
});

const activityRow = (id: number, minutes: number) => [id, memoryNote({ kind: "activity_time", time: { activity: "farming", ended: "2026-10-03T12:00:00.000Z", minutes } }).context] as const;

test("activity notes older than the last hour of play are found to forget; the one crossing the hour is kept", () => {
  const rows = [activityRow(9, 30), activityRow(8, 20), activityRow(7, 15), activityRow(6, 5), [5, "not a memory"], activityRow(4, 1)];
  assert.deepEqual(staleActivityNotes(rows, 60), [6, 4]);
  assert.match(activityNotesQuery("Ayla"), /bot_id = 'Ayla' AND substr\(context, 1, \d+\) = 'brain memory: activity_time ' ORDER BY note_id DESC/u);
});

test("the note that ends exactly on the last hour of play is kept; the next one is stale", () => {
  // 30 + 30 is exactly 60: the note ending on the hour stays, the one after it is forgotten.
  assert.deepEqual(staleActivityNotes([activityRow(9, 30), activityRow(8, 30), activityRow(7, 30)], 60), [7]);
});

test("a step's purpose is remembered with its time; a note from before has none", () => {
  const { note, context } = memoryNote({ kind: "activity_time", time: { activity: "woodcutting", purpose: "building", ended: "2026-10-03T12:00:00.000Z", minutes: 2.5 } });
  assert.equal(note, "I spent 2.5 min woodcutting for building (until 2026-10-03T12:00:00.000Z).");
  assert.deepEqual(recall([context], LIMITS).times, [{ activity: "woodcutting", purpose: "building", ended: "2026-10-03T12:00:00.000Z", minutes: 2.5 }]);
  const old = 'brain memory: activity_time {"kind":"activity_time","time":{"activity":"mining","ended":"2026-10-03T12:00:00.000Z","minutes":3}}';
  assert.deepEqual(recall([old], LIMITS).times, [{ activity: "mining", ended: "2026-10-03T12:00:00.000Z", minutes: 3 }]);
  const unknown = 'brain memory: activity_time {"kind":"activity_time","time":{"activity":"mining","purpose":"knitting","ended":"2026-10-03T12:00:00.000Z","minutes":3}}';
  assert.deepEqual(recall([unknown], LIMITS).times, [], "a purpose of ours or none");
});

test("a house place keeps its materials; an older note without them recalls unchanged", () => {
  const house = { size: "small" as const, style: "medieval", door: { x: -2, y: 64, z: 0 }, facing: "east" as const, materials: { wall: "dirt", window: "air" } };
  const place = { name: "the small medieval house you built", detail: "door -2 64 0 facing east", own: true, house };
  assert.deepEqual(recall([memoryNote({ kind: "place", place }).context], LIMITS).places, [place]);
  const older = { name: "the small medieval house you built", detail: "door -2 64 0 facing east", own: true };
  assert.deepEqual(recall([memoryNote({ kind: "place", place: older }).context], LIMITS).places, [older]);
});

// T9 (plan 2026-11-29-build-engine-stages-order-registry-a1): the note of a wall left unfinished names its start, a house its door.
test("the note of an unfinished wall names its start, and a house's still its door", () => {
  const wall = { kind: "stone wall", site: { door: { x: 10, y: 64, z: 3 }, facing: "east" as const }, part: 1, structure: "wall" as const };
  assert.equal(memoryNote({ kind: "unfinished_house", house: wall }).note, "I left a stone wall unfinished at part 2, start 10 64 3 facing east.");
  const house = { kind: "small medieval house", site: { door: { x: 4, y: 64, z: 2 }, facing: "north" as const }, part: 0, stage: 0, stages: 4, stageName: "floor" };
  assert.equal(memoryNote({ kind: "unfinished_house", house }).note, "I left a small medieval house unfinished at stage 1 of 4 (floor), door 4 64 2 facing north.");
  // A house whose template is gone still names its stage: the note takes it from the record's own fields (Task 13, S3).
  const lost = { ...house, kind: "gone house", template: "no-such-template", part: 2, stage: 1, stageName: "walls" };
  assert.equal(memoryNote({ kind: "unfinished_house", house: lost }).note, "I left a gone house unfinished at stage 2 of 4 (walls), door 4 64 2 facing north.");
});

// Task 13 (S3): a house's note names its stage only from a record with stage, stages (more than one) and stageName; else its part.
test("a house's note names its stage only when its record has stage, stages over one and stageName; a wall names its part", () => {
  const site = { door: { x: 4, y: 64, z: 2 }, facing: "north" as const };
  assert.equal(memoryNote({ kind: "unfinished_house", house: { kind: "small medieval house", site, part: 2 } }).note, "I left a small medieval house unfinished at part 3, door 4 64 2 facing north.");
  assert.equal(memoryNote({ kind: "unfinished_house", house: { kind: "small medieval house", site, part: 0, stage: 0, stages: 4 } }).note, "I left a small medieval house unfinished at part 1, door 4 64 2 facing north.");
  assert.equal(memoryNote({ kind: "unfinished_house", house: { kind: "small medieval house", site, part: 0, stage: 0, stages: 1, stageName: "floor" } }).note, "I left a small medieval house unfinished at part 1, door 4 64 2 facing north.");
  assert.equal(memoryNote({ kind: "unfinished_house", house: { kind: "small medieval house", site, part: 0, stage: 0, stages: 2, stageName: "floor" } }).note, "I left a small medieval house unfinished at stage 1 of 2 (floor), door 4 64 2 facing north.");
  const wall = { kind: "stone wall", site: { door: { x: 10, y: 64, z: 3 }, facing: "east" as const }, part: 1, structure: "wall" as const, stage: 0, stages: 2, stageName: "floor" };
  assert.equal(memoryNote({ kind: "unfinished_house", house: wall }).note, "I left a stone wall unfinished at part 2, start 10 64 3 facing east.");
});

// T19: a gone wall's recall names it a wall (memory.ts `recall`, the structure's noun), a gone house stays a house.
test("a wall whose template is gone is recalled as no longer a wall you know how to build", () => {
  const site = { door: { x: 1, y: 64, z: 2 }, facing: "north" as const };
  const lost = recall([memoryNote({ kind: "unfinished_house", house: { kind: "gone wall", site, part: 2, structure: "wall", template: "no-such-wall" } }).context], LIMITS);
  assert.equal(lost.unfinished, null);
  assert.deepEqual(lost.gone, ["your unfinished gone wall is no longer a wall you know how to build; its protected area stays until you release_area it"]);
});

test("an unfinished house keeps its materials; an older note has none", () => {
  const site = { door: { x: 1, y: 64, z: 2 }, facing: "north" as const };
  const withMaterials = { kind: "small medieval house", site, part: 2, prepared: true, materials: { roof: "dirt" } };
  assert.deepEqual(recall([memoryNote({ kind: "unfinished_house", house: withMaterials }).context], LIMITS).unfinished, withMaterials);
  const refused = { kind: "small medieval house", site, part: 2, prepared: true, refused: [{ x: 1, y: 64, z: 1 }] };
  assert.deepEqual(recall([memoryNote({ kind: "unfinished_house", house: refused }).context], LIMITS).unfinished, refused, "the refused cells survive a restart");
  const older = { kind: "small medieval house", site, part: 2 };
  assert.deepEqual(recall([memoryNote({ kind: "unfinished_house", house: older }).context], LIMITS).unfinished, older);
});

test("an unfinished house keeps its template, family and stage; a note whose template is gone is dropped at recall, saying so", () => {
  const site = { door: { x: 1, y: 64, z: 2 }, facing: "north" as const };
  const known = { kind: "small japanese house", site, part: 4, prepared: true, template: "japanese-small", family: "east-asia", stage: 1, stages: 4, stageName: "walls" };
  const recalled = recall([memoryNote({ kind: "unfinished_house", house: known }).context], LIMITS);
  assert.deepEqual(recalled.unfinished, known, "template, family, stage, stages and stage name survive a restart");
  assert.deepEqual(recalled.gone, []);
  const lost = recall([memoryNote({ kind: "unfinished_house", house: { ...known, kind: "rondavel", template: "no-such-house" } }).context], LIMITS);
  assert.equal(lost.unfinished, null);
  assert.deepEqual(lost.gone, ["your unfinished rondavel is no longer a house you know how to build; its protected area stays until you release_area it"]);
  const oldGone = recall([memoryNote({ kind: "unfinished_house", house: { kind: "gone house", site, part: 2 } }).context], LIMITS);
  assert.deepEqual([oldGone.unfinished, oldGone.gone.length], [null, 1], "an old note names no template: its kind must be one we know");
  const oldKnown = recall([memoryNote({ kind: "unfinished_house", house: { kind: "small medieval house", site, part: 2 } }).context], LIMITS);
  assert.equal(oldKnown.unfinished?.kind, "small medieval house");
});

test("a house place keeps its template and family; an old place with a size and style still parses; a place with no size parses", () => {
  const door = { x: -2, y: 64, z: 0 };
  const modern = { name: "the japanese house you built", detail: "door -2 64 0 facing east", house: { template: "japanese-small", family: "east-asia", door, facing: "east" as const, materials: {} } };
  assert.deepEqual(recall([memoryNote({ kind: "place", place: modern }).context], LIMITS).places, [modern]);
  const classic = { name: "the small medieval house you built", detail: "d", house: { size: "small" as const, style: "medieval", template: "medieval-small", family: "europe", door, facing: "east" as const, materials: {} } };
  assert.deepEqual(recall([memoryNote({ kind: "place", place: classic }).context], LIMITS).places, [classic]);
  const old = 'brain memory: place {"kind":"place","place":{"name":"the small medieval house you built","detail":"d","house":{"size":"small","style":"medieval","door":{"x":1,"y":64,"z":2},"facing":"north","materials":{}}}}';
  assert.equal(recall([old], LIMITS).places[0]?.house?.size, "small");
  const bad = 'brain memory: place {"kind":"place","place":{"name":"x","detail":"d","house":{"size":"huge","style":"medieval","door":{"x":1,"y":64,"z":2},"facing":"north","materials":{}}}}';
  assert.deepEqual(recall([bad], LIMITS).places, [], "a size that is not a classic size is no house");
});

test("a conversation is remembered as a sentence without the character, and the newest 5 are read back newest first", () => {
  const talk = (index: number) => ({ id: `Theo-${index}`, members: ["Theo", "Bruno"], topic: "the mine", gist: `gist ${index}`, endedAt: `2026-10-18T12:0${index}:00.000Z`, reason: "goodbye" as const });
  assert.equal(memoryNote({ kind: "conversation", talk: { ...talk(1), members: ["Theo"] } }).note, "I talked with Theo about the mine: gist 1 (2026-10-18T12:01:00.000Z).");
  assert.equal(memoryNote({ kind: "conversation", talk: { ...talk(1), topic: "" } }).note, "I talked with Theo, Bruno: gist 1 (2026-10-18T12:01:00.000Z).", "no topic: no about");
  const contexts = [7, 6, 5, 4, 3, 2, 1].map((index) => memoryNote({ kind: "conversation", talk: talk(index) }).context);
  assert.deepEqual(recall(contexts, LIMITS).conversations.map((known) => known.gist), ["gist 7", "gist 6", "gist 5", "gist 4", "gist 3"]);
  assert.deepEqual(recall(contexts, LIMITS).conversations[0], { members: ["Theo", "Bruno"], topic: "the mine", gist: "gist 7", endedAt: "2026-10-18T12:07:00.000Z" });
  assert.match(recallQuery("Ayla", LIMITS), /brain memory: conversation .*LIMIT 5/u);
});

const relationOf = (partner: string, lastDealt: number, score = 30): Relation => ({
  ...newRelation(partner, lastDealt, 0), score, lastDealt,
  facts: { tradesDone: 1, promisesKept: 1, keptLate: 0, promisesBroken: 0, iFailedToPay: 0, giftsGiven: 0, giftsReceived: 0 },
});

test("a relation note round trip", () => {
  const relation = relationOf("Theo", 5);
  const { note, context } = memoryNote({ kind: "relation", relation });
  assert.match(note, /Theo/u);
  assert.match(context, /^brain memory: relation:Theo \{/u);
  const recalled = recall([context], LIMITS);
  assert.deepEqual(recalled.relations, [relation]);
  assert.equal(recalled.skipped, 0);
  assert.match(recallQuery("Ayla", LIMITS), /brain memory: relation:/u);
});

test("relations recall caps at 30, newest dealt first, one per partner, skips a bad note and counts it", () => {
  const contexts = Array.from({ length: 35 }, (_, i) => memoryNote({ kind: "relation", relation: relationOf(`Bot${i}`, i) }).context);
  const stale = memoryNote({ kind: "relation", relation: relationOf("Bot34", 1, -5) }).context;
  const recalled = recall([...contexts.toReversed(), "brain memory: relation:Zed {bad", stale], LIMITS);
  assert.equal(recalled.relations.length, 30);
  assert.deepEqual(recalled.relations.slice(0, 2).map((r) => r.partner), ["Bot34", "Bot33"]);
  assert.equal(recalled.relations[0]?.score, 30, "the newest note of a partner wins");
  assert.equal(recalled.skipped, 1);
});

test("recall reads an old relation note", () => {
  const { score: _score, scoredAt: _scoredAt, ledger: _ledger, requests: _requests, lastHurt: _lastHurt, ...old } = { ...relationOf("Theo", 5), feeling: -2, word: "wary", why: "he cheated" };
  const recalled = recall([`brain memory: relation:Theo ${JSON.stringify({ kind: "relation", relation: old })}`], LIMITS);
  assert.equal(recalled.skipped, 0);
  assert.equal(recalled.relations[0]?.score, -60);
  assert.equal(recalled.relations[0]?.ledger[0]?.kind, "earlier");
});

test("the plain roles of a house from a list of blocks survive a restart in both envelopes", () => {
  const plainRoles = ["foundation", "floor", "wall", "pillar", "trim", "roof"] as const;
  const house = { size: "small" as const, style: "rustic", door: { x: 0, y: 64, z: 2 }, facing: "north" as const, materials: { window: "air" }, plainRoles: [...plainRoles] };
  const place = { name: "my house", detail: "", own: true, house };
  assert.deepEqual(recall([memoryNote({ kind: "place", place }).context], LIMITS).places, [place]);
  const unfinished = { kind: "small rustic house", site: { door: house.door, facing: house.facing }, part: 1, materials: house.materials, plainRoles: [...plainRoles] };
  assert.deepEqual(recall([memoryNote({ kind: "unfinished_house", house: unfinished }).context], LIMITS).unfinished, unfinished);
});

test("persisted house shapes round-trip in both envelopes, accepting one-character names and rejecting empty ones", () => {
  for (const value of ["", "a", "oak_stairs"]) for (const kind of ["place", "unfinished_house"] as const) {
    const shapes = { roof: { stairs: value, slab: "oak_slab" } };
    const house = { size: "small" as const, style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north" as const, materials: { roof: "oak_planks" }, shapes };
    const place = { name: "my house", detail: "", house };
    const unfinished = { kind: "small medieval house", site: { door: house.door, facing: house.facing }, part: 0, materials: house.materials, shapes };
    const note = kind === "place" ? memoryNote({ kind, place }) : memoryNote({ kind, house: unfinished });
    const recalled = recall([note.context], LIMITS);
    assert.deepEqual(kind === "place" ? recalled.places : recalled.unfinished, value === "" ? kind === "place" ? [] : null : kind === "place" ? [place] : unfinished, `${kind} shape=${JSON.stringify(value)}`);
  }
});

test("a shelter note says the hole in a sentence and in data, and never reaches the memory a prompt is built from", () => {
  const hole = { x: 0, y: 64, z: 0, depth: 3, roofed: true, at: "2026-11-07T21:04:00.000Z" };
  const { note, context } = memoryNote({ kind: "shelter", hole });
  assert.equal(note, "I dug in at 0 64 0, 3 deep, roofed (2026-11-07T21:04:00.000Z).");
  assert.equal(context, `brain memory: shelter ${JSON.stringify({ kind: "shelter", hole })}`);
  const recalled = recall([context], LIMITS);
  assert.deepEqual([recalled.places, recalled.lately, recalled.farms, recalled.times, recalled.unfinished], [[], [], [], [], null]);
  assert.doesNotMatch(recallQuery("Ayla", LIMITS), /shelter/u);
});

test("a village_unlit note says its spots in a sentence and in data, and never reaches the memory a prompt is built from (plan 2026-12-23-collab-s5-walls Task 2)", () => {
  const memory = { kind: "village_unlit" as const, spots: [{ x: 4, y: 64, z: 2 }], noPlace: [{ x: 0, y: 64, z: 0 }, { x: 6, y: 64, z: 0 }], at: "2026-12-24T09:00:00.000Z" };
  const { note, context } = memoryNote(memory);
  assert.equal(note, "Unlit ground in my village: 1 spots for a torch, 2 points with no place for one.");
  assert.equal(context, `brain memory: village_unlit ${JSON.stringify(memory)}`);
  const recalled = recall([context], LIMITS);
  assert.deepEqual([recalled.places, recalled.lately, recalled.farms, recalled.times, recalled.unfinished], [[], [], [], [], null]);
  assert.doesNotMatch(recallQuery("Ayla", LIMITS), /village_unlit/u);
});

test("all but the newest shelter note are found to forget, whatever other notes lie between", () => {
  const row = (id: number, x: number) => [id, memoryNote({ kind: "shelter", hole: { x, y: 64, z: 0, depth: 3, roofed: true, at: "2026-11-07T21:04:00.000Z" } }).context] as const;
  const rows = [row(9, 3), [8, "not a memory"], row(7, 2), row(4, 1)];
  assert.deepEqual(staleShelterNotes(rows), [7, 4]);
  assert.deepEqual(staleShelterNotes([row(1, 0)]), []);
  assert.match(shelterNotesQuery("Ayla"), /bot_id = 'Ayla' AND substr\(context, 1, \d+\) = 'brain memory: shelter ' ORDER BY note_id DESC/u);
});

test("a restart recalls the newest shelter note's hole; no note, or a broken newest one, recalls none", () => {
  const hole = { x: 0, y: 64, z: 0, depth: 3, roofed: true, at: "2026-12-22T10:00:00.000Z" };
  const older = memoryNote({ kind: "shelter", hole: { ...hole, x: 9 } }).context;
  assert.deepEqual(recallShelter([[7, memoryNote({ kind: "shelter", hole }).context], [4, older]]), hole);
  assert.equal(recallShelter([]), null);
  assert.equal(recallShelter([[7, "brain memory: shelter {broken"], [4, older]]), null);
});

test("the most wall cells one note holds are read back beside the shelter from the real store, with no other memory cut", (t) => {
  const data = temporaryBotData({ botId: "Ayla", closeAfter: t });
  const cells = Array.from({ length: WALL_BUILT_MAX_CELLS }, (_, i) => ({ x: -29_000_000 + i, y: -64, z: -29_000_000, block: i % 2 === 0 ? "cobbled_deepslate" : "oak_fence_gate" }));
  const hole = { x: 0, y: 64, z: 0, depth: 3, roofed: true, at: "2026-12-22T10:00:00.000Z" };
  const older = memoryNote({ kind: "village_built", cells: cells.slice(0, 1) });
  const newest = memoryNote({ kind: "village_built", cells });
  assert.equal(newest.note, `I placed ${WALL_BUILT_MAX_CELLS} blocks of my village wall.`);
  data.transaction((database) => {
    const insert = database.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES ('Ayla', 'memory', ?, '2026-12-25T00:00:00.000Z', 'overworld', 0, 64, 0, NULL)");
    for (const context of [older.context, memoryNote({ kind: "shelter", hole }).context, newest.context]) insert.run(context);
  });
  const read = (sql: string) => data.transaction((database) => database.prepare(sql).all()).map((row) => Object.values(row) as (string | number)[]);
  const rows = read(wallCellsQuery("Ayla"));
  assert.equal(rows.length, 1, "the newest wall note alone");
  assert.ok(Buffer.byteLength(JSON.stringify({ columns: ["note_id", "context"], rows, returnedRows: 1, truncated: false }), "utf8") <= QUERY_BOT_DATA_MAX_RESULT_BYTES);
  assert.deepEqual(recallShelter(read(shelterNotesQuery("Ayla"))), hole);
  const byCell = (a: { x: number }, b: { x: number }) => a.x - b.x;
  assert.deepEqual([...recallWallBuilt(rows)].sort(byCell), cells);
  assert.deepEqual(recallWallBuilt([]), []);
  assert.deepEqual(recallWallBuilt([[1, "brain memory: village_built {broken"]]), []);
  assert.doesNotMatch(recallQuery("Ayla", LIMITS), /village_built/u, "a long note never cuts the other memories short");
});

test("this bot's wall-cells notes are listed by id from the real store, however long, and all but the newest are found to forget", (t) => {
  const data = temporaryBotData({ botId: "Ayla", closeAfter: t });
  const cells = Array.from({ length: WALL_BUILT_MAX_CELLS }, (_, i) => ({ x: -29_000_000 + i, y: -64, z: -29_000_000, block: "cobbled_deepslate" }));
  const built = memoryNote({ kind: "village_built", cells }).context;
  data.transaction((database) => {
    const insert = database.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES (?, 'memory', ?, '2026-12-25T00:00:00.000Z', 'overworld', 0, 64, 0, NULL)");
    insert.run("Ayla", built);
    insert.run("Ayla", memoryNote({ kind: "combat_stance", name: "balanced" }).context);
    insert.run("Theo", built);
    insert.run("Ayla", built);
    insert.run("Ayla", built);
  });
  const rows = data.transaction((database) => database.prepare(wallBuiltNotesQuery("Ayla")).all()).map((row) => Object.values(row) as (string | number)[]);
  assert.deepEqual(rows.map((row) => row[0]), [5, 4, 1]);
  // Every row is in the answer: the store's cap drops whole rows past it, and three of these notes are over it.
  assert.ok(Buffer.byteLength(JSON.stringify(rows), "utf8") < 1024);
  assert.deepEqual(staleWallBuiltNotes(rows), [4, 1]);
});

test("no or one wall-cells note leaves nothing to forget, and a row of another kind is never listed", () => {
  const built = memoryNote({ kind: "village_built", cells: [{ x: 0, y: 64, z: 0, block: "cobblestone" }] }).context;
  const other = memoryNote({ kind: "combat_stance", name: "balanced" }).context;
  assert.deepEqual(staleWallBuiltNotes([]), []);
  assert.deepEqual(staleWallBuiltNotes([[3, other], [2, built]]), []);
  assert.deepEqual(staleWallBuiltNotes([[3, built], [2, other], [1, built]]), [1]);
});

test("a chosen combat stance is remembered as a sentence and as data the brain reads back", () => {
  const { note, context } = memoryNote({ kind: "combat_stance", name: "defend_and_run" });
  assert.equal(note, "I chose combat stance defend_and_run.");
  assert.equal(context, `brain memory: combat_stance ${JSON.stringify({ kind: "combat_stance", name: "defend_and_run" })}`);
  assert.equal(recall([context], LIMITS).combatStance, "defend_and_run");
  assert.match(recallQuery("Ayla", LIMITS), /brain memory: combat_stance ' ORDER BY note_id DESC LIMIT 1\)/u);
  // The latest wins: the query returns newest first.
  const older = memoryNote({ kind: "combat_stance", name: "balanced" }).context;
  const newer = memoryNote({ kind: "combat_stance", name: "defend_and_run" }).context;
  assert.equal(recall([newer, older], LIMITS).combatStance, "defend_and_run");
  assert.equal(recall([], LIMITS).combatStance, null);
});

test("a corrupt combat stance note is skipped and leaves the other memories intact", () => {
  const corrupt = [
    'brain memory: combat_stance {"kind":"combat_stance","name":""}',
    "brain memory: combat_stance {not json",
  ];
  const farmContext = memoryNote({ kind: "farm", farm: farm() }).context;
  const placeContext = memoryNote({ kind: "place", place: { name: "the lake", detail: "north of spawn" } }).context;
  const house = { kind: "small medieval house", site: { door: { x: 1, y: 64, z: 2 }, facing: "north" as const }, part: 2 };
  const houseContext = memoryNote({ kind: "unfinished_house", house }).context;
  const time = { activity: "farming" as const, ended: "2026-10-03T12:00:00.000Z", minutes: 2.5 };
  const timeContext = memoryNote({ kind: "activity_time", time }).context;
  const recalled = recall([...corrupt, farmContext, placeContext, houseContext, timeContext], LIMITS);
  assert.equal(recalled.combatStance, null);
  assert.deepEqual(recalled.farms, [farm()]);
  assert.deepEqual(recalled.places, [{ name: "the lake", detail: "north of spawn" }]);
  assert.deepEqual(recalled.unfinished, house);
  assert.deepEqual(recalled.times, [time]);
});

const SHEARS_ON_SHEEP = { animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 3 }] };
const USE_LIMITS = { ...LIMITS, animalUses: 4 };

test("what a use gave is a sentence and data the brain reads back, the newest per animal and item, oldest first (plan 2026-12-14-animal-farm-shearing f4)", () => {
  const first = memoryNote({ kind: "animal_use", ...SHEARS_ON_SHEEP });
  assert.equal(first.note, "I used shears on sheep and got 3 white_wool.");
  const newer = memoryNote({ kind: "animal_use", ...SHEARS_ON_SHEEP, gained: [{ item: "white_wool", count: 2 }, { item: "mutton", count: 1 }] });
  const milk = memoryNote({ kind: "animal_use", animal: "cow", item: "bucket", gained: [{ item: "milk_bucket", count: 1 }] });
  assert.deepEqual(recall([milk.context, newer.context, first.context], USE_LIMITS).animalUses, [
    { animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 2 }, { item: "mutton", count: 1 }] },
    { animal: "cow", item: "bucket", gained: [{ item: "milk_bucket", count: 1 }] },
  ]);
  assert.equal(recall([milk.context, newer.context, first.context], { ...USE_LIMITS, animalUses: 1 }).animalUses.length, 1, "at most the limit");
  assert.deepEqual(recall([first.context], LIMITS).animalUses, [], "no limit given: none read");
});

test("the recall query reads the animal use notes, and a use with no gain or a corrupt one is skipped", () => {
  assert.match(recallQuery("Ayla", USE_LIMITS), /brain memory: animal_use /u);
  assert.doesNotMatch(recallQuery("Ayla", LIMITS), /animal_use/u, "no limit given: not asked");
  const corrupt = ['brain memory: animal_use {"kind":"animal_use","animal":"sheep","item":"shears","gained":[{"item":"white_wool","count":0}]}', "brain memory: animal_use {not json", 'brain memory: animal_use {"kind":"animal_use","animal":"","item":"shears","gained":[]}'];
  assert.deepEqual(recall([...corrupt, memoryNote({ kind: "animal_use", ...SHEARS_ON_SHEEP }).context], USE_LIMITS).animalUses, [SHEARS_ON_SHEEP]);
});

const PEN: KnownPen = { state: "ready", box: { min: { x: -2, y: 63, z: -5 }, max: { x: 2, y: 65, z: -1 } }, gate: { x: 0, y: 64, z: -1 }, facing: "north", size: 3, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: { x: 0, y: 64, z: 0 }, regionId: 7 };

test("the pen note round trips: the newest note of a restart is the pen, a null note is none (plan 2026-12-14-animal-farm-pen a6)", () => {
  const note = (pen: KnownPen | null) => memoryNote({ kind: "pen", pen }).context;
  const censused: KnownPen = { ...PEN, census: { seenAt: "t1", changedAt: "t1", animals: [{ name: "cow", adults: 2, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 } };
  assert.deepEqual(recall([note(censused)], LIMITS).pens, [censused]);
  assert.deepEqual(recall([note(PEN), note({ ...PEN, state: "building" })], LIMITS).pens, [PEN]);
  assert.deepEqual(recall([note(null), note(PEN)], LIMITS).pens, [], "a released pen note: no pen");
  assert.deepEqual(recall([], LIMITS).pens, []);
  assert.deepEqual(recall(["brain memory: pen {\"kind\":\"pen\",\"pen\":{\"state\":\"half\"}}"], LIMITS).pens, [], "a note that does not parse is skipped");
  assert.ok(recallQuery("Ayla", LIMITS).includes("brain memory: pen "));
  assert.match(memoryNote({ kind: "pen", pen: PEN }).note, /size 3 pen, gate 0 64 -1.*built/u);
});

const COW: KnownPen = { ...PEN, gate: { x: 6, y: 64, z: -1 }, animal: "cow" };

test("a pens note holds every pen; the first pens or pen note of a restart sets them, a pens note that does not parse is skipped (plan 2026-12-21-several-pens D1)", () => {
  const one = memoryNote({ kind: "pen", pen: PEN }).context;
  const two = memoryNote({ kind: "pens", pens: [PEN, COW] }).context;
  assert.deepEqual(recall([two, one], LIMITS).pens, [PEN, COW], "the pens note is newer");
  assert.deepEqual(recall([memoryNote({ kind: "pen", pen: COW }).context, two], LIMITS).pens, [COW], "a pen note newer than a pens note: that one pen");
  assert.deepEqual(recall([memoryNote({ kind: "pens", pens: [] }).context, one], LIMITS).pens, [], "a pens note of none is newer: no pen");
  const broken = 'brain memory: pens {"kind":"pens","pens":[{"state":"half"}]}';
  assert.deepEqual(recall([broken, two, one], LIMITS).pens, [PEN, COW], "a pens note that does not parse is skipped");
  assert.ok(recallQuery("Ayla", LIMITS).includes("= 'brain memory: pens ' ORDER BY note_id DESC LIMIT 2)"));
  assert.ok(recallQuery("Ayla", LIMITS).includes("= 'brain memory: pen ' ORDER BY note_id DESC LIMIT 1)"));
});

test("a pens note keeps each pen's animal, and a pen without one has no animal key (plan 2026-12-21-several-pens D1)", () => {
  const pens = [PEN, COW];
  const read = recall([memoryNote({ kind: "pens", pens }).context], LIMITS).pens;
  assert.deepEqual(read, pens);
  assert.equal("animal" in read[0]!, false);
  assert.equal(read[1]?.animal, "cow");
});

test("the text of a pens note names each pen, and none for an empty list (plan 2026-12-21-several-pens D1)", () => {
  assert.equal(memoryNote({ kind: "pens", pens: [PEN, COW] }).note, "My size 3 pen, gate 0 64 -1 facing north, is built (t0). My size 3 cow pen, gate 6 64 -1 facing north, is built (t0).");
  assert.equal(memoryNote({ kind: "pens", pens: [] }).note, "I have no pen any more.");
});

test("the last bring reads back with the note, an older note has none, and a note whose bring does not parse is skipped (plan 2026-12-14-animal-farm-capture b6)", () => {
  const brought: KnownPen = { ...PEN, gates: 2, lastBrought: { animal: "cow", inside: 2, lost: 1, at: "2026-12-19T10:00:00.000Z" } };
  const note = (pen: KnownPen | null) => memoryNote({ kind: "pen", pen }).context;
  assert.deepEqual(recall([note(brought)], LIMITS).pens, [brought]);
  assert.equal(recall([note(PEN)], LIMITS).pens[0]?.lastBrought, undefined, "an older note has no lastBrought");
  const broken = note(brought).replace('"inside":2', '"inside":-1');
  assert.deepEqual(recall([broken, note(PEN)], LIMITS).pens, [PEN], "a negative count is not a note: the newest note that parses wins");
});

test("a two-gate pen note reads back with gates 2, an old note reads gates absent, and the text says two gates (plan 2026-12-19 animal-farm-capture-a2 b0)", () => {
  const TWO: KnownPen = { ...PEN, gates: 2 };
  const note = (pen: KnownPen | null) => memoryNote({ kind: "pen", pen }).context;
  assert.deepEqual(recall([note(TWO)], LIMITS).pens, [TWO]);
  assert.equal(recall([note(PEN)], LIMITS).pens[0]?.gates, undefined, "an old note has no gates");
  assert.match(memoryNote({ kind: "pen", pen: TWO }).note, /size 3 pen, two gates from 0 64 -1 facing north, is built/u);
  assert.match(memoryNote({ kind: "pen", pen: { ...TWO, state: "building" } }).note, /is being built/u);
});

test("a restart reads back a remembered free house as free, and the places note's free houses and ends (plan collab-s3-warehouse T10)", () => {
  const door = { x: 1, y: 64, z: 2 };
  const place = { name: "a free house", detail: "a house", house: { size: "small" as const, style: "medieval", door, facing: "north" as const, materials: {}, owner: "Ayla", dimension: "overworld", as: "free" as const } };
  assert.deepEqual(recall([memoryNote({ kind: "place", place }).context], LIMITS).places, [place]);
  const house = { builder: "Ayla", door, facing: "north" as const, min: door, max: door, template: "medieval-small", size: "small" as const, style: "medieval", materials: { roof: "oak_planks" }, shapes: { roof: { stairs: "oak_stairs" } }, plainRoles: ["wall" as const], dimension: "overworld" };
  const free = { houses: [house], ended: [{ ended: { x: 9, y: 64, z: 9 }, builder: "Theo" }] };
  const written = memoryNote({ kind: "village_places", warehouse: null, free: free.houses, freeEnded: free.ended });
  assert.deepEqual(recall([written.context], LIMITS).villageFree, free);
  assert.match(written.note, /I know of 1 free house: Ayla's at x=1 y=64 z=2/u);
  assert.deepEqual(recall([], LIMITS).villageFree, { houses: [], ended: [] });
});

test("an unfinished house keeps its \"as\", and the note it replaced keeps its own, through a restart (plan collab-s3-warehouse T4)", () => {
  const site = { door: { x: 1, y: 64, z: 2 }, facing: "north" as const };
  const home = { kind: "small medieval house", site, part: 1 };
  for (const house of [{ ...home, as: "warehouse" as const, previous: { ...home, as: "free" as const } }, { ...home, as: "free" as const, previous: home }, home]) {
    assert.deepEqual(recall([memoryNote({ kind: "unfinished_house", house }).context], LIMITS).unfinished, house);
  }
});
