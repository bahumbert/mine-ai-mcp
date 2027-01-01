import { appendFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import type { Activity } from "./activities.ts";
import type { ActivityChance, FeelingMultipliers } from "./activity-draw.ts";
import type { ChatTurn } from "./chat-model.ts";
import type { LendNo } from "./relations/chest-board.ts";
import type { ConversationKind, EndReason, PlannedLength } from "./conversation/state.ts";
import type { FinishedMade, MessageType, ObjectiveEnd, Place, Route } from "./mind.ts";
import type { Opportunity } from "./opportunities.ts";
import type { ItemCount, RelationEvent, TradeEvent } from "./relations/types.ts";
import type { ActivityTotal } from "./time-spent.ts";
import type { SituationKind } from "./agent/situations.ts";
import type { CombatStanceEntry } from "./agent/stance-keeper.ts";
import type { CombatStanceView } from "./combat-stances.ts";
import type { StepCaves } from "./cave-evidence.ts";
import type { BoldnessValue } from "../../src/world/risk-score.ts";
import type { ExploreOutcome, LightOutcome } from "./skills.ts";
import type { SituationCaution, SituationView } from "./agent/situation-options.ts";
import type { NeedJournalEvent, VoteJournalEvent } from "./village/notes.ts";

/**
 * The brain's log, read by the monitor's Mind tab (spec 2026-10-02-monitor-shows-the-mind): one JSON line per event,
 * written next to the bot's bot-data file. A new run keeps the previous run's log as `brain.prev.jsonl`; past
 * {@link MAX_BYTES} the current one becomes the previous one too, so a bot never holds more than twice that.
 */
export const BRAIN_LOG_FILE = "brain.jsonl";
export const PREVIOUS_BRAIN_LOG_FILE = "brain.prev.jsonl";
const MAX_BYTES = 20 * 1024 * 1024;

/** Which part of the mind a model call was for. */
export type MindTier = "chat" | "work" | "goal" | "narrate" | "conversation" | "sign" | "check";

/** What the budget did to one prompt: the tokens allowed, the first turn's estimate, the parts shown shorter, still over. */
export interface PromptBudgetUse {
  readonly tokens: number;
  readonly estimated: number;
  readonly shrunk: readonly string[];
  readonly overBudget: boolean;
}

export interface ModelCall {
  readonly tier: MindTier;
  readonly model: string;
  /** The whole call, the time held by the brain's model queue included. */
  readonly ms: number;
  /** Of `ms`, the time the attempts waited for a model slot (`ModelQueue`, spec 2026-10-19; a slot taken back adds the model time thrown away), the rounds' waits summed; absent when the queue holds nothing or the slots are unknown. */
  readonly waitMs?: number;
  /** The turns sent, repair round included. */
  readonly turns: readonly ChatTurn[];
  /** The raw replies, one per attempt. */
  readonly replies: readonly string[];
  /** The largest prompt of the attempts, in tokens as the server counted them; null when it does not say. */
  readonly promptTokens?: number | null;
  /** Reply tokens of all attempts, summed as counted by the server; null when any count is unknown. */
  readonly replyTokens?: number | null;
  /** The context window the model ran with; null when unknown. A prompt near it was probably cut. */
  readonly contextTokens?: number | null;
  /** The prompt budget the first turn was fitted to (spec 2026-11-06-p4-02a-prompt-budget); absent in older logs. */
  readonly budget?: PromptBudgetUse;
  /** The first turn's condition line; absent for narrate calls and older logs. */
  readonly condition?: string;
  /** The situation event the call decides, when a work call is raised by one; absent otherwise. */
  readonly event?: string;
  /** The repair and send-back rounds of the call, with each send-back's reason id, in round order; absent when there were none. */
  readonly rounds?: { readonly repairs: number; readonly sendBacks: number; readonly reasons: readonly string[] };
  /** The decision read from the last reply, or why none could be. */
  readonly result?: unknown;
  readonly error?: string;
}

export interface StackEntry {
  readonly text: string;
  readonly requester: string | null;
}

export type BrainEvent =
  | CombatStanceEntry
  | ({ readonly kind: "model" } & ModelCall)
  | { readonly kind: "situation"; readonly event: "raised" | "requested" | "decided" | "refused" | "ended" | "skipped" | "dropped"; readonly situation: SituationKind; readonly text: string; readonly eventId?: string; readonly caution?: SituationCaution; readonly offeredForms?: readonly string[]; readonly home?: SituationView["home"]; readonly noGround?: string; readonly choiceForm?: string | null; readonly options?: readonly string[]; readonly hidden?: readonly string[]; readonly reason?: string; readonly weigh?: readonly string[]; readonly running?: string | null; readonly setAside?: StackEntry | null; readonly answer?: string; readonly detail?: string; readonly latencyMs?: number }
  | {
    readonly kind: "objective";
    /** taken: on top now; queued: after the current one; own: from its own goal; finished: the objective ended. */
    readonly event: "taken" | "queued" | "own" | "finished";
    readonly text: string;
    readonly requester: string | null;
    readonly outcome?: "done" | "failed" | "partly";
    readonly ended?: ObjectiveEnd;
    readonly made?: FinishedMade | null;
    readonly detail?: string;
    /** For an order taken during a trade (spec 2026-11-08-trading-p2-fixes D3b): the trade's id, or `came to nothing` when the line's propose or accept was refused. */
    readonly duringTrade?: string;
    /** For its own objectives: the opportunities and the last hour's time the goal tier saw when it chose this one. */
    readonly opportunities?: readonly Opportunity[];
    readonly time?: readonly ActivityTotal[];
    /** The kind of work the objective is for (spec 2026-10-09-activity-draw); null when none. */
    readonly purpose?: Activity | null;
    /** For its own objectives: the two activities drawn, and the chances of the likeliest five. */
    readonly drawn?: readonly Activity[];
    readonly chances?: readonly ActivityChance[];
    readonly eligible?: readonly Activity[];
    readonly multipliers?: FeelingMultipliers;
    readonly caring?: readonly { readonly kind: import("./caring.ts").CaringKind; readonly weighted: number; readonly shown: boolean; readonly item?: string }[];
  }
  | {
    readonly kind: "step";
    readonly objective: string;
    readonly requester: string | null;
    readonly step: string;
    readonly input: unknown;
    readonly thought: string;
    readonly outcome: "done" | "failed" | "interrupted";
    readonly detail: string;
    /** The trade hint a short fetch was given (`StepRecord.hint`): the monitor shows it after the detail; absent when none. */
    readonly hint?: string;
    /** A `done` step that got part of what it was asked (plan 2026-12-20-goal-met-reads-done): the monitor shows it as part done. */
    readonly partly?: true;
    /** A `done` step that only answered (`SkillResult` `told`): no step done. A get_items fetched nothing; an explore named a kept place without walking, or stopped on its way for an animal. */
    readonly told?: true;
    /** The part a done result did when the job goes on (a stage, a tile, a farm left empty); absent otherwise (plan 2026-12-10-order-completion-a1 T6c). */
    readonly goesOn?: string;
    /** A `done` step whose job is all done (`StepRecord` `whole`): no part of it goes on; an own goal's end check reads it. */
    readonly whole?: true;
    readonly ms: number;
    readonly caves?: StepCaves;
    /** What a `light_zone` step found after its call (spec 2026-12-11-l6-light-at-home D4); absent for any other step and for a refusal before the read. */
    readonly light?: LightOutcome;
    /** What an `explore` step looked for and whether it found it, as data (spec 2026-12-16-l6-explore-enough D1); absent for any other step and for a refusal before the first leg. */
    readonly explored?: ExploreOutcome;
    /** The kind of work the step was (spec 2026-10-03-specialisations-preferences); null for errands. */
    readonly activity?: Activity | null;
    /** How its time divided between activities: its walking is travelling, a phase another activity (spec 2026-10-04). */
    readonly times?: readonly { readonly activity: Activity; readonly ms: number; readonly purpose?: Activity }[];
    /** What the step's objective was for (spec 2026-10-09-activity-draw); null when none. */
    readonly purpose?: Activity | null;
  }
  | { readonly kind: "progress"; readonly objective: string; readonly fact: string; readonly asked: boolean }
  /**
   * A message the chat tier read (spec 2026-10-09-chat-handling): `lines` quick lines of one speaker joined into it;
   * `superseded`: something said while the model thought overtook the line (`replyFate`), so nothing was said on this reading; the line may come again in the next row, joined with the newer one.
   */
  | {
    readonly kind: "chat";
    readonly speaker: string;
    readonly text: string;
    readonly channel: "chat" | "whisper";
    readonly lines: number;
    /** Older lines of the speaker left out to keep the message within its caps (absent: none; spec 2026-11-18-chat-flood-bounds D1). */
    readonly dropped?: number;
    /** Milliseconds the message was ready and skipped for lack of a speaker token (present from 1 000; D3). */
    readonly heldMs?: number;
    readonly route: Route;
    readonly say: string;
    readonly superseded: boolean;
    /** A plain line to a bot, dropped unspoken: a hand-over with it moved while the model thought (absent otherwise). */
    readonly overtaken?: true;
    /** The reply took the order on although the roll turned the speaker's orders down: `say` was not spoken. */
    readonly unspoken?: true;
    /** What the second look (the chat model's check of the answer) did: rewritten, held back, or not checked (absent: checked and fit, or no check). */
    readonly secondLook?: "rewritten" | "held" | "unchecked";
    readonly to?: readonly string[];
    /** What the chat tier read besides the route: where the request happens, whether the line starts it now. */
    readonly place?: Place;
    readonly startsNow?: boolean;
    /** What the chat tier read the message as (request, question, complaint, remark); absent in older journals (spec 2026-11-18-complaint-not-order). */
    readonly type?: MessageType;
    /** The conversation (id) the line belongs to, when it is in one. */
    readonly conversation?: string;
  }
  /** A line that was only a stop word acted in the poll that read it, before the chat tier (spec 2026-11-18-model-call-lanes D3); the same line's `chat` event follows when the chat tier answers. */
  | { readonly kind: "stop"; readonly speaker: string; readonly text: string; readonly channel: "chat" | "whisper" }
  /** A request not taken because its speaker already holds the most open requests (spec 2026-11-18-chat-flood-bounds D4). */
  | { readonly kind: "order_refused"; readonly speaker: string; readonly text: string; readonly reason: "open_orders"; readonly open: number; readonly max: number }
  /**
   * An ask of a speaker that ends in a no: to take from my chests (`lend`), or to fetch items (`help`). `why`: the
   * roll turned the speaker down, or the code's no (`LendNo`). `by`: `model` when the model said the no, `code` when the code
   * said it (the model said yes, or was not asked).
   */
  | { readonly kind: "ask_refused"; readonly speaker: string; readonly ask: "lend" | "help"; readonly why: "rolled" | LendNo; readonly by: "model" | "code" }
  /** Goods this bot put in another's chest on its yes (`back` false), or took back out of it (plan 2026-12-23-collab-s2a-chests-a2 Task 33c). */
  | { readonly kind: "chest_left"; readonly owner: string; readonly items: readonly ItemCount[]; readonly back: boolean }
  /** A conversation (spec 2026-10-18-conversations-design): opened, a member joined or left, ended. */
  | {
    readonly kind: "conversation";
    readonly event: "opened" | "joined" | "left" | "ended";
    readonly id: string;
    readonly members: readonly string[];
    readonly conversationKind?: ConversationKind;
    readonly topic?: string;
    readonly planned?: PlannedLength | null;
    readonly member?: string;
    readonly why?: string;
    readonly reason?: EndReason;
    readonly lines?: number;
    readonly minutes?: number;
    readonly gist?: string;
  }
  /** A step of a trade, and a feeling the model set (spec 2026-10-19-relations-trading-design). */
  | TradeEvent
  | RelationEvent
  /** A step of a village move (collaboration S1): offered, answered, ended or done, with the other bot. */
  | { readonly kind: "village"; readonly event: "proposed" | "invited" | "accepted" | "refused" | "cancelled" | "lapsed" | "moved" | "player_invited" | "player_yes" | "player_no" | "player_lapsed" | "player_built" | "neighbour"; readonly partner: string; readonly detail?: string }
  /** The warehouse this bot built (collaboration S3), with its door. */
  | { readonly kind: "village"; readonly event: "warehouse_built"; readonly detail: string }
  | { readonly kind: "village"; readonly event: "free_built"; readonly detail: string }
  /** The warehouse this bot dropped, its builder gone for good: whose it was and its door. */
  | { readonly kind: "village"; readonly event: "warehouse_dropped"; readonly detail: string }
  /** The free house this bot claimed (collaboration S3), with its door. */
  | { readonly kind: "village"; readonly event: "claimed"; readonly detail: string }
  /** What this bot stored in the village warehouse. */
  | { readonly kind: "village"; readonly event: "stored_warehouse"; readonly detail: string }
  /** What this bot gave a member of its village as a care (collaboration S3 D8), and the family of the need it answered. */
  | { readonly kind: "village"; readonly event: "cared"; readonly member: string; readonly family: string; readonly detail: string }
  /** What `move_things` carried from the old house to the home (S2b D9), and the old land given back once all of it is (D8 step 4). */
  | { readonly kind: "village"; readonly event: "hauled" | "old_land_released"; readonly detail: string }
  /** A vote on a newcomer, written by the bot that asks it (collaboration S4): opened, each answer, closed. */
  | VoteJournalEvent
  /** A need's line (collaboration S2b): posted, taken, declined, its goods left or stored, or over, with the poster and the need's id. */
  | NeedJournalEvent
  /** What it is doing now: the stack (top last), the step running, if any. */
  | { readonly kind: "state"; readonly stack: readonly StackEntry[]; readonly step: string | null; readonly combatStance?: Pick<CombatStanceView, "name" | "inForce" | "refused"> }
  /** Written once when the brain starts: who the character is (the monitor's character card; the session starts here). */
  | {
    readonly kind: "persona";
    readonly name: string;
    readonly boldness?: BoldnessValue;
    /** Whether the persona's family-safe chat rule is on (absent in journals written before the setting). */
    readonly chatSafety?: boolean;
    readonly stance: string;
    readonly goal: string | null;
    readonly preferences: Readonly<Partial<Record<"loves" | "likes" | "dislikes" | "hates", readonly Activity[]>>> | null;
    /** Whose word may make it give away most of what it carries, release an area or give up its house (`*`: anybody's, in a persona built in a test only). */
    readonly trusted: readonly string[];
  };

/** The situation variant of `BrainEvent`, named for the situation host's journal fields. */
export type SituationLogEvent = Extract<BrainEvent, { readonly kind: "situation" }>;

export class BrainLog {
  private seq = 0;
  private size = 0;

  constructor(readonly path: string, private readonly maxBytes = MAX_BYTES) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) renameSync(path, this.previous);
  }

  private get previous(): string {
    return `${dirname(this.path)}/${PREVIOUS_BRAIN_LOG_FILE}`;
  }

  /** Appends one event; a failed write is dropped, never thrown into the work. */
  write(event: BrainEvent, at = new Date()): void {
    this.seq += 1;
    const line = `${JSON.stringify({ seq: this.seq, at: at.toISOString(), ...event })}\n`;
    try {
      const bytes = Buffer.byteLength(line);
      if (this.size > 0 && this.size + bytes > this.maxBytes) {
        renameSync(this.path, this.previous);
        this.size = 0;
      }
      appendFileSync(this.path, line);
      this.size += bytes;
    } catch {
      // The log is for watching; the character goes on without it.
    }
  }
}
