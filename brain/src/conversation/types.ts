/** The types of a character's conversation controller: its dependencies, the facts of an opening and the talks it keeps. */
import type { BrainEvent } from "../brain-log.ts";
import type { Memory } from "../memory.ts";
import type { ChatLine, GistPartner, Mind, OpeningInput } from "../mind.ts";
import type { Persona } from "../persona.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { MoveTalk } from "../village/move-talk.ts";
import type { ConversationBudget } from "./budget.ts";
import type { EndReason } from "./state.ts";

export type ConversationEvent = Extract<BrainEvent, { kind: "conversation" }>;
export type ConversationMemory = Extract<Memory, { kind: "conversation" }>;

/** What the relations feature adds to a conversation (spec 2026-10-19-relations-trading-design): records in, judgments out. */
export interface ConversationRelations {
  /** Each named member's record text, given to the gist call (which then also judges them). */
  readonly blocksFor: (names: readonly string[]) => readonly { readonly name: string; readonly block: string }[];
  /** An opening line, `line`, asked these names for something: each becomes an open request. */
  readonly asked: (names: readonly string[], what: string, snapshot: BotSnapshot, line: string) => void;
  /** One line per nearby partner for an opening call. */
  readonly openingLines: (names: readonly string[]) => readonly string[];
  /** A talk ended with a line from her and one from each of these, our bots on a server with no chat distance. */
  readonly talked: (names: readonly string[]) => void;
  /** The gist's judgment of the members, once a gist call returned them. */
  readonly ended: (partners: readonly GistPartner[]) => void;
}

export interface ControllerDeps {
  readonly self: string;
  readonly persona: Persona;
  readonly mind: Mind;
  readonly budget: ConversationBudget;
  /**
   * Whether bot chat may start a model call now (`ModelQueue.freeFor`): a chance opening, or a deliberate one with no wait,
   * that finds it false is skipped; a deliberate one that may wait is queued for its slot and does not ask.
   */
  readonly modelFree: () => boolean;
  /** Resolves true once a model slot is free within `ms`, false on time-out or abort; absent: a bot's own turn only polls {@link modelFree}. */
  readonly waitForModel?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  /** The brain's shutdown: ends a talk's summary that waits in line or runs. */
  readonly shutdown?: AbortSignal;
  /** Blocks (Manhattan) talk carries: the Localized Chat range, else the staying distance. */
  readonly talkRange: number;
  /** Milliseconds between two looks of a waiting deliberate opening; default `OPEN_POLL_MS` of the controller (1 000). */
  readonly openPollMs?: number;
  /** Whether the server limits how far talk carries (Localized Chat): only then is a call shouted, and does distance cut a talk with one of our bots. */
  readonly localized?: boolean;
  readonly random: () => number;
  /** Monotonic milliseconds (`monotonicNow`): every window of the controller (cooldown, minutes cap, checks, the ask stamps). Never compared with {@link ControllerDeps.wallNow}. */
  readonly now: () => number;
  /** Wall milliseconds (`Date.now`): what is written down or shown (a talk's end, its age) and the chat history's line times. */
  readonly wallNow: () => number;
  /** Resolves once the line is sent; rejects when it was not. `place`: what a trade line to a bot ends with (relations/places.ts). */
  readonly speak: (text: string, to: readonly string[], whisperTo: string | null, shout: boolean, place?: Position) => Promise<void>;
  readonly journal: (event: ConversationEvent) => void;
  /** Saves a memory; a returned promise is awaited (the talk's end waits for it, see `ConversationController.finished`). */
  readonly memorize: (memory: ConversationMemory) => unknown;
  readonly log: (line: string) => void;
  readonly history: () => readonly ChatLine[];
  /**
   * Whether a name is another of our bots: a talk one of them closed is not opened again by its next line, and with no
   * Localized Chat distance neither ends a talk with it nor keeps a chance opening from it. Absent: nobody is one.
   */
  readonly isAgent?: (name: string) => boolean;
  /** Whether a line of that name waits to be read or is being decided; absent: none does. */
  readonly waitingFrom?: (name: string) => boolean;
  /** Whether a proposal of that name to her is open and a chat call with them would show it; absent: none is. */
  readonly offerWaitsFrom?: (name: string) => boolean;
  /** Whether the trade with that bot ended at or after `sinceWallMs` with nothing left to do between them; absent: none is. */
  readonly tradeOver?: (partner: string, sinceWallMs: number) => boolean;
  /** Whether a trade, an offer or an order stands open between her and that name; absent: none does. */
  readonly tradeOn?: (name: string) => boolean;
  /** Absent: the feature is off, the gist and the opening are as before. */
  readonly relations?: ConversationRelations;
  /** Absent: no village move is proposed in an opening (move-in plan Task 5f). */
  readonly village?: Pick<MoveTalk, "chatInput" | "speaking" | "underVote" | "silentByVote">;
}

export interface OpenFacts {
  readonly snapshot: BotSnapshot;
  readonly activity: string;
  readonly lately: readonly string[];
  readonly lastFailed: OpeningInput["lastFailed"];
  readonly intent?: OpeningInput["intent"];
  /** The opening line must be said: a talk going on with the partner ends for it. */
  readonly takesOver?: true;
}

export interface Talk {
  readonly with: readonly string[];
  readonly topic: string;
  readonly gist: string;
  /** Wall time: it is stored in the memory as an ISO date and compared with an objective's wall start. */
  readonly endedAt: number;
}

/** How the latest talk a partner was in ended: the routine reads whether they ever answered. */
export interface TalkEnd {
  readonly reason: EndReason;
  /** Whether that partner said a line in it. */
  readonly answered: boolean;
  /** Wall time, as {@link Talk.endedAt}. */
  readonly endedAt: number;
  /** It was whispered: the lines reached the partner at any distance, with Localized Chat too. */
  readonly whisper: boolean;
}

export interface CarriedIntent {
  readonly partner: string;
  readonly intent: NonNullable<OpeningInput["intent"]>;
  readonly carriedAt: number;
  /** A chat call was shown the intent: a line of hers whose reply asks its partner is then the ask. */
  shown: boolean;
}
