// The brain's roster of agents: bots are added and removed while the brain runs (plan 2026-12-23-launcher-one-brain Task 2a).
// The one place that connects, starts and stops an agent; `main.ts` builds the shared pieces and hands the bots to it.
import { dirname, join } from "node:path";
import { Agent } from "./agent.ts";
import { loadAgentPersonas, otherAgentsFor } from "./brain-args.ts";
import type { BrainLog } from "./brain-log.ts";
import type { ConversationBudget } from "./conversation/controller.ts";
import type { ChestBoard } from "./relations/chest-board.ts";
import type { EveryoneLines } from "./everyone-lines.ts";
import type { FirstContact } from "./first-contact.ts";
import type { FixedGameData } from "./gathering/fixed-game-data.ts";
import type { LocalizedChat } from "./llm-mind.ts";
import type { Mind } from "./mind.ts";
import { abortableSleep, MODEL_QUEUE_FILE, type ModelQueue } from "./model-queue.ts";
import { monotonicNow } from "./monotonic-clock.ts";
import { OtherAgents } from "./other-agents.ts";
import type { Persona } from "./persona.ts";
import type { TradeBoard } from "./relations/board.ts";
import type { BotRuntime } from "./runtime-client.ts";
import type { SpeakerBudget } from "./speaker-budget.ts";
import type { TillFacts } from "./farming/site.ts";
import { Follows } from "./skills/follows.ts";
import type { VillageBoard } from "./village/board.ts";

/** A runtime the roster closes when its bot leaves. */
export type RosterRuntime = BotRuntime & { close(): Promise<void> };

export interface RosterDeps {
  loadPersona(path: string): Promise<Persona>;
  /** The bot's brain log, then its runtime: its first contact with its host, both on the one wait of `contact` (first-contact.ts, as `meetBot`). */
  openBrainLog(url: string, contact: FirstContact): Promise<BrainLog | null>;
  connect(url: string, clientName: string, username: string, contact: FirstContact): Promise<RosterRuntime>;
  createMind(persona: Persona, brainLog: BrainLog | null): Mind;
  /** One formatted line; the roster adds nothing but its own wording. */
  log(line: string): void;
  /** A bot's wait for a remove's bound; the default is the real timer, the tests pass the fake clock's. */
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

/** What every bot of the process shares (`main.ts` builds it once, before the first bot). */
export interface RosterShared {
  readonly tradeBoard: TradeBoard;
  /** The chest board: a bot joins it on start (its Agent gets the board too) and leaves it on remove, like the trade board. */
  readonly chestBoard?: ChestBoard;
  /** The village board: a bot joins it on start and leaves it on remove, like the trade board. */
  readonly village: VillageBoard;
  readonly everyone: EveryoneLines;
  readonly speakerBudget: SpeakerBudget;
  readonly soil: TillFacts;
  /** The game's recipes and drops, read once for every bot of the process (absent: each agent reads its own). */
  readonly gameData?: FixedGameData;
  readonly budget: ConversationBudget;
  readonly queue: ModelQueue;
  readonly stopWords: readonly string[];
  readonly knownNames: readonly string[];
  /** The `--other-agent` names every bot lists as others, beside the roster's own. */
  readonly extraOthers: readonly string[];
  readonly otherAgentsFile: string | null;
  readonly localizedChat?: LocalizedChat;
  /** The process's goal-call cap, applied to every persona it loads. */
  readonly goalCalls?: number;
  readonly pollMs?: number;
  /** The chance source of every agent's draws; tests script it. Default `Math.random` (the agent's own default). */
  readonly random?: () => number;
  /** The roll on whether an order is taken, of every agent; tests script it. Default `Math.random`. */
  readonly obeyRandom?: () => number;
}

/** A bot connected and its persona loaded, not yet running. */
export interface PreparedAgent {
  readonly id: string;
  readonly username: string;
  readonly persona: Persona;
  readonly runtime: RosterRuntime;
  readonly brainLog: BrainLog | null;
  readonly mind: Mind;
}

export interface RosterSpec {
  readonly id: string;
  readonly personaPath: string;
  readonly url: string;
}

/** A remove waits this long at most for a run and its talk to end (real time is only the backstop: the fake clock in tests). */
const REMOVE_BOUND_MS = 8_000;

interface Entry {
  readonly id: string;
  /** Empty until the persona loads. */
  username: string;
  readonly controller: AbortController;
  runtime: RosterRuntime | null;
  started: { readonly agent: Agent; readonly run: Promise<void>; readonly others: OtherAgents } | null;
}

export class BrainRoster {
  private readonly entries = new Map<string, Entry>();
  /** Who follows whom among its bots. */
  private readonly follows = new Follows();
  private readonly runs = new Set<Promise<void>>();
  /** The `done()` calls waiting now: a remove that stops waiting for a run wakes them, so they check the runs again. */
  private readonly doneWaiters = new Set<() => void>();
  /** Told once when a started bot's run ends by itself, with its error (never for a remove or the shutdown). */
  onStopped?: (id: string, error: string) => void;

  constructor(
    private readonly deps: RosterDeps,
    private readonly shared: RosterShared,
    private readonly shutdown: AbortSignal,
  ) {}

  /**
   * Connects one bot and loads its persona. The id is taken at once (a second prepare of a live id throws), so a remove
   * that comes while the connect is still pending wins: the connect's runtime is closed and nothing is started.
   */
  async prepare(spec: RosterSpec): Promise<PreparedAgent> {
    if (this.entries.has(spec.id)) throw new Error(`${spec.id} is already in the roster`);
    const entry: Entry = { id: spec.id, username: "", controller: new AbortController(), runtime: null, started: null };
    this.entries.set(spec.id, entry);
    try {
      const [persona] = await loadAgentPersonas([spec.personaPath], this.shared.goalCalls, this.deps.loadPersona);
      if (persona === undefined) throw new Error(`no persona in ${spec.personaPath}`);
      const username = persona.username;
      const clash = [...this.entries.values()].find((other) => other !== entry && other.username !== "" && other.username.toLowerCase() === username.toLowerCase());
      if (clash !== undefined) throw new Error(`username ${username} is already in the roster`);
      entry.username = username;
      // One wait for a starting body covers both calls, and its lines are the bot's own.
      const contact: FirstContact = { log: (line) => this.deps.log(`${new Date().toISOString()} [${persona.id}] ${line}`), since: monotonicNow() };
      const brainLog = await this.deps.openBrainLog(spec.url, contact);
      const mind = this.deps.createMind(persona, brainLog);
      const runtime = await this.deps.connect(spec.url, `agent-${persona.id}`, username, contact);
      if (this.entries.get(spec.id) !== entry) {
        await runtime.close();
        throw new Error(`${spec.id} was removed before it started`);
      }
      entry.runtime = runtime;
      return { id: spec.id, username, persona, runtime, brainLog, mind };
    } catch (error) {
      if (this.entries.get(spec.id) === entry) this.entries.delete(spec.id);
      throw error;
    }
  }

  /** Starts a prepared bot: its agent runs until the shutdown or its own remove. */
  start(prepared: PreparedAgent, afterMs: number | null): void {
    const entry = this.entries.get(prepared.id);
    if (entry === undefined || entry.runtime !== prepared.runtime) throw new Error(`${prepared.id} was removed before it started`);
    const { persona, runtime, mind, brainLog } = prepared;
    const log = (line: string): void => this.deps.log(`${new Date().toISOString()} [${persona.id}] ${line}`);
    if (brainLog !== null) {
      // <server dir>/bots/<bot>/brain.jsonl: the queue file goes in the server folder, where the monitor finds it from any bot.
      this.shared.queue.useFile(join(dirname(dirname(dirname(brainLog.path))), MODEL_QUEUE_FILE));
    }
    const others = new OtherAgents(persona.username, otherAgentsFor(persona.username, [], this.shared.extraOthers), this.shared.otherAgentsFile, { log });
    this.shared.chestBoard?.join(persona.username);
    const agent = new Agent({
      persona,
      runtime,
      mind,
      otherAgents: { names: () => this.namesFor(entry, others) },
      knownNames: this.shared.knownNames,
      soil: this.shared.soil,
      ...(this.shared.gameData !== undefined && { gameData: this.shared.gameData }),
      everyone: this.shared.everyone,
      speakerBudget: this.shared.speakerBudget,
      stopWords: this.shared.stopWords,
      tradeBoard: this.shared.tradeBoard,
      follows: this.follows,
      villageBoard: this.shared.village,
      ...(this.shared.chestBoard !== undefined && { chestBoard: this.shared.chestBoard }),
      conversations: {
        budget: this.shared.budget,
        modelFree: () => this.shared.queue.freeFor(persona.id),
        waitForModel: (ms, waitSignal) => this.shared.queue.freeWithin(persona.id, ms, AbortSignal.any([waitSignal, this.shutdown, entry.controller.signal])),
        // Its own remove ends a talk's summary that waits in line, as the brain's shutdown does.
        shutdown: AbortSignal.any([this.shutdown, entry.controller.signal]),
      },
      ...(this.shared.localizedChat !== undefined && { localizedChat: this.shared.localizedChat }),
      ...(this.shared.pollMs !== undefined && { pollMs: this.shared.pollMs }),
      ...(this.shared.random !== undefined && { random: this.shared.random }),
      ...(this.shared.obeyRandom !== undefined && { obeyRandom: this.shared.obeyRandom }),
      log,
      ...(brainLog !== null && { journal: (event) => brainLog.write(event) }),
    });
    this.shared.queue.started(persona.id);
    const after = afterMs === null ? "first" : `+${(afterMs / 1000).toFixed(1)}s after the previous`;
    log(`started ${persona.id} (${after}, ${this.shared.queue.inFlight()} model calls in flight)`);
    const signal = AbortSignal.any([this.shutdown, entry.controller.signal]);
    // A run that ends by itself (not by its remove or the shutdown) is told to the roster once, with its error.
    const told = (error: string): void => {
      if (!signal.aborted) this.onStopped?.(entry.id, error);
    };
    const run = agent.run(signal).then(
      () => told("ended"),
      (error: unknown) => {
        log(`stopped on error: ${String(error)}`);
        told(String(error));
      },
    );
    this.runs.add(run);
    void run.finally(() => this.runs.delete(run));
    entry.started = { agent, run, others };
  }

  /**
   * Removes a bot. Its id and its names leave every list first, then its run is stopped and its talk ended, waiting at
   * most REMOVE_BOUND_MS for both; its runtime is closed last, so the notes of its talk are saved before the close.
   */
  async remove(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (entry === undefined) return false;
    this.entries.delete(id);
    entry.controller.abort();
    this.leaveBoards(entry);
    const started = entry.started;
    if (started !== null) {
      const bound = new AbortController();
      const ended = Promise.all([started.run, started.agent.endTalk()]).then(
        () => undefined,
        (error: unknown) => this.deps.log(`[${id}] stopped on error: ${String(error)}`),
      );
      const sleep = this.deps.sleep ?? abortableSleep;
      const timeout = sleep(REMOVE_BOUND_MS, bound.signal).catch(() => undefined);
      await Promise.race([ended, timeout]);
      bound.abort();
      this.runs.delete(started.run);
      for (const wake of [...this.doneWaiters]) wake();
      // A run that ended late may have posted a village move or a line to everyone under the name: both are taken off again.
      this.leaveBoards(entry);

      // A run that outlives its bound no longer holds `done()`: its signal was aborted at the remove's start, so it ends on its own later.
    }
    if (entry.runtime !== null) {
      try {
        await entry.runtime.close();
      } catch (error) {
        this.deps.log(`[${id}] close failed: ${String(error)}`);
      }
    }
    return true;
  }

  /**
   * Takes the bot's name off the boards: its open trades, moves and chest asks end, its lines to everyone are forgotten.
   * A board that throws (another bot's callback) is logged: the other boards are still left and the remove goes on to close
   * the bot (review 2026-12-28, watch 5).
   */
  private leaveBoards(entry: Entry): void {
    // A bot of the roster that holds this name now (added while this remove was ending) keeps its place.
    const name = entry.username.toLowerCase();
    if (name === "" || [...this.entries.values()].some((other) => other.username.toLowerCase() === name)) return;
    const { tradeBoard, chestBoard, everyone, village } = this.shared;
    for (const [label, board] of Object.entries({ trade: tradeBoard, chest: chestBoard, everyone, village })) {
      try {
        board?.leave(entry.username);
      } catch (error) {
        this.deps.log(`[${entry.id}] leaving the ${label} board failed: ${String(error)}`);
      }
    }
  }

  /** The names a bot lists as its others: every other bot of the roster (prepared ones too), the fixed ones and the file's. */
  otherNames(id: string): string[] {
    const entry = this.entries.get(id);
    if (entry === undefined) throw new Error(`${id} is not in the roster`);
    return this.namesFor(entry, entry.started?.others ?? { names: () => [] });
  }

  /** Resolves once every started run has ended. */
  async done(): Promise<void> {
    while (this.runs.size > 0) {
      let wake!: () => void;
      const released = new Promise<void>((resolve) => { wake = resolve; });
      this.doneWaiters.add(wake);
      await Promise.race([Promise.all([...this.runs]), released]);
      this.doneWaiters.delete(wake);
    }
  }

  private namesFor(entry: Entry, others: { names(): readonly string[] }): string[] {
    const rosterNames = [...this.entries.values()].filter((other) => other !== entry && other.username !== "").map((other) => other.username);
    return otherAgentsFor(entry.username, [...rosterNames, ...others.names()], this.shared.extraOthers);
  }
}
