// What a trade controller is given: who it is, its book and settings, its two clocks, and where it sends hand-offs, journal rows and log lines.
import type { HeldStock } from "../gathering/chest-stock.ts";
import type { LentItem } from "./lent-stock.ts";
import type { Persona } from "../persona.ts";
import type { Position } from "../runtime-client.ts";
import type { AwaitedReceipts, VillageBoard } from "../village/board.ts";
import type { Place } from "./partner-chest.ts";
import type { RelationBook } from "./book.ts";
import type { TradeBoard } from "./board.ts";
import type { Handoff } from "./handoff.ts";
import type { ItemCount, RelationEvent, TradeEvent, TradeSettings } from "./types.ts";

export interface TradeControllerDeps {
  readonly self: string;
  readonly persona: Persona;
  readonly book: RelationBook;
  readonly settings: TradeSettings;
  /** Monotonic: the ledgers' windows, the retake waits (never written, never compared with a trade's time). */
  readonly now: () => number;
  /** Wall time: a trade's own times, the book, the scores and the pay-back clock, which are stored and compared with stored times. */
  readonly wallNow: () => number;
  /** The agent pushes the routine objective for this hand-off. */
  readonly takeHandoff: (h: Handoff) => void;
  readonly journal: (e: TradeEvent | RelationEvent) => void;
  readonly log: (line: string) => void;
  /** The brain's trade board: a trade with another bot of this brain is made on the proposer's terms. Absent: every partner is treated as outside the brain. */
  readonly board?: TradeBoard;
  /** What reaches the bag for the needs the bot posted on the village board (spec collab-s2b-needs D5): no trade pays with it. Absent: no village. */
  readonly needs?: NeedReceipts;
  /** What my open chest loans still let their borrowers take out of `rows` of my chests: no deal counts it. Absent: no chest loans. */
  readonly lentOut?: (rows: readonly HeldStock[]) => readonly LentItem[];
  /** Whether a speaker is a bot of this brain that is reached at any distance (task 3b of plan 2026-12-24-wild-trade): the other-agents list, unless the chat is localized. */
  readonly anyDistance?: (name: string) => boolean;
  /** The place a partner told in its lines and that is still held, if any (task 8b): an agent unseen with one is in reach, and its agreed trade's block says how far. */
  readonly told?: (name: string) => Position | null;
  /** One of my own chests for a partner at `from` who cannot see me; absent: none is ever named. */
  readonly ownChest?: (from: Place) => Promise<Position | null>;
}

/** The bot's own receipts from the village board: of its posted needs (`awaitedBy`, `receive`) and of the cares on their way to it (`care.receive`). */
export interface NeedReceipts {
  watch(): AwaitedReceipts;
  receive(gains: readonly ItemCount[], watched: ReadonlySet<string>, near: ReadonlySet<string>, owed: (taker: string, item: string) => boolean): ItemCount[];
  care(gains: readonly ItemCount[], near: ReadonlySet<string>, awaited: (carer: string, item: string) => number): ItemCount[];
  /** Whether a care is on its way to the bot. */
  careComing(): boolean;
  /** Whether a member's need is the bot's to fetch: its status reads are what tell the board that member is still there. */
  taking(): boolean;
}

export function needReceipts(village: Pick<VillageBoard, "awaitedBy" | "receive" | "care" | "heldBy">, self: string): NeedReceipts {
  return {
    watch: () => village.awaitedBy(self), receive: (gains, watched, near, owed) => village.receive(self, gains, watched, near, owed),
    care: (gains, near, awaited) => village.care.receive(self, gains, near, awaited),
    careComing: () => village.care.comingTo(self),
    taking: () => village.heldBy(self) > 0,
  };
}
