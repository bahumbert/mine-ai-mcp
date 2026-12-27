// What a take from a lent chest leaves for its lender (spec 2026-12-23-collab-s2a-chests D7, D8): the count on the loan and
// the report of the chest, both on the chest board.
import { seenChest, seenChestSql } from "../bot-data-sql.ts";
import type { ChestLoan } from "../relations/chest-board.ts";
import type { ItemCount } from "../relations/types.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import type { StopTaking } from "./chest-stock.ts";

/** The codes after which this bot's row of the chest is not what the chest holds: the row is the opening's, or gone. */
const UNSEEN_CODES = /\[CONTAINER_WINDOW_CLOSED\]|\[CONTAINER_COUNT_UNCONFIRMED\]/u;

/** Counts on the loan what a stop at its lender's chest gave (`loans` as they were when the stock was read): see {@link recordLoanUse}. */
export async function recordLentTake(context: SkillContext, loans: ReadonlyMap<string, ChestLoan>, { stop, gave, error }: StopTaking): Promise<void> {
  const loan = stop.owner === undefined ? undefined : loans.get(stop.owner);
  if (loan !== undefined) await recordLoanUse(context, loan, { x: stop.x, y: stop.y, z: stop.z }, gave, error);
}

/**
 * Counts on the loan what a withdraw from its lender's chest at `position` gave, or what a deposit under its put leave put
 * in, and hands the lender what the chest held, from this bot's own row of it. No report after an unconfirmed count or a
 * closed window, nor for a row that cannot be read, nor to a player, who has no record to write (D10). A taking is dated
 * with that row, so the report counts it; with none, now.
 */
export async function recordLoanUse(context: SkillContext, loan: ChestLoan, position: Position, moved: readonly ItemCount[], error: string | null): Promise<void> {
  const { chestBoard: board, self, runtime } = context;
  if (board === undefined || self === undefined || moved.length === 0) return;
  const sql = loan.ask.player === true ? null : seenChestSql(self, position, loan.ask.dimension);
  const unseen = sql === null || (error !== null && UNSEEN_CODES.test(error));
  const [seen] = unseen ? [] : await runtime.queryBotData(sql).then((rows) => rows.map((row) => seenChest(row)), () => []);
  board.took(loan, moved, { position, at: seen?.observedAt ?? new Date().toISOString() });
  if (seen !== undefined && seen !== null) board.report(loan.ask.owner, { by: self, position, ...seen });
}
