// What a take from a lent chest leaves for its lender (spec 2026-12-23-collab-s2a-chests D7, D8): the count on the loan and
// the report of the chest, both on the chest board.
import { grantRow, grantSql, seenChest, seenChestSql } from "../bot-data-sql.ts";
import { grantRevision, opOf, type ChestBoard, type ChestLoan } from "../relations/chest-board.ts";
import type { ItemCount } from "../relations/types.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import type { StopTaking } from "./chest-stock.ts";

/** The codes after which this bot's row of the chest is not what the chest holds: the row is the opening's, or gone. */
const UNSEEN_CODES = /\[CONTAINER_WINDOW_CLOSED\]|\[CONTAINER_COUNT_UNCONFIRMED\]/u;
/** The codes of a use that fell short after it opened its chest: this bot's row is then what the chest held after it. */
const OPENED_CODES = /\[CONTAINER_(?:BATCH_INCOMPLETE|OVER_GRANT|COMPACTION_FAILED)\]/u;
/** The block at the chest's place is no chest any more. */
const GONE_CODE = "[CONTAINER_NOT_PRESENT]";

/** Counts on the loan what a stop at its lender's chest gave (`loans` as they were when the stock was read): see {@link recordLoanUse}. */
export async function recordLentTake(context: SkillContext, loans: ReadonlyMap<string, ChestLoan>, { stop, gave, error }: StopTaking): Promise<void> {
  const loan = stop.owner === undefined ? undefined : loans.get(stop.owner);
  if (loan !== undefined) await recordLoanUse(context, loan, stop, gave, error);
}

/**
 * Counts on the loan what a withdraw from its lender's chest gave, or what a deposit under its put leave put in, and hands
 * the lender what the chest held, from this bot's own row of it: after each use that moved something or opened the chest.
 * No report after an unconfirmed count or a closed window, nor for a row that cannot be read, nor to a player, who has no
 * record to write (D10). A chest seen holding less than the yes named, or gone, is lowered on the loan
 * ({@link ChestBoard.found}). A taking is dated with that row, so the report counts it; with none, now. `counted`: the
 * runtime's own count of a put leave's deposit, kept as left in the chest; none for a count it never confirmed, whatever
 * left the bag.
 */
export async function recordLoanUse(context: SkillContext, loan: ChestLoan, chest: Position & { readonly blockName: string }, moved: readonly ItemCount[], error: string | null, counted: readonly ItemCount[] | null = null): Promise<void> {
  const { chestBoard: board, self } = context;
  if (board === undefined || self === undefined) return;
  const opened = error === null || (OPENED_CODES.test(error) && !UNSEEN_CODES.test(error));
  if (moved.length > 0 || opened) await countLoanMove(context, { board, self, loan }, { chest, moved, error, counted, opened });
  if (error?.includes(GONE_CODE) === true) board.found(loan, chest, null);
  await markSpentLoan(context.runtime, self, loan);
}

/** The loan a use drew on, on the board it stands on, with the bot that holds it. */
interface UsedLoan {
  readonly board: ChestBoard;
  readonly self: string;
  readonly loan: ChestLoan;
}

/** What one use did at its chest, as {@link recordLoanUse} was told. */
interface LoanMove {
  readonly chest: Position & { readonly blockName: string };
  readonly moved: readonly ItemCount[];
  readonly error: string | null;
  readonly counted: readonly ItemCount[] | null;
  /** The use got as far as the chest's window, whatever it moved. */
  readonly opened: boolean;
}

/** The count, the left record, the chest's lowering and the report of a use that moved something or opened its chest. */
async function countLoanMove(context: SkillContext, { board, self, loan }: UsedLoan, { chest, moved, error, counted, opened }: LoanMove): Promise<void> {
  const { runtime } = context;
  const position = { x: chest.x, y: chest.y, z: chest.z };
  const guessed = error !== null && UNSEEN_CODES.test(error);
  const put = opOf(loan.ask) === "put";
  // A player has no record to write (D10), but what a put leaves there is still bounded by what this bot saw.
  const seen = guessed || (loan.ask.player === true && !put) ? null : await seenByMe(runtime, self, position, loan.ask.dimension);
  const at = seen?.observedAt ?? new Date().toISOString();
  if (moved.length > 0) board.took(loan, moved, { position, at });
  // After the count: what was taken stays lent, what the chest no longer holds does not.
  if (seen !== null && opened) board.found(loan, position, seen.contents);
  // A kind that did not move is in the runtime's transfers with a count of 0: it is nothing left or taken.
  const kept = put ? (guessed ? [] : (counted ?? []).filter(({ count }) => count > 0)) : loan.ask.back === true ? moved : [];
  if (put) board.left.put(loan.ask, chest, kept, at, seen?.contents);
  if (kept.length > 0) context.journal?.({ kind: "chest_left", owner: loan.ask.owner, items: kept, back: !put });
  if (seen !== null && loan.ask.player !== true) board.report(loan.ask.owner, { by: self, position, ...seen });
}

/**
 * Marks a loan whose written grant has nothing left ({@link ChestLoan.spentAt}): a use a reflex cut, or one with no
 * confirmed count, keeps the grant spent, so nothing more can be taken or put on it, and an open loan would keep any further
 * ask of its owner from being offered. The loan stays for the next look, which pays what this use moved and then ends it.
 * Read right after a use: while one runs, its reserve reads as spent. A grant still to be written is left alone, and one
 * moved while the rows are read is no longer the grant marked.
 */
async function markSpentLoan(runtime: Pick<SkillContext["runtime"], "queryBotData">, self: string, loan: ChestLoan): Promise<void> {
  const revision = grantRevision(loan);
  if (loan.written !== revision) return;
  const sql = grantSql(self, loan.ask.owner, opOf(loan.ask));
  if (sql === null) return;
  const left = await runtime.queryBotData(sql).then((rows) => rows.map((row) => grantRow(row)), () => []);
  if (left.length > 0 && left.every((row) => row?.remaining === 0)) loan.spentAt = revision;
}

/** The chest at `at` as `self`'s own data last saw it, for a report to its owner; null with no readable row. */
export async function seenByMe(runtime: Pick<SkillContext["runtime"], "queryBotData">, self: string, at: Position, dimension: string): Promise<ReturnType<typeof seenChest>> {
  const sql = seenChestSql(self, at, dimension);
  if (sql === null) return null;
  const [seen] = await runtime.queryBotData(sql).then((rows) => rows.map((row) => seenChest(row)), () => []);
  return seen ?? null;
}
