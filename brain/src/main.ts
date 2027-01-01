import { chatSlotsFor, goalCallsLimit, loadAgentPersonas, parseBrainArgs, speakerBudgetLimits } from "./brain-args.ts";
import { botsReached, openBrainLog } from "./first-contact.ts";
import type { BrainLog } from "./brain-log.ts";
import { OpenAiCompatibleModel } from "./chat-model.ts";
import { readLocalizedChat } from "./chat-range.ts";
import { ConversationBudget, maxConversations } from "./conversation/controller.ts";
import { LlmMind, type LocalizedChat } from "./llm-mind.ts";
import { EveryoneLines } from "./everyone-lines.ts";
import { ChestBoard } from "./relations/chest-board.ts";
import { TradeBoard } from "./relations/board.ts";
import { VillageBoard } from "./village/board.ts";
import { ModelQueue, startStaggered } from "./model-queue.ts";
import { BrainRoster, type RosterDeps, type RosterShared } from "./roster.ts";
import { serveRoster } from "./roster-stdin.ts";
import { ENGINE_SETTINGS } from "./engine-settings.ts";
import { SpeakerBudget } from "./speaker-budget.ts";
import { parseStopWords } from "./stop-line.ts";
import { loadPersona, type Persona, type Tier } from "./persona.ts";
import { McpBotRuntime } from "./runtime-client.ts";
import { TillFacts } from "./farming/site.ts";
import { timeoutSignal } from "./wall-timers.ts";
import { FixedGameData } from "./gathering/fixed-game-data.ts";

const USAGE = `Usage: bun brain/src/main.ts (--agent <persona.json>=<mcp url> [--agent ...] | --roster-stdin) [--chat-model <id>] [--action-model <id>] [--planner-model <id>] [--model-slots <n>] [--chat-slots <n>] [--stop-words <list>] [--speaker-chat-per-minute <n>] [--speaker-chat-burst <n>] [--goal-calls-per-minute <n>] [--start-gap <seconds>] [--start-when-free] [--other-agent <username>] [--other-agents-file <path>] [--max-conversations <n>]

  --agent            A persona file and the MCP endpoint of the bot host playing it (repeat for more agents).
                     The persona's username must match that host's --username.
  --other-agent      Username of an AI agent run by another brain process (repeat for more): this brain's agents never
                     answer it, so two bots in separate brains cannot reply to each other forever.
  --other-agents-file
                     A JSON file { "usernames": string[] } the launcher keeps up to date with the bots playing (and its
                     chat listener): read again when it changes, so a bot started later is ignored at once. Without it
                     only --agent and --other-agent names are ignored.
  --known-names      Comma list of people the agents are talked to who are not players here (e.g. Opus): a message opening
                     a sentence with one of these names and a comma or colon is read as spoken to them.
  --<tier>-model     Model id for that tier, for every agent (overrides the environment).
  --model-slots      How many model calls the server runs at once (Ollama's OLLAMA_NUM_PARALLEL; default: env MODEL_SLOTS,
                     else unknown). Once known, a call takes a slot before it is sent and waits in the brain beyond them, so
                     the model timeout covers inference only; the monitor's "Model queue" panel shows how many wait.
  --chat-slots       The most model slots bot chat (narration, another bot's line, conversation) may hold at once (default: env
                     MODEL_CHAT_SLOTS, else 1 with 2 or more slots, else 0). Work and goals use any idle slot; a person's line
                     too, and with none idle takes one back. Needs --model-slots, and fewer than the slots (else the brain
                     refuses to start, [BAD_CHAT_SLOTS]).
                     Lanes order the calls of this one brain process.
  --stop-words       Comma list of words (default: env MINE_AI_STOP_WORDS, else none): a line that is only one of them (the
                     names it holds and its punctuation left out; "stop it" may be a word) stops the work of its speaker
                     and the character's own goals in the poll that reads it, without a model call, when the line is the
                     character's: it names her, or it is a whisper naming nobody, or its speaker has an order on her and
                     did not lately talk to another character. The chat tier still answers the line.
  --speaker-chat-per-minute, --speaker-chat-burst
                     One player's lines can cost the whole brain at most this many chat-tier decisions: --speaker-chat-burst
                     at once (default 15), then --speaker-chat-per-minute a minute (default 6; 0 turns the bound off), however
                     many bots they talk to (env MINE_AI_SPEAKER_CHAT_PER_MINUTE, MINE_AI_SPEAKER_CHAT_BURST). A held line
                     is read at the next token: 60 / per-minute seconds after the last one (the bots share the tokens, so the
                     last of N bots reading the same player waits up to N times that).
  --goal-calls-per-minute
                     Model calls a minute each agent may make for its own goal, 1 to 120 (default: env
                     MINE_AI_GOAL_CALLS_PER_MINUTE, else 6); orders and chat are never held back.
  --start-gap        Seconds between one agent's start and the next one's (default 0: all at once). The model server
                     queues first calls from many bots at once for a minute or more.
  --start-when-free  Also start the next agent only once a model slot is free (needs --model-slots).
  --roster-stdin     Serve the roster from stdin instead of --agent: add and remove commands in, one event line per command out
                     (the launcher's protocol, brain/src/roster-protocol.ts). Takes no --agent.
  --max-conversations  How many conversations this brain's characters may have opened at once (default 2; 0: none opens one).
                     Conversations are spec 2026-10-18-conversations-design.

Each agent thinks with three LLM tiers (ADR-008): chat (fast: answers and routes every message), action (turns a
request into skill steps) and planner (bigger jobs). They may all use the same model.

LLM environment (Bun also reads a .env file in the working directory):
  MINE_AI_LLM_BASE_URL          OpenAI-compatible base URL, e.g. https://openrouter.ai/api/v1 or http://127.0.0.1:11434/v1
  MINE_AI_LLM_API_KEY           API key if the provider needs one
  MINE_AI_LLM_MODEL             default model id for every tier
  MINE_AI_LLM_<TIER>_MODEL      per tier (CHAT, ACTION, PLANNER)
  MINE_AI_LLM_<TIER>_BASE_URL   per-tier provider, e.g. a fast host for CHAT (falls back to MINE_AI_LLM_BASE_URL)
  MINE_AI_LLM_<TIER>_API_KEY    key for that provider (falls back to MINE_AI_LLM_API_KEY)
  MINE_AI_LLM_JSON_MODE         "false" if the provider rejects response_format json_object (default true)
  MINE_AI_LLM_TIMEOUT_MS        per request, default 90000: with --model-slots it times the inference only (a call waits for a slot
                                in the brain first), without it the server's queue wait counts too
  MINE_AI_LLM_CONTEXT_TOKENS    the model's context window (also per tier), for the monitor's "context full" warning;
                                unset: read from Ollama (its OpenAI API cuts a longer prompt silently)
  MINE_AI_LLM_REASONING_EFFORT  thinking models (also per tier): sent as reasoning_effort, "none" turns thinking off
                                (much faster; recent Ollama models think by default); unset: the model's default

Chat range (the server's Localized Chat mod):
  MC_LOCALIZED_CHAT             "true" when the server limits how far talk carries (default false): the chat tier is told,
                                and may shout
  MC_CHAT_RANGE                 blocks talk carries (Manhattan; default 64)
  MC_SHOUT_FOOD_COST            hunger a shout costs, told to the chat tier (optional)`;

const DEFAULT_LLM_TIMEOUT_MS = 90_000;
// Chat routes as well as it speaks: at 0.7 the same line was read as for another player one time and as an order the
// next (addressee bench, 2026-10-04: the "Opus" lines 10/18 at 0.7, 14/18 at 0.4).
const TIER_TEMPERATURE: Readonly<Record<Tier, number>> = { chat: 0.4, action: 0.2, planner: 0.3 };

interface AgentSpec {
  readonly personaPath: string;
  readonly url: string;
}

function readSpecs(values: readonly string[]): AgentSpec[] {
  return values.map((value) => {
    const split = value.indexOf("=");
    if (split <= 0 || split === value.length - 1) throw new Error(`[BAD_AGENT_ARG] expected <persona.json>=<mcp url>, got ${value}`);
    return { personaPath: value.slice(0, split), url: value.slice(split + 1) };
  });
}

/** One bot's lines on the brain's console: the time, then who. */
function botLog(id: string): (line: string) => void {
  return (line) => console.log(`${new Date().toISOString()} [${id}] ${line}`);
}

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? undefined : value.trim();
}

function createModel(persona: Persona, tier: Tier, override: string | undefined): OpenAiCompatibleModel {
  const key = tier.toUpperCase();
  const model = override ?? env(`MINE_AI_LLM_${key}_MODEL`) ?? env("MINE_AI_LLM_MODEL");
  const baseUrl = env(`MINE_AI_LLM_${key}_BASE_URL`) ?? env("MINE_AI_LLM_BASE_URL");
  if (model === undefined || baseUrl === undefined) {
    throw new Error(`[LLM_NOT_CONFIGURED] ${persona.id}: no ${tier} model or base URL; set MINE_AI_LLM_BASE_URL and MINE_AI_LLM_MODEL (see --help)`);
  }
  return new OpenAiCompatibleModel({
    baseUrl,
    apiKey: env(`MINE_AI_LLM_${key}_API_KEY`) ?? env("MINE_AI_LLM_API_KEY") ?? null,
    model,
    jsonMode: env("MINE_AI_LLM_JSON_MODE") !== "false",
    timeoutMs: Number(env("MINE_AI_LLM_TIMEOUT_MS") ?? DEFAULT_LLM_TIMEOUT_MS),
    temperature: TIER_TEMPERATURE[tier],
    contextTokens: positiveInteger(env(`MINE_AI_LLM_${key}_CONTEXT_TOKENS`) ?? env("MINE_AI_LLM_CONTEXT_TOKENS")),
    reasoningEffort: env(`MINE_AI_LLM_${key}_REASONING_EFFORT`) ?? env("MINE_AI_LLM_REASONING_EFFORT") ?? null,
  });
}

function startGapMs(value: string | undefined): number {
  if (value === undefined) return 0;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`[BAD_START_ARG] --start-gap expects seconds (0 or more), got ${value}`);
  return seconds * 1000;
}

function positiveInteger(value: string | undefined): number | null {
  const number = Number(value);
  return value !== undefined && Number.isInteger(number) && number > 0 ? number : null;
}

/** One persona's mind, its three tiers counted by the brain's model queue and reported to its brain log. */
function createMind(
  persona: Persona,
  brainLog: BrainLog | null,
  queue: ModelQueue,
  overrides: Readonly<Record<"chat" | "action" | "planner", string | undefined>>,
  localizedChat: LocalizedChat | undefined,
): LlmMind {
  // The order check (plan 2026-12-10-order-completion-a8 T37) asks the action model, tracked once.
  const action = queue.track(createModel(persona, "action", overrides.action), persona.id);
  const models = {
    chat: queue.track(createModel(persona, "chat", overrides.chat), persona.id),
    action,
    check: action,
    planner: queue.track(createModel(persona, "planner", overrides.planner), persona.id),
  };
  console.log(`[${persona.id}] models: chat ${models.chat.name}, action ${models.action.name}, planner ${models.planner.name}`);
  console.log(`[${persona.id}] brain log: ${brainLog?.path ?? "none (the host did not say where its bot data is)"}`);
  return new LlmMind(models, brainLog === null ? undefined : (call) => brainLog?.write({ kind: "model", ...call }), localizedChat);
}

/** The relations settings of the first persona (the engine defaults with no persona, as with --roster-stdin). */
async function firstRelations(specs: readonly AgentSpec[], goalCalls: number | undefined): Promise<typeof ENGINE_SETTINGS.relations> {
  if (specs.length === 0) return ENGINE_SETTINGS.relations;
  const firstPersona = (await loadAgentPersonas([specs[0]!.personaPath], goalCalls, loadPersona))[0];
  if (firstPersona === undefined) throw new Error(`no persona in ${specs[0]!.personaPath}`);
  return firstPersona.settings.relations;
}

/** The launcher's bots: commands on stdin, events on stdout. SIGINT or SIGTERM closes the input, which stops the bots. */
async function serveStdinRoster(roster: BrainRoster, queue: ModelQueue, shutdown: AbortController, gapMs: number, startWhenFree: boolean): Promise<void> {
  const inputDone = new AbortController();
  process.once("SIGINT", () => inputDone.abort());
  process.once("SIGTERM", () => inputDone.abort());
  await serveRoster({
    roster,
    input: process.stdin,
    write: (line) => console.log(line),
    stop: () => shutdown.abort(),
    gapMs,
    whenFree: startWhenFree ? (signal) => queue.whenFree(signal) : () => Promise.resolve(),
    signal: inputDone.signal,
    log: (line) => console.log(`${new Date().toISOString()} [roster] ${line}`),
  });
  queue.flush();
  // The bots have stopped or their bound has passed. A hung connect or step still holds its socket or timer, which would
  // keep this process alive with no one to talk to (the brain's log and queue files are written synchronously).
  process.exit(0);
}

/** The stop words of the process, from `--stop-words` or the environment, said in the log when there are any. */
function processStopWords(flag: string | undefined): ReturnType<typeof parseStopWords> {
  const stopWords = parseStopWords(flag ?? env("MINE_AI_STOP_WORDS"));
  if (stopWords.length > 0) console.log(`stop words: ${stopWords.map((word) => JSON.stringify(word)).join(", ")}`);
  return stopWords;
}

/** The model queue of the process, its bot chat cap read from `--chat-slots` or the environment. Its file is set by the roster, from the first started bot's brain log (the server folder the monitor reads). */
function processQueue(slots: number | null, chatSlotsFlag: string | undefined): ModelQueue {
  const queueLog = (line: string): void => console.log(`${new Date().toISOString()} [queue] ${line}`);
  const chatSlots = chatSlotsFor(slots, chatSlotsFlag, env("MODEL_CHAT_SLOTS"), queueLog);
  const queue = new ModelQueue({ slots, chatSlots, file: null, log: queueLog });
  if (slots !== null) queueLog(`model slots: ${slots}, bot chat at most ${chatSlots}`);
  return queue;
}

async function main(): Promise<void> {
  const { values } = parseBrainArgs();
  const rosterStdin = values["roster-stdin"] === true;
  if (values.help || (values.agent === undefined && !rosterStdin)) {
    console.log(USAGE);
    return;
  }
  if (rosterStdin && values.agent !== undefined) throw new Error("[BAD_START_ARG] --roster-stdin takes no --agent");
  const specs = values.agent === undefined ? [] : readSpecs(values.agent);
  const goalCalls = goalCallsLimit(values["goal-calls-per-minute"] ?? env("MINE_AI_GOAL_CALLS_PER_MINUTE"));
  if (goalCalls !== undefined) console.log(`goal calls per minute: ${goalCalls}`);
  const slots = positiveInteger(values["model-slots"] ?? env("MODEL_SLOTS"));
  const gapMs = startGapMs(values["start-gap"]);
  if (values["start-when-free"] && slots === null) throw new Error("[BAD_START_ARG] --start-when-free needs --model-slots (or MODEL_SLOTS)");
  // The first persona's settings size the process's boards (as they always did); every persona loads again in the roster.
  // With --roster-stdin there is no first persona: the bots come later, each with its own, so the boards take the engine defaults.
  const relations = await firstRelations(specs, goalCalls);
  const knownNames = (values["known-names"] ?? "").split(",").map((name) => name.trim()).filter((name) => name.length > 0);
  const everyone = new EveryoneLines();
  const tradeBoard = new TradeBoard((line) => console.log(`${new Date().toISOString()} [board] ${line}`));
  // One village board and one chest board for the process; each bot joins them on start (roster), the village board
  // through its agent's village part (village/controller.ts, none with relations off).
  const villageBoard = new VillageBoard({ startMinutes: relations.startMinutes, offersForgetMinutes: relations.offersForgetMinutes, payBackMinutes: relations.payBackMinutes, log: (line) => console.log(`${new Date().toISOString()} [village] ${line}`) });
  const chestBoard = new ChestBoard({ requestAnswerMinutes: relations.score.requestAnswerMinutes });
  const budget = new ConversationBudget(maxConversations(values["max-conversations"]));
  const stopWords = processStopWords(values["stop-words"]);
  const speakerBudget = new SpeakerBudget(speakerBudgetLimits(values["speaker-chat-per-minute"] ?? env("MINE_AI_SPEAKER_CHAT_PER_MINUTE"), values["speaker-chat-burst"] ?? env("MINE_AI_SPEAKER_CHAT_BURST")));
  const queue = processQueue(slots, values["chat-slots"]);
  const localizedChat = readLocalizedChat(env);
  if (localizedChat !== undefined) console.log(`localized chat: talk carries ${localizedChat.range} blocks`);
  const modelOverrides = { chat: values["chat-model"], action: values["action-model"], planner: values["planner-model"] };
  // What a till failed on is learned once for every character of the process; the game's recipes and drops are read once.
  const soil = new TillFacts();
  const gameData = new FixedGameData();

  const shutdown = new AbortController();

  const deps: RosterDeps = {
    loadPersona,
    // The brain log's read of the host's `/health` is bounded: a host that takes the connection and never answers gives no log, the bot runs.
    openBrainLog: (url, contact) => openBrainLog(url, { ...contact, fetch: (input, init) => fetch(input, { ...init, signal: timeoutSignal(10_000) }) }),
    connect: (url, clientName, username, contact) => McpBotRuntime.connect(url, clientName, username, contact),
    createMind: (persona, brainLog) => createMind(persona, brainLog, queue, modelOverrides, localizedChat),
    log: (line) => console.log(line),
  };
  const shared: RosterShared = {
    tradeBoard,
    chestBoard,
    village: villageBoard,
    everyone,
    speakerBudget,
    soil,
    gameData,
    budget,
    queue,
    stopWords,
    knownNames,
    extraOthers: values["other-agent"] ?? [],
    otherAgentsFile: values["other-agents-file"] ?? null,
    ...(localizedChat !== undefined && { localizedChat }),
    ...(goalCalls !== undefined && { goalCalls }),
  };
  const roster = new BrainRoster(deps, shared, shutdown.signal);
  if (rosterStdin) return serveStdinRoster(roster, queue, shutdown, gapMs, values["start-when-free"] === true);
  // Each bot's first contact is its prepare (roster.ts): a bot whose body does not come up is left out, the others play (`botsReached`).
  const met = await botsReached(specs.map((spec) => ({ log: botLog(spec.personaPath), contact: roster.prepare({ id: spec.personaPath, personaPath: spec.personaPath, url: spec.url }) })));
  const prepared = met.flatMap((bot) => (bot === null ? [] : [bot]));
  // Registered only after the connects: nothing watches the signal while the bots connect, so until then a signal ends the process.
  process.once("SIGINT", () => shutdown.abort());
  process.once("SIGTERM", () => shutdown.abort());

  await startStaggered(
    prepared,
    (bot, afterMs) => roster.start(bot, afterMs),
    { gapMs, whenFree: values["start-when-free"] ? (signal) => queue.whenFree(signal) : null, signal: shutdown.signal },
  );
  await roster.done();
  queue.flush();
  await Promise.all(prepared.map((bot) => bot.runtime.close()));
}

await main();
