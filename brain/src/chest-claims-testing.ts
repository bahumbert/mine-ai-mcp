// Test helpers for the other owners' chests: a runtime over a real bot-data store, and a claim written on that store.
import type { SqlBotData } from "../../src/bot-data/sql-bot-data.js";
import { QUERY_BOT_DATA_MAX_ROWS } from "#src/bot-data/query-result.js";
import { McpBotRuntime, type Position, type ToolClient } from "./runtime-client.ts";

/** A claimed box: its two corners. */
export interface Box {
  readonly min: Position;
  readonly max: Position;
}

/** A runtime whose `query_bot_data` runs its SQL on this real bot-data store, as the server does (at most {@link QUERY_BOT_DATA_MAX_ROWS} rows). */
export function runtimeOver(data: SqlBotData, username = "Tester"): McpBotRuntime {
  const client: ToolClient = {
    callTool: async (call) => {
      const rows = data.read(String((call.arguments as { sql: string }).sql)).map((row) => Object.values(row)).slice(0, QUERY_BOT_DATA_MAX_ROWS);
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { rows } } } } } };
    },
    close: async () => {},
  };
  return McpBotRuntime.over(client, username);
}

/** A claim of `owner` on the real store (`observed_claims`): its box, door and kind; `signKey` (default `overworld|x|y|z` of the door) orders it. */
export function claimOn(data: SqlBotData, owner: string, box: Box, door: Position, signKey = `overworld|${door.x}|${door.y}|${door.z}`, kind: "structure" | "area" = "structure"): void {
  data.transaction((database) =>
    database
      .prepare("INSERT INTO observed_claims (sign_key, dimension, owner, kind, pending, min_x, min_y, min_z, max_x, max_y, max_z, door_x, door_y, door_z, claimed_at, checked_at) VALUES (?, 'overworld', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-23T10:00:00.000Z', '2026-12-23T10:00:00.000Z')")
      .run(signKey, owner, kind, box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z, door.x, door.y, door.z),
  );
}
