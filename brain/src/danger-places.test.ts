import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  dangerAt,
  dangerClause,
  DANGER_REFRESH_MS,
  DEATH_PLACE_RADIUS,
  dangerQuery,
  DangerStore,
  parseDangers,
  type Danger,
} from "./danger-places.ts";
import { DEATH_PLACE_RADIUS as DEATH_PLACES_RADIUS } from "./death-places.ts";
import { McpBotRuntime, type ToolClient } from "./runtime-client.ts";

const NOW = Date.parse("2026-12-28T18:00:00.000Z");
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();
const OVERWORLD = "overworld";
const HERE = { x: 0, z: 0 };

type Row = readonly (string | number | null)[];

/** One `player_death` row: a death at (x, 64, z) with the hostile groups of its place. */
function deathRow(minutesAgo: number, x: number, z: number, hostiles: readonly [string, number][] = [], dimension = OVERWORLD): Row {
  const place = { inCave: false, surfaceY: 63, hostiles: hostiles.map(([name, count]) => ({ name, count, nearest: 1.5 })) };
  const payload = { dimension, position: { x, y: 64, z }, cause: "slain", worldAge: 1, context: { place } };
  return ["player_death", at(minutesAgo), JSON.stringify(payload)];
}

interface Contact { readonly id: number; readonly name: string; readonly x: number; readonly z: number; readonly distance: number; readonly observed?: boolean }

/** The outcome payload of one hostile_reflex settlement: the threats, the decision's contacts and their damage sources. */
function hurtPayload(healthBefore: number, healthAfter: number, contacts: readonly Contact[]): Record<string, unknown> {
  const position = (contact: Contact) => ({ x: contact.x, y: 64, z: contact.z });
  return {
    kind: "outcome",
    source: "hostile_reflex",
    evidence: {
      response: "fight",
      decision: {
        selection: {
          inputs: {
            contacts: contacts.map((contact) => ({ id: contact.id, name: contact.name, position: position(contact), distance: contact.distance })),
            assessment: { contacts: contacts.map((contact) => ({ id: contact.id, damageSource: contact.observed ? "observed" : "attribute" })) },
          },
        },
      },
      outcome: {
        response: "fight",
        outcome: "disengaged",
        healthBefore,
        healthAfter,
        threats: contacts.map((contact) => ({ id: contact.id, name: contact.name, position: position(contact), distance: contact.distance })),
      },
    },
  };
}

/** One hostile_reflex `survival_outcome` row. */
function hurtRow(minutesAgo: number, healthBefore: number, healthAfter: number, contacts: readonly Contact[]): Row {
  return ["survival_outcome", at(minutesAgo), JSON.stringify(hurtPayload(healthBefore, healthAfter, contacts))];
}

/** The danger a death or hurt row reads as, parsed alone. */
function parseOne(row: Row): Danger | undefined {
  return parseDangers([row])[0];
}

// The rows a query returns: the three parse cases, a bad row and a newest-first order.
test("a death row reads its position, its dimension and its place's hostiles by name and count", () => {
  const danger = parseOne(deathRow(12, 473, -1746, [["drowned", 7]], "the_nether"));
  assert.deepEqual(danger, {
    dimension: "the_nether",
    position: { x: 473, y: 64, z: -1746 },
    at: at(12),
    died: true,
    reach: DEATH_PLACE_RADIUS,
    threats: [{ name: "drowned", count: 7 }],
  });
});

test("a hurt outcome with less health reads its nearest threat as the attacker, with no dimension", () => {
  const danger = parseOne(hurtRow(3, 14, 9, [
    { id: 1, name: "pillager", x: 10, z: 4, distance: 9 },
    { id: 2, name: "zombie", x: -3, z: 2, distance: 3 },
  ]));
  assert.deepEqual(danger, {
    dimension: null,
    position: { x: -3, y: 64, z: 2 },
    at: at(3),
    died: false,
    reach: DEATH_PLACE_RADIUS,
    threats: [{ name: "zombie", count: 1 }],
  });
});

test("an outcome with equal health counts as a hurt when a contact's damage was observed, at that contact's place", () => {
  const danger = parseOne(hurtRow(5, 12, 12, [
    { id: 7, name: "pillager", x: 4, z: 9, distance: 10 },
    { id: 8, name: "zombie", x: 1, z: 1, distance: 2, observed: true },
  ]));
  assert.deepEqual(danger?.threats, [{ name: "zombie", count: 1 }]);
  assert.deepEqual(danger?.position, { x: 1, y: 64, z: 1 });
});

test("a row the parser cannot read is skipped and the good rows are kept, newest first", () => {
  const rows: Row[] = [
    deathRow(20, 0, 0, [["zombie", 1]]),
    ["player_death", at(10), JSON.stringify({ dimension: OVERWORLD })],
    ["survival_outcome", at(9), "not json"],
    ["player_death", "not a time", JSON.stringify({ dimension: OVERWORLD, position: { x: 0, y: 64, z: 0 } })],
    deathRow(4, 2, 2, []),
  ];
  assert.deepEqual(parseDangers(rows).map((danger) => danger.at), [at(4), at(20)]);
});

test("the query reads only this bot's deaths and hurts, and a newer run of other outcomes never pushes an older hurt out of its limit", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, event_type TEXT NOT NULL, observed_at TEXT NOT NULL, summary TEXT NOT NULL, payload_json TEXT NOT NULL)`);
  const insert = database.prepare("INSERT INTO events (bot_id, event_type, observed_at, summary, payload_json) VALUES (?, ?, ?, 'x', ?)");
  const [type, observedAt, payload] = hurtRow(30, 10, 4, [{ id: 1, name: "zombie", x: 0, z: 0, distance: 2 }]);
  insert.run("Ayla", type, observedAt, payload);
  const [otherType, otherAt, otherPayload] = deathRow(1, 0, 0);
  insert.run("Bo", otherType, otherAt, otherPayload);
  for (let index = 0; index < 45; index++) {
    insert.run("Ayla", "survival_outcome", at(20), JSON.stringify({ kind: "outcome", source: "hunger_reflex", evidence: {} }));
  }
  assert.deepEqual(parseDangers(runQuery(database, "Ayla")).map((danger) => danger.at), [at(30)]);
});

test("a username's quote is doubled in the query, so the query stays one statement", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, event_type TEXT NOT NULL, observed_at TEXT NOT NULL, summary TEXT NOT NULL, payload_json TEXT NOT NULL)`);
  database.prepare("INSERT INTO events (bot_id, event_type, observed_at, summary, payload_json) VALUES (?, 'player_death', ?, 'x', ?)").run("o'brien", at(2), JSON.stringify({ dimension: OVERWORLD, position: { x: 0, y: 64, z: 0 } }));
  assert.equal(parseDangers(runQuery(database, "o'brien")).length, 1);
});

/** An events table as the bot's database has it; rows are added with `addRow`. */
function eventsDatabase(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, event_type TEXT NOT NULL, observed_at TEXT NOT NULL, summary TEXT NOT NULL, payload_json TEXT NOT NULL)`);
  return database;
}

function addRow(database: DatabaseSync, bot: string, [type, observedAt, payload]: Row): void {
  database.prepare("INSERT INTO events (bot_id, event_type, observed_at, summary, payload_json) VALUES (?, ?, ?, 'x', ?)").run(bot, type, observedAt, payload);
}

test("an equal-health outcome is a danger only through an observed contact; a health drop with no observed contact still is one", () => {
  const database = eventsDatabase();
  addRow(database, "Ayla", hurtRow(5, 12, 12, [{ id: 8, name: "zombie", x: 1, z: 1, distance: 2, observed: true }]));
  addRow(database, "Ayla", hurtRow(6, 12, 12, [{ id: 7, name: "pillager", x: 4, z: 9, distance: 10 }]));
  addRow(database, "Ayla", hurtRow(7, 14, 9, [{ id: 9, name: "skeleton", x: 2, z: 2, distance: 3 }]));
  assert.deepEqual(parseDangers(runQuery(database, "Ayla")).map((danger) => danger.at), [at(5), at(7)]);
});

test("the query's reply stays under the 64 KB cap with 40 deaths and 40 worst-size hurts, and all 80 read back", () => {
  const database = eventsDatabase();
  for (let index = 0; index < 40; index++) addRow(database, "Ayla", deathRow(index + 1, index, 0, [["drowned", 7], ["zombie", 3], ["skeleton", 2]]));
  for (let index = 0; index < 40; index++) {
    // The worst real shape (the backup's 20 bots, 2026-12-28): 3 observed attackers at most, 16 contacts in all, and a
    // trace that makes the raw row 6.5 to 25 KB. The reply is 23.9 KB at worst, the median 1.5 KB.
    const contacts = Array.from({ length: 16 }, (_, id): Contact => ({ id, name: id < 3 ? "wither skeleton" : "zombie", x: id, z: index, distance: id + 1, observed: id < 3 }));
    const payload = hurtPayload(14, 9, contacts);
    (payload.evidence as Record<string, unknown>).trace = "t".repeat(12_000);
    addRow(database, "Ayla", ["survival_outcome", at(index + 1), JSON.stringify(payload)]);
  }
  const rows = runQuery(database, "Ayla");
  assert.equal(parseDangers(rows).length, 80, "every row reads back");
  // The reply counts the rows' JSON in bytes (src/bot-data/operations/queries.ts `serializedBytes`), capped at 64 KB (query-result.ts).
  assert.ok(Buffer.byteLength(JSON.stringify(rows), "utf8") < 64 * 1024, `${Buffer.byteLength(JSON.stringify(rows), "utf8")} bytes`);
});

/** Runs the danger query on a test table: each row as its values in column order, as the runtime's reply gives them. */
function runQuery(database: DatabaseSync, username: string): Row[] {
  // The query selects only text columns (type, time, payload), so each cell is a string.
  return (database.prepare(dangerQuery(username)).all() as Record<string, string>[]).map((row) => Object.values(row));
}

// The clause's words for each record kind, exactly; a death lists at most two hostile groups, a third is dropped.
test("the clause names each record's words: a hurt by one attacker or by two groups, a death with its hostiles, none, or three groups with two named", () => {
  const cases: [string, Row, string][] = [
    ["a hurt by one attacker", hurtRow(3, 14, 9, [{ id: 1, name: "pillager", x: 0, z: 0, distance: 2 }]), ", where a pillager hurt you 3 min ago"],
    ["a hurt by two groups", hurtRow(3, 14, 9, [
      { id: 1, name: "pillager", x: 1, z: 0, distance: 2, observed: true },
      { id: 2, name: "pillager", x: 2, z: 0, distance: 3, observed: true },
      { id: 3, name: "zombie", x: 0, z: 1, distance: 1, observed: true },
    ]), ", where pillagers and a zombie hurt you 3 min ago"],
    ["a death with hostiles", deathRow(12, 3, 4, [["drowned", 7]]), ", where you died 12 min ago (drowned x7 there)"],
    ["a death with none", deathRow(12, 3, 4, []), ", where you died 12 min ago"],
    ["a death with three groups", deathRow(12, 0, 0, [["drowned", 12], ["zombie", 12], ["skeleton", 3]]), ", where you died 12 min ago (drowned x12, zombie x12 there)"],
  ];
  for (const [kind, row, clause] of cases) assert.equal(dangerClause(parseDangers([row]), HERE, OVERWORLD, NOW), clause, kind);
});

test("a record 16 blocks away matches and one 17 blocks away does not, a diagonal past 16 does not either", () => {
  assert.equal(DEATH_PLACE_RADIUS, DEATH_PLACES_RADIUS);
  const edge = parseDangers([deathRow(2, 16, 0, [])]);
  assert.match(dangerClause(edge, HERE, OVERWORLD, NOW), /where you died/u);
  assert.equal(dangerClause(parseDangers([deathRow(2, 17, 0, [])]), HERE, OVERWORLD, NOW), "");
  assert.equal(dangerClause(parseDangers([deathRow(2, 12, 12, [])]), HERE, OVERWORLD, NOW), "");
});

test("the newest record wins, and a death beats a hurt of its own minute", () => {
  const older = deathRow(10, 0, 0, [["zombie", 1]]);
  const newerHurt = hurtRow(4, 14, 9, [{ id: 1, name: "pillager", x: 0, z: 0, distance: 2 }]);
  assert.equal(dangerClause(parseDangers([older, newerHurt]), HERE, OVERWORLD, NOW), ", where a pillager hurt you 4 min ago");
  // 4.5 and 4.2 minutes ago are both minute 4: the death is older than the hurt, yet it speaks.
  const sameMinuteDeath = deathRow(4.5, 0, 0, [["drowned", 2]]);
  const laterHurt = hurtRow(4.2, 14, 9, [{ id: 1, name: "pillager", x: 0, z: 0, distance: 2 }]);
  assert.equal(dangerClause(parseDangers([sameMinuteDeath, laterHurt]), HERE, OVERWORLD, NOW), ", where you died 4 min ago (drowned x2 there)");
});

test("a hurt reaches as far as its farthest attacker: a place 25 blocks from a hurt from 30 blocks away warns, one 35 away does not", () => {
  const dangers = parseDangers([hurtRow(3, 14, 9, [{ id: 1, name: "pillager", x: 30, z: 0, distance: 30 }])]);
  assert.match(dangerClause(dangers, { x: 5, z: 0 }, OVERWORLD, NOW), /where a pillager hurt you 3 min ago/u);
  assert.equal(dangerClause(dangers, { x: -5, z: 0 }, OVERWORLD, NOW), "");
});

test("the reach is the farthest attacker's, not the nearest's: a place 22 blocks from a close zombie still warns when a pillager shot from 30", () => {
  const dangers = parseDangers([hurtRow(3, 14, 9, [
    { id: 1, name: "pillager", x: 30, z: 0, distance: 30, observed: true },
    { id: 2, name: "zombie", x: 2, z: 0, distance: 2, observed: true },
  ])]);
  assert.equal(dangers[0]?.reach, 30);
  assert.match(dangerClause(dangers, { x: -20, z: 0 }, OVERWORLD, NOW), /hurt you 3 min ago/u);
  assert.equal(dangerClause(dangers, { x: -33, z: 0 }, OVERWORLD, NOW), "");
});

test("a hurt from 5 blocks keeps the 16-block reach: a place 16 blocks from it still warns", () => {
  const dangers = parseDangers([hurtRow(3, 14, 9, [{ id: 1, name: "zombie", x: 0, z: 0, distance: 5 }])]);
  assert.equal(dangers[0]?.reach, DEATH_PLACE_RADIUS);
  assert.match(dangerClause(dangers, { x: 16, z: 0 }, OVERWORLD, NOW), /where a zombie hurt you 3 min ago/u);
});

test("dangerAt returns the record the clause words: the newest, and a death of its minute before a hurt", () => {
  const newerHurt = hurtRow(4, 14, 9, [{ id: 1, name: "pillager", x: 0, z: 0, distance: 2 }]);
  assert.equal(dangerAt(parseDangers([deathRow(10, 0, 0, [["zombie", 1]]), newerHurt]), HERE, OVERWORLD, NOW)?.died, false);
  assert.equal(dangerAt(parseDangers([deathRow(4.5, 0, 0, [["drowned", 2]]), hurtRow(4.2, 14, 9, [{ id: 1, name: "pillager", x: 0, z: 0, distance: 2 }])]), HERE, OVERWORLD, NOW)?.died, true);
  // A death 5.1 minutes ago is minute 5, a hurt 4.9 minutes ago is minute 4: the hurt is newest and speaks.
  assert.equal(dangerAt(parseDangers([deathRow(5.1, 0, 0, [["drowned", 2]]), hurtRow(4.9, 14, 9, [{ id: 1, name: "pillager", x: 0, z: 0, distance: 2 }])]), HERE, OVERWORLD, NOW)?.died, false);
  assert.equal(dangerAt(parseDangers([newerHurt]), { x: 100, z: 0 }, OVERWORLD, NOW), undefined);
});

test("a death in another dimension does not match; a hurt has no dimension and matches any; the minecraft: prefix is the same dimension", () => {
  const nether = parseDangers([deathRow(2, 0, 0, [], "the_nether")]);
  assert.equal(dangerClause(nether, HERE, OVERWORLD, NOW), "");
  assert.equal(dangerClause(nether, HERE, "the_nether", NOW), ", where you died 2 min ago");
  assert.equal(dangerClause(parseDangers([deathRow(2, 0, 0, [], "minecraft:overworld")]), HERE, OVERWORLD, NOW), ", where you died 2 min ago");
  const hurt = parseDangers([hurtRow(2, 10, 4, [{ id: 1, name: "zombie", x: 0, z: 0, distance: 2 }])]);
  assert.equal(dangerClause(hurt, HERE, "the_nether", NOW), ", where a zombie hurt you 2 min ago");
});

// The store: one query per 10 s on the monotonic clock; a failed query keeps the old list.
const START = 5_000;

test("the store queries again after 10 s, and a failed query keeps the old list", async () => {
  const store = new DangerStore();
  let calls = 0;
  let failing = false;
  const query = async (): Promise<readonly Row[]> => {
    calls++;
    if (failing) throw new Error("query unavailable");
    return [deathRow(2, 0, 0, [["zombie", 1]])];
  };
  const first = await store.read("Ayla", query, START);
  assert.equal(first.length, 1);
  assert.equal(await store.read("Ayla", query, START + DANGER_REFRESH_MS - 1), first, "no new query before 10 s");
  assert.equal(calls, 1);
  failing = true;
  const kept = await store.read("Ayla", query, START + DANGER_REFRESH_MS);
  assert.equal(calls, 2);
  assert.deepEqual(kept, first, "a failed query keeps the old list");
});

test("the refresh clock is monotonic: a wall-clock step forward within 10 s does not force a read", async () => {
  const store = new DangerStore();
  let calls = 0;
  const query = async (): Promise<readonly Row[]> => {
    calls++;
    return [];
  };
  const wallNow = Date.now;
  try {
    await store.withDangers({ health: 20 }, "Ayla", query);
    Date.now = () => wallNow() + 3_600_000;
    await store.withDangers({ health: 20 }, "Ayla", query);
  } finally {
    Date.now = wallNow;
  }
  assert.equal(calls, 1, "the second read is served from the list it had");
});

// The runtime: status carries the dangers; a failed query leaves the status whole.
function statusClient(failQuery: boolean): ToolClient {
  const status = { structuredContent: { response: { format: "json", data: { result: { situation: { position: { x: 0, y: 64, z: 0 }, vitals: { health: 20, food: 20 }, inventory: { stacks: [] }, nearby: { players: [] } } } } } } };
  const rows = [deathRow(2, 0, 0, [["zombie", 1]])].map((row) => [...row]);
  return {
    callTool: async (call) => {
      if (call.name === "view_status") return status;
      if (failQuery) throw new Error("query unavailable");
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { rows } } } } } };
    },
    close: async () => {},
  };
}

test("status carries the dangers of this bot, and a failed danger query leaves the status whole with none", async () => {
  const snapshot = await McpBotRuntime.over(statusClient(false), "Ayla").status();
  assert.deepEqual(snapshot.dangers?.map((danger) => danger.threats), [[{ name: "zombie", count: 1 }]]);
  const failed = await McpBotRuntime.over(statusClient(true), "Ayla").status();
  assert.deepEqual(failed.dangers, []);
  assert.equal(failed.health, 20);
});
