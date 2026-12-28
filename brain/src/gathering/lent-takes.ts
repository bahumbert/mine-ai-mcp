// What a take from a lent chest leaves for its lender (spec 2026-12-23-collab-s2a-chests D7, D8): the count on the loan and
// the report of the chest, both on the chest board.
import { seenChest, seenChestSql } from "../bot-data-sql.ts";
import { opOf, type ChestLoan } from "../relations/chest-board.ts";
import type { ItemCount } from "../relations/types.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import type { StopTaking } from "./chest-stock.ts";

/** The codes after which this bot's row of the chest is not what the chest holds: the row is the opening's, or gone. */
const UNSEEN_CODES = /\[CONTAINER_WINDOW_CLOSED\]|\[CONTAINER_COUNT_UNCONFIRMED\]/u;

/** Counts on the loan what a stop at its lender's chest gave (`loans` as they were when the stock was read): see {@link recordLoanUse}. */
export async function recordLentTake(context: SkillContext, loans: ReadonlyMap<string, ChestLoan>, { stop, gave, error }: StopTaking): Promise<void> {
  const loan = stop.owner === undefined ? undefined : loans.get(stop.owner);
  if (loan !== undefined) await recordLoanUse(context, loan, stop, gave, error);
}

/**
 * Counts on the loan what a withdraw from its lender's chest gave, or what a deposit under its put leave put in, and hands
 * the lender what the chest held, from this bot's own row of it. No report after an unconfirmed count or a closed window,
 * nor for a row that cannot be read, nor to a player, who has no record to write (D10). A taking is dated with that row,
 * so the report counts it; with none, now. `counted`: the runtime's own count of a put leave's deposit, kept as left in
 * the chest; none for a count it never confirmed, whatever left the bag.
 */
export async function recordLoanUse(context: SkillContext, loan: ChestLoan, chest: Position & { readonly blockName: string }, moved: readonly ItemCount[], error: string | null, counted: readonly ItemCount[] | null = null): Promise<void> {
  const { chestBoard: board, self, runtime } = context;
  if (board === undefined || self === undefined || moved.length === 0) return;
  const position = { x: chest.x, y: chest.y, z: chest.z };
  const guessed = error !== null && UNSEEN_CODES.test(error);
  const seen = loan.ask.player === true || guessed ? null : await seenByMe(runtime, self, position, loan.ask.dimension);
  const at = seen?.observedAt ?? new Date().toISOString();
  board.took(loan, moved, { position, at });
  // A kind that did not move is in the runtime's transfers with a count of 0: it is nothing left or taken.
  const put = opOf(loan.ask) === "put";
  const kept = put ? (guessed ? [] : (counted ?? []).filter(({ count }) => count > 0)) : loan.ask.back === true ? moved : [];
  if (put) board.left.put(loan.ask, chest, kept, at);
  if (kept.length > 0) context.journal?.({ kind: "chest_left", owner: loan.ask.owner, items: kept, back: !put });
  if (seen !== null) board.report(loan.ask.owner, { by: self, position, ...seen });
}

/** The chest at `at` as `self`'s own data last saw it, for a report to its owner; null with no readable row. */
export async function seenByMe(runtime: Pick<SkillContext["runtime"], "queryBotData">, self: string, at: Position, dimension: string): Promise<ReturnType<typeof seenChest>> {
  const sql = seenChestSql(self, at, dimension);
  if (sql === null) return null;
  const [seen] = await runtime.queryBotData(sql).then((rows) => rows.map((row) => seenChest(row)), () => []);
  return seen ?? null;
}
