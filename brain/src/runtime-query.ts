// Knowledge query evidence and row mappings shared by the runtime's array and complete-read APIs.
import { z } from "zod";
import { botDataQueryResultSchema, type QueryBotDataCell } from "#src/actions/query-bot-data/contract.ts";
import { seenPlacesSql } from "./bot-data-sql.ts";
import type { Position, ProtectedArea } from "./runtime-client.ts";
import { ownRegionsSql, protectedAreaOfRow } from "./runtime-regions.ts";

/** Values from one knowledge query, with explicit evidence that its page was complete. */
export interface KnowledgeRead<T> {
  readonly values: readonly T[];
  readonly complete: boolean;
}

type QueryRead = KnowledgeRead<readonly QueryBotDataCell[]>;
type ReadQuery = (sql: string) => Promise<QueryRead>;

const queryResultSchema = z.object({
  result: z.object({
    status: z.string(),
    error: z.string().optional(),
    query: z.looseObject({
      rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
      columns: z.unknown().optional(), returnedRows: z.unknown().optional(), truncated: z.unknown().optional(),
    }).optional(),
  }),
});

/** Retain legacy rows while granting completeness only to a validated successful action page. */
export async function readQueryBotData(call: (sql: string) => Promise<unknown>, sql: string): Promise<QueryRead> {
  const { result } = queryResultSchema.parse(await call(sql));
  if (result.query === undefined) throw new Error(`[QUERY_FAILED] ${result.error ?? result.status}`);
  const evidence = botDataQueryResultSchema.safeParse(result.query);
  return { values: result.query.rows, complete: result.status === "succeeded" && evidence.success && !evidence.data.truncated };
}

/** Where a block was seen: the middle of an explored chunk holding it, with no known height. */
export interface SeenBlock {
  readonly dimension: string;
  readonly x: number;
  readonly z: number;
  readonly waterShare?: number;
  /** What lies over the block in its chunk: open to the sky, under water, or roofed over (no sky mark: absent). */
  readonly sky?: "open" | "under_water" | "roofed";
}

/** Map one source page without losing transport truncation or the raw SQL-limit boundary. */
export async function readSeenPlaces(query: ReadQuery, block: string, from: Position, beyond: number, limit: number, dimension: string): Promise<KnowledgeRead<SeenBlock>> {
  const rowLimit = Math.max(1, Math.floor(limit));
  const sql = seenPlacesSql(block, from, beyond, rowLimit, dimension);
  if (sql === null) return { values: [], complete: false };
  const read = await query(sql);
  return {
    values: read.values.map((row) => ({
      dimension: dimension.replace(/^minecraft:/u, ""),
      x: Number(row[0]),
      z: Number(row[1]),
      ...(row[2] !== undefined && row[2] !== null && { waterShare: Number(row[2]) }),
      ...(row[3] === "open" || row[3] === "under_water" || row[3] === "roofed" ? { sky: row[3] } : {}),
    })),
    complete: read.complete && Number.isFinite(rowLimit) && read.values.length < rowLimit,
  };
}

/** The region id of a page's last row; NaN, which is past no id, for a page with no row. */
const lastRegionId = (page: QueryRead): number => Number(page.values.at(-1)?.[0]);

/**
 * Map the protected boxes `self` created (never another bot's rows) while preserving whether every box was returned. A
 * store answer holds 100 rows at most, so the next page is read after the last id while an answer is cut short. Only the
 * first page's failure rejects: a later page that fails, or brings no new row, leaves the read not complete.
 */
export async function readProtectedRegions(query: ReadQuery, self: string): Promise<KnowledgeRead<ProtectedArea>> {
  let page = await query(ownRegionsSql(self));
  const rows = [...page.values];
  for (let after = 0; !page.complete && lastRegionId(page) > after;) {
    after = lastRegionId(page);
    const next = await query(ownRegionsSql(self, after)).catch(() => null);
    if (next === null) break;
    page = next;
    rows.push(...page.values.filter((row) => Number(row[0]) > after));
  }
  return { complete: page.complete, values: rows.map(protectedAreaOfRow) };
}
