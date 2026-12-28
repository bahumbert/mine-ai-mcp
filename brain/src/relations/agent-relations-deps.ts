// What an agent's relations are built with, and the answer its look gives.
import type { Body } from "../body.ts";
import type { Clock } from "../conversation/socialise.ts";
import type { Mind } from "../mind.ts";
import type { Persona } from "../persona.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import type { VillageBoard } from "../village/board.ts";
import type { TradeBoard } from "./board.ts";
import type { ChestBoard } from "./chest-board.ts";
import type { Handoff } from "./handoff.ts";
import type { RelationEvent, TradeEvent } from "./types.ts";

export type LookAnswer = "ticked" | "busy_wait" | "idle";

export interface AgentRelationsDeps {
  readonly persona: Persona;
  readonly mind: Mind;
  readonly runtime: BotRuntime;
  readonly body: Body;
  /** The agent puts the hand-off on its stack. */
  readonly takeHandoff: (h: Handoff) => void;
  /** Whether the name is another agent (a bot of the project), not a player. */
  readonly isAgent: (name: string) => boolean;
  /** What the running objective lacks, as the chat tier is told; the inventory of the snapshot at hand, else the last one looked at. */
  readonly lacks: (inventory?: BotSnapshot["inventory"]) => readonly string[];
  /** The items the running objective is short of its count: an ask to anyone is answered with none of them. */
  readonly shortOfObjective: (inventory: BotSnapshot["inventory"]) => readonly string[];
  readonly journal: (e: TradeEvent | RelationEvent) => void;
  readonly log: (line: string) => void;
  /** The clock the book (wall times) and the waits for a partner's payment and record (durations) run on; the real ones (`realClock` for the book, `monotonicClock` for the waits) unless a test moves one clock for both. */
  readonly clock?: Clock;
  /** The monotonic clock the trade ledgers' windows and the look and request-check throttles run on; `monotonicNow` unless a test moves it. */
  readonly monotonic?: () => number;
  /** The brain's trade board, when the characters of one process trade with each other. */
  readonly board?: TradeBoard;
  /** The brain's chest board, when the characters of one process ask each other for items out of their chests. */
  readonly chestBoard?: ChestBoard;
  /** Whether the name is a member of my village, read now (`isMemberBot`): it may borrow all it asks for. Absent: nobody is. */
  readonly memberOf?: (name: string) => boolean;
  /** The brain's village board: what reaches the bag for the needs the bot posted there pays no trade. */
  readonly villageBoard?: VillageBoard;
  /** Records a line a skill whispered to `to` itself, as the agent records its own lines. */
  readonly recordOwnWhisper?: (text: string, to: string) => void;
  /** The server has a chat mod (Localized Chat): the relations texts stay as without wild trade (spec 2026-12-24-wild-trade), and an agent out of reach is then told so, as a player is (task 3b). */
  readonly localized: boolean;
  /** Blocks (Manhattan) my talk carries: Localized Chat's range when the server has it, else the staying distance. */
  readonly hearingRange: number;
  /** Whether the player is in the game now (at the agent's last look). */
  readonly isOnline: (name: string) => boolean;
  /** A line from that name is in the inbox or its chat decision is still running. */
  readonly waitingFrom: (name: string) => boolean;
  /** The random source of the roll on whether an order is taken (its own, so no other draw moves it); `Math.random` unless a test scripts it. */
  readonly obeyRandom?: () => number;
  /** The place a name told in its lines and that is still held (task 8b): `ToldPlaces.of`, when the brain keeps told places. */
  readonly told?: (name: string) => Position | null;
  /** Keeps a place that came with no line naming me (an ask to anyone's): `ToldPlaces.told`. */
  readonly tellPlace?: (name: string, place: Position) => void;
  /** Says a line to all, ending with `place`: a yes to an ask to anyone. */
  readonly say?: (line: string, place: Position) => Promise<void>;
  /** Told each status the poll reads, also while a step or a model call lasts. */
  readonly seen?: (snapshot: BotSnapshot) => void;
}
