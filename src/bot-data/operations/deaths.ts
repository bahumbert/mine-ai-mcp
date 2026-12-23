// Bot-data operations for the deaths group; registered by ./index.ts. Each SQL text is copied byte for byte from
// last-death.ts; the row parsing stays on the caller's side.
import { defineBotDataOperation, rows } from "../bot-data-operations.js";
import type { SqlBotDataRow } from "../sql-bot-data.js";

export interface DeathRowsArgs {
  readonly botId: string;
}

/** The three row sets a death status reads: the newest death events, the visit marks and the legacy last-death row. */
export interface DeathRows {
  readonly deaths: SqlBotDataRow[];
  readonly checked: SqlBotDataRow[];
  readonly last: SqlBotDataRow | undefined;
}

export const readDeathRowsOp = defineBotDataOperation<DeathRowsArgs, DeathRows>(
  "read-death-rows",
  (database, args) => ({
    deaths: rows(database, "SELECT observed_at, payload_json FROM events WHERE bot_id = ? AND event_type = ? ORDER BY event_id DESC", [args.botId, "player_death"]),
    checked: rows(database, "SELECT payload_json FROM events WHERE bot_id = ? AND event_type = ?", [args.botId, "death_pile_checked"]),
    last: rows(database, "SELECT bot_id, dimension, x, y, z, observed_at, cause FROM bot_last_death WHERE bot_id = ?", [args.botId])[0],
  }),
  { kind: "read" },
);
