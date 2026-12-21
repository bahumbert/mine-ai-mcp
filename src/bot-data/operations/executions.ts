// Bot-data operations for the executions group; registered by ./index.ts. Operations move here in Tasks B2-B9.
import { defineBotDataOperation, rows } from "../bot-data-operations.js";

/** One execution row, its record already serialised by the caller (`JSON.stringify`, so a bad record throws there). */
export interface ExecutionRowWrite {
  readonly actionId: string;
  readonly submissionId: string;
  readonly json: string;
}

export interface ExecutionWriteArgs {
  readonly botId: string;
  readonly records: readonly ExecutionRowWrite[];
}

export interface ExecutionFindArgs {
  readonly botId: string;
  readonly key: { readonly kind: "action" | "submission"; readonly id: string };
}

export interface ExecutionBotArgs {
  readonly botId: string;
}

/** Upsert the rows of one bot; resolves once they are committed. */
export const writeExecutionsOp = defineBotDataOperation<ExecutionWriteArgs, void>("action-execution-write", (database, args) => {
  const put = database.prepare(`INSERT INTO action_executions VALUES (?, ?, ?, ?)
        ON CONFLICT(bot_id, action_id) DO UPDATE SET record_json = excluded.record_json`);
  for (const record of args.records) put.run(args.botId, record.actionId, record.submissionId, record.json);
}, { kind: "write" });

/** Rows still open: not settled, or settled with a result nobody retrieved. Settled rows are filtered in SQL and never parsed. */
export const loadOpenExecutionsOp = defineBotDataOperation<ExecutionBotArgs, string[]>("action-execution-open", (database, args) => rows(
  database,
  `SELECT record_json FROM action_executions WHERE bot_id = ?
      AND (json_type(record_json, '$.terminal') IS NOT 'object'
        OR COALESCE(json_type(record_json, '$.resultRetrieved'), json_type(record_json, '$.acknowledged'), 'false') IN ('false', 'null'))
      ORDER BY rowid`,
  [args.botId],
).map((row) => String(row.record_json)), { kind: "read" });

/** The stored record JSON of one execution, by action ID or by submission ID; null when no row matches. */
export const findExecutionOp = defineBotDataOperation<ExecutionFindArgs, string | null>("action-execution-find", (database, args) => {
  const sql = args.key.kind === "action"
    ? "SELECT record_json FROM action_executions WHERE bot_id = ? AND action_id = ?"
    : "SELECT record_json FROM action_executions WHERE bot_id = ? AND submission_id = ?";
  const row = rows(database, sql, [args.botId, args.key.id])[0];
  return row ? String(row.record_json) : null;
}, { kind: "read" });
