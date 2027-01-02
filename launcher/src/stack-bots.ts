// One bot = one host process, taken into the one brain of the stack (`stack-brain.ts`) on start and out of it on stop (spec D3).
import { join } from "node:path";
import { appEntry } from "./paths.ts";
import { findPersona, listPersonas, type PersonaEntry } from "./personas.ts";
import { isPersonaId, settingsPath } from "./settings.ts";
import { addToBrain, dropFromBrain, removeFromBrain, stopIdleBrainOrSay, stoppedWhileStarting } from "./stack-brain.ts";
import type { ChildExit } from "./processes.ts";
import { describeExit, isStopRequested, logFile, waitUntilReady, writeOtherAgents, type BotStatus, type RunningBot, type StackState } from "./stack-state.ts";
import { watchBotConnection } from "./stack-connection.ts";

const HEALTH_REQUEST_TIMEOUT_MS = 2_000;
const BOT_STOP_TIMEOUT_MS = 10_000;

export type BotOutcome =
  | { readonly ok: true; readonly message: string }
  | { readonly ok: false; readonly reason: "unknown-persona" | "not-ready" | "already-running" | "not-running" | "failed"; readonly message: string };

const personasFolder = (state: StackState): string => join(state.root, "personas");

/**
 * The personas a bot can start from: a file whose id the settings refuse (a hidden file, a folder part) is none, so a bot
 * started from chat follows the rule of `settings.bots`. The chat commands list and look up with this, never `listPersonas`.
 */
export function startablePersonas(root: string): PersonaEntry[] {
  return listPersonas(root).filter((persona) => isPersonaId(persona.id));
}

/** The startable persona whose id, else username, is `name` (no case). */
function findStartablePersona(state: StackState, name: string): PersonaEntry | null {
  return findPersona(startablePersonas(state.root), name);
}

function unknownPersona(state: StackState, name: string): BotOutcome {
  return { ok: false, reason: "unknown-persona", message: `No persona "${name}": no file in ${personasFolder(state)} has that id or username. A persona file is <id>.json holding a "username" of 1 to 16 letters, digits or underscores; its id must not start with a dot.` };
}

/** Sets the status of a bot and tells the brain (`writeOtherAgents`). */
function setStatus(state: StackState, bot: RunningBot, status: BotStatus): void {
  bot.status = status;
  writeOtherAgents(state);
}

/** Drops `bot` from the stack; a newer bot with the same id (started after this one was stopped) stays. */
function forgetBot(state: StackState, bot: RunningBot): void {
  if (state.bots.get(bot.id) === bot) state.bots.delete(bot.id);
  writeOtherAgents(state);
}

function hostArguments(state: StackState, bot: RunningBot): string[] {
  const target = state.serverTarget!;
  const { commands } = state.settings;
  return [
    appEntry(state.deps.appRoot, "src/server/host.ts"),
    "--minecraft-host", target.host,
    "--minecraft-port", String(target.port),
    "--version", state.manifest.minecraft.version,
    "--username", bot.username,
    "--instance-id", bot.id,
    "--listen-port", String(bot.hostPort),
    "--data-root", join(state.root, "bot-data"),
    ...(commands.enabled ? ["--chat-command-prefix", commands.prefix] : []),
  ];
}

function usedPorts(state: StackState): Set<number> {
  return new Set([state.settings.controlPort, ...[...state.bots.values()].map((bot) => bot.hostPort)]);
}

async function hostIsHealthy(state: StackState, port: number): Promise<boolean> {
  try {
    return (await state.deps.fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS) })).ok;
  } catch {
    return false;
  }
}

/**
 * Tells the player when the host of a running bot ends by itself; its own stop is not reported. The bot is ended, its
 * `remove` is written without waiting, and an idle brain stops (a failed stop is said on its own line).
 */
function reportEndOf(state: StackState, bot: RunningBot, exited: Promise<ChildExit>): void {
  void exited.then((exit) => {
    if (bot.status !== "running") return;
    setStatus(state, bot, "ended");
    state.deps.say(`The host of ${bot.username} ended (${describeExit(exit)}); ${bot.username} is no longer playing. See ${logFile(state, `host-${bot.id}`)}. Start it again with: craftyfolk bot start ${bot.id}`);
    dropFromBrain(state, bot);
    void stopIdleBrainOrSay(state);
  });
}

/**
 * Starts the host, waits for its `/health`, then takes the bot into the brain. Returns the failure line, or null. The bot
 * may be stopped at any await (while it waits in the queue, for a port, for the health, for the brain's answer): it is
 * looked at again after each, before anything is spawned and before the outcome is classified, so a stopped bot leaves
 * no host behind; `stopBot` takes it out of the brain.
 */
async function launchBot(state: StackState, bot: RunningBot): Promise<string | null> {
  const { deps, manifest } = state;
  const stopped = stoppedWhileStarting(bot);
  const stillStarting = (): boolean => !isStopRequested(state) && state.bots.get(bot.id) === bot && bot.status === "starting";
  if (!stillStarting()) return stopped;
  bot.hostPort = await deps.freePort(state.settings.hostBasePort, usedPorts(state));
  if (!stillStarting()) return stopped;
  const host = state.children.spawn(`host-${bot.id}`, deps.bunPath, hostArguments(state, bot), { env: {}, cwd: deps.appRoot, logFile: logFile(state, `host-${bot.id}`) });
  const outcome = await waitUntilReady(state, () => hostIsHealthy(state, bot.hostPort), host.exited, manifest.waits.hostHealthMs);
  if (outcome !== "ready" || !stillStarting()) {
    await state.children.stop(`host-${bot.id}`, { timeoutMs: BOT_STOP_TIMEOUT_MS });
    if (!stillStarting()) return stopped;
    const reason = outcome === "exited" ? `ended before it was ready (${describeExit(await host.exited)})` : `did not answer within ${manifest.waits.hostHealthMs / 1_000} s`;
    return `The host of ${bot.username} ${reason}. See ${logFile(state, `host-${bot.id}`)}.`;
  }
  writeOtherAgents(state);
  let failure = await addToBrain(state, bot);
  // A stop that overtook the add ended the bot itself (`stopBot`: its remove, its host, the idle brain).
  if (!stillStarting()) return failure === null ? stopped : failure;
  // A host that ended while the brain took it in is the failure, whatever the brain answered: no running bot, and no fault of the brain.
  if (!host.isRunning()) failure = `The host of ${bot.username} ended (${describeExit(await host.exited)}) while the brain took it in. See ${logFile(state, `host-${bot.id}`)}.`;
  if (failure !== null) {
    // Forgotten before the start's cleanup: `startBot` then asks the idle brain to stop, as no bot plays in it.
    forgetBot(state, bot);
    await removeFromBrain(state, bot);
    await state.children.stop(`host-${bot.id}`, { timeoutMs: BOT_STOP_TIMEOUT_MS });
    return failure;
  }
  setStatus(state, bot, "running");
  reportEndOf(state, bot, host.exited);
  // Watches the host's connection until the bot stops or is removed (`stack-connection.ts`); a stack test supplies a no-op.
  void (deps.watchBotConnection ?? watchBotConnection)(state, bot);
  return null;
}

/** Why a bot has no server to join: a settings file that was not found (no setup yet) is told apart from one that sets none. */
function noServerToJoin(state: StackState): string {
  const file = settingsPath(state.root);
  if (!state.settingsFound) return `There is no settings file at ${file}, so there is no Minecraft server to join. Run the CraftyFolk setup again, or craftyfolk configure --server-local, then start CraftyFolk again.`;
  return `There is no Minecraft server to join. Set one in ${file} ("server"), then start CraftyFolk again.`;
}

/**
 * Starts the bot with the persona file `<root>/personas/<id>.json`: its host first, then the one brain takes it in once the
 * host answers `/health`. Starts run one at a time. A failure is reported to the player and leaves nothing running for that bot.
 */
export async function startBot(state: StackState, name: string): Promise<BotOutcome> {
  const notReady = (message: string): BotOutcome => ({ ok: false, reason: "not-ready", message });
  if (state.phase === "starting") return notReady("CraftyFolk is still starting; start the bot when the console says it is ready.");
  if (state.phase === "failed") return notReady(`CraftyFolk did not start: ${state.problem}`);
  if (state.phase !== "running") return notReady("CraftyFolk is stopping.");
  if (state.serverTarget === null) return notReady(noServerToJoin(state));
  const persona = findStartablePersona(state, name);
  if (persona === null) return unknownPersona(state, name);
  const id = persona.id;
  const existing = state.bots.get(id);
  if (existing?.status === "ended") {
    await stopBot(state, id);
    // Looked at again from the top: another start of this bot, or a stop of the stack, may have come during that stop.
    return startBot(state, name);
  }
  if (existing?.status === "stopping") return notReady(`${persona.username} is stopping; start it again once it has stopped.`);
  if (existing) return { ok: false, reason: "already-running", message: `${persona.username} is already ${existing.status === "starting" ? "starting" : "running"}.` };
  const bot: RunningBot = { id, username: persona.username, hostPort: 0, status: "starting", personaPath: persona.path };
  state.bots.set(id, bot);
  writeOtherAgents(state);
  const run = state.botQueue.then(() => launchBot(state, bot));
  state.botQueue = run.catch(() => undefined);
  let failure: string | null;
  try {
    failure = await run;
  } catch (error) {
    failure = `${persona.username} could not start: ${(error as Error).message}`;
  }
  if (failure === null) return { ok: true, message: `${persona.username} is running (host port ${bot.hostPort}).` };
  // Only this start's own bot is cleaned up: after a stop the id may belong to a newer start, and a bot being stopped is forgotten by `stopBot`.
  if (state.bots.get(id) === bot) {
    if (bot.status === "starting") forgetBot(state, bot);
    await state.children.stop(`host-${id}`, { timeoutMs: BOT_STOP_TIMEOUT_MS });
  }
  // The failed start may have been the last bot playing: the brain it left alone is stopped (no bot playing, no brain).
  await stopIdleBrainOrSay(state);
  return { ok: false, reason: "failed", message: failure };
}

/** The running bot `name` means: its id first (a bot outlives its persona file), else its persona's id, else its username (no case). */
function findRunningBot(state: StackState, name: string): RunningBot | null {
  const byId = state.bots.get(name) ?? state.bots.get(findStartablePersona(state, name)?.id ?? "");
  if (byId) return byId;
  const wanted = name.toLowerCase();
  return [...state.bots.values()].find((bot) => bot.username.toLowerCase() === wanted) ?? null;
}

/**
 * Takes the bot out of the brain, ends its host, then stops the brain if no other bot plays in it. `name` is a persona id
 * or username. A bot that does not run is a `not-running` answer, not an error. A brain that does not stop is said on its
 * own line; the stop still answers ok.
 */
export async function stopBot(state: StackState, name: string): Promise<BotOutcome> {
  const bot = findRunningBot(state, name);
  if (!bot) return { ok: false, reason: "not-running", message: `${findStartablePersona(state, name)?.username ?? name} is not running.` };
  const id = bot.id;
  if (bot.status === "stopping") return { ok: false, reason: "not-running", message: `${bot.username} is already stopping.` };
  setStatus(state, bot, "stopping");
  await removeFromBrain(state, bot);
  await state.children.stop(`host-${id}`, { timeoutMs: BOT_STOP_TIMEOUT_MS });
  forgetBot(state, bot);
  await stopIdleBrainOrSay(state);
  return { ok: true, message: `${bot.username} stopped.` };
}
