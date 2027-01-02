import type { Activity } from "./activities.ts";
import { describeStep, type Step } from "./actions.ts";
import type { LandSurvey } from "./land/survey.ts";
import type { Materials, Site } from "./building/plan.ts";
import type { BlockRole, MaterialCount, Variants } from "./building/blueprint.ts";
import type { PenBill } from "./building/pen-parts.ts";
import type { StructureId } from "./building/structures.ts";
import type { BuildAs, Template } from "./building/templates.ts";
import { abandonHouse } from "./building/abandon-house.ts";
import type { Body } from "./body.ts";
import type { CavePolicy } from "./cave-caution.ts";
import type { HomeRecord, KnownPlace, SignLinesInput } from "./mind.ts";
import type { BrainEvent } from "./brain-log.ts";
import type { ChestBoard } from "./relations/chest-board.ts";
import type { AskNews } from "./relations/chest-lines.ts";
import type { Follows } from "./skills/follows.ts";
import type { ClaimResult } from "./skills/claim-sign.ts";
import { askChest } from "./skills/ask-chest.ts";
import { askHelp, type HelpHost } from "./village/help.ts";
import { wall, type WallStepHost } from "./skills/wall.ts";
import type { AnimalUse, KnownFarm, KnownHerd, KnownPen } from "./memory.ts";
import { farm } from "./farming/farm-skill.ts";
import type { TillFacts } from "./farming/site.ts";
import type { CensusAnswer } from "./agent/pen-census.ts";
import type { HostileInterruptions } from "./gathering/hostile-interruptions.ts";
import { withUseOnClause } from "./gathering/use-on-clause.ts";
import type { OwedItem } from "./relations/items.ts";
import type { Answered } from "./relations/own-takings.ts";
import type { Spot } from "./give-result.ts";
import type { Stacks } from "./gathering/stacks.ts";
import type { DeathAt } from "./stock-log.ts";
import type { BotRuntime, BotSnapshot, ItemCount, KnownContainer, Position, ProtectedArea, SignClaimFact } from "./runtime-client.ts";
import { build } from "./skills/build-house.ts";
import { craftItem } from "./skills/craft-item.ts";
import { combatStance } from "./skills/combat-stance.ts";
import { dropItems } from "./skills/drop-items.ts";
import { digShelter } from "./skills/dig-shelter.ts";
import type { ShelterHole } from "./shelter/dig-in.ts";
import { explore } from "./skills/explore.ts";
import { callOffFight, fightPlayer } from "./skills/fight.ts";
import { come, follow } from "./skills/follow.ts";
import { getItems } from "./skills/get-items.ts";
import { toldCarriedAnswer } from "./skills/get-items-carried.ts";
import { giveItem } from "./skills/give-item.ts";
import { improveHouse } from "./skills/improve-house.ts";
import { levelArea } from "./skills/level-area.ts";
import type { LightZone } from "./skills/light-plan.ts";
import { lightZone } from "./skills/light-zone.ts";
import { moveThings } from "./skills/move-things.ts";
import { claimFreeHouse } from "./village/claim-house.ts";
import type { StorePlace } from "./village/warehouse.ts";
import type { BreedAnimalsReceipt } from "#src/actions/breed-animals/contract.js";
import { breed } from "./skills/breed.ts";
import { pen } from "./skills/pen.ts";
import { useOn } from "./skills/use-on.ts";
import { listHouses } from "./skills/list-houses.ts";
import type { Near } from "./farming/growth.ts";
import { protectArea, releaseAreaStep } from "./skills/protect-area.ts";
import { collectBlock, eat, equip, goTo, hunt, recoverItems } from "./skills/single-action.ts";
import { setHome } from "./skills/set-home.ts";
import { sleep } from "./skills/sleep.ts";
import { storeItems } from "./skills/store-items.ts";
import { waitFor } from "./skills/wait.ts";
import { openHomeDoorway } from "./shelter/doorway.ts";
import { houseReserve } from "./walks.ts";

export interface SkillContext {
  /** A step chosen by a situation can cooperatively end only its captured shelter run. */
  readonly shelterExitRequested?: () => boolean;
  /** Reports whether this shelter began by day with a finite minutes deadline. */
  readonly shelterBegunByDay?: (byDay: boolean) => void;
  /** Told true while a `sleep` step is in the shelter it dug for its bed, false when that ends. */
  readonly shelterPhase?: (on: boolean) => void;
  readonly combatStance?: import("./agent/stance-keeper.ts").StanceKeeper;
  /**
   * The pile trips tried lately: `recover_items` refuses a repeat from the same place with the same things, and records its
   * own trip. Beside them the drop a held `go_to` told of, which the same `go_to` may take.
   */
  readonly pileTrips?: Pick<import("./agent/failed-steps.ts").FailedSteps, "pileTripRefusal" | "beginPileTrip" | "holdDrop" | "takeDrop" | "keepDrop" | "spendDrop">;
  /** Told what a step took from its own chests: stock, not fetched work (plan 2026-12-23-relation-score-range-a2 Task 4). */
  readonly tookStock?: (taken: readonly { readonly item: string; readonly count: number }[]) => void;
  /** Told what a recovered death pile brought back, with the death it came from. */
  readonly recoveredPile?: (taken: readonly { readonly item: string; readonly count: number }[], deathAt: DeathAt) => void;
  /** Told what one craft took out of the bag and made in it, the bag before and after and the recipe materials it consumes (`madeBy`, stock-log.ts). */
  readonly crafted?: (before: Stacks, after: Stacks, consumed: ReadonlySet<string>) => void;
  readonly runtime: BotRuntime;
  readonly body: Body;
  readonly signal: AbortSignal;
  /** Inherited persona risk or an explicit cave choice; absent preserves legacy collection. */
  readonly cavePolicy?: CavePolicy;
  /** Whether the model explicitly accepted caves for this step. */
  readonly accepted?: boolean;
  /** Receives a settled collect result before an aborted step returns. */
  readonly onCollectEvidence?: (result: unknown) => void;
  /** Who asked: a house faces them. */
  readonly requester?: string;
  /** The persona's building style (always its own: the model cannot pick another). */
  readonly style?: string;
  /** Optional model-written lines after the claim's mandatory owner line. */
  readonly signLines?: (input: Omit<SignLinesInput, "persona">, signal: AbortSignal) => Promise<string[]>;
  /** The family check of a model-written line before a player reads it (`second-look.ts`). */
  readonly mayBeSaid?: (say: string, signal: AbortSignal) => Promise<boolean>;
  /** Told about places worth remembering (a finished house), so later requests such as "go to the roof" can use them. */
  readonly remember?: (place: KnownPlace) => void;
  /** The house left unfinished by an earlier build step, which the next build of the same kind resumes. */
  readonly building?: { unfinished: UnfinishedHouse | null };
  /** Saves `building.unfinished` to memory at once, so a brain killed mid-build finds it; absent: saved at the step's end only. */
  readonly saveUnfinished?: () => void;
  /** Told that `building.unfinished` just changed: saved as a note at once, so a stop that throws (run 17b) still leaves the house on record. */
  readonly saveBuilding?: () => void;
  /** The house templates it may build (default: the shipped registry); tests inject fixtures. */
  readonly templates?: ReadonlyMap<string, Template>;
  /** The places it knows (the houses it built among them): an own area around one of their doors is named as that house. */
  readonly places?: () => readonly KnownPlace[];
  /** The own house `improve_house` works on now, as last remembered (`AgentMemory.houseToImprove`); null when none can be improved. */
  readonly ownHouse?: () => KnownPlace | null;
  /** Every own house it knows, the home's included under its house name, one per door: what `set_home` chooses among. */
  readonly ownHouses?: () => readonly KnownPlace[];
  /** The home record, null while it has none (its first own house, or the one `set_home` chose). */
  readonly home?: () => HomeRecord | null;
  /** Makes a house the home: kept apart from the last places and saved for the next brain. */
  readonly setHome?: (home: HomeRecord) => void;
  /** The village agreement: the move beside a partner a `build` makes, and its end (`village/move.ts`). Absent: no move. */
  readonly villageMove?: import("./village/move.ts").VillageMoveState;
  /** What `claim_house` reads and keeps of the memory (`village/claim-house.ts`). Absent: the step cannot run. */
  readonly houseClaim?: import("./village/claim-house.ts").HouseClaimKeep;
  /** The light block, the same for every character (`light.block`): what `light_zone` places when the step names none. */
  readonly lightBlock?: string;
  /** Told when a `light_zone` step placed light blocks: the agent's read of its home's light is out of date. */
  readonly homeLightStale?: () => void;
  /** Whether a `store_items` found no free cell at the home lately, given the chests read at its door (`AgentMemory.noFreeCellKept`): a carried container is then no room for a refused drop's hint. */
  readonly noFreeCellKept?: (chests: readonly KnownContainer[]) => boolean;
  /** Told by `store_items` when it knows: false when things stay carried for lack of room, true when all went in (spec 2026-12-23-collab-s2a-chests D11: the put offer). */
  readonly foundRoom?: (found: boolean) => void;
  /** The protected areas the agent knows (ADR-012), updated in place when a skill protects or releases one. */
  readonly areas?: ProtectedArea[];
  /** The flattening work of the land's places, judged from the ground (`land/survey.ts`); absent: the places read as unread. */
  readonly landSurvey?: LandSurvey;
  /** Others' sign claims around it, nearest first, as last read before a decision (spec 2026-11-25-sign-claims D7); read-only, kept up to date in place. */
  readonly claims?: readonly SignClaimFact[];
  /** The character's own username: areas it owns are its own builds. */
  readonly self?: string;
  /** The asks of the bots of this brain for items out of another's chests (spec 2026-12-23-collab-s2a-chests D4, D10); absent: nobody is asked. */
  readonly chestBoard?: ChestBoard;
  /** The reader of this bot's chest ask to `owner` that waits now (`ChestAsks.awaited`): a `wait` for them ends with its answer. None with no ask waiting. */
  readonly awaitedAsk?: (owner: string) => (() => Promise<AskNews>) | undefined;
  /** Where a step writes its journal entry (`chest_left`); absent with no journal. */
  readonly journal?: (event: BrainEvent) => void;
  /** Whether the name is a bot the brain lists: with a chest board, any other name is a player, whom `ask_chest` may ask too (D10); absent: none is. */
  readonly isAgent?: (name: string) => boolean;
  /** A line a skill whispered itself (`ask_chest`, `ask_help`, not through the agent's speech): it enters the chat history as its own, said to `to`. */
  readonly recordOwnWhisper?: (text: string, to: string) => void;
  /** Tells `to` this bot's village card, as every line it says to another bot does (`ask_chest` whispers without the agent's speech). */
  readonly tellCard?: (to: string) => void;
  /** The village members and board `ask_help` asks through (`village/help.ts`); absent: nobody is asked. */
  readonly help?: HelpHost;
  /** The village board and the wall watch's memo a `wall` step works with (`skills/wall.ts`); absent: no village wall. */
  readonly wall?: WallStepHost;
  /** True when the step runs for the bot's own goal, not an order, errand, hand-off or situation; `ask_help` runs only then. */
  readonly ownObjective?: boolean;
  /**
   * Told what it starts doing now and why, at a skill's phase changes (see {@link GatherContext.progress}).
   * `true` (a body stopped a build) and `{ now: true }` (a fact that asks something of a player) are narrated at once
   * whatever `narrateEverySeconds` says.
   */
  readonly progress?: (fact: string, how?: true | { readonly now?: boolean }) => void;
  /** Told where a fetch is travelling to (a place it saw the block), and null when it arrived or gave up: getting nearer counts as progress for the no-gain stop. */
  readonly heading?: (target: { readonly x: number; readonly z: number } | null) => void;
  /** Told the item names the step's work needs on the way to what it was asked: only those and its targets reset the no-gain stop. */
  readonly wants?: (items: Iterable<string>) => void;
  /** Told that the step is alive without doing anything the brain can see (a follower holding beside a player who stands still): resets the silence limit. */
  readonly alive?: () => void;
  /** Told that the step's work is another activity from now on (the house's site preparation is terraforming). */
  readonly phase?: (activity: Activity) => void;
  /** When the player who asked for this step last said anything (a `monotonicNow()` reading); unset for her own goals. */
  readonly heardFrom?: () => number;
  /** Who follows whom among the bots of this brain, one register for all of them; absent: any follow starts. */
  readonly follows?: Follows | undefined;
  /** The farms it made, as at their last tend; farming near one tends it. */
  readonly farms?: readonly KnownFarm[];
  /** Sampled minutes near a farm since its last tend; absent or null after a restart. */
  readonly nearMinutes?: (farm: KnownFarm) => Near | null;
  /** Told about a farm made or tended, to remember it. */
  readonly rememberFarm?: (farm: KnownFarm) => void;
  /** The step's pen, picked at its start (`penForStep`): the current note of its key, null with none. Absent: it knows of none. */
  readonly pen?: () => KnownPen | null;
  /** Every pen the bot keeps, of every kind: a release of the pen of any kind names the nearest pen of one kind when there is no such pen (plan 2026-12-21-several-pens Task 4b). Absent: it knows of none. */
  readonly pens?: () => readonly KnownPen[];
  /** The herds it bred, as the saved notes have them (`herdsOf(memory)`): a refused hunt names the nearest of the hunted kind. Absent: it knows of none. */
  readonly herds?: () => readonly KnownHerd[];
  /** Saves the step's pen, or with null drops the step's pen by its key, and says whether the save was seen to succeed; the pen above changes only when it did. Absent: nothing is saved and every save counts as failed. */
  readonly rememberPen?: (pen: KnownPen | null) => Promise<boolean>;
  /** A read of the step's pen at once, through the agent's own pen reader (`censusNow`): what a cull counts from. Absent: the pen cannot be read. */
  readonly penCensus?: () => Promise<CensusAnswer>;
  /** Told about the hole after its roof step, so the memory and monitor keep the newest shelter. */
  readonly rememberShelter?: (hole: ShelterHole) => void;
  /** The hole she dug last, read only (spec s9 SF2): a walk that starts inside it opens her own plot's digs for itself. Absent: none. */
  readonly shelter?: () => ShelterHole | null;
  /** The block names a till failed on, shared by every character: a farm site never has them as soil. */
  readonly soil?: TillFacts;
  /** The carried items its own work needs (set for its own objectives only): a drop of its own keeps them; an order drops anything asked. */
  readonly needed?: (snapshot: BotSnapshot) => ReadonlySet<string>;
  /** The items of a refused build's bill (and its sign), kept by the work until a build is done: a drop of its own spares them. */
  readonly billed?: ReadonlySet<string>;
  /** My side not yet given of the agreed trades (every objective, orders too): `give_item` and `drop_item` keep it, the hand-off gives only what other trades do not owe. */
  readonly owed?: () => readonly OwedItem[];
  /** Told what her own dug doorway gives back and the bag before the dig: no trade counts its return as paid. */
  readonly dugBack?: (items: readonly ItemCount[], carried: BotSnapshot["inventory"]) => void;
  /** In a hand-off: told, as one action that brings items starts (a withdrawal at its chest, a gather, a craft), what it may bring and the bag before; what it returns is told what is known to have come of it, and the bag then. No trade counts that as paid. */
  readonly takingOut?: (asked: readonly ItemCount[], carried: BotSnapshot["inventory"]) => Answered;
  /**
   * The place a `level_area` around a player was first aimed at in this objective, by the player's lower-case name: later
   * steps around the same player level the same place, wherever the player has gone since (run 13: Brea's second level
   * followed the owner, flying, 4 blocks up and 20 away). Kept for the objective's life by the agent.
   */
  readonly levelSites?: Map<string, { readonly x: number; readonly y: number; readonly z: number }>;
  /**
   * Set on work for storing only: a drop that would bury what `store_items` keeps is refused once (`drop-items.ts`).
   * `work` keeps that it was, for the objective's life; `first` is the character's default store place.
   */
  readonly burialRefusal?: { readonly work: { burialRefused?: boolean }; readonly first: StorePlace } | undefined;
  /** The tool classes whose tool broke and was not made again, kept for the objective's life by the agent: the next fetch makes the tool before it digs (N7). */
  readonly toolsLost?: Set<string>;
  /** Told what a done `use_on` step gave (only when it gave something): the agent keeps it as a note of that animal and item. */
  readonly rememberAnimalUse?: (use: AnimalUse) => void;
  /** What this bot's `use_on` steps gave, oldest first (its `animal_use` notes): a fetch answer for an item among the gains names the use (`withUseOnClause`). Absent: none known. */
  readonly animalUseNotes?: () => readonly AnimalUse[];
  /** The agent's hostile-interruption memory, retained across objectives and gatherings. */
  readonly hostileInterruptions?: HostileInterruptions;
  /** The creatures whose kept places an explore already told in this objective (by name), kept for its life by the agent: once all of an explore's creatures are in it, that explore walks. Absent: no explore tells one. */
  readonly toldPlaces?: Set<string>;
  /** The items a told get_items answer named in this objective (`get_items:<item>`), kept with the explore keys: each is told once. Absent once a step of the objective failed, so a refused fetch walks. */
  readonly toldItems?: Set<string>;
  /**
   * What the animals in this snapshot give that the bot lacks, by species (`GameFacts.animalUses` read at a leg's end:
   * the runtime is asked whether the animals may be hunted). Set for an own objective only (`getsAnimalUses`): an
   * order's or a situation's explore never stops for an animal. Absent: no stop.
   */
  readonly animalUses?: (snapshot: BotSnapshot) => Promise<Readonly<Record<string, string>>>;
  /**
   * What a pen of the home would do with the animals in this snapshot, by species (`GameFacts.penUses` read at a leg's end):
   * `could be penned` with no pen, or the count a ready pen holds. Set with `animalUses`; absent: no pen clause.
   */
  readonly animalPen?: (snapshot: BotSnapshot) => Promise<Readonly<Record<string, string>>>;
  /** The pen's bill for what the bot carries (`GameFacts.penBillFor`): the stop's pen sentence, given with a home when a kind in sight has no pen (`forAnimal` names it). Absent: no sentence. */
  readonly penBill?: (snapshot: BotSnapshot) => Promise<PenBill | null>;
  /** The animal species an explore of this objective already offered (stopped for, or in sight where it started), kept for the objective's life by the agent: a species is offered once. Absent: no stop. */
  readonly animalsOffered?: Set<string>;
}

export interface UnfinishedHouse {
  readonly kind: string;
  /** The template's id and family (an older note has none: the template is the one whose name is `kind`). */
  readonly template?: string;
  readonly family?: string;
  /** What is being built when it is not a house (absent: a house). */
  readonly structure?: StructureId;
  /** What the house is built as when it is no home: only a build step with the same `as` resumes it. */
  readonly as?: BuildAs;
  /** The stage reached (0-based index of the stage now being built or next), how many there are and its name: for the model's lines and the monitor; `part` is what resumes. */
  readonly stage?: number;
  readonly stages?: number;
  readonly stageName?: string;
  readonly site: Site;
  readonly owner?: string;
  readonly dimension?: string;
  readonly claim?: NonNullable<ClaimResult["claim"]>;
  /** The first part (batch) not yet built. */
  readonly part: number;
  /** False while its site is still to be leveled (an older note has none: its site counts as ready). */
  readonly prepared?: boolean;
  /** The roles built with other blocks than the template's (an older note has none: as the template). */
  readonly materials?: Materials;
  /** Remembered substitute shapes; an older note without them keeps full blocks. */
  readonly shapes?: Variants;
  /** The roles planned as plain full blocks even with the style's own block (a house from a list of blocks); an older note has none. */
  readonly plainRoles?: readonly BlockRole[];
  /** The door a step named (the first step's, or a resumed step's that could be had now), kept while the house is built (none: code chooses it, `house-materials.ts`); an older note has none. */
  readonly namedDoor?: string;
  /**
   * The cells the runtime refused in the last run that stopped on them (an older note has none). A refusal is often
   * transient (an animal in the cell, a route that timed out), so the house is kept; it is given up only when a
   * resume is refused at one of these cells again.
   */
  readonly refused?: readonly { readonly x: number; readonly y: number; readonly z: number }[];
  /**
   * One earlier note, kept one level (its own `previous` is never kept): the note this house replaced, or that note's
   * `previous` when this house supersedes it (`previousOfReplaced`). Which note a finished house leaves in the slot is
   * decided by `noteAfterFinish`, both in `unfinished-note.ts`.
   */
  readonly previous?: Omit<UnfinishedHouse, "previous">;
}

/**
 * Why a skill failed, for the code that must tell failures apart (the detail is for the model and the journal only).
 * `player_in_cell`: a build refused only because players stand in its cells, kept out of the failed-step memory (owner
 * 2026-12-11). `body_taken`: the survival reflex had the body (`bodyTaken`), so a trade's give counts no try.
 * `deposit_uncounted`: the goods may be in the recipient's chest, so no step to hand them over again is named.
 */
export type FailReason = "items_gone" | "not_taken" | "no_talk" | "did_not_come" | "recipient_busy" | "recipient_unreachable" | "player_in_cell" | "body_taken" | "deposit_uncounted";

/** What a `light_zone` step found after its call: the cells now holding the block and the spots still without light (spec 2026-12-11-l6-light-at-home D4); the journal keeps it. */
export interface LightOutcome {
  readonly zone: LightZone;
  readonly block: string;
  readonly placed: readonly Position[];
  readonly left: number;
}

/**
 * What an `explore` result says as data, so no rule reads it from the text (spec 2026-12-16-l6-explore-enough D1). Set on
 * every result of the explore report and on "already in sight" and "biome within reach"; a refusal before any leg has none.
 */
export interface ExploreOutcome {
  /** What was sought: creature names sorted and joined with `|` (the mobs of a drop too), else the block, else the biome; null when it looked for nothing. */
  readonly target: string | null;
  /** The word the step sent (`for`); null when it sent none. */
  readonly label: string | null;
  /** A creature sighted, a block within reach or the biome reached. */
  readonly found: boolean;
  /** The walk went its whole way (it did not stop on water, a fight, a failed leg). */
  readonly complete: boolean;
  /** The report names a place for the target: a block place `get_items` is offered, a biome place, a kept sighting, or the place it was found. */
  readonly known: boolean;
}

export type SkillResult =
  /** `told`: the step answered instead of acting (an explore told a kept place and did not walk; a get_items found its items carried and did not fetch): it is no step done, no search and no miss, and the same step sent again runs (spec 2026-12-16-l6-explore-enough D5; plan 2026-12-22-get-what-is-missing). */
  /** `partly`: the action answered `partial`, a counted part of the goal (`stepOf`): the step is done part way, shown as such, and a stalled repeat of it fails (plan 2026-12-20-goal-met-reads-done). */
  /** `built`: the step took new ground (a farm made or taken up, a new pen, a house): the order's place is served (`chat-place.ts`). */
  /** `taken`: for a give, how many items the recipient picked up (absent when the runtime named no recipient). */
  /** `usedOwn`: for a fetch, "used 3 oak_planks of what you carried" when its crafts took carried items and none was near to replace them. */
  | {
    readonly status: "done"; readonly detail: string; readonly taken?: number; readonly usedOwn?: string;
    /** `noFreeCell` (as on `failed`): a `store_items` whose chest found no free cell at the home, done by its bed. */
    readonly noFreeCell?: true;
    readonly partly?: true; readonly built?: true; readonly explored?: ExploreOutcome; readonly told?: true; readonly held?: true; readonly bred?: BreedAnimalsReceipt;
    /** Part of the job is done: the detail asks for the same step again, which does the next part. Names the part done. */
    readonly goesOn?: string;
    /** For a small home told as lacking its sign: its door, and the detail's words that ask for the sign (false once one hangs). */
    readonly noSign?: { readonly door: Position; readonly words: string; readonly after?: string };
    /** Nothing of the step's work is left: the job it was for is done, no part of it goes on (spec 2026-12-26-l7-goal-end D1). */
    readonly whole?: true;
    /** The same step sent again is a normal next move (a wait whose player is still there): it is not sent back as a repeat. */
    readonly sendAgain?: true;
    /** `keptShut`: a shelter left its hole shut (or its open roof as it was) because a hostile mob waits at the way out: the detail names the mob, the stay and the leave (spec 2027-01-01-p5-nights D4). */
    readonly keptShut?: true;
    /** An errand's give that put `taken` in the asker's own chest, not in their hands; the village board has counted it. */
    readonly inChest?: true;
    /** The step ended, but what it was for is not seen yet (a give left at the player's feet): no order is closed on it alone. */
    readonly unconfirmed?: true;
    /** For an unconfirmed give nobody else picked from: how many items lie at the player's feet, where, and the world age of the toss. */
    readonly atFeet?: { readonly count: number; readonly at: Spot; readonly age?: number | undefined };
    /** A talk the partner left unanswered because a village vote holds its answer: no miss and no refusal of theirs. */
    readonly voteWait?: true;
    /** The door cell (a wall's start) of the structure the result is about, `x,y,z`; on a failed result too. */
    readonly site?: string;
    readonly light?: LightOutcome;
    /** For a `fight_player` whose fight began (a failed result too): the hits it landed; absent when none began. */
    readonly hitsLanded?: number;
  }
  /** `noFreeCell`: a `store_items` found no free cell at the home to put the carried chest on; the agent keeps that for this home (`AgentMemory.keepNoFreeCell`), read from this field, never from the text. */
  /** `sourceFailure`: the source of what the step fetched refused (a hunt's mob, a chest that held less than asked): another source may do; `get_items food` reads this field, never the text. */
  /** `bill`: a refused build or improve gives its whole bill (and sign), which the step's record keeps; its work keeps the items' names until a build is done (`Work.billed`). `stageBill`: the bill of the stage a staged build was refused for (and its sign): the build starts once this is carried. */
  /** `mend`: the step is answered with what to send instead or again (a claim under a vote without `say`; a drop that would bury what is to be put away): it is no failed step, as the mended one may have the same key (`stepKey`). */
  | { readonly status: "failed"; readonly detail: string; readonly reason?: FailReason; readonly mend?: true; readonly site?: string; readonly light?: LightOutcome; readonly noFreeCell?: true; readonly explored?: ExploreOutcome; readonly sourceFailure?: true; readonly bill?: readonly MaterialCount[]; readonly stageBill?: readonly MaterialCount[]; readonly hitsLanded?: number }
  /** Aborted by the agent (a new order or "stop"); nothing to report (a `light_zone` step says what it placed). `gaveUp`: what the step had already given up for good (`move_things`), kept in its record. `hitsLanded` 0: a `fight_player` stopped before any fight began. */
  | { readonly status: "stopped"; readonly gaveUp?: string; readonly light?: LightOutcome; readonly hitsLanded?: 0 };

type BuildStep = Extract<Step, { skill: "build" }>;

/** The builder of each structure `build` knows (`building/structures.ts`): an id without one fails the type check. */
const BUILDERS: Readonly<Record<StructureId, (context: SkillContext, step: BuildStep) => Promise<SkillResult>>> = { house: build, wall: build };

/**
 * Brain-level skills: short programs over atomic actions, one per step the model chooses (ADR-011). Following is done
 * here with repeated `navigate` rather than a new runtime action; if that proves too jerky it becomes a
 * `follow_entity` action (backlog).
 */
export async function runStep(step: Step, context: SkillContext): Promise<SkillResult> {
  // A fight stopped at the doorway, or whose send threw, never began as far as anyone knows: no first strike is counted.
  const unfought = { status: "stopped", ...(step.skill === "fight_player" && { hitsLanded: 0 as const }) } as const;
  try {
    // Never shut in: the step's first move may be to open her own small home's doorway.
    const opening = openHomeDoorway(context, step);
    const doorway = opening === null ? null : await opening;
    if (doorway === "stopped") return unfought;
    const result = await runSkill(step, context);
    return doorway === "opened" && result.status !== "stopped" ? { ...result, detail: `${result.detail}; I opened my small home's doorway first` } : result;
  } catch (error) {
    if (context.signal.aborted) return unfought;
    throw error;
  }
}

/** The step's own skill. */
async function runSkill(step: Step, context: SkillContext): Promise<SkillResult> {
  const why = `I chose to ${describeStep(step)}.`;
  switch (step.skill) {
    case "follow_player": return await follow(context, step.player, step.distance, step.minutes);
    case "go_to_player": return await come(context, step.player);
    case "go_to": return await goTo(context, step, why, { drops: true });
    case "recover_items": return await recoverItems(context, why, step.x === undefined || step.z === undefined ? null : { x: step.x, z: step.z });
    case "explore": return await explore(context, step, why);
    case "collect_block": return await collectBlock(context, step, why);
    case "give_item": return await giveItem(context, step.player, step.item, step.count);
    case "ask_chest": return await askChest(context, step);
    case "ask_help": return await askHelp(context, step);
    case "move_things": return await moveThings(context);
    case "drop_item": return await dropItems(context, step, why);
    case "store_items": return await storeItems(context, step, why);
    case "craft_item": return await craftItem(context, step, why);
    case "get_items": {
      const told = await toldCarriedAnswer(context, step.items);
      if (told !== null) return told;
      // An unfinished house's bill is kept from the crafts as well as from the walks: the logs of its walls are not planks' stock. It first takes what the chests it knows hold.
      const house = await houseReserve(context);
      const fetched = await getItems(context, step.items, { walkKeep: house.keep, reserve: house.bill, fromChests: true, ...(step.ignore_claims === true && { ignoreClaims: true }) });
      return await withUseOnClause(context, step.items.map(({ item }) => item), fetched);
    }
    case "eat": return await eat(context, step, why);
    case "equip": return await equip(context, step, why);
    case "sleep": return await sleep(context, step, why);
    case "dig_shelter": return await digShelter(context, step);
    case "combat_stance": return await combatStance(context, step.stance);
    case "hunt": return await withUseOnClause(context, [step.drop], await hunt(context, step, why));
    case "level_area": return await levelArea(context, step);
    case "protect_area": return await protectArea(context, step);
    case "release_area": return await releaseAreaStep(context, step.area);
    case "build": return await BUILDERS[step.structure](context, step);
    case "list_houses": return listHouses(step);
    case "improve_house": return await improveHouse(context, step);
    case "abandon_house": return await abandonHouse(context);
    case "set_home": return await setHome(context);
    case "claim_house": return await claimFreeHouse(context, { x: step.x, y: step.y, z: step.z }, step.say);
    case "light_zone": return await lightZone(context, step);
    case "use_on": return await useOn(context, step, why);
    case "farm": return await farm(context, step);
    case "pen": return await pen(context, step);
    case "breed": return await breed(context, step, why);
    case "wait": return await waitFor(context, step);
    case "fight_player": return await fightPlayer(context, step, why);
    case "call_off_fight": return await callOffFight(context, step);
    case "wall": return await wall(context, step);
  }
}
