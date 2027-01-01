// The reports of an owner's chests (what a borrower saw in them), each kept until the runtime takes or refuses it.
import type { ChestAsksDeps } from "./chest-asks.ts";
import type { ChestReport } from "./chest-board.ts";
import { RETRY_MS } from "./loan-grants.ts";

/** A report not yet taken by the runtime, and when to try it again (0: not tried). */
interface UnsentReport {
  readonly report: ChestReport;
  readonly retryAt: number;
}

/** One chest's key: a report of it seen later replaces an unsent one. */
const reportKey = ({ dimension, position }: ChestReport): string => `${dimension} ${position.x} ${position.y} ${position.z}`;

export class ChestReports {
  /** The reports of my chests the runtime has neither taken nor refused, by chest. */
  private readonly unsent = new Map<string, UnsentReport>();

  constructor(private readonly deps: ChestAsksDeps) {}

  /** Sends my chests' reports, each kept until the runtime has taken it or refused it (logged once, then dropped). */
  async send(): Promise<void> {
    const { board, self, now, runtime, log } = this.deps;
    for (const report of board.takeReports(self)) this.keep(report);
    for (const [chest, { report, retryAt }] of this.unsent) {
      const at = now();
      if (at < retryAt) continue;
      const what = `${report.by}'s report of my chest at ${chest}`;
      try {
        const { status, error } = await runtime.chestAccess({ operation: "report", ...report });
        if (status !== "succeeded") log(`${what} ${status}: ${error ?? "no reason given"}`);
        this.unsent.delete(chest);
      } catch (error) {
        if (retryAt === 0) log(`could not note ${what}, will try again: ${String(error)}`);
        this.unsent.set(chest, { report, retryAt: at + RETRY_MS });
      }
    }
  }

  /** Holds `report` until it is sent, unless one of its chest seen later is held: askers hand theirs over after their walk. */
  private keep(report: ChestReport): void {
    const chest = reportKey(report);
    const held = this.unsent.get(chest);
    if (held !== undefined && held.report.observedAt > report.observedAt) return;
    this.unsent.set(chest, { report, retryAt: held?.retryAt ?? 0 });
  }
}
