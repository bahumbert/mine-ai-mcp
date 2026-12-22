// The agent's wait while its body is stopped: the stop is logged and journaled once, each try waits a minute, and an answered call says the body is back.
import { MAX_ERROR_WAIT_MS } from "../model-wait.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BodyStopped } from "../runtime-stopped.ts";

export class BodyWait {
  /** When the stop was first met (monotonic ms), or null while no stop is waited for. */
  private since: number | null = null;

  constructor(
    private readonly log: (line: string) => void,
    private readonly journal: (step: string | null) => void,
    private readonly idle: (ms: number) => Promise<void>,
  ) {}

  /**
   * The body is stopped for good (the runtime gave up on it): the stop is logged and journaled once, then the agent
   * waits a minute per try until a call is answered (`back`). The objective stays where it is.
   */
  async enter(error: BodyStopped): Promise<void> {
    if (this.since === null) {
      this.since = monotonicNow();
      this.log(`body stopped: ${error.message}; waiting for the host to be restarted`);
      this.journal("body stopped");
    }
    await this.idle(MAX_ERROR_WAIT_MS);
  }

  /** A call was answered after the body was stopped: said once and the wait cleared. An agent that met no stop says nothing. */
  back(): void {
    if (this.since === null) return;
    const seconds = Math.round((monotonicNow() - this.since) / 1000);
    this.since = null;
    this.log(`body back after ${seconds} s`);
    this.journal(null);
  }
}
