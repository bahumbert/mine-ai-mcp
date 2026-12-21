// The chat poll: the runtime's chat read into the inbox, and the inbox's messages handed to the agent one at a time.
import type { Heard, Inbox } from "../inbox.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, PlayerMessage } from "../runtime-client.ts";

/** What the chat poll needs from its agent. */
export interface ChatPollHost {
  readonly runtime: Pick<BotRuntime, "readMessages">;
  readonly log: (line: string) => void;
  readonly pollMs: number;
  readonly inbox: Inbox;
  /** When each speaker (lower case) was last heard; the poll sets it for every line it reads. */
  readonly lastHeard: Map<string, number>;
  /** Reacts to one message the inbox gave out. */
  readonly handle: (message: PlayerMessage, heard: Heard) => Promise<void>;
}

/** Reads the runtime's chat into the inbox and feeds the inbox's messages to the agent, one at a time. */
export class ChatPoll {
  /** Wakes the chat loop when a line arrives (it sleeps until the burst window of the last one ends). */
  private wakeChat: (() => void) | null = null;

  constructor(private readonly host: ChatPollHost) {}

  /** Ends the chat loop's sleep (a line arrived, or the agent is stopping). */
  wake(): void {
    this.wakeChat?.();
  }

  /**
   * One poll of the chat. Reading never waits for the chat tier: lines that come while it thinks are heard at once (and
   * may supersede its reply), so a "stop" is not stuck behind a queue of calls. A runtime restarting under a poll fails
   * the read: the next poll tries again (review B5). `unreadable`: the last poll failed; returns whether this one did.
   */
  async read(unreadable: boolean): Promise<boolean> {
    const { runtime, log, inbox, lastHeard } = this.host;
    try {
      for (const message of await runtime.readMessages()) {
        lastHeard.set(message.username.toLowerCase(), monotonicNow());
        inbox.push(message);
        this.wake();
      }
      return false;
    } catch (error) {
      if (!unreadable) log(`chat unreadable, retrying at the next poll (not logged again until a read works): ${String(error)}`);
      return true;
    }
  }

  /** The chat loop: one message at a time to the chat tier, once its speaker has paused for the burst window. */
  async loop(signal: AbortSignal): Promise<void> {
    const { inbox, pollMs, log, handle } = this.host;
    while (!signal.aborted) {
      const heard = inbox.next();
      if (heard === null) {
        const wait = Math.min(pollMs, inbox.readyIn() ?? Number.POSITIVE_INFINITY);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, wait);
          function done() {
            clearTimeout(timer);
            resolve();
          }
          this.wakeChat = done;
        });
        this.wakeChat = null;
        continue;
      }
      await handle(heard.message, heard).catch((error: unknown) => log(`could not handle "${heard.message.message}": ${String(error)}`));
    }
  }
}
