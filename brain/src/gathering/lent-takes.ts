// What a take from a lent chest leaves for its lender (spec 2026-12-23-collab-s2a-chests D7, D8): the count on the loan and
// the report of the chest, both on the chest board.
import { seenChest, seenChestSql } from "../bot-data-sql.ts";
import type { ChestLoan } from "../relations/chest-board.ts";
import type { SkillContext } from "../skills.ts";
import type { StopTaking } from "./chest-stock.ts";

/** The codes after which this bot's row of the chest is not what the chest holds: the row is the opening's, or gone. */
const UNSEEN_CODES = /\[CONTAINER_WINDOW_CLOSED\]|\[CONTAINER_COUNT_UNCONFIRMED\]/u;

/**
 * Counts on the loan what a stop at its lender's chest gave (`loans` as they were when the stock was read), and hands the
 * lender what the chest held, from this bot's own row of it. No report after an unconfirmed count or a closed window, nor
 * for a row that cannot be read. The taking is dated with that row, so the report counts it; with none, now.
 */
export async function recordLentTake(context: SkillContext, loans: ReadonlyMap<string, ChestLoan>, { stop, gave, error }: StopTaking): Promise<void> {
  const { chestBoard: board, self, runtime } = context;
  const loan = stop.owner === undefined ? undefined : loans.get(stop.owner);
  if (board === undefined || self === undefined || loan === undefined || gave.length === 0) return;
  const sql = seenChestSql(self, stop, loan.ask.dimension);
  const unseen = sql === null || (error !== null && UNSEEN_CODES.test(error));
  const [seen] = unseen ? [] : await runtime.queryBotData(sql).then((rows) => rows.map((row) => seenChest(row)), () => []);
  const position = { x: stop.x, y: stop.y, z: stop.z };
  board.took(loan, gave, { position, at: seen?.observedAt ?? new Date().toISOString() });
  if (seen !== undefined && seen !== null) board.report(loan.ask.owner, { by: self, position, ...seen });
}
