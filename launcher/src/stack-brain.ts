// The one brain process of the launcher's bots (spec 2026-12-23 D1-D4): it is started on the first add, takes a bot in or
// out by a line on its stdin, and answers each command by a line on its stdout (`brain/src/roster-protocol.ts`).
import { parseRosterEvent, rosterCommandLine, type RosterCommand, type RosterEvent } from "../../brain/src/roster-protocol.ts";
import { appEntry } from "./paths.ts";
import { describeExit, isStopRequested, logFile, otherAgentsFile, waitUntilReady, writeOtherAgents, type RunningBot, type StackState } from "./stack-state.ts";
import type { Child, ChildExit } from "./processes.ts";

/** How long a `remove` may wait for its answer before the launcher goes on (the bot is forgotten either way). */
const BRAIN_REMOVE_TIMEOUT_MS = 10_000;
const BRAIN_STOP_TIMEOUT_MS = 10_000;

/** The brain child and what the launcher knows of the characters in it. */
export interface BrainProcess {
  readonly child: Child;
  /** The ids the brain has taken in (`added`) and not taken out since. */
  readonly held: Set<string>;
  /** The seq of the latest command sent for each id: an event of any other seq is an answer to a command that no longer counts. */
  readonly seqs: Map<string, number>;
  /**
   * The latest answer for each id, of the command its `seq` names: `added`, `add-failed`, `removed`, or the `stopped` of a bot
   * still starting. Cleared by the next command for that id.
   */
  readonly answers: Map<string, RosterEvent>;
}

type Command = { readonly cmd: "add"; readonly id: string; readonly persona: string; readonly url: string } | { readonly cmd: "remove"; readonly id: string };

const brainLog = (state: StackState): string => logFile(state, "brain");
/** The line for a bot whose start a stop overtook (the stack's and the bot's own stop say the same). */
export const stoppedWhileStarting = (bot: RunningBot): string => `${bot.username} was stopped while it was starting.`;

/** The manifest's `brainEnv` plus the model endpoint from the settings: the brain's only configuration besides flags. */
export function brainEnvironment(state: StackState): Record<string, string> {
  const { llm } = state.settings;
  const endpoint: Record<string, string> = llm.kind === "remote" ? { MINE_AI_LLM_BASE_URL: llm.baseUrl, MINE_AI_LLM_API_KEY: llm.apiKey } : { MINE_AI_LLM_BASE_URL: `${state.ollama?.baseUrl}/v1` };
  return { ...state.manifest.brainEnv, ...endpoint, MINE_AI_LLM_MODEL: llm.model };
}

/** The flags of the one brain: no `--agent`, the characters come on its stdin (`--roster-stdin`). */
function brainArguments(state: StackState): string[] {
  return [
    appEntry(state.deps.appRoot, "brain/src/main.ts"),
    "--roster-stdin",
    "--other-agents-file", otherAgentsFile(state),
    "--model-slots", String(state.manifest.brainModelSlots),
    "--start-gap", String(state.manifest.brain.startGapS),
    "--start-when-free",
  ];
}

/** Starts the brain, which `state.brain` then names. Its lines count only while it is `state.brain`: a stopped brain's late answers are ignored. */
function startBrain(state: StackState): BrainProcess {
  const held = new Set<string>();
  const seqs = new Map<string, number>();
  const answers = new Map<string, RosterEvent>();
  const child = state.children.spawn("brain", state.deps.bunPath, brainArguments(state), {
    env: brainEnvironment(state),
    cwd: state.deps.appRoot,
    logFile: brainLog(state),
    stdin: "pipe",
    onLine: (line) => {
      const event = parseRosterEvent(line);
      if (event !== null && state.brain === brain) takeEvent(state, brain, event);
    },
  });
  const brain: BrainProcess = { child, held, seqs, answers };
  state.brain = brain;
  void child.exited.then((exit) => {
    // An exit nobody asked for: the brain is forgotten, then restarted with its running bots. A stop cleared `state.brain` before.
    if (state.brain !== brain) return;
    state.brain = null;
    brainCrashed(state, exit);
  });
  return brain;
}

/** The line the players read when the launcher starts the brain again. */
const restartLine = (exit: ChildExit): string =>
  `The brain ended (${describeExit(exit)}); starting it again. The bots pause thinking for a few seconds; what they were asked to do is forgotten.`;

/** A restart that threw leaves nothing queued to give its bots a brain: the error, then each bot without one and what to type. */
function sayRestartFailed(state: StackState, error: unknown): void {
  state.deps.say(`The brain did not start again (${(error as Error).message}). See ${brainLog(state)}.`);
  for (const bot of state.bots.values()) {
    if (bot.status !== "running" || state.brain?.held.has(bot.id)) continue;
    state.deps.say(`${bot.username} is not playing. Start it again with: craftyfolk bot stop ${bot.id}, then craftyfolk bot start ${bot.id}`);
  }
}

/**
 * Counts a brain's unrequested end and, when a bot is running, starts it again with them (queued behind the starts and stops
 * already waiting). The ends within `restartWindowMs` count toward `restartMax`: past it, each running bot ends with its line.
 * An end at exactly `restartWindowMs` after an earlier one no longer counts.
 */
function brainCrashed(state: StackState, exit: ChildExit): void {
  const running = [...state.bots.values()].filter((bot) => bot.status === "running");
  if (running.length === 0 || isStopRequested(state)) return;
  // Only an end that restarts the brain (or would have) counts: an end with no bot to play is not one of the ends the limit bounds.
  const at = state.deps.now();
  const { restartMax, restartWindowMs } = state.manifest.brain;
  state.brainExits = [...state.brainExits.filter((time) => at - time < restartWindowMs), at];
  if (state.brainExits.length > restartMax) {
    const minutes = restartWindowMs / 60_000;
    for (const bot of running) {
      bot.status = "ended";
      state.deps.say(
        `The brain ended more than ${restartMax} times in ${minutes} min; ${bot.username} is no longer playing. See ${brainLog(state)}. Start it again with: craftyfolk bot start ${bot.id}`,
      );
    }
    writeOtherAgents(state);
    return;
  }
  state.deps.say(restartLine(exit));
  const restart = (): Promise<void> => restartBrain(state);
  state.botQueue = state.botQueue.then(restart).catch((error: unknown) => sayRestartFailed(state, error));
}

/**
 * Takes each running bot the brain does not hold into a new brain, one add after the other. A bot whose add fails ends with
 * the add's line, unless it was stopped meanwhile. The loop ends at once when the brain it added to has ended, or a stop came.
 */
async function restartBrain(state: StackState): Promise<void> {
  for (const bot of [...state.bots.values()]) {
    if (isStopRequested(state)) return;
    if (bot.status !== "running" || state.brain?.held.has(bot.id)) continue;
    const failure = await addToBrain(state, bot);
    if (failure === null) continue;
    if (state.brain === null || isStopRequested(state)) return;
    if (bot.status !== "running") continue;
    bot.status = "ended";
    writeOtherAgents(state);
    state.deps.say(`${failure} ${bot.username} is no longer playing; start it again with: craftyfolk bot start ${bot.id}`);
    // A brain with no bot left stops, as after any other end of a bot (the fact: the brain stops when no bot is left).
    await stopIdleBrainOrSay(state);
  }
}

/**
 * Takes one event of the brain: an answer to the latest command of its id is kept. A `stopped` ends a running bot by itself;
 * one of a starting bot is the answer of its add (the add then fails with it).
 */
function takeEvent(state: StackState, brain: BrainProcess, event: RosterEvent): void {
  if (brain.seqs.get(event.id) !== event.seq) return;
  if (event.event === "stopped" && state.bots.get(event.id)?.status !== "starting") return stoppedByBrain(state, brain, event.id, event.error);
  brain.answers.set(event.id, event);
  if (event.event === "added") brain.held.add(event.id);
  if (event.event === "removed" || event.event === "stopped") brain.held.delete(event.id);
}

/** A character whose run ended by itself: its bot is ended and said so, the brain gets its `remove`, and an idle brain stops. */
function stoppedByBrain(state: StackState, brain: BrainProcess, id: string, error: string): void {
  brain.held.delete(id);
  const bot = state.bots.get(id);
  if (bot?.status !== "running") return;
  bot.status = "ended";
  writeOtherAgents(state);
  state.deps.say(`The brain stopped playing ${bot.username} (${error}). See ${brainLog(state)}. Start it again with: craftyfolk bot start ${bot.id}`);
  sendCommand(brain, { cmd: "remove", id });
  void stopIdleBrainOrSay(state);
}

/** Writes one command with the next seq for its id and returns that seq; the id's older answers stop counting. */
function sendCommand(brain: BrainProcess, command: Command): number {
  const seq = (brain.seqs.get(command.id) ?? 0) + 1;
  brain.seqs.set(command.id, seq);
  brain.answers.delete(command.id);
  brain.child.stdin?.write(`${rosterCommandLine({ ...command, seq } as RosterCommand)}\n`);
  return seq;
}

/**
 * Takes `bot` into the brain (starting the brain if none runs): its add waits for the brain's answer, the child's exit, a
 * stop or `brainAddMs`. Returns null when the brain took it in, else the line for the player. On time-out the bot's
 * `remove` is written, so a late `added` of that add does not leave it in the brain.
 */
export async function addToBrain(state: StackState, bot: RunningBot): Promise<string | null> {
  // A failed stop does not block the next start: the caller of the stop gets its rejection.
  await state.brainEnding.catch(() => undefined);
  // A stop of the stack or of this bot may have come during that wait: then no add is written, as nothing would take it out.
  if (isStopRequested(state) || state.bots.get(bot.id) !== bot || bot.status === "stopping" || bot.status === "ended") return stoppedWhileStarting(bot);
  if (bot.personaPath === undefined) return `The brain could not take in ${bot.username}: its persona file is not known.`;
  const brain = state.brain ?? startBrain(state);
  const seq = sendCommand(brain, { cmd: "add", id: bot.id, persona: bot.personaPath, url: `http://127.0.0.1:${bot.hostPort}/mcp` });
  // A `remove` of the bot (a stop) supersedes this add: it ends at once, whatever the brain answers for it.
  const superseded = (): boolean => brain.seqs.get(bot.id) !== seq;
  const answered = (): boolean => superseded() || brain.answers.get(bot.id)?.seq === seq;
  const outcome = await waitUntilReady(state, answered, brain.child.exited, state.manifest.waits.brainAddMs);
  if (outcome === "stopped") return stoppedWhileStarting(bot);
  if (outcome === "exited") return `The brain ended before it took ${bot.username} in. See ${brainLog(state)}.`;
  if (outcome === "timeout") {
    sendCommand(brain, { cmd: "remove", id: bot.id });
    return `The brain did not take ${bot.username} in within ${state.manifest.waits.brainAddMs / 1_000} s. See ${brainLog(state)}.`;
  }
  if (superseded()) return stoppedWhileStarting(bot);
  const answer = brain.answers.get(bot.id)!;
  if (answer.event === "add-failed") return `The brain could not take in ${bot.username}: ${answer.error}. See ${brainLog(state)}.`;
  if (answer.event === "stopped") {
    sendCommand(brain, { cmd: "remove", id: bot.id });
    return `The brain stopped ${bot.username} while it was starting (${answer.error}). See ${brainLog(state)}.`;
  }
  return null;
}

/**
 * Takes `bot` out of the brain: writes its `remove` and waits for the answer, the child's exit or a 10 s bound. The bot
 * leaves `held` either way. With no brain running, nothing is written.
 */
export async function removeFromBrain(state: StackState, bot: RunningBot): Promise<void> {
  const brain = state.brain;
  if (brain === null) return;
  const seq = sendCommand(brain, { cmd: "remove", id: bot.id });
  // A later remove of the same bot supersedes this one: the brain's `removed` for that later seq ends this wait too.
  const removed = (): boolean => {
    const answer = brain.answers.get(bot.id);
    return answer?.event === "removed" && answer.seq >= seq;
  };
  await waitUntilReady(state, removed, brain.child.exited, BRAIN_REMOVE_TIMEOUT_MS);
  brain.held.delete(bot.id);
}

/**
 * Writes the bot's `remove` and goes on at once, for a host that ended by itself (nothing to wait for; the brain's
 * answer, if any, is for a seq that no longer counts). With no brain running, nothing is written.
 */
export function dropFromBrain(state: StackState, bot: RunningBot): void {
  const brain = state.brain;
  if (brain === null) return;
  sendCommand(brain, { cmd: "remove", id: bot.id });
  brain.held.delete(bot.id);
}

/**
 * Ends the brain at once, as each brain is killed today (spec D2: the world is saved as quickly as before): `state.brain` is
 * cleared first, so nothing it prints after this counts, and the child is killed. `state.brainEnding` is the stop, which the
 * next start waits for. Returns that promise.
 */
export function stopBrain(state: StackState): Promise<unknown> {
  if (state.brain !== null) {
    state.brain = null;
    state.brainEnding = state.children.stop("brain", { timeoutMs: BRAIN_STOP_TIMEOUT_MS });
  }
  return state.brainEnding;
}

/**
 * Stops the brain once no bot of the stack is left: a bot that is starting, running or stopping (its `remove` may still be
 * waiting for the talk to be saved) keeps it. A stop forgets its bot before it asks, so the last bot's stop still stops it.
 */
export function stopIdleBrain(state: StackState): Promise<unknown> {
  const busy = [...state.bots.values()].some((bot) => bot.status !== "ended");
  return busy ? Promise.resolve() : stopBrain(state);
}

/** Says a brain that did not stop cleanly on its own line; the caller goes on either way. */
export function sayBrainStopFailed(state: StackState, error: unknown): void {
  state.deps.say(`The brain did not stop cleanly (${(error as Error).message}). See ${brainLog(state)}.`);
}

/** `stopIdleBrain` that never rejects: a failed stop is said (`sayBrainStopFailed`) and the caller goes on. */
export async function stopIdleBrainOrSay(state: StackState): Promise<void> {
  try {
    await stopIdleBrain(state);
  } catch (error) {
    sayBrainStopFailed(state, error);
  }
}
