// Bot-data operations for the calls group: the action call log, incidents, events and the event read cursor.
// Each SQL text is copied byte for byte from its caller; zod parsing and shaping stay on the caller's side.
import type { BotEventInput } from "../event-log.js";
import type { IncidentReference } from "../incident-log.js";
import type { SqlBotDataRow } from "../sql-bot-data.js";
import { defineBotDataOperation, rows } from "../bot-data-operations.js";

// The events read's SQL, once: its query descriptions (read-recent-events.ts) name these same texts, so a description
// cannot drift from what runs.
export const EVENT_CURSOR_SQL = "SELECT read_through_event_id FROM main.event_read_state WHERE bot_id = ?";
export const UNREAD_EVENTS_PAGE_SQL = `
    SELECT event_id, bot_id, event_type, observed_at, summary, payload_json
    FROM main.events
    WHERE bot_id = ? AND event_id > ?
    ORDER BY event_id
    LIMIT ?
  `;
export const REMAINING_EVENTS_SQL = "SELECT count(*) AS count FROM main.events WHERE bot_id = ? AND event_id > ?";
/** One request's incidents, direct or preceding; shared by the response write and the read. */
export const REQUEST_INCIDENTS_SQL =
  "SELECT reference_json FROM action_incidents WHERE request_id = ? OR preceding_request_id = ? ORDER BY rowid";

export interface ActionRequestArgs {
  readonly botId: string;
  readonly actionName: string;
  readonly rationale: string;
  readonly requestedAt: string;
  readonly requestJson: string;
}

/** Writes one action request row and returns its id. */
export const recordActionRequestOp = defineBotDataOperation<ActionRequestArgs, number>(
  "recordActionRequest",
  (database, args) => {
    const inserted = database
      .prepare(
        `INSERT INTO action_requests (bot_id, action_name, rationale, requested_at, request_json)
         VALUES (?, ?, ?, ?, ?)
         RETURNING request_id`,
      )
      .get(args.botId, args.actionName, args.rationale, args.requestedAt, args.requestJson) as { request_id: number };
    return inserted.request_id;
  },
);

export interface ActionResponseArgs {
  readonly requestId: number;
  readonly respondedAt: string;
  readonly durationMs: number;
  readonly status: string;
  readonly responseJson: string;
}

/** Writes one response row, with its request's incidents read in the same transaction. */
export const recordActionResponseOp = defineBotDataOperation<ActionResponseArgs, void>(
  "recordActionResponse",
  (database, args) => {
    // The incident array is built from the stored text; the caller's zod parse is not repeated on this path.
    const incidents = JSON.stringify(
      rows(database, REQUEST_INCIDENTS_SQL, [args.requestId, args.requestId]).map((row) =>
        JSON.parse(String(row.reference_json)),
      ),
    );
    database
      .prepare(
        `INSERT INTO action_responses (
           request_id, responded_at, duration_ms, status, response_json
         ) VALUES (?, ?, ?, ?, CASE WHEN ? = '[]' THEN ? ELSE json_set(?, '$.incidentReferences', json(?)) END)`,
      )
      .run(
        args.requestId,
        args.respondedAt,
        args.durationMs,
        args.status,
        incidents,
        args.responseJson,
        args.responseJson,
        incidents,
      );
  },
);

export interface RequestIncidentsArgs {
  readonly requestId: number;
}

/** The stored reference JSON of each incident of one request, in write order; the caller parses them. */
export const readRequestIncidentsOp = defineBotDataOperation<RequestIncidentsArgs, SqlBotDataRow[]>(
  "readRequestIncidents",
  (database, args) => rows(database, REQUEST_INCIDENTS_SQL, [args.requestId, args.requestId]),
  { kind: "read" },
);

export interface NotificationRowsArgs {
  readonly botId: string;
}

/** The unread events that count as news, newest first, with the unread count; the caller shapes the summary. */
export const readNotificationRowsOp = defineBotDataOperation<NotificationRowsArgs, SqlBotDataRow[]>(
  "readNotificationRows",
  (database, args) =>
    rows(
      database,
      `WITH unread AS (
       SELECT event_id, event_type, summary
       FROM events
       WHERE bot_id = ?
         AND event_id > COALESCE(
           (SELECT read_through_event_id FROM event_read_state WHERE bot_id = ?),
           0
         )
         AND (
           event_type <> 'player_message'
           OR json_extract(payload_json, '$.direction') = 'incoming'
         )
         AND event_type <> 'death_pile_checked'
     )
     SELECT event_id, event_type, summary, count(*) OVER () AS unread_count
     FROM unread
     ORDER BY event_id DESC
     LIMIT 3`,
      [args.botId, args.botId],
    ),
  { kind: "read" },
);

export interface RecordEventArgs {
  readonly botId: string;
  /** Already parsed by the caller (`botEventInputSchema`). */
  readonly event: BotEventInput;
}

/** Appends one parsed event to the chronology; a player death also replaces the bot's last-death row. */
export const recordEventOp = defineBotDataOperation<RecordEventArgs, number>(
  "recordEvent",
  (database, args) => {
    const { botId, event } = args;
    if (event.type === "player_death") {
      database.prepare(
        `INSERT OR REPLACE INTO bot_last_death (bot_id, dimension, x, y, z, observed_at, cause)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        botId,
        event.payload.dimension,
        event.payload.position.x,
        event.payload.position.y,
        event.payload.position.z,
        event.observedAt,
        event.payload.cause,
      );
    }
    const inserted = database
      .prepare(
        `INSERT INTO events (bot_id, event_type, observed_at, summary, payload_json)
         VALUES (?, ?, ?, ?, ?)
         RETURNING event_id`,
      )
      .get(botId, event.type, event.observedAt, event.summary, JSON.stringify(event.payload)) as {
      event_id: number;
    };
    return inserted.event_id;
  },
);

export interface ReadRecentEventsArgs {
  readonly botId: string;
  readonly limit: number;
}

export interface ReadRecentEventsSnapshot {
  /** The cursor at the read; 0 when the bot has never read. */
  readonly readThroughEventId: number;
  /** The raw page rows after that cursor, oldest first; the caller parses them with `unreadEventsPageQuery`. */
  readonly rows: SqlBotDataRow[];
}

/** One read-only snapshot of a bot's cursor and its next page of events. */
export const readRecentEventsOp = defineBotDataOperation<ReadRecentEventsArgs, ReadRecentEventsSnapshot>(
  "readRecentEvents",
  (database, args) => {
    const cursor = rows(database, EVENT_CURSOR_SQL, [args.botId])[0];
    const readThroughEventId = cursor === undefined ? 0 : Number(cursor.read_through_event_id);
    const page = rows(database, UNREAD_EVENTS_PAGE_SQL, [args.botId, readThroughEventId, args.limit]);
    return { readThroughEventId, rows: page };
  },
  { kind: "read" },
);

export interface AdvanceEventCursorArgs {
  readonly botId: string;
  /** The cursor the caller read before its page: the advance happens only while it still holds. */
  readonly expectedReadThroughEventId: number;
  readonly readThroughEventId: number;
  readonly updatedAt: string;
}

export interface AdvanceEventCursorResult {
  /** False when another read moved the cursor first; the caller reads the page again. */
  readonly advanced: boolean;
  /** Events after the new cursor; meaningful only when `advanced` is true. */
  readonly remainingEventCount: number;
}

/** Moves one bot's event cursor forward through the page the caller parsed, and counts what remains. */
export const advanceEventCursorOp = defineBotDataOperation<AdvanceEventCursorArgs, AdvanceEventCursorResult>(
  "advanceEventCursor",
  (database, args) => {
    const cursor = rows(database, EVENT_CURSOR_SQL, [args.botId])[0];
    const current = cursor === undefined ? 0 : Number(cursor.read_through_event_id);
    if (current !== args.expectedReadThroughEventId) return { advanced: false, remainingEventCount: 0 };
    if (args.readThroughEventId > current) {
      database
        .prepare(
          `INSERT INTO event_read_state (bot_id, read_through_event_id, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT (bot_id) DO UPDATE SET
             read_through_event_id = max(event_read_state.read_through_event_id, excluded.read_through_event_id),
             updated_at = excluded.updated_at`,
        )
        .run(args.botId, args.readThroughEventId, args.updatedAt);
    }
    const remaining = rows(database, REMAINING_EVENTS_SQL, [args.botId, args.readThroughEventId])[0];
    return { advanced: true, remainingEventCount: Number(remaining?.count) };
  },
);

/** Records one incident and writes it into its related response row, as the response's `incidentReferences`. */
export const recordIncidentOp = defineBotDataOperation<IncidentReference, void>("recordIncident", (database, reference) => {
  database
    .prepare(
      `INSERT INTO action_incidents (incident_id, request_id, preceding_request_id, reference_json)
      VALUES (?, ?, ?, ?)`,
    )
    .run(reference.incidentId, reference.requestId, reference.precedingRequestId, JSON.stringify(reference));
  const relatedId = reference.requestId ?? reference.precedingRequestId;
  if (relatedId !== null)
    database
      .prepare(
        `UPDATE action_responses SET response_json =
      json_set(response_json, '$.incidentReferences', json((SELECT json_group_array(json(reference_json))
        FROM action_incidents WHERE request_id = ? OR preceding_request_id = ?))) WHERE request_id = ?`,
      )
      .run(relatedId, relatedId, relatedId);
});
