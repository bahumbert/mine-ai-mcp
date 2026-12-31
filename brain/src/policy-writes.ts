// The brain's edits of the runtime's survival policy: one at a time, with one more try when the revision moved.
import { combatCallError, parseCombatEdit, type CombatEditOutcome } from "./combat-policy.ts";
import type { ItemCount } from "./runtime-types.ts";

/** The runtime refused the edit for a policy that moved under it or is still releasing its response. */
const REVISION_MOVED = /\[POLICY_(?:REVISION_STALE|SETTLING)\]/u;

interface Edit {
  readonly changes: Readonly<Record<string, unknown>>;
  readonly lifetime: "session" | "standing";
  /** The revision the caller read; the second try takes the one the refusal names. */
  readonly revision: string;
  readonly reason: string;
}

/** One client's policy edits, queued: the brain is the one writer, so its own edits never refuse each other for good. */
export class PolicyWrites {
  private last: Promise<unknown> = Promise.resolve();

  /** `send` calls `set_survival_policy` with this input; the reason is also the call's rationale. */
  constructor(private readonly send: (input: Readonly<Record<string, unknown>>, reason: string) => Promise<unknown>) {}

  async setScaffoldBlocks(blocks: readonly string[], revision: string): Promise<boolean> {
    const reason = "What I am fetching is for my work, not for scaffolding on the way.";
    return (await this.edit({ changes: { navigation: { scaffold_blocks: [...blocks] } }, lifetime: "session", revision, reason })).ok;
  }

  async setDigStraightDown(allowed: boolean, revision: string): Promise<boolean> {
    const reason = allowed ? "I may dig straight down." : "I never dig straight down: I go down by staircase.";
    return (await this.edit({ changes: { navigation: { dig_straight_down: allowed } }, lifetime: "session", revision, reason })).ok;
  }

  async setReportOpenSky(on: boolean, revision: string): Promise<boolean> {
    const reason = on ? "Report in view_status where my foreground route first leaves cover; routes are not changed." : "Stop reporting where routes leave cover; routes are not changed.";
    return (await this.edit({ changes: { navigation: { report_open_sky: on } }, lifetime: "session", revision, reason })).ok;
  }

  /** What automatic eating keeps for last (`food.keep`), the whole list. */
  async setFoodKept(items: readonly ItemCount[], revision: string): Promise<boolean> {
    const reason = "What I owe in a trade is eaten only when nothing else is left.";
    const keep = items.map(({ item, count }) => ({ item, count }));
    return (await this.edit({ changes: { food: { keep } }, lifetime: "session", revision, reason })).ok;
  }

  /** A standing combat stance; a call that fails outright is an outcome too, classified for the stance keeper. */
  async setCombatPolicy(changes: Readonly<Record<string, unknown>>, revision: string, reason: string): Promise<CombatEditOutcome> {
    try {
      return await this.edit({ changes: { combat: changes }, lifetime: "standing", revision, reason });
    } catch (error) {
      return { ok: false, revision: null, error: combatCallError(error) };
    }
  }

  /** Sent after every earlier edit; refused for a moved or settling policy, sent once more on the revision in force. */
  private edit({ changes, lifetime, revision, reason }: Edit): Promise<CombatEditOutcome> {
    const attempt = async (expected: string) =>
      parseCombatEdit(await this.send({ operation: "set", expected_revision: expected, changes, lifetime: { kind: lifetime }, reason }, reason));
    const run = async () => {
      const first = await attempt(revision);
      return first.ok || first.revision === null || !REVISION_MOVED.test(first.error ?? "") ? first : attempt(first.revision);
    };
    const queued = this.last.then(run);
    this.last = queued.catch(() => undefined);
    return queued;
  }
}
