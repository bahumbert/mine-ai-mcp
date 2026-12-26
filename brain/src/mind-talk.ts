// What the mind is asked and answers about conversations: a talk's facts, its opening and its gist (split out of mind.ts, which exports them).
import type { ConversationKind, PlannedLength } from "./conversation/state.ts";
import type { ChatLine, TradeDecision, VillageDecision } from "./mind.ts";
import type { Persona } from "./persona.ts";
import type { ItemCount } from "./relations/types.ts";

/** What the code knows of a past conversation with someone, for the prompts. */
export interface PastTalk {
  readonly with: readonly string[];
  readonly topic: string;
  readonly gist: string;
  readonly minutesAgo: number;
}

/** The facts of the conversation a chat request is in (the "This conversation" block). */
export interface ConversationFacts {
  readonly kind: ConversationKind;
  /** The other members. */
  readonly others: readonly string[];
  /** Who opened it (this character or one of the others). */
  readonly opener: string;
  readonly topic: string;
  readonly planned: PlannedLength | null;
  readonly lines: number;
  readonly minutes: number;
  readonly iAmOpener: boolean;
  /** The cap is reached: it says goodbye now. */
  readonly sayGoodbye: boolean;
  readonly lastGists: readonly PastTalk[];
  /** A trade the routine came to ask for, while this talk is with its partner and the ask has not been made. */
  readonly intent?: NonNullable<OpeningInput["intent"]> & { readonly partner: string };
}

/** Someone near enough to talk to. */
export interface Nearby {
  readonly username: string;
  /** Blocks (Manhattan); null when out of sight. */
  readonly distance: number | null;
  readonly lastTalk: PastTalk | null;
}

export interface OpeningInput {
  readonly persona: Persona;
  readonly kind: ConversationKind;
  readonly near: readonly Nearby[];
  readonly activity: string;
  readonly lately: readonly string[];
  readonly lastFailed: { readonly objective: string; readonly reason: string } | null;
  /** Social, partner out of earshot: the line is shouted to call them over. */
  readonly calling: boolean;
  /** Social, talk held from where the character stands: nobody walks or is called over. */
  readonly fromHere?: boolean;
  /** One summary line per nearby partner, with what they said they have against what the objective lacks. */
  readonly relations?: readonly string[];
  /** The trading routine came to ask for these items and can offer these stacks; with nothing to ask for (`want` empty) it came to offer `offer`, which the partner said it needs. `terms`: it was sent to propose exactly this swap. */
  readonly intent?: { readonly kind: "trade"; readonly want: readonly string[]; readonly offer: readonly ItemCount[]; readonly terms?: Pick<TradeDecision, "give" | "get"> };
  /** Living together with the one near (the village field of the opening call); its facts line is shown, and only then is a proposal read. */
  readonly village?: { readonly facts: string };
  /** The bot's own turn in a talk it came to: the partner was called over and has come (plan 2026-12-23-collab-s1-move-in Task 9e). */
  readonly called?: true;
  /** The bot's own turn: the lines said so far in the talk, its own and its partners', oldest first. */
  readonly said?: readonly { readonly speaker: string; readonly text: string }[];
}

export interface OpeningDecision {
  readonly open: boolean;
  readonly to: readonly string[];
  readonly topic: string;
  readonly length: PlannedLength;
  readonly say: string;
  /** The names the opening line asks for items or help and what; only read when the opening was given relations. */
  readonly asksOf?: readonly string[];
  readonly asksWhat?: string;
  /** A proposal to live together, only with `OpeningInput.village`, an opening and action "propose". */
  readonly village?: VillageDecision;
}

export interface GistInput {
  readonly persona: Persona;
  readonly others: readonly string[];
  readonly topic: string;
  readonly lines: readonly ChatLine[];
  /** Each other member's record text; given: the gist also scores them and notes what they said they have or need. */
  readonly relations?: readonly { readonly name: string; readonly block: string }[];
}

/** What the model took from one member of a finished conversation: how it changed what it thinks of them, and what they said they have or need. */
export interface GistPartner {
  readonly name: string;
  /** How the talk changed the opinion (whole number, clamped by the score settings) and why; null when the model gave none. */
  readonly nudge: { readonly value: number; readonly why: string } | null;
  readonly has: readonly string[];
  readonly needs: readonly string[];
}

export interface Gist {
  readonly gist: string;
  readonly partners: readonly GistPartner[];
}
