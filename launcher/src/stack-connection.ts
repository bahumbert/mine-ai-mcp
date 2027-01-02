// Tells the player when a running bot loses its Minecraft connection, when it is back, and when it does not try again
// (plan 2026-12-27-fix-lost-connection Task 4). The host's `GET /diagnostics/runtime` tells it (`runtime-supervisor-requests.ts`).
import { describeKick } from "./listener/listener.ts";
import { dropFromBrain, stopIdleBrainOrSay } from "./stack-brain.ts";
import { isStopRequested, writeOtherAgents, type RunningBot, type StackState } from "./stack-state.ts";

const WATCH_INTERVAL_MS = 5_000;
const DIAGNOSTICS_TIMEOUT_MS = 2_000;

/** Why the server refused a bot for good (the host's `outage.final`), as the player reads it. */
const FINAL_WHY: Partial<Record<string, string>> = {
  name_in_use: "another player is on the server with that name",
  banned: "the server banned it",
  not_whitelisted: "it is not on the server's whitelist",
};
const GAVE_UP_WHY = "its host gave up starting it";

/** The `outage` of the host's diagnostics: the loss, its final refusal (null when there is none) and whether a try is still due. */
interface Outage {
  readonly reason: string;
  readonly final: string | null;
  readonly retrying: boolean;
}

interface Diagnostics {
  readonly state?: unknown;
  readonly outage?: Outage | null;
}

/** Still this bot's running start in this stack: a stopped, removed or replaced bot is no longer watched. */
const stillWatched = (state: StackState, bot: RunningBot): boolean => state.bots.get(bot.id) === bot && bot.status === "running" && !isStopRequested(state);

/** The host's diagnostics, or null when the answer is missing or unreadable (the next turn asks again). */
async function readDiagnostics(state: StackState, bot: RunningBot): Promise<Diagnostics | null> {
  try {
    const answer = await state.deps.fetch(`http://127.0.0.1:${bot.hostPort}/diagnostics/runtime`, { signal: AbortSignal.timeout(DIAGNOSTICS_TIMEOUT_MS) });
    const body: unknown = await answer.json();
    return typeof body === "object" && body !== null ? (body as Diagnostics) : null;
  } catch {
    return null;
  }
}

/** The loss's reason as the player reads it: a kick's NBT text becomes its words. */
const reasonOf = (outage: Outage): string => describeKick(outage.reason).reason;

/**
 * Watches the host of a running bot every 5 s: says once when its connection is lost, once when it is back. When the
 * server refused the bot for good or the host gave up, says why, marks the bot `ended` (so `mine-ai bot start <id>`
 * starts it again) and ends. A bot stopped or removed from the stack ends the watch with no line.
 */
export async function watchBotConnection(state: StackState, bot: RunningBot): Promise<void> {
  let lostSaid = false;
  for (;;) {
    await state.deps.sleep(WATCH_INTERVAL_MS);
    if (!stillWatched(state, bot)) return;
    const diagnostics = await readDiagnostics(state, bot);
    if (diagnostics === null || !stillWatched(state, bot)) continue;
    const outage = diagnostics.outage ?? null;
    if (outage !== null && (outage.final !== null || !outage.retrying)) {
      const why = (outage.final === null ? undefined : FINAL_WHY[outage.final]) ?? GAVE_UP_WHY;
      bot.status = "ended";
      writeOtherAgents(state);
      state.deps.say(`${bot.username} lost the server (${reasonOf(outage)}) and does not try again: ${why}. Fix that, then: craftyfolk bot start ${bot.id}`);
      // As for a host that ended by itself (`stack-bots.ts`): the one brain gets the bot's remove, and an idle brain stops.
      dropFromBrain(state, bot);
      void stopIdleBrainOrSay(state);
      return;
    }
    if (outage !== null) {
      if (!lostSaid) {
        lostSaid = true;
        state.deps.say(`${bot.username} lost the server (${reasonOf(outage)}); trying again.`);
      }
      continue;
    }
    if (lostSaid && diagnostics.state === "ready") {
      lostSaid = false;
      state.deps.say(`${bot.username} is back.`);
    }
  }
}
