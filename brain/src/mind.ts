import type { Step } from "./actions.ts";
import type { CombatStanceView } from "./combat-stances.ts";
import type { Activity } from "./activities.ts";
import type { HeldStock } from "./gathering/chest-stock.ts";
import type { MaterialCount } from "./building/blueprint.ts";
import type { ActivityChance } from "./activity-draw.ts";
import type { SituationView } from "./agent/situation-options.ts";
import type { SituationInfo } from "./agent/situations.ts";
import type { MadeSoFar } from "./agent/made-so-far.ts";
import type { BreedFood } from "./agent/game-facts.ts";
import type { PenBill } from "./building/pen-parts.ts";
import type { KnownFarm, KnownPen } from "./memory.ts";
import type { ConversationFacts, Gist, GistInput, OpeningDecision, OpeningInput } from "./mind-talk.ts";
import type { Opportunity } from "./opportunities.ts";
import type { OrderCheckAnswer, OrderCheckInput } from "./order-end-check.ts";
import type { VoteKind } from "./village/vote.ts";
import type { RiskInput, RiskJudgement } from "./order-risk.ts";
import type { Feeling, Persona } from "./persona.ts";
import type { Handoff } from "./relations/handoff.ts";
import type { SpokenAnswer, SpokenAnswerInput, SwapInput, SwapJudgement } from "./relations/prompts.ts";
import type { ItemCount } from "./relations/types.ts";
import type { BotSnapshot, PlayerMessage, Position, ProtectedArea, SignClaimFact } from "./runtime-client.ts";
import { isStockRefusal } from "./order-consent.ts";
import type { ActivityTotal } from "./time-spent.ts";
import type { HomeRecord, KnownPlace } from "./mind-places.ts";
export type { HomeRecord, KnownPlace } from "./mind-places.ts";
export type { ConversationFacts, Gist, GistInput, GistPartner, Nearby, OpeningDecision, OpeningInput, PastTalk } from "./mind-talk.ts";

export interface ChatLine {
  readonly speaker: string;
  readonly text: string;
  /**
   * Whom the line spoke to, as this character read it when it heard it (its chat tier's `spoken_to`), or whom it
   * answered with its own line; absent when it never read it (another agent's line).
   */
  readonly to?: readonly string[];
  /** When it was said (ms since the epoch); a conversation goes quiet after a while. */
  readonly at?: number;
}

/**
 * Where the chat tier sends a message (ADR-008): `ignore` not meant for this agent; `talk` reply only; `stop` drop
 * what it is doing; `act` it takes on a request now, setting its current work aside; `later` it takes it on for when
 * its current work is done (ADR-011).
 */
export const ROUTES = ["ignore", "talk", "stop", "act", "later"] as const;
export type Route = (typeof ROUTES)[number];

/**
 * What a chat message is, as the chat tier read it (spec 2026-11-18-complaint-not-order): `request` asks its listeners
 * to do or hand over something; `question` asks for an answer only; `complaint` objects to something without asking
 * for anything; `remark` is anything else. Only a `request` is taken on ("act", "later").
 */
export const MESSAGE_TYPES = ["request", "question", "complaint", "remark"] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

/** Where a request happens, as the chat tier read it: where the speaker stands, where she stands, her own home, a place named, or nowhere in particular. */
export const PLACES = ["speaker", "you", "home", "named", "none"] as const;
export type Place = (typeof PLACES)[number];

export interface ChatInput {
  readonly combatStance?: CombatStanceView;
  readonly persona: Persona;
  readonly message: PlayerMessage;
  /** Recent chat around the agent, oldest first, including its own lines. */
  readonly history: readonly ChatLine[];
  readonly snapshot: BotSnapshot;
  /** The line carries no distance and its speaker is not listed (a spectator, or just left) or has been listed with no position for 3 s: heard from beyond talk range. */
  readonly heardFarAway?: boolean;
  /** A bot speaker's place, as its lines told it (task 8a2): where a request of it says it is when the speaker cannot be seen. */
  readonly heardPlace?: Position;
  /** The line was said in chat from beyond talk range (a server without Localized Chat carries it anyway): hers only when it names her or goes on with her. */
  readonly beyondTalk?: boolean;
  /** The speaker is another agent of the project, not a person: its line waits behind a person's for a model slot (spec 2026-11-18 D2). */
  readonly fromAgent?: boolean;
  /** How many earlier lines of the speaker were left out because they came faster than the message could be read (spec 2026-11-18-chat-flood-bounds D1). */
  readonly unreadLines?: number;
  /** The other bots recorded as members of the character's village (`isMemberBot`, Task 3b), by name: its trust line names them as able to ask for all of it; absent when none. */
  readonly villagers?: readonly string[];
  /** The requests the character holds for the speaker, and the most it takes from one player (spec 2026-11-18-chat-flood-bounds D4); absent when it holds none. `texts`: what each asks, so a line repeating one is told from a new request. */
  readonly speakerOrders?: { readonly open: number; readonly max: number; readonly texts?: readonly string[] };
  /** Set when the mood roll turned the speaker's orders down (plan 2026-12-25-vg1-talk T7): what an "act" or "later" reply that takes a new one on goes back with, once. */
  readonly orderRefusal?: string;
  /** What the agent is doing now, e.g. `idle` or `follow StarOr1 at 3 blocks`. */
  readonly activity: string;
  /** Places the agent knows, oldest first. */
  readonly places: readonly KnownPlace[];
  /** The house the agent calls home: null when it has none, absent when the caller does not wire one (a test, the memoryless harness). */
  readonly home?: HomeRecord | null;
  /** Areas it never digs or places blocks in (ADR-012), oldest first. */
  readonly areas: readonly ProtectedArea[];
  /** Places others claim with a sign, nearest first (spec 2026-11-25-sign-claims D7); absent: none known. */
  readonly claims?: readonly SignClaimFact[];
  /** Whether a request may wait ("later"): only while it works for someone else. Default true. */
  readonly canWait?: boolean;
  /** People talked to who are not players here (the controller, say), from the brain's `--known-names`; a name called in a message. */
  readonly knownNames?: readonly string[];
  /** The character the speaker's latest line naming one was for, when this line names none and that was lately (see Agent.talkedTo). */
  readonly talkedTo?: { readonly name: string; readonly secondsAgo: number };
  /** Her pen's census as one line (`penLine`), when she has a pen note; absent otherwise. */
  readonly pen?: string;
  /** The conversation this line is part of, when the character is in one (spec 2026-10-18-conversations-design). */
  readonly conversation?: ConversationFacts;
  /** For a line to everyone that asks nothing: true for the one bot that answers it (the nearest the speaker); absent: none does. */
  readonly claimEveryoneLine?: () => boolean;
  /** The relations block of the speaker and the other members, and whether the trade field is offered (spec 2026-10-19-relations-trading-design). */
  readonly relations?: { readonly block: string; readonly tradeOn: boolean; /** How I stand with the speaker and what my own chests hold: what the risk of an order is weighed with. */ readonly standing?: string; /** The roll turned the speaker's requests down (`orderRefusal` is what the reply is held to). */ readonly refuses?: true; /** Set with `refuses` while a trade or offer is open with the speaker: the roll then decides only a request for an activity. */ readonly tradeOpen?: true; /** Something of mine rides on a trade or offer open with the speaker, or on the one just refused for this line: goods they hand over are its payment, so no gift is asked about. */ readonly swapOpen?: true; /** The numbered requests I made of the speaker and have no answer to. */ readonly requests?: readonly string[]; /** The id of the offer the speaker had on the board for me when the block was built: an accept closes only this one. */ readonly seenOfferId?: string };
  /** Living together (spec 2026-12-23-collab-s1-move-in D4-D5), present when the village field is offered: the agreement's facts line, whether an offer to me is open (its proposer's name and the hint of my feeling about it, `acceptHint`). */
  readonly village?: { readonly facts: string; readonly offered: boolean; /** The proposer of the open offer, whose name its line shows. */ readonly proposer?: string; /** Who moves in the open offer, as the one asked sees it: "me" (it moves) or "them" (the proposer moves); its line needs it. */ readonly mover?: "me" | "them"; /** The id of the offer shown, so an answer closes only that one. */ readonly seenOfferId?: string; /** The feeling line under the open-offer line (`acceptHint`); absent when neutral. */ readonly hint?: string; /** A proposal to live together can be made to this speaker now (no offer open): the opening that names them is given the facts (`village/opening.ts`). */ readonly proposable?: boolean; /** Why the code would not agree an accept of this speaker now, or null; `aboutElse`: the line carries a trade or an order. */ readonly acceptProblem?: (aboutElse: boolean) => string | null };
  /** The speaker's chest ask to this bot and the grants open to it (spec 2026-12-23-collab-s2a-chests D4, D11): `asked` when an ask is pending (what it asks, what this bot's chests hold of it), or `barred` when this bot may not lend for it (no "lend" answer; code records the no), `lentOpen` when a grant is open (what is left of it), `putOpen` when a leave to put is (what is left to put). For a player speaker this bot asked (D10): `iAsked` while its ask is pending (`put`: to keep items of its own there), `lentToMe` and `putToMe` while their grants are open (what is left). `back`: the goods are the asker's own, put there on a yes, so no roll, bar or cost applies. Absent when none. */
  readonly chest?: { readonly asked?: { readonly list: readonly ItemCount[]; readonly held: readonly ItemCount[]; /** A deal keeps some of it: "all" of what the chests hold (no yes), or a "part", so `held` is what is free. */ readonly kept?: "all" | "part"; /** The asker's share lends less than it asks: this much at most. */ readonly most?: readonly ItemCount[]; /** An ask to put (`held` empty): how many of this bot's chests have room. */ readonly rooms?: number; readonly back?: true }; readonly barred?: { readonly list: readonly ItemCount[]; readonly why: import("./relations/chest-board.ts").LendNo }; readonly lentOpen?: { readonly list: readonly ItemCount[]; readonly back?: true }; readonly putOpen?: { readonly list: readonly ItemCount[] }; readonly iAsked?: { readonly list: readonly ItemCount[]; readonly put?: true; readonly back?: true }; readonly lentToMe?: { readonly list: readonly ItemCount[]; readonly back?: true; /** What was taken of it (to a put: put in) already. */ readonly moved?: readonly ItemCount[] }; readonly putToMe?: { readonly list: readonly ItemCount[]; readonly moved?: readonly ItemCount[] } };
  /** A need the speaker asks of this character and nobody has taken (spec 2026-12-23-collab-s2b-needs D5): who asks, the items, their activity, how the asker (`theirs`) and this character (`mine`) feel about it, and the needs it already holds. Present only then: its line asks for "help". */
  readonly need?: { readonly from: string; readonly list: readonly ItemCount[]; readonly work: Activity; readonly theirs: Feeling | "neutral"; readonly mine: Feeling | "neutral"; readonly held: number };
  /**
   * A village vote the speaker asks this character and it has not answered (spec 2026-12-23-collab-s4-votes D3): its line
   * asks for "vote". `feeling` is its "<band> (<score>)" for a candidate that is not the speaker; `hint` is the feeling line
   * under the vote line (`acceptHint`), absent when neutral.
   */
  readonly vote?: { readonly id: string; readonly kind: VoteKind; readonly asker: string; readonly candidate: string; readonly size: number; readonly door?: Position; readonly feeling?: string; readonly hint?: string };
  /** A speaker who is a player and no member (spec 2026-12-29-players-in-villages D4): the line that says where they stand. */
  readonly player?: PlayerJoinInput;
}

/**
 * What a chat call shows of a player speaker: `facts` is its line, `hint` the feeling line under it (`acceptHint`). The
 * reply may answer in "join" for `ask` (the answer is the word), `vote` (it is this bot's vote) and `answer` (the
 * player's own, to an invitation: `seenInviteId`); the other kinds only state facts.
 */
export interface PlayerJoinInput {
  readonly kind: "ask" | "vote" | "answer" | "agreed" | "refused" | "deciding";
  readonly facts: string;
  readonly hint?: string;
  readonly seenInviteId?: string;
}

/** The chat tier's village decision on a line: propose a move beside the other, accept or refuse an open offer, or cancel one; `mover` names who moves. */
export interface VillageDecision {
  readonly action: "propose" | "accept" | "refuse" | "cancel";
  readonly mover?: "me" | "them";
}

/** The chat tier's trade decision on a line: propose, accept, decline or cancel a swap; sides are item ids with counts. */
export interface TradeDecision {
  readonly action: "propose" | "accept" | "decline" | "cancel";
  readonly give: readonly ItemCount[];
  readonly get: readonly ItemCount[];
  readonly first: "me" | "them";
}

/** A swap the speaker sends the character to make with someone else, in the character's own terms. */
export interface TradeErrand extends Omit<TradeDecision, "action"> {
  readonly partner: string;
}

export interface ChatDecision {
  /** In-character reply spoken right away; empty means stay silent. */
  readonly say: string;
  /** `false`: the line was left alone without a chat model call, so its speaker's token goes back (spec 2026-11-18-chat-flood-bounds D3); absent: a call was made. */
  readonly asked?: false;
  readonly route: Route;
  /** For `act` and `later`: what the player asked, restated so it stands alone, e.g. "give Steve 5 oak logs". */
  readonly request: string;
  /** What the chat tier read the message as; with a `stop` of any type but `request` the decision's `request` is "" (spec 2026-11-18-complaint-not-order). */
  readonly type?: MessageType;
  /**
   * The kind of work asked, in the chat tier's own judgment (one of the activities, or "none"); only asked of a
   * character with preferences, so it weighs how it feels before it answers (ADR-015). Empty when not asked.
   */
  readonly work?: string;
  /** Who the line speaks to, as the chat tier read it: names, "everyone" or "unclear" (spec 2026-10-03 fetch-range-and-addressee). */
  readonly to?: readonly string[];
  /** For `act` and `later`: where the request happens, as the chat tier read it (the request already carries the coordinates the code wrote). */
  readonly place?: Place;
  /** The words the code wrote after the request for its place, as `request` ends; absent when it wrote none. */
  readonly placeClause?: string;
  /** With `act`: the chat tier's judgment that its own line starts the work right now. */
  readonly startsNow?: boolean;
  /** Only on a server with localized chat: the line is shouted, so everyone hears it. */
  readonly shout?: boolean;
  /** The line ends the conversation for the character (a goodbye); only asked inside one. */
  readonly close?: boolean;
  /** A swap of items the line proposes, accepts, declines or cancels; only read when `ChatInput.relations.tradeOn`. */
  readonly trade?: TradeDecision;
  /** `trade` came from the gift question asked after the reply, not from the reply: the checks refusing it drop it, with no send-back. */
  readonly tradeFromGiftQuestion?: true;
  /** For `act` and `later`: the request is to go and make this swap with someone else than the speaker; never set with `trade`. */
  readonly errand?: TradeErrand;
  /** A village decision (propose, accept, refuse, cancel); only read when `ChatInput.village` is offered. */
  readonly village?: VillageDecision;
  /** Why the code refused an accept the call was told of: the offer shown is refused with this reason. */
  readonly acceptRefused?: string;
  /** The owner's answer on the speaker's chest: "yes" or "no" to an ask shown, "stop" to take an open grant back; only read when `ChatInput.chest` shows it. */
  readonly lend?: "yes" | "no" | "stop";
  /** What a player's line says to this bot's chest ask ("yes" or "no") or to their open grant ("stop"), spec D10; only read when `ChatInput.chest` shows it. */
  readonly lent?: "yes" | "no" | "stop";
  /** How many of each kind a "lend" or "lent" yes allows, where the reply gave counts; absent with a yes: all that was asked. */
  readonly lendCounts?: readonly { readonly item: string; readonly count: number }[];
  readonly lentCounts?: readonly { readonly item: string; readonly count: number }[];
  /** The answer to the speaker's need; only read when `ChatInput.need` shows it. */
  readonly help?: "yes" | "no";
  /** Set where the roll turned the speaker's "yes" to a lend or a help into the code's "no" (`refuseAsks`): that no is the code's, not the model's. */
  readonly refusedByCode?: { readonly lend?: true; readonly help?: true };
  /** The answer to the speaker's village vote; only read when `ChatInput.vote` shows it. */
  readonly vote?: "yes" | "no";
  /** The answer on a player speaker living on the land; only read when `ChatInput.player` asks for it. */
  readonly join?: "yes" | "no";
  /** The line its `lent` was read from was said to another: only a "stop" of it is applied (`countedAnswers`). */
  readonly saidToAnother?: true;
  /** The line carried a trade that the checks refused twice and dropped: it is no longer in `trade`, but the line is not a plain order. */
  readonly tradeDropped?: true;
  /** The trade of the book the line's propose or accept only repeated: it is no longer in `trade`, and an order to hand its items over is no new one. */
  readonly tradeRestated?: { readonly id: string; readonly partner: string; readonly state: string };
  /** The names my own line asks for items or help (not a question) and what I ask; only read when `ChatInput.relations.tradeOn`. */
  readonly asksOf?: readonly string[];
  readonly asksWhat?: string;
  /**
   * The second look on a real player's answer (spec 2026-12-27-fix-family-chat): "rewritten" when the answer was written
   * again after the check found it unfit and the new one passed; "unchecked" when the check could not read it; "held" when
   * still unfit, so nothing is said and no job taken. Absent: checked and sent as it was, or not checked at all.
   */
  readonly secondLook?: "rewritten" | "held" | "unchecked";
  /** Which of my open requests to the speaker their line answers (1-based as shown in `ChatInput.relations.requests`), and how. */
  readonly myRequest?: { readonly n: number; readonly answer: "agreed" | "refused" | "done" };
}

/** Something the agent works towards: an order from someone, or a step of its own goal (`requester` null). */
export interface Objective {
  readonly text: string;
  readonly requester: string | null;
  /**
   * The kind of work it is for (spec 2026-10-09-activity-draw), in the models' own reading: the goal tier's "for", or the
   * chat tier's "work" for a request; null when none. Every step under the objective counts its time for it.
   */
  readonly purpose: Activity | null;
  /** An own objective's: the items the chest offer of its goal call said were lacked; its first calls offer `ask_chest` for them. */
  readonly offerLacked?: readonly string[];
  /** For an order: where the chat tier read it happens ("you": around the bot itself; the request carries the coordinates). */
  readonly place?: Place;
  /** The words the code wrote at the end of `text` for that place: the work turn drops them once the order has built. */
  readonly placeClause?: string;
  /** A trade's hand-off (spec 2026-10-19-relations-trading-design): a code routine, its own decision, never an order. */
  readonly handoff?: Handoff;
  /** Taken from a line whose propose or accept was refused: its gives to the requester are refused (spec 2026-11-08-trading-p2-fixes D2). */
  readonly tradeCameToNothing?: true;
  /** A village need this bot said yes to (collaboration S2b, spec D5): what to get and whom to give it. */
  readonly needErrand?: { readonly needId: string; readonly poster: string; readonly items: readonly ItemCount[] };
  /**
   * What following the order cost its requester (0 or below, `orderTaken`, spec 2026-12-23-relation-score-range section 9):
   * a consent-checked step of the order (a give, drop, release or house) is judged on the score before this cost, so the
   * order's own cost is not counted against it.
   */
  readonly cost?: number;
  /** Set when the requester is another bot: the text of the line that asked, as heard. Its answer (refused, agreed, done, dropped) goes to the asker's record of that line. */
  readonly askedLine?: string;
  /** An order to make this swap with someone else than who gave it: a code routine, like an own trading objective. */
  readonly errand?: TradeErrand;
}

/** One step already taken for the current objective, as the work tier sees it. */
export interface StepRecord {
  readonly step: string;
  readonly outcome: "done" | "failed" | "interrupted";
  readonly detail: string;
  /** The step answered instead of acting (`SkillResult` `told`): no rule counts it as done. */
  readonly told?: true;
  /** The danger warning held the step (`danger-hold.ts`): nothing ran, so an order's end reads past it. */
  readonly held?: true;
  /** The step is done part way (`SkillResult` `partly`: the action answered `partial`): done, shown as part done, and a stalled repeat of it fails. */
  readonly partly?: true;
  /** The whole bill of a refused build or improve (and its sign): a build is called ready only when all of it is carried. */
  readonly bill?: readonly MaterialCount[];
  /** The bill of the stage a staged build was refused for (and its sign): that build is called ready once this is carried, the later stages' blocks or not. */
  readonly stageBill?: readonly MaterialCount[];
  /** `SkillResult`'s fields of the same names; not shown to the model. */
  readonly goesOn?: string;
  readonly sendAgain?: true;
  readonly unconfirmed?: true;
  readonly site?: string;
  /** `SkillResult` `whole`: nothing of the step's work is left (a done step only); an own goal's end check reads it. */
  readonly whole?: true;
  /** The skill the step ran (`trade`: the ask a step hint offered); not shown to the model. */
  readonly skill?: Step["skill"] | "trade";
  /** The trade hint a short fetch was given (`trade-step-hint.ts`): shown to the model after the detail, never part of it. */
  readonly hint?: string;
}

/** A step's detail as the model reads it: its own text, then its trade hint when it has one (`describeStepLines`, the log). */
export function stepDetailWithHint(record: Pick<StepRecord, "detail" | "hint">): string {
  return record.hint === undefined ? record.detail : `${record.detail}; ${record.hint}`;
}

/** How long a failed step is remembered, and how many failures in that time refuse it (owner, 2026-10-10: one retry). */
export const FAILED_STEP_MINUTES = 30;
export const MAX_STEP_FAILURES = 2;
/** Refusals of the same step (none of it run in between) that end the objective (owner, 2026-10-11, rule 2). */
export const MAX_REFUSALS = 3;
/** How far it must have moved since a step last failed for the step to be allowed again. */
export const MOVED_BLOCKS = 8;
/** What lifts the refusal of a step that failed twice (`agent/failed-steps.ts` `changed`). */
export const REFUSAL_LIFTS = `what you carry changes, you are ${MOVED_BLOCKS} or more blocks from where it failed, or bedtime starts or ends`;
/** Steps of the current objective shown to the work tier: the latest ones are what it needs. */
export const PROMPT_STEPS = 10;

/** A step that failed lately, for any objective (its key from `stepKey`); its second failure refuses it. */
export interface EarlierFailure {
  readonly step: string;
  readonly key: string;
  readonly detail: string;
  readonly objective: string;
  readonly minutesAgo: number;
  /**
   * How many times it failed in the last {@link FAILED_STEP_MINUTES} minutes in the current bed window (by day or at
   * bedtime; a failure with an unknown window, or by a death, counts in both). The latest is the one shown.
   */
  readonly count: number;
  /**
   * The inventory or the position differs from the state after its last failure, or the bed window differs from the
   * window of its last failure: a refused step is then allowed again. When `strict`, only a new kind of item does.
   */
  readonly changed: boolean;
  /** The failures of those that were deaths, when any was (spec p5-orders D1). */
  readonly deaths?: { readonly count: number; readonly causes: readonly { readonly cause: string | null; readonly count: number }[]; readonly position: Position };
  /** The step names its place and two or more of the failures were deaths: neither a move nor the bed window lifts it. */
  readonly strict?: true;
}

export interface WorkInput {
  readonly stay?: import("./agent/stay.ts").StayView | null;
  /** The mobs waiting at the way out of the hole she is in (`agent/way-out.ts`); undefined: none, or no hole. */
  readonly wayOut?: string | undefined;
  readonly made?: MadeSoFar | null;
  /** What each animal in sight gives that the bot lacks, by animal (an own objective's only; `animal-uses.ts`); empty or absent: nothing, the animals line and the rules are today's. */
  readonly animalUses?: Readonly<Record<string, string>>;
  /** What a use gave this bot before, by animal (`shears gave white_wool`, `learnedClauses`): shown in the animals line only beside the `use_on` line (`offersUseOn`); empty or absent: none. */
  readonly animalLearned?: Readonly<Record<string, string>>;
  readonly combatStance?: CombatStanceView;
  /** The words a homeless bot's house step says in the condition line (`no home: <words>`); absent: "no home" as today. */
  readonly houseStep?: string;
  readonly persona: Persona;
  readonly objective: Objective;
  readonly snapshot: BotSnapshot;
  readonly places: readonly KnownPlace[];
  /** Areas it never digs or places blocks in (ADR-012), oldest first. */
  readonly areas: readonly ProtectedArea[];
  /** The farms it keeps notes of, and its pens: what a farm or pen step is checked against before it runs (`plot-step-notice.ts`); absent: not checked. */
  readonly farms?: readonly KnownFarm[];
  readonly pens?: readonly KnownPen[];
  /** Its home, with the pens: a pen notice is only for a pen the step would work from here. */
  readonly home?: HomeRecord | null;
  /** The places a farm or a pen can take beside its land, as `roomText` says them; absent when no kind is offered or none has a place. */
  readonly room?: string;
  /** A village move it has to make (spec 2026-12-23-collab-s1-move-in D5); absent: none, and the prompt is as without villages. */
  readonly villageMove?: import("./village/move-lines.ts").MoveLines;
  /** The offer of a chest near, what is lent to it and what became of its asks (spec 2026-12-23-collab-s2a-chests D6); absent: none. */
  readonly chestLines?: import("./relations/chest-lines.ts").ChestWorkLines;
  /** Building the village warehouse is offered (collaboration S3 D1): the places for it, named in the prompt. */
  readonly villageWarehouse?: import("./village/build-as.ts").WarehouseLines;
  /** Building a free house is offered (collaboration S3 D4): the places for it, named in the prompt. */
  readonly villageFree?: import("./village/build-as.ts").WarehouseLines;
  /** The signs on its village land that name no owner, with their words (S3 D5): whether they offer the house is the model's to read. */
  readonly freeSign?: string;
  /** The village wall's stretches and gates this member may build, gates first, at most 4, as the work prompt's "- Wall:" line says them (plan 2026-12-23-collab-s5-walls Task 16); absent: none, and wall is not offered. */
  readonly wall?: string;
  /** The old house's door while a moved home still leaves land of it (collaboration S2b D8): `move_things` is offered, with no situation event. */
  readonly oldHouseDoor?: Position;
  /** An old wall stretch is due to be taken down: the wall usage line shows that form of the step too. */
  readonly wallTakeDown?: true;
  /** The doors `claim_house` is offered for (collaboration S3 D6, `claimOffered`): its line names them; absent or empty: not offered. */
  readonly claimHouse?: readonly Position[];
  /** A claim of one of those doors waits on its village's vote (S4): the line asks for the words. */
  readonly claimVote?: boolean;
  /** The result of a claim vote, told once (S4 D5). */
  readonly claimNews?: string;
  /** A shared warehouse it may store in (collaboration S3 D3): `store_items` is offered with no home, and its fact line shown. */
  readonly sharedWarehouse?: import("./village/warehouse.ts").SharedWarehouse;
  /** Places others claim with a sign, nearest first (spec 2026-11-25-sign-claims D7); absent: none known. */
  readonly claims?: readonly SignClaimFact[];
  /** Steps taken for this objective, oldest first (the last few). */
  readonly steps: readonly StepRecord[];
  /** A step of the order has made a farm, a pen or a house: its place is served, and the objective line no longer says it. */
  readonly built?: boolean;
  /** Objectives set aside for this one, to resume afterwards. */
  readonly paused: readonly Objective[];
  /** Steps that failed lately for any of its objectives, most recent first: sent again once they run, after a second failure they are refused. */
  readonly earlierFailures?: readonly EarlierFailure[];
  /** It owns a house with temporary parts: only then is `improve_house` offered in the skill list. */
  readonly ownsTemporaryHouse?: boolean;
  /** It has a home record: then `store_items` is offered in the skill list (also with `sharedWarehouse`). */
  readonly hasHome?: boolean;
  /** Whether its own house or known farm allows farming to be offered. */
  readonly farmOffered?: boolean;
  /**
   * Some animal group near carries the runtime's `breedable` fact: only then is the breed skill line shown, and only with no
   * situation event (`offersBreed`, plan 2026-12-14-animal-breeding Task 10).
   */
  readonly canBreed?: boolean;
  /** What a pen of the home does with each animal in sight, by animal (`GameFacts.penUses`, the pen clause); empty or absent: none. */
  readonly animalPen?: Readonly<Record<string, string>>;
  /** The pen's bill for what the bot carries (`GameFacts.penBillFor`); null or absent: no bill line (plan 2026-12-20-ranching-sooner Task 4). */
  readonly penBill?: PenBill | null;
  /** The food each kind breeds with in a pen a bring can use (`GameFacts.breedFood`); empty or absent: no breed line. */
  readonly breedFood?: readonly BreedFood[];
  /**
   * A situation event on the stack (spec 2026-11-15-p4-18-night-reflex-l2 D5): what it is, what the model reads of it, the
   * work it interrupts or sets aside, and whether this call decides (`deciding`) or a pushed situation's later call.
   */
  readonly situation?: {
    readonly info: SituationInfo;
    readonly view: SituationView;
    readonly objective: Objective | null;
    /** The step label running now, null when none runs. */
    readonly running: string | null;
    readonly deciding: boolean;
    /** The step an earlier situation chose that has not started (it waits on the stack): another step replaces it, carry on lets it run. */
    readonly chosen?: string;
    /** The step the last answer picked though the menu hid it (`view.withheld`), and why: this call asks again. */
    readonly refused?: { readonly pick: string; readonly reason: string };
  };
  /** Step key -> refusals since that step last ran; mutable, owned by the agent's work for this objective (counted here, reset there). */
  readonly refused?: Map<string, number>;
  /** Caller-owned one-time corrections; omitted by direct callers that use the mind's objective memory. */
  readonly sentBackSteps?: Set<string>;
  /** An errand with items still owed: what its first "done" is answered with (never in the prompt). */
  readonly errandOwes?: string;
  /** The objective's unused step hint: what makes a `trade` answer (`trade-answer.ts`); absent: there is none. */
  readonly tradeHint?: TradeHintOpen;
  /** A part of the order is known to be left (`partLeft`, `agent/order-end.ts`): a `done` is sent back once. */
  readonly partLeft?: boolean;
}

/** The bots a step hint named, and whether the next answer is the first since. */
export interface TradeHintOpen {
  readonly names: readonly string[];
  readonly next: boolean;
}

/**
 * The work tier's answer: the next step, a trade asked in its place, or the objective is over. `say` is one chat line, on a
 * deciding hit situation's answer (spec 2026-12-23-relation-score-range section 5) or on an order's answer after a stock
 * refusal (`replySay`); absent otherwise.
 */
export type WorkDecision =
  | { readonly kind: "step"; readonly step: Step; readonly thought: string; readonly say?: string }
  /** The trade a step hint offered, asked of `player` in place of the fetch; `walk`: written as a walk to them. */
  | { readonly kind: "trade"; readonly player: string; readonly walk: boolean; readonly thought: string; readonly say?: string }
  | { readonly kind: "done"; readonly summary: string; readonly say?: string }
  /** Impossible, unclear, or it does not know how: the character says why. */
  | { readonly kind: "give_up"; readonly reason: string; readonly guard?: true; readonly say?: string };

/** How an objective ended; `searched`: its explores for one target found nothing `maxFruitlessExplores` times (spec 2026-12-16-l6-explore-enough D2); `move-made`: the move it was for was made (plan 2026-12-23-collab-s1-move-in Task 9m); `move-agreed`: the bot agreed to move since the goal was chosen (plan 2026-12-29-agreed-move-chooses-again). */
export type ObjectiveEnd = "model" | "refused" | "step-cap" | "loop" | "bad-replies" | "searched" | "need-over" | "move-made" | "move-agreed";
export interface FinishedMade { readonly gained: readonly ItemCount[]; readonly used: readonly ItemCount[]; readonly doneSteps: number; readonly stepsTaken: number }

/**
 * A work reply's chat line (spec 2026-12-23-relation-score-range section 5, a2 Task 8): kept on a deciding hit situation's
 * answer, or on an order's answer (no situation) when its last step was a stock refusal, so the requester hears why
 * nothing was given. Trimmed, at most 200 characters; undefined when it is not text or is blank.
 */
export function replySay(say: unknown, input: WorkInput): string | undefined {
  const hit = input.situation?.info.kind === "hit" && input.situation.deciding;
  const last = input.steps.at(-1);
  const refused = !input.situation && last?.outcome === "failed" && isStockRefusal(last.detail);
  if (!(hit || refused) || typeof say !== "string") return undefined;
  const line = Array.from(say.trim()).slice(0, 200).join("");
  return line === "" ? undefined : line;
}

/** The decision with its `say` added when there is one: a decision without a line has no `say` key at all. */
export function withSay(decision: WorkDecision, say: string | undefined): WorkDecision {
  return say === undefined ? decision : { ...decision, say };
}

/** The same sentence once case, punctuation and spacing are set aside. */
export function sameWords(a: string, b: string): boolean {
  const words = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();
  return words(a) === words(b);
}

export interface GoalInput {
  readonly stay?: import("./agent/stay.ts").StayView | null;
  readonly wayOut?: string | undefined;
  readonly combatStance?: CombatStanceView;
  readonly farmOffered?: boolean;
  readonly persona: Persona;
  readonly snapshot: BotSnapshot;
  readonly places: readonly KnownPlace[];
  /** Areas it never digs or places blocks in (ADR-012), oldest first. */
  readonly areas: readonly ProtectedArea[];
  /** Places others claim with a sign, nearest first (spec 2026-11-25-sign-claims D7); absent: none known. */
  readonly claims?: readonly SignClaimFact[];
  /** How its last own objectives ended, oldest first. */
  readonly lately: readonly string[];
  /** Its last own objective, when it failed, and why: chosen again word for word, it is sent back once. */
  readonly lastFailed?: { readonly objective: string; readonly reason: string } | null;
  /** Things that could use doing, the most pressing first (the tasks a character looks for). */
  readonly opportunities: readonly Opportunity[];
  /** Minutes per activity over the last hour, most first. */
  readonly time: readonly ActivityTotal[];
  /**
   * The activities drawn for this call, by their chances (spec 2026-10-09-activity-draw): what it feels like doing now,
   * the first, else the second. Empty when none is available.
   */
  readonly drawn: readonly Activity[];
  readonly basics?: readonly string[];
  /** The chance of each available activity, most likely first: the kinds of work its "for" may name. */
  readonly chances: readonly ActivityChance[];
  /** What it knows of the others it could talk to: one record text per partner it has dealt with. */
  readonly relations?: readonly string[];
}

/** The goal tier's answer: the objective, and the kind of work it is for (null when it named none we know). */
export interface ChosenObjective {
  readonly text: string;
  readonly purpose: Activity | null;
}

export interface SignLinesInput {
  readonly persona: Persona;
  /** `free`: the sign of a house built for a newcomer, whose first line stays empty. */
  readonly occasion: "claim" | "free";
  readonly owner: string;
  readonly what: string;
}

export interface NarrateInput {
  readonly persona: Persona;
  readonly objective: string;
  /** An order's end or new phase, a fact that asks something of a player (`ask`), or an event fact that does not claim the order is still active. */
  readonly outcome: "done" | "failed" | "progress" | "ask" | "event";
  readonly detail: string;
  readonly history: readonly ChatLine[];
}

/** What a bot asked by another's ask to anyone is told (plan 2026-12-24-wild-trade Task 15b). */
export interface AskAnswerInput {
  readonly persona: Persona;
  readonly asker: string;
  readonly want: readonly string[];
  readonly offer: readonly ItemCount[];
  readonly bag: BotSnapshot["inventory"];
  /** What the answering bot's own running objective lacks. */
  readonly lacks: readonly string[];
  /** What its own near chests hold, less what its agreed trades keep: counted as carried in the answer. */
  readonly stored: readonly HeldStock[];
  /** Its record of the asker, as the relations write it. */
  readonly opinion: string;
  /** How far the asker is, by sight or by the place on the ask. */
  readonly where: string;
}

/** Yes or no to an ask to anyone; the items and who hands over first from the answering bot's side. */
export interface AskAnswer {
  readonly yes: boolean;
  readonly give: readonly ItemCount[];
  readonly get: readonly ItemCount[];
  readonly first: "me" | "them";
}

/** The yeses to my ask to anyone, each written out: its terms, my record of the bot and how far it is (Task 15c). */
export interface PickOfferInput {
  readonly persona: Persona;
  /** What I asked for. */
  readonly want: readonly string[];
  readonly offers: readonly { readonly name: string; readonly line: string; readonly opinion: string; readonly where: string }[];
}

/** The thinking part of an agent (ADR-008, ADR-011). Code around it only runs the skills it picks. */
export interface Mind {
  /** Chat tier: whether this bot wants the trade another asks everyone for, and on what terms. */
  answerAsk(input: AskAnswerInput, signal: AbortSignal): Promise<AskAnswer>;
  /** Chat tier: which of the yeses to my ask to accept: its bot's name, or "" for none. */
  pickOffer(input: PickOfferInput, signal: AbortSignal): Promise<{ readonly pick: string }>;
  signLines(input: SignLinesInput, signal: AbortSignal): Promise<string[]>;
  /** Chat tier: fast, in character; answers and routes every message it hears. */
  chat(input: ChatInput, signal: AbortSignal): Promise<ChatDecision>;
  /** Chat tier: whether a work answer's line may be said (the family check); never rejects, no on a failed check or an aborted signal. */
  mayBeSaid(persona: Persona, say: string, signal: AbortSignal): Promise<boolean>;
  /** Chat tier: whether a swap the reply is about to agree to is worth it to the character. */
  judgeSwap(input: SwapInput, signal: AbortSignal): Promise<SwapJudgement>;
  /** Chat tier: whether an order the reply takes on is too risky for the character now, for this speaker. */
  judgeRisk(input: RiskInput, signal: AbortSignal): Promise<RiskJudgement>;
  /** Chat tier: which answer the character's own line gives to a waiting offer, when its reply named none. */
  spokenAnswer(input: SpokenAnswerInput, signal: AbortSignal): Promise<SpokenAnswer>;
  /** Work tier (action model): the next step towards an objective, seeing what the last steps did. */
  next(input: WorkInput, signal: AbortSignal): Promise<WorkDecision>;
  /** Whether a check model is set: with none, `checkOrder` is never asked (plan 2026-12-10-order-completion-a8 T37). */
  readonly checksOrders: boolean;
  /** Check tier (action model): after an order's finished step or an own goal's whole step, whether every part of the order or goal is done; throws with no check model. */
  checkOrder(input: OrderCheckInput, signal: AbortSignal): Promise<OrderCheckAnswer>;
  /** Goal tier (planner model): the next concrete objective towards the character's own goal. */
  chooseObjective(input: GoalInput, signal: AbortSignal): Promise<ChosenObjective>;
  /** Chat tier: one in-character line about an order (how it ended, or what it does now); empty means say nothing. */
  narrate(input: NarrateInput, signal: AbortSignal): Promise<string>;
  /** Chat tier: whether and how to open a conversation with those near; `open: false` when it has nothing to say. */
  openConversation(input: OpeningInput, signal: AbortSignal): Promise<OpeningDecision>;
  /** Chat tier: one sentence to remember a finished conversation by. */
  sumUpConversation(input: GistInput, signal: AbortSignal): Promise<Gist>;
}
