// What the running stack is made of (state, outside dependencies, the snapshot the control server serves), the wait they share, and the other-agents file the one brain reads (written here).
import { join } from "node:path";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { chatAudience, type ChatAudience } from "./chat/audience.ts";
import { monotonicNow, wallNow } from "./clocks.ts";
import { appRoot } from "./paths.ts";
import { probeServer } from "./install/probe.ts";
import { ollamaExeFor } from "./install/ollama.ts";
import { applyPaperSettings, loadPaperSettings } from "./install/paper-settings.ts";
import type { BrainProcess } from "./stack-brain.ts";
import type { Manifest } from "./manifest.ts";
import { freePort } from "./ports.ts";
import { listProcesses, type ProcessLister } from "./process-list.ts";
import { killProcess, type Child, type ChildExit, type Children, type KillPid } from "./processes.ts";
import { settingsFileExists, settingsPath, type Settings } from "./settings.ts";

/** The part of `Children` the stack uses; tests supply a scripted one. */
export type ChildRunner = Pick<Children, "spawn" | "stop" | "stopAll">;

/** Everything the stack takes from outside, so a test starts no process, opens no socket and waits no real time. */
export interface StackDeps {
  fetch: typeof fetch;
  /** The monotonic clock: every duration and deadline (`clocks.ts`). */
  now(): number;
  /** The epoch time, for comparing with a time another process wrote (a host's ISO `at`); never for a duration. */
  wallNow(): number;
  sleep(ms: number): Promise<void>;
  probeServer: typeof probeServer;
  ollamaExe(): string | null;
  fileExists(path: string): boolean;
  /** Whether the data root holds a settings file, read once when the stack is created (`StackState.settingsFound`). */
  settingsFileExists(): boolean;
  freePort: typeof freePort;
  listProcesses: ProcessLister;
  killProcess: KillPid;
  /** The Bun that runs the launcher: it runs the hosts and brains too. */
  bunPath: string;
  appRoot: string;
  /** Merges the app's Paper settings (`packaging/paper-settings.json`) into the config files of `serverDir`; rejects with the file and key it could not merge. */
  applyPaperSettings(serverDir: string): Promise<void>;
  /** One line for the player: the console shows it and the launcher log keeps it. */
  say(line: string): void;
  /** Watches a started bot's host for a lost connection (`stack-connection.ts`); absent: the real watch. A stack test supplies a no-op, since the real one polls for as long as the bot runs. */
  watchBotConnection?(state: StackState, bot: RunningBot): void;
  /** Starts the chat command sources once the stack runs; absent: the real ones (`chat/sources.ts`). A stack test supplies a recording stand-in, since the real loops poll for as long as the stack runs. */
  startChatCommands?(state: StackState): ChatCommandsHandle;
}

/** The running chat command sources; `stop()` ends the polling and the listener and drops every answer still to come. */
export interface ChatCommandsHandle {
  stop(): Promise<void>;
}

/** `root`: the data root, where the install recorded the `ollama.exe` it put in a folder the player chose. */
export function realStackDeps(say: (line: string) => void, root: string): StackDeps {
  return {
    fetch,
    now: monotonicNow,
    wallNow,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    probeServer,
    ollamaExe: () => ollamaExeFor(root),
    fileExists: existsSync,
    settingsFileExists: () => settingsFileExists(root),
    freePort,
    listProcesses,
    killProcess,
    bunPath: process.execPath,
    appRoot: appRoot(),
    applyPaperSettings: async (serverDir) => void (await applyPaperSettings(serverDir, loadPaperSettings(join(appRoot(), "packaging", "paper-settings.json")))),
    say,
  };
}

export type BotStatus = "starting" | "running" | "stopping" | "ended";
export interface RunningBot {
  readonly id: string;
  readonly username: string;
  hostPort: number;
  status: BotStatus;
  /** The persona file the brain reads the bot from; set when the bot starts (`stack-brain.ts` `addToBrain` needs it). */
  personaPath?: string;
}

/** `failed`: a service could not start (`problem` says which) and nothing runs; the launcher stays up until the console has shown it. */
export type StackPhase = "starting" | "running" | "failed" | "stopping" | "stopped";

export interface StackState {
  readonly settings: Settings;
  readonly manifest: Manifest;
  readonly children: ChildRunner;
  readonly root: string;
  readonly deps: StackDeps;
  /** False when the data root had no settings file at creation: the settings are the defaults, and the lines say which path was read. */
  readonly settingsFound: boolean;
  phase: StackPhase;
  /** The one line saying why the stack could not come up; null while it is fine. */
  problem: string | null;
  readonly bots: Map<string, RunningBot>;
  /** The Ollama the brains use; `owned` is true only for the serve this launcher started (the only one it stops). */
  ollama: { readonly baseUrl: string; readonly pid?: number; readonly owned: boolean } | null;
  /** The local Minecraft server; its stdin is the console. */
  server: Child | null;
  /** Where the hosts connect; null when no server is set. */
  serverTarget: { readonly host: string; readonly port: number } | null;
  /** The start of the stack, so a stop request waits for it to give up instead of racing it. */
  bringUp: Promise<void> | null;
  stopping: Promise<void> | null;
  /** Bot starts run one after the other: two at once could pick the same free port. */
  botQueue: Promise<unknown>;
  /** The name our chat listener is logged in with while it is joined, else null; the brain must not answer it (`writeOtherAgents`). */
  listenerJoined: string | null;
  /** The brain process that plays every bot of the stack while it runs (`stack-brain.ts`); null when none runs. */
  brain: BrainProcess | null;
  /** The last brain stop: the next brain start waits for its child to end. Resolved when no stop is pending. */
  brainEnding: Promise<unknown>;
  /** The monotonic time of each brain end nobody asked for (a crash), for the restart limit (`manifest.brain.restartMax`). */
  brainExits: number[];
  /** The chat command sources while they run (started when the stack is `running`, stopped first by `stopStack`). */
  chatCommands: ChatCommandsHandle | null;
  /** Called with every line the local Minecraft server prints; the chat command console source sets it. */
  onServerLine?: ((line: string) => void) | undefined;
}

export const logFile = (state: StackState, name: string): string => join(state.root, "logs", `${name}.log`);

/** How a child ended, for a player's line: the spawn's error for one that never started (it has no code and no signal), else its signal or code. */
export const describeExit = (exit: ChildExit): string => exit.error ?? (exit.signal !== null ? `signal ${exit.signal}` : `code ${exit.code}`);

export function isStopRequested(state: StackState): boolean {
  return state.phase === "stopping" || state.phase === "stopped";
}

/** Failed writes already said: a failed state is said once, and a write that works makes the next failure news again. */
const writeFailureSaid = new WeakSet<StackState>();

/** The file the one brain reads for the other agents (`--other-agents-file`): `<root>/run/other-agents.json`. */
export const otherAgentsFile = (state: StackState): string => join(state.root, "run", "other-agents.json");

/**
 * Writes `<root>/run/other-agents.json` `{ "usernames": [...] }` (temporary file, then rename) for the brain
 * (`--other-agents-file`): the bots starting, running or stopping, plus the listener while it is joined. Called on every
 * bot status change; the brain re-reads the file, so no bot takes the listener for a player (the brain knows its own
 * bots by their adds). A failed write is said to the player once, never thrown: a running brain keeps its last list.
 */
export function writeOtherAgents(state: StackState, listenerName: string | null = state.listenerJoined): void {
  const usernames = [...state.bots.values()].filter((bot) => bot.status !== "ended").map((bot) => bot.username);
  if (listenerName !== null) usernames.push(listenerName);
  const file = otherAgentsFile(state);
  try {
    mkdirSync(join(state.root, "run"), { recursive: true });
    writeFileSync(`${file}.tmp`, `${JSON.stringify({ usernames })}\n`);
    renameSync(`${file}.tmp`, file);
    writeFailureSaid.delete(state);
  } catch (error) {
    if (writeFailureSaid.has(state)) return;
    writeFailureSaid.add(state);
    state.deps.say(`Could not write ${file} (${(error as Error).message}). If the chat command listener (${state.settings.commands.listenerName}) is on the server, a bot may answer it as if it were a player. Delete or fix ${join(state.root, "run")}, then stop and start the bots.`);
  }
}

const WAIT_POLL_MS = 500;

/**
 * Polls `check` every half second until it is true, `exited` settles (the process ended: no use waiting on), the
 * stack is asked to stop, or `timeoutMs` passed.
 */
export async function waitUntilReady(state: StackState, check: () => Promise<boolean> | boolean, exited: Promise<unknown>, timeoutMs: number): Promise<"ready" | "exited" | "timeout" | "stopped"> {
  let ended = false;
  void exited.then(() => (ended = true));
  const deadline = state.deps.now() + timeoutMs;
  while (state.deps.now() < deadline) {
    if (isStopRequested(state)) return "stopped";
    if (ended) return "exited";
    if (await check()) return "ready";
    await state.deps.sleep(WAIT_POLL_MS);
  }
  return ended ? "exited" : "timeout";
}

export interface StackStatus {
  readonly phase: StackPhase;
  readonly problem: string | null;
  readonly llm: { readonly kind: "local" | "remote"; readonly model: string };
  readonly server: "none" | "local" | "remote";
  /** The address a player joins (`localhost:25565`, or the remote server's); null with no server. */
  readonly join: string | null;
  readonly minecraftVersion: string;
  readonly settingsPath: string;
  /** False when `settingsPath` did not exist: the stack runs on the defaults. */
  readonly settingsFound: boolean;
  readonly bots: readonly { readonly id: string; readonly username: string; readonly hostPort: number; readonly status: BotStatus }[];
  /** The chat commands (`!bots` ...) the start banner explains: the prefix and who may use them. */
  readonly commands: { readonly prefix: string; readonly audience: ChatAudience };
}

/** The snapshot of the stack for `GET /status` and the start banner. */
export function describeStack(state: StackState): StackStatus {
  const { server, llm } = state.settings;
  const join = server.kind === "local" ? `localhost:${server.port}` : server.kind === "remote" ? `${server.host}:${server.port}` : null;
  return {
    phase: state.phase,
    problem: state.problem,
    llm: { kind: llm.kind, model: llm.model },
    server: server.kind,
    join,
    minecraftVersion: state.manifest.minecraft.version,
    settingsPath: settingsPath(state.root),
    settingsFound: state.settingsFound,
    bots: [...state.bots.values()].map(({ id, username, hostPort, status }) => ({ id, username, hostPort, status })),
    commands: { prefix: state.settings.commands.prefix, audience: chatAudience(state.settings, state.root) },
  };
}
