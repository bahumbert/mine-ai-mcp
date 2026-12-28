// What a take from a lent chest leaves for its lender (spec 2026-12-23-collab-s2a-chests D7, D8): the count on the loan and
// the report of the chest, both on the chest board.
import { grantRow, grantSql, seenChest, seenChestSql } from "../bot-data-sql.ts";
import { leftToTake, opOf, type ChestBoard, type ChestLoan } from "../relations/chest-board.ts";
import { DEFAULT_STACK, stackSizeOf } from "../relations/item-ids.ts";
import { heldOf } from "../relations/left-goods.ts";
import type { ItemCount } from "../relations/types.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import type { ChestStop, StopTaking } from "./chest-stock.ts";

/** The codes after which this bot's row of the chest is not what the chest holds: the row is the opening's, or gone. */
const UNSEEN_CODES = /\[CONTAINER_WINDOW_CLOSED\]|\[CONTAINER_COUNT_UNCONFIRMED\]/u;
/** The codes of a use that fell short after it opened its chest: this bot's row is then what the chest held after it. */
const OPENED_CODES = /\[CONTAINER_(?:BATCH_INCOMPLETE|OVER_GRANT|COMPACTION_FAILED)\]/u;
/** The block at the chest's place is no chest any more. */
const GONE_CODE = "[CONTAINER_NOT_PRESENT]";

/** Runs a stop of a fetch (`take`), under the loan of its lender when the chest is lent (`loans` as they were when the stock was read): see {@link useLentChest}. */
export async function takeAtStop(context: SkillContext, loans: ReadonlyMap<string, ChestLoan>, stop: ChestStop, take: () => Promise<StopTaking>): Promise<void> {
  const loan = stop.owner === undefined ? undefined : loans.get(stop.owner);
  if (loan === undefined) return void await take();
  await useLentChest(context, loan, async () => {
    const { gave, error } = await take();
    return { chest: stop, moved: gave, error };
  });
}

/** What one use of a lent chest did there. */
export interface LentUse {
  readonly chest: Position & { readonly blockName: string };
  /** What left the chest, or went into it, as the bag says. */
  readonly moved: readonly ItemCount[];
  readonly error: string | null;
  /** The runtime's own count of a put leave's deposit, kept as left in the chest; absent for a count it never confirmed, whatever left the bag. */
  readonly counted?: readonly ItemCount[] | null;
}

/**
 * Runs `use`, a withdraw from the lender's chest or a deposit under its put leave, with the loan's grant not written
 * meanwhile, so that what the use reserved and did not move comes off the loan, also after a use that threw. Then counts on
 * the loan what moved, and hands the lender what the chest held, from this bot's own row of it: after each use that moved
 * something or opened the chest. No report after an unconfirmed count or a closed window, nor for a row that cannot be
 * read, nor to a player, who has no record to write (D10). A chest seen holding less than the yes named, or gone, is
 * lowered on the loan ({@link ChestBoard.found}). A taking is dated with that row, so the report counts it; with none, now.
 * `shut`: a put leave's chest can take nothing more, being gone or with no room ({@link ChestBoard.noRoom}).
 */
export async function useLentChest<Use extends LentUse>(context: SkillContext, loan: ChestLoan, use: () => Promise<Use>): Promise<Use & { readonly shut?: boolean }> {
  const { chestBoard: board, self, runtime } = context;
  if (board === undefined || self === undefined) return use();
  const used = { board, self, loan };
  const release = board.holdUse(loan);
  try {
    const before = await grantedNow(runtime, used);
    let done: Use | undefined;
    try {
      done = await use();
    } finally {
      // Before the count and the chest's lowering, which may have the grant written again; a throw keeps the spend too.
      await keepSpentOff(runtime, used, before, done?.moved ?? []);
    }
    return { ...done, shut: await countUse(context, used, done) };
  } finally {
    release();
  }
}

/** The count and the chest's lowering of a use that ended; whether a put leave's chest can take nothing more. */
async function countUse(context: SkillContext, used: UsedLoan, { chest, moved, error, counted = null }: LentUse): Promise<boolean> {
  const opened = error === null || (OPENED_CODES.test(error) && !UNSEEN_CODES.test(error));
  const full = (moved.length > 0 || opened) && await countLoanMove(context, used, { chest, moved, error, counted, opened });
  const gone = error?.includes(GONE_CODE) === true;
  if (gone) used.board.found(used.loan, chest, null);
  else if (full) used.board.noRoom(used.loan, chest);
  return gone || full;
}

/** Whether a chest seen so takes more of any of `items`: a slot is free, or a stack of one of them is short of the game's stack size. */
function takesMore({ slotCount, contents }: NonNullable<ReturnType<typeof seenChest>>, items: readonly ItemCount[]): boolean {
  return contents.length < slotCount || contents.some((stack) => items.some(({ item }) => item === stack.item) && stack.count < (stackSizeOf(stack.item) ?? DEFAULT_STACK));
}

/** The loan a use drew on, on the board it stands on, with the bot that holds it. */
interface UsedLoan {
  readonly board: ChestBoard;
  readonly self: string;
  readonly loan: ChestLoan;
}

/** A use as {@link countLoanMove} counts it. */
interface LoanMove extends LentUse {
  readonly counted: readonly ItemCount[] | null;
  /** The use got as far as the chest's window, whatever it moved. */
  readonly opened: boolean;
}

/**
 * The count, the left record, the chest's lowering and the report of a use that moved something or opened its chest; whether
 * a put leave's chest was seen with no room for any of what is still to put.
 */
async function countLoanMove(context: SkillContext, { board, self, loan }: UsedLoan, { chest, moved, error, counted, opened }: LoanMove): Promise<boolean> {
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
  return put && opened && seen !== null && !takesMore(seen, leftToTake(loan));
}

/** What the grant rows of the loan's op allow of each item now; empty when they cannot be read. */
async function grantedNow(runtime: Pick<SkillContext["runtime"], "queryBotData">, { self, loan }: UsedLoan): Promise<ReadonlyMap<string, number>> {
  const sql = grantSql(self, loan.ask.owner, opOf(loan.ask));
  if (sql === null) return new Map();
  const rows = await runtime.queryBotData(sql).then((found) => found.map((row) => grantRow(row)), () => []);
  return new Map(rows.flatMap((row) => (row === null ? [] : [[row.item, row.remaining] as const])));
}

/**
 * Takes off the loan what a use left spent ({@link ChestBoard.keepSpent}): what the grant rows lost since `before` that
 * `moved` does not account for, the reserve of a use a reflex cut or of an unanswered click, or a take above the grant. No
 * later write then gives it back, and a loan with nothing left ends at the next settle, so its owner can be asked again.
 * Left alone: a loan never written (the rows are an earlier grant's), rows a trade's deposit holds, and rows not read.
 */
async function keepSpentOff(runtime: Pick<SkillContext["runtime"], "queryBotData">, used: UsedLoan, before: ReadonlyMap<string, number>, moved: readonly ItemCount[]): Promise<void> {
  const { board, self, loan } = used;
  if (loan.written === undefined || (opOf(loan.ask) === "put" && board.putHeld(loan.ask.owner, self))) return;
  const after = await grantedNow(runtime, used);
  const spent = [...before].flatMap(([item, count]) => {
    const left = after.get(item);
    return left === undefined ? [] : [[item, count - left - heldOf(moved, item)] as const];
  });
  board.keepSpent(loan, new Map(spent), moved);
}

/** The chest at `at` as `self`'s own data last saw it, for a report to its owner; null with no readable row. */
export async function seenByMe(runtime: Pick<SkillContext["runtime"], "queryBotData">, self: string, at: Position, dimension: string): Promise<ReturnType<typeof seenChest>> {
  const sql = seenChestSql(self, at, dimension);
  if (sql === null) return null;
  const [seen] = await runtime.queryBotData(sql).then((rows) => rows.map((row) => seenChest(row)), () => []);
  return seen ?? null;
}
