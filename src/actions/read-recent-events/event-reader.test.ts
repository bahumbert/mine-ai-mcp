import assert from "node:assert/strict";
import test from "node:test";
import { readNotificationSummary, recordEvent, type BotEventInput } from "../../bot-data/index.js";
import { readRecentEvents } from "./read-recent-events.js";
import { persistentBotData, temporaryBotData } from "../../test-support/bot-data.js";

function playerMessage(
  summary: string,
  username = "Alex",
  direction: "incoming" | "outgoing" = "incoming",
): BotEventInput {
  return {
    type: "player_message",
    observedAt: "2026-08-23T00:00:00.000Z",
    summary,
    payload: { username, channel: "chat", direction, message: summary, addressed: false },
  };
}

test("notification policy selects only incoming messages beyond this bot's cursor", async (t) => {
  const data = temporaryBotData();
  t.after(() => data.close());

  recordEvent(data, "collector", playerMessage("first"));
  recordEvent(data, "builder", playerMessage("not for collector", "Builder"));
  recordEvent(data, "collector", playerMessage("collector replied", "collector", "outgoing"));
  recordEvent(data, "collector", playerMessage("second"));
  recordEvent(data, "collector", playerMessage("third"));
  recordEvent(data, "collector", playerMessage("a summary long enough to require a deliberately visible truncation"));

  assert.deepEqual(await readNotificationSummary(data, "collector"), {
    unreadCount: 4,
    recentPreview: ["second", "third", "a summary long enough to require a delib..."],
    hint: "Use read_recent_events to read and advance through recent events.",
  });
  assert.deepEqual(await readNotificationSummary(data, "builder"), {
    unreadCount: 1,
    recentPreview: ["not for collector"],
    hint: "Use read_recent_events to read and advance through recent events.",
  });
});

test("reads all event directions oldest-first and advances the cursor atomically", async (t) => {
  const data = temporaryBotData();
  t.after(() => data.close());
  recordEvent(data, "collector", playerMessage("first"));
  recordEvent(data, "collector", playerMessage("collector replied", "collector", "outgoing"));
  recordEvent(data, "collector", playerMessage("third"));

  assert.deepEqual(await readRecentEvents(data, "collector", 2), {
    events: [
      {
        eventId: 1,
        botId: "collector",
        type: "player_message",
        observedAt: "2026-08-23T00:00:00.000Z",
        summary: "first",
        payload: {
          username: "Alex",
          channel: "chat",
          direction: "incoming",
          message: "first",
          addressed: false,
        },
      },
      {
        eventId: 2,
        botId: "collector",
        type: "player_message",
        observedAt: "2026-08-23T00:00:00.000Z",
        summary: "collector replied",
        payload: {
          username: "collector",
          channel: "chat",
          direction: "outgoing",
          message: "collector replied",
          addressed: false,
        },
      },
    ],
    readThroughEventId: 2,
    remainingEventCount: 1,
  });
  assert.deepEqual((await readNotificationSummary(data, "collector")).recentPreview, ["third"]);

  data.transaction((database) => {
    database.exec(`
      CREATE TRIGGER refuse_event_cursor
      BEFORE UPDATE ON event_read_state
      BEGIN
        SELECT RAISE(ABORT, 'cursor refused');
      END
    `);
  });
  await assert.rejects(readRecentEvents(data, "collector", 1), /cursor refused/);
  assert.deepEqual((await readNotificationSummary(data, "collector")).recentPreview, ["third"]);

  data.transaction((database) => database.exec("DROP TRIGGER refuse_event_cursor"));
  assert.deepEqual(await readRecentEvents(data, "collector", 100), {
    events: [
      {
        eventId: 3,
        botId: "collector",
        type: "player_message",
        observedAt: "2026-08-23T00:00:00.000Z",
        summary: "third",
        payload: {
          username: "Alex",
          channel: "chat",
          direction: "incoming",
          message: "third",
          addressed: false,
        },
      },
    ],
    readThroughEventId: 3,
    remainingEventCount: 0,
  });
  assert.deepEqual(await readRecentEvents(data, "collector", 100), {
    events: [],
    readThroughEventId: 3,
    remainingEventCount: 0,
  });
  assert.deepEqual(await readNotificationSummary(data, "collector"), { unreadCount: 0 });
});

test("two overlapping reads each see the events once and the cursor ends at the last id", async (t) => {
  const data = temporaryBotData();
  t.after(() => data.close());
  recordEvent(data, "collector", playerMessage("first"));
  recordEvent(data, "collector", playerMessage("second"));
  recordEvent(data, "collector", playerMessage("third"));

  const [left, right] = await Promise.all([
    readRecentEvents(data, "collector", 100),
    readRecentEvents(data, "collector", 100),
  ]);
  const seen = [...left.events, ...right.events].map((event) => event.eventId).sort((a, b) => a - b);

  assert.deepEqual(seen, [1, 2, 3], "each event is returned to exactly one read");
  assert.equal(left.readThroughEventId, 3);
  assert.equal(right.readThroughEventId, 3);
  assert.deepEqual(await readNotificationSummary(data, "collector"), { unreadCount: 0 });
});

test("a page that fails to parse rejects the read and moves no cursor", async (t) => {
  const data = temporaryBotData();
  t.after(() => data.close());
  recordEvent(data, "collector", playerMessage("readable"));
  data.transaction((database) =>
    database.exec(`
      INSERT INTO events (bot_id, event_type, observed_at, summary, payload_json)
      VALUES ('collector', 'player_message', '2026-08-23T00:00:00.000Z', 'stored wrong', '{"unexpected":true}')
    `),
  );

  await assert.rejects(readRecentEvents(data, "collector", 100));
  assert.deepEqual(await data.query("SELECT read_through_event_id FROM event_read_state WHERE bot_id = 'collector'"), []);

  const firstOnly = await readRecentEvents(data, "collector", 1);
  assert.deepEqual(firstOnly.events.map((event) => event.eventId), [1], "the cursor still stood before the readable event");
  assert.equal(firstOnly.readThroughEventId, 1);
});

/** A store on disk that this test writes, closes, and reopens under the same identity. */

test("events and their cursors survive a restart, including one predating the event-reader table name", async (t) => {
  const storage = persistentBotData(t);
  const open = () => storage.open("world");
  const first = open();
  recordEvent(first, "collector", playerMessage("persisted"));
  await readRecentEvents(first, "collector", 50);
  first.close();

  const reopened = open();
  assert.deepEqual(await readNotificationSummary(reopened, "collector"), { unreadCount: 0 });
  recordEvent(reopened, "collector", playerMessage("after restart"));
  const [latest] = await reopened.query("SELECT MAX(event_id) AS id FROM events");
  assert.equal(latest?.id, 2, "event ids continue rather than restart");
  assert.deepEqual((await readNotificationSummary(reopened, "collector")).recentPreview, ["after restart"]);
  reopened.close();

  const migration = persistentBotData(t);
  const openOld = () => migration.open("world");
  const beforeRename = openOld();
  recordEvent(beforeRename, "collector", playerMessage("already read"));
  recordEvent(beforeRename, "collector", playerMessage("still unread"));
  await readRecentEvents(beforeRename, "collector", 1);
  // A file of today has no user_version: version 1 (the baseline step) is what renames the table back.
  beforeRename.transaction((database) =>
    database.exec("PRAGMA user_version = 0; ALTER TABLE event_read_state RENAME TO notification_state"),
  );
  beforeRename.close();

  const migrated = openOld();
  assert.deepEqual((await readNotificationSummary(migrated, "collector")).recentPreview, ["still unread"]);
  assert.deepEqual(
    migrated.read("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE '%read_state' ORDER BY name"),
    [{ name: "event_read_state" }],
  );
});
