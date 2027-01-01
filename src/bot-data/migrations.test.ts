import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { createNoteReadAction } from "../actions/note-read/index.js";
import { persistentBotData, persistentFile } from "../test-support/bot-data.js";
import { runMigrations, type MigrationStep } from "./migrations.js";
import { closeSqlDatabase, SQL_BOT_DATA_SCHEMA_VERSION } from "./sql-bot-data.js";

function userVersion(database: DatabaseSync): number {
  return Number((database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
}

/** A raw connection to a bot file, closed with the test's storage. */
function rawConnection(storage: ReturnType<typeof persistentBotData>, file: string): DatabaseSync {
  const database = new DatabaseSync(file);
  storage.alsoClose(() => {
    if (database.isOpen) closeSqlDatabase(database);
  });
  return database;
}

const migratedLines = (lines: string[]) => lines.filter((line) => line.includes('"event":"migrated"'));

/** Collects what the store writes to stderr until the test ends. */
function captureStderr(t: TestContext, lines: string[]): void {
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
}

const silent = { log: () => {} };

test("a new file reaches the newest version", (t) => {
  const storage = persistentBotData(t);
  const data = storage.open("fresh-world");

  assert.deepEqual(data.read("PRAGMA user_version"), [{ user_version: SQL_BOT_DATA_SCHEMA_VERSION }]);
  assert.deepEqual(data.read("SELECT value FROM sql_bot_data_metadata WHERE key = 'schema_version'"), [
    { value: String(SQL_BOT_DATA_SCHEMA_VERSION) },
  ]);
});

test("a file of today (user_version 0, old table shapes) migrates to version 1 then on, keeping its rows", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("legacy-world");
  const file = persistentFile(original);
  original.close();
  const legacy = rawConnection(storage, file);
  legacy.exec(`
    DROP TABLE event_read_state;
    CREATE TABLE notification_state (
      bot_id TEXT PRIMARY KEY,
      read_through_event_id INTEGER NOT NULL DEFAULT 0 CHECK (read_through_event_id >= 0),
      updated_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO notification_state VALUES ('Ayla', 7, '2026-09-12T00:00:00Z');
    DROP TABLE bot_status;
    CREATE TABLE bot_status (
      bot_id TEXT PRIMARY KEY, dimension TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL
    ) STRICT;
    DROP TABLE action_responses;
    CREATE TABLE action_responses (
      request_id INTEGER PRIMARY KEY, responded_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
      status TEXT NOT NULL CHECK(status IN ('succeeded','partial','failed','cancelled')),
      response_json TEXT NOT NULL CHECK(json_valid(response_json)),
      FOREIGN KEY(request_id) REFERENCES action_requests(request_id) ON DELETE CASCADE
    ) STRICT;
    INSERT INTO action_requests VALUES (1, 'Ayla', 'navigate', 'Intent', '2026-09-12T00:00:00Z', '{}');
    INSERT INTO action_responses VALUES (1, '2026-09-12T00:00:01Z', 12, 'succeeded', '{}');
    PRAGMA user_version = 0;`);
  legacy.close();

  const migrated = storage.open("legacy-world");

  assert.deepEqual(migrated.read("PRAGMA user_version"), [{ user_version: SQL_BOT_DATA_SCHEMA_VERSION }]);
  assert.deepEqual(migrated.read("SELECT bot_id, read_through_event_id FROM event_read_state"), [
    { bot_id: "Ayla", read_through_event_id: 7 },
  ]);
  assert.deepEqual(migrated.read("SELECT request_id, duration_ms FROM action_responses"), [{ request_id: 1, duration_ms: 12 }]);
  assert.ok(migrated.read("SELECT sql FROM sqlite_master WHERE name = 'action_responses'")[0]?.sql?.toString().includes("'accepted'"));
  assert.ok(migrated.read("SELECT name FROM pragma_table_info('bot_status')").some((column) => column.name === "time_of_day"));
  assert.equal(migrated.read("SELECT name FROM sqlite_master WHERE name = 'notification_state'").length, 0);
});

test("a file newer than the runtime is refused untouched", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("future-world");
  const file = persistentFile(original);
  original.close();
  const future = rawConnection(storage, file);
  future.exec("PRAGMA user_version = 99");
  future.close();
  const sha = () => createHash("sha256").update(readFileSync(file)).digest("hex");
  const before = sha();

  assert.throws(
    () => storage.open("future-world"),
    (error) =>
      error instanceof Error &&
      error.message.startsWith("[BOT_DATA_TOO_NEW]") &&
      error.message.includes("version 99") &&
      error.message.includes(`up to ${SQL_BOT_DATA_SCHEMA_VERSION}`),
  );
  assert.equal(sha(), before);
});

test("a failing step rolls back and the next open retries it", (t) => {
  const storage = persistentBotData(t);
  const database = rawConnection(storage, `${storage.root}/steps.sqlite`);
  const first: MigrationStep = { version: 1, name: "first", up: (db) => db.exec("CREATE TABLE a (x INTEGER)") };
  const failing: MigrationStep = {
    version: 2,
    name: "second",
    up: (db) => {
      db.exec("CREATE TABLE b (x INTEGER)");
      throw new Error("disk said no");
    },
  };
  assert.throws(
    () => runMigrations(database, [first, failing], silent, "steps.sqlite"),
    /^Error: \[BOT_DATA_MIGRATION_FAILED\] step 2 second: disk said no$/,
  );
  assert.equal(userVersion(database), 1);
  assert.equal(database.prepare("SELECT name FROM sqlite_master WHERE name = 'b'").all().length, 0);

  const fixed: MigrationStep = { version: 2, name: "second", up: (db) => db.exec("CREATE TABLE b (x INTEGER)") };
  runMigrations(database, [first, fixed], silent, "steps.sqlite");
  assert.equal(userVersion(database), 2);
  assert.equal(database.prepare("SELECT name FROM sqlite_master WHERE name = 'b'").all().length, 1);
});

test("a step another connection already ran is skipped", (t) => {
  const storage = persistentBotData(t);
  const file = `${storage.root}/shared-steps.sqlite`;
  const first: MigrationStep = { version: 1, name: "first", up: (db) => db.exec("CREATE TABLE a (x INTEGER)") };
  const ran: string[] = [];
  const second = (who: string): MigrationStep => ({ version: 2, name: "second", up: () => void ran.push(who) });
  const winner = rawConnection(storage, file);
  const loser = rawConnection(storage, file);
  runMigrations(loser, [first], silent, file);

  // The loser has read user_version 1 when the winner runs step 2 between its read and its lock.
  let interleaved = false;
  const loserSeenByRunner = new Proxy(loser, {
    get(target, property) {
      if (property === "exec") {
        return (sql: string) => {
          if (sql === "BEGIN IMMEDIATE" && !interleaved) {
            interleaved = true;
            runMigrations(winner, [first, second("winner")], silent, file);
          }
          return target.exec(sql);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  runMigrations(loserSeenByRunner, [first, second("loser")], silent, file);

  assert.ok(interleaved);
  assert.deepEqual(ran, ["winner"]);
  assert.equal(userVersion(loser), 2);
});

test("reopening a migrated file runs no step", (t) => {
  const storage = persistentBotData(t);
  const lines: string[] = [];
  captureStderr(t, lines);
  storage.open("reopen-world").close();
  assert.ok(migratedLines(lines).length >= 1, "the first open runs the baseline step");

  lines.length = 0;
  storage.open("reopen-world");

  assert.deepEqual(migratedLines(lines), []);
});

test("a file of the land-plot version (user_version 5) keeps its plots and reads every row as not village", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("plots-world");
  const file = persistentFile(original);
  original.close();
  const raw = rawConnection(storage, file);
  // the file as the land-plot step left it: its columns end at land_id, no village column
  const columns = raw.prepare("SELECT name FROM pragma_table_info('protected_regions')").all() as { name: string }[];
  if (columns.some((column) => column.name === "village")) raw.exec("ALTER TABLE protected_regions DROP COLUMN village");
  raw.exec(`
    INSERT INTO protected_regions (dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id,
      created_at, plot_kind, centre_x, centre_y, centre_z, land_id)
    VALUES ('overworld', -10, 60, -10, 10, 74, 10, 'Ayla', 'Ayla''s home', 'mine', 'Ayla', '2026-12-21T00:00:00Z', 'home', 0, 64, 0, NULL);
    PRAGMA user_version = 5;`);
  raw.close();

  const migrated = storage.open("plots-world");

  assert.deepEqual(migrated.read("PRAGMA user_version"), [{ user_version: SQL_BOT_DATA_SCHEMA_VERSION }]);
  assert.deepEqual(migrated.read("SELECT owner, plot_kind, centre_x, village FROM protected_regions"), [
    { owner: "Ayla", plot_kind: "home", centre_x: 0, village: 0 },
  ]);
});

test("a file of the village version (user_version 6) reads its rows as not seen and gets the release record", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("village-world");
  const file = persistentFile(original);
  original.close();
  const raw = rawConnection(storage, file);
  // the file as the village step left it: no seen column, no release record
  const columns = raw.prepare("SELECT name FROM pragma_table_info('protected_regions')").all() as { name: string }[];
  if (columns.some((column) => column.name === "seen")) raw.exec("ALTER TABLE protected_regions DROP COLUMN seen");
  raw.exec(`
    DROP TABLE IF EXISTS released_seen;
    INSERT INTO protected_regions (dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id,
      created_at, plot_kind, centre_x, centre_y, centre_z, land_id, village)
    VALUES ('overworld', -10, 60, -10, 10, 74, 10, 'Ayla', 'Ayla''s home', 'mine', 'Ayla', '2026-12-23T00:00:00Z', 'home', 0, 64, 0, NULL, 0);
    PRAGMA user_version = 6;`);
  raw.close();

  const migrated = storage.open("village-world");

  assert.deepEqual(migrated.read("PRAGMA user_version"), [{ user_version: SQL_BOT_DATA_SCHEMA_VERSION }]);
  assert.deepEqual(migrated.read("SELECT owner, plot_kind, seen FROM protected_regions"), [
    { owner: "Ayla", plot_kind: "home", seen: 0 },
  ]);
  assert.deepEqual(migrated.read("SELECT count(*) AS released FROM released_seen"), [{ released: 0 }]);
});

/** The two region tables as the seen version (user_version 7) has them: a plot_kind check without the warehouse kind. */
const REGION_TABLES_BEFORE_WAREHOUSE = `
  DROP TABLE protected_regions;
  DROP TABLE released_seen;
  CREATE TABLE protected_regions (
    region_id INTEGER PRIMARY KEY, dimension TEXT NOT NULL, min_x INTEGER NOT NULL, min_y INTEGER NOT NULL, min_z INTEGER NOT NULL,
    max_x INTEGER NOT NULL, max_y INTEGER NOT NULL, max_z INTEGER NOT NULL, owner TEXT NOT NULL, label TEXT NOT NULL,
    reason TEXT NOT NULL, created_by_bot_id TEXT NOT NULL, created_at TEXT NOT NULL,
    plot_kind TEXT CHECK (plot_kind IS NULL OR plot_kind IN ('home', 'farm', 'pen')),
    centre_x INTEGER, centre_y INTEGER, centre_z INTEGER, land_id INTEGER,
    village INTEGER NOT NULL DEFAULT 0 CHECK (village IN (0, 1)), seen INTEGER NOT NULL DEFAULT 0 CHECK (seen IN (0, 1)),
    CHECK (min_x <= max_x AND min_y <= max_y AND min_z <= max_z)
  ) STRICT;
  CREATE TABLE released_seen (
    released_id INTEGER PRIMARY KEY, dimension TEXT NOT NULL,
    plot_kind TEXT CHECK (plot_kind IS NULL OR plot_kind IN ('home', 'farm', 'pen')),
    centre_x INTEGER NOT NULL, centre_y INTEGER NOT NULL, centre_z INTEGER NOT NULL, owner TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX released_seen_key ON released_seen (dimension, COALESCE(plot_kind, ''), centre_x, centre_y, centre_z, owner);
`;

const PROTECTED_REGION_COLUMNS =
  "region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at, plot_kind, centre_x, centre_y, centre_z, land_id, village, seen";

test("the seen version keeps every home, farm, pen and village row with its id and the pen release, then accepts a warehouse row", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("warehouse-world");
  const file = persistentFile(original);
  original.close();
  const raw = rawConnection(storage, file);
  raw.exec(`${REGION_TABLES_BEFORE_WAREHOUSE}
    INSERT INTO protected_regions (${PROTECTED_REGION_COLUMNS}) VALUES
      (1, 'overworld', -10, 60, -10, 10, 74, 10, 'Ayla', 'Ayla''s home', 'mine', 'Ayla', '2026-12-23T00:00:00Z', 'home', 0, 64, 0, NULL, 0, 0),
      (2, 'overworld', 11, 60, -6, 23, 74, 6, 'Ayla', 'Ayla''s farm', 'mine', 'Ayla', '2026-12-23T00:00:00Z', 'farm', 17, 64, 0, 1, 0, 1),
      (3, 'overworld', -7, 60, -25, 7, 74, -11, 'Ayla', 'Ayla''s pen', 'mine', 'Ayla', '2026-12-23T00:00:00Z', 'pen', 0, 64, -18, 1, 0, 0),
      (4, 'overworld', 40, 60, -10, 60, 74, 10, 'Ben', 'Ben''s village home', 'mine', 'Ben', '2026-12-23T00:00:00Z', 'home', 50, 64, 0, NULL, 1, 0);
    INSERT INTO released_seen (dimension, plot_kind, centre_x, centre_y, centre_z, owner) VALUES ('overworld', 'pen', 0, 64, -18, 'Bo');
    PRAGMA user_version = 7;`);
  raw.close();

  const migrated = storage.open("warehouse-world");

  assert.deepEqual(migrated.read("PRAGMA user_version"), [{ user_version: SQL_BOT_DATA_SCHEMA_VERSION }]);
  assert.deepEqual(migrated.read("SELECT region_id, owner, plot_kind, centre_x, centre_y, centre_z, land_id, village, seen FROM protected_regions ORDER BY region_id"), [
    { region_id: 1, owner: "Ayla", plot_kind: "home", centre_x: 0, centre_y: 64, centre_z: 0, land_id: null, village: 0, seen: 0 },
    { region_id: 2, owner: "Ayla", plot_kind: "farm", centre_x: 17, centre_y: 64, centre_z: 0, land_id: 1, village: 0, seen: 1 },
    { region_id: 3, owner: "Ayla", plot_kind: "pen", centre_x: 0, centre_y: 64, centre_z: -18, land_id: 1, village: 0, seen: 0 },
    { region_id: 4, owner: "Ben", plot_kind: "home", centre_x: 50, centre_y: 64, centre_z: 0, land_id: null, village: 1, seen: 0 },
  ]);
  assert.deepEqual(migrated.read("SELECT plot_kind, owner FROM released_seen"), [{ plot_kind: "pen", owner: "Bo" }]);

  const after = rawConnection(storage, file);
  after.exec(`INSERT INTO protected_regions (${PROTECTED_REGION_COLUMNS}) VALUES
    (5, 'overworld', 11, 60, -6, 23, 74, 6, 'Ayla', 'Ayla''s warehouse', 'mine', 'Ayla', '2026-12-25T00:00:00Z', 'warehouse', 17, 64, 0, 1, 0, 0)`);
  after.close();
  assert.deepEqual(storage.open("warehouse-world").read("SELECT count(*) AS rows FROM protected_regions"), [{ rows: 5 }]);
});

/** `protected_regions` as the runtime of version 5 creates it, with no village track beside it: no release record, no chest grants. */
const REGION_TABLE_OF_VERSION_5 = `
  DROP TABLE protected_regions;
  DROP TABLE released_seen;
  DROP TABLE chest_grants;
  CREATE TABLE protected_regions (
    region_id INTEGER PRIMARY KEY, dimension TEXT NOT NULL, min_x INTEGER NOT NULL, min_y INTEGER NOT NULL, min_z INTEGER NOT NULL,
    max_x INTEGER NOT NULL, max_y INTEGER NOT NULL, max_z INTEGER NOT NULL, owner TEXT NOT NULL, label TEXT NOT NULL,
    reason TEXT NOT NULL, created_by_bot_id TEXT NOT NULL, created_at TEXT NOT NULL,
    plot_kind TEXT CHECK (plot_kind IS NULL OR plot_kind IN ('home', 'farm', 'pen')),
    centre_x INTEGER, centre_y INTEGER, centre_z INTEGER, land_id INTEGER,
    CHECK (min_x <= max_x AND min_y <= max_y AND min_z <= max_z)
  ) STRICT;
`;

test("a file the runtime of version 5 wrote and one the runtime of version 8 wrote both open and end with the same tables and columns, their rows kept", (t) => {
  const storage = persistentBotData(t);
  const shape = (world: string) =>
    storage.open(world).read(
      "SELECT m.name AS table_name, c.name AS column_name FROM sqlite_schema m JOIN pragma_table_info(m.name) c WHERE m.name IN ('protected_regions', 'released_seen', 'chest_grants') ORDER BY 1, 2",
    );
  const written = (world: string, sql: string): void => {
    const original = storage.open(world);
    const file = persistentFile(original);
    original.close();
    const raw = rawConnection(storage, file);
    raw.exec(sql);
    raw.close();
  };
  const row = "'overworld', -10, 60, -10, 10, 74, 10, 'Ayla', 'Ayla''s home', 'mine', 'Ayla', '2026-12-27T00:00:00Z', 'home', 0, 64, 0, NULL";
  const landColumns = PROTECTED_REGION_COLUMNS.replace(", village, seen", "");
  written("version-5-world", `${REGION_TABLE_OF_VERSION_5}
    INSERT INTO protected_regions (${landColumns}) VALUES (1, ${row});
    PRAGMA user_version = 5;`);
  written("version-8-world", `
    INSERT INTO protected_regions (${PROTECTED_REGION_COLUMNS}) VALUES (1, ${row}, 1, 1);
    INSERT INTO chest_grants (bot_id, owner, operation, item_name, remaining, expires_at) VALUES ('Ayla', 'ben', 'take', 'bread', 3, '2026-12-28T00:00:00Z');`);

  const columns = shape("version-5-world");
  assert.deepEqual(columns, shape("version-8-world"));
  assert.ok(columns.some((column) => column.table_name === "chest_grants") && columns.some((column) => column.table_name === "released_seen"));
  const read = (world: string) => storage.open(world).read("SELECT region_id, owner, plot_kind, village, seen FROM protected_regions");
  assert.deepEqual(read("version-5-world"), [{ region_id: 1, owner: "Ayla", plot_kind: "home", village: 0, seen: 0 }]);
  assert.deepEqual(read("version-8-world"), [{ region_id: 1, owner: "Ayla", plot_kind: "home", village: 1, seen: 1 }]);
  assert.deepEqual(storage.open("version-8-world").read("SELECT owner, remaining FROM chest_grants"), [{ owner: "ben", remaining: 3 }]);
  assert.deepEqual(storage.open("version-5-world").read("PRAGMA user_version"), [{ user_version: SQL_BOT_DATA_SCHEMA_VERSION }]);
});

test("a new file accepts a warehouse plot row and a warehouse release", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("new-warehouse-world");
  const file = persistentFile(original);
  original.close();
  const raw = rawConnection(storage, file);
  raw.exec(`INSERT INTO protected_regions (${PROTECTED_REGION_COLUMNS}) VALUES
    (1, 'overworld', 11, 60, -6, 23, 74, 6, 'Ayla', 'Ayla''s warehouse', 'mine', 'Ayla', '2026-12-25T00:00:00Z', 'warehouse', 17, 64, 0, NULL, 0, 0);
    INSERT INTO released_seen (dimension, plot_kind, centre_x, centre_y, centre_z, owner) VALUES ('overworld', 'warehouse', 17, 64, 0, 'Ayla');`);
  raw.close();
  assert.deepEqual(storage.open("new-warehouse-world").read("SELECT plot_kind FROM protected_regions"), [{ plot_kind: "warehouse" }]);
});

const NOTE_TIME = "2026-11-10T10:00:00.000Z";
const placeNote = { note: "I know a place: Home (d).", context: 'brain memory: place {"kind":"place","place":{"name":"Home","detail":"d"}}' };
const relationNote = {
  note: "My relationship record with Theo.",
  context: 'brain memory: relation:Theo {"kind":"relation","relation":{"partner":"Theo","v":2}}',
};
const brokenFarmNote = { note: "My wheat farm.", context: "brain memory: farm {broken" };
const plainNote = { note: "Remember the lava lake.", context: "found while mining" };

/** A bot file as the runtime of version 1 left it: notes only, no memories table. */
function versionOneFileWithNotes(storage: ReturnType<typeof persistentBotData>, world: string, notes: readonly { note: string; context: string }[]) {
  const original = storage.open(world);
  const file = persistentFile(original);
  original.close();
  const raw = rawConnection(storage, file);
  raw.exec("DROP TABLE memories; PRAGMA user_version = 1");
  const insert = raw.prepare("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks) VALUES ('Ayla', ?, ?, ?, 'overworld', 1.5, 64, -2.5, 4800)");
  for (const { note, context } of notes) insert.run(note, context, NOTE_TIME);
  raw.close();
}

test("memory notes become rows in note order", (t) => {
  const storage = persistentBotData(t);
  versionOneFileWithNotes(storage, "memory-world", [placeNote, relationNote, brokenFarmNote, plainNote]);

  const data = storage.open("memory-world");

  assert.deepEqual(data.read("PRAGMA user_version"), [{ user_version: SQL_BOT_DATA_SCHEMA_VERSION }]);
  assert.deepEqual(data.read("SELECT bot_id, kind, subject, version, data_json, note, saved_at, dimension, x, y, z, world_age_ticks FROM memories ORDER BY memory_id"), [
    {
      bot_id: "Ayla", kind: "place", subject: "", version: 1, data_json: '{"place":{"name":"Home","detail":"d"}}',
      note: placeNote.note, saved_at: NOTE_TIME, dimension: "overworld", x: 1.5, y: 64, z: -2.5, world_age_ticks: 4800,
    },
    {
      bot_id: "Ayla", kind: "relation", subject: "theo", version: 1, data_json: '{"relation":{"partner":"Theo","v":2}}',
      note: relationNote.note, saved_at: NOTE_TIME, dimension: "overworld", x: 1.5, y: 64, z: -2.5, world_age_ticks: 4800,
    },
  ]);
});

test("an unparsable memory note stays a note and the step counts it", (t) => {
  const storage = persistentBotData(t);
  versionOneFileWithNotes(storage, "broken-memory-world", [placeNote, brokenFarmNote, plainNote]);
  const lines: string[] = [];
  captureStderr(t, lines);

  const data = storage.open("broken-memory-world");

  assert.deepEqual(data.read("SELECT note FROM notes ORDER BY note_id").map((row) => row.note), [brokenFarmNote.note, plainNote.note]);
  const step = migratedLines(lines).find((line) => line.includes('"step":2'));
  assert.ok(step?.includes('"name":"typed-memories"'));
  assert.ok(step?.includes('"left":1'), `the step 2 line was: ${step}`);
});

test("a memory note whose kind is not a valid kind stays a note", (t) => {
  const storage = persistentBotData(t);
  const capital = { note: "x", context: 'brain memory: Farm {"kind":"Farm"}' };
  const empty = { note: "y", context: 'brain memory: {"kind":"x"}' };
  versionOneFileWithNotes(storage, "bad-kind-world", [capital, empty]);

  const data = storage.open("bad-kind-world");

  assert.deepEqual(data.read("SELECT count(*) AS n FROM memories"), [{ n: 0 }]);
  assert.equal(data.read("SELECT count(*) AS n FROM notes")[0]?.n, 2);
});

test("step 2 on a file with no notes does nothing", (t) => {
  const storage = persistentBotData(t);
  versionOneFileWithNotes(storage, "no-notes-world", []);

  const data = storage.open("no-notes-world");

  assert.deepEqual(data.read("SELECT count(*) AS n FROM memories"), [{ n: 0 }]);
  assert.deepEqual(data.read("PRAGMA user_version"), [{ user_version: SQL_BOT_DATA_SCHEMA_VERSION }]);
});

test("note_read after step 2 lists only the notes left", async (t) => {
  const storage = persistentBotData(t);
  versionOneFileWithNotes(storage, "note-read-world", [placeNote, relationNote, brokenFarmNote, plainNote]);
  const read = createNoteReadAction(storage.open("note-read-world"), "Ayla");

  const result = await read.execute(read.parse({}), {});

  assert.deepEqual(result.notes.map((note) => note.note), [plainNote.note, brokenFarmNote.note]);
});
