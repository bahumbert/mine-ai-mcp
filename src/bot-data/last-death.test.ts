import assert from "node:assert/strict";
import test from "node:test";
import { temporaryBotData } from "../test-support/bot-data.js";
import { recordEvent } from "./event-log.js";
import { readRecentDeaths } from "./last-death.js";

test("recent deaths skip malformed rows and return the newest eight for this bot", (t) => {
  const data = temporaryBotData({ botId: "A", closeAfter: t });
  for (let i = 0; i < 10; i++) recordEvent(data, "A", {
    type: "player_death", observedAt: `time${i}`, summary: "died",
    payload: { dimension: "overworld", position: { x: i, y: 64, z: 0 }, cause: null },
  });
  data.transaction((db) => db.prepare("INSERT INTO events (bot_id, event_type, observed_at, summary, payload_json) VALUES (?, ?, ?, ?, ?)").run("A", "player_death", "bad", "bad", "{}"));
  assert.deepEqual(readRecentDeaths(data, "A").map((death) => death.position.x), [9, 8, 7, 6, 5, 4, 3, 2]);
});
