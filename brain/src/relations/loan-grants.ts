// The asker's grant of an owner's yes on the runtime: written while the loan runs, revoked after the owner's stop.
import { quotedName } from "#src/actions/chest-access/contract.ts";
import type { ChestAccess } from "../runtime-side-calls.ts";
import type { ChestAsksDeps } from "./chest-asks.ts";
import { grantRevision, leftToTake, opOf, type ChestLoan } from "./chest-board.ts";
import { itemsText, loanRows } from "./chest-lines.ts";

/** A grant, a revoke or a report the body cannot take is tried again this long after. */
export const RETRY_MS = 5_000;

/** What a loan writes: its grant or its revoke. */
type LoanAccess = Exclude<ChestAccess, { readonly operation: "report" }>;

export class LoanGrants {
  /** The loans whose grant or revoke threw: when to try again, and their {@link grantRevision} then. */
  private readonly retryAt = new WeakMap<ChestLoan, { readonly at: number; readonly revision: number }>();

  constructor(private readonly deps: ChestAsksDeps) {}

  /**
   * Writes the grant of an owner's yes, or revokes it after the owner's stop; a grant ended or all taken leaves the board.
   * A put leave waits for a trade's deposit to end and is then written again, its wait after a failed send dropped; so is a
   * leave whose lender moved what it allows.
   */
  async settle(loan: ChestLoan): Promise<void> {
    const { board, now, grantMinutes, log } = this.deps;
    const at = now();
    const left = loan.lentAt + grantMinutes * 60_000 - at;
    const spent = !loan.stopped && leftToTake(loan).length === 0;
    // The rows of a leave its lender moved may still allow more than it holds: they are revoked before it goes.
    if (left <= 0 || (spent && loan.changes === 0)) return board.endLoan(loan);
    const over = loan.stopped || spent;
    const { ask: { owner }, changes } = loan;
    const revision = grantRevision(loan);
    if (!over && loan.written === revision) return;
    const retry = this.retryAt.get(loan);
    if (retry?.revision === revision && at < retry.at) return;
    // The grant ends with the loan, so one written late gets only what is left of it (whole minutes, as the tool takes).
    const kind = opOf(loan.ask);
    const items = leftToTake(loan);
    const access: LoanAccess = over ? { operation: "revoke", kind, owner } :{ operation: "grant", ...(kind === "put" && { kind }), owner, items, minutes: Math.ceil(left / 60_000) };
    const again = loan.written !== undefined;
    if (!(await this.send(access, loan, at))) return;
    if (access.operation === "revoke") return board.endLoan(loan);
    // The revision read before the send: a change that came while it went is written next.
    loan.written = revision;
    if (again) return log(`wrote ${quotedName(owner)}'s leave again ${changes === 0 ? "after my trade" : `for ${itemsText(items)}`}`);
    const { answer } = loan.ask;
    // A player's yes never names a chest.
    if (answer?.lend === "yes" && answer.places.length === 0 && loan.ask.player !== true) log(`${owner} said yes but named no chest ${kind === "put" ? "with room" : `that holds ${itemsText(items)}`}`);
  }

  /**
   * Whether `access` must wait: a grant written while a use of its loan runs would give back what the use reserved, and a
   * trade's deposit holds the runtime's put grant that `loan` would write or end. A revoke does not wait for a use.
   */
  private mustWait({ operation }: LoanAccess, loan: ChestLoan): boolean {
    const { board, self } = this.deps;
    if (operation === "grant" && board.inUse(loan)) return true;
    return opOf(loan.ask) === "put" && board.putHeld(loan.ask.owner, self);
  }

  /**
   * Sends one grant or revoke; false when it must wait ({@link mustWait}), or when the body could not take it, to be tried again
   * (logged once a loan). A grant whose earlier try threw may be written already, so its rows are read first, unless the
   * loan was to be written again since: rows of an earlier write would read as the loan's. A refusal is logged and final.
   */
  private async send(access: LoanAccess, loan: ChestLoan, at: number): Promise<boolean> {
    const revision = grantRevision(loan);
    try {
      const written = access.operation === "grant" && this.retryAt.has(loan) && revision === 0 && (await this.alreadyWritten(loan));
      // Read right before the send: a use or a trade may have begun at any await above.
      if (this.mustWait(access, loan)) return false;
      if (written) {
        this.deps.log(`the chest grant for ${access.owner} is already written: not sent again`);
        return true;
      }
      const { status, error } = await this.deps.runtime.chestAccess(access);
      if (status !== "succeeded") this.deps.log(`the chest ${access.operation} for ${access.owner} ${status}: ${error ?? "no reason given"}`);
      return true;
    } catch (error) {
      if (!this.retryAt.has(loan)) this.deps.log(`could not ${access.operation} ${access.owner}'s chest grant, will try again: ${String(error)}`);
      this.retryAt.set(loan, { at: at + RETRY_MS, revision });
      return false;
    }
  }

  /**
   * Whether the grant rows show the loan's grant: its items and no other, none allowing more than was asked, none ending
   * before the loan does. A grant sent again after it was applied would give back what was taken since.
   */
  private async alreadyWritten(loan: ChestLoan): Promise<boolean> {
    const rows = await loanRows(this.deps, loan);
    const { items } = loan;
    return rows.length === items.length && items.every(({ item, count }) => rows.some((row) => row?.item === item && row.ofLoan && row.remaining <= count));
  }
}
