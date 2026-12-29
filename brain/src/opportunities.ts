import { placeText } from "../../src/world/place-text.ts";
import { describeActivity, type Activity } from "./activities.ts";
import { caringHints, type WeightedNeed } from "./caring.ts";
import { FIRST_TOOL_FAMILIES, pensLine } from "./caring-finders.ts";
import type { BlockRole } from "./building/blueprint.ts";
import { GIVES_UP_REPLACED, unfinishedName } from "./building/house-facts.ts";
import { PEN_SIZES } from "./building/pen.ts";
import { penBillCounts } from "./building/pen-parts.ts";
import { STRUCTURE_WORDS } from "./building/structures.ts";
import { resumeStep } from "./building/templates.ts";
import { carriesFamily } from "./inventory-room.ts";
import { ownerWords } from "./land/farm-land.ts";
import { nearestPlot } from "./land/plots.ts";
import { chestOfferText } from "./relations/chest-lines.ts";
import type { ChestOffer } from "./relations/chest-asks.ts";
import type { KnownFarm, KnownPen } from "./memory.ts";
import { describeTend, type Near } from "./farming/growth.ts";
import { HINTS } from "./prompt-budget.ts";
import type { AskedBot, TradeHint } from "./relations/trade-hint.ts";
import type { BotSnapshot, Position } from "./runtime-client.ts";
import type { UnfinishedHouse } from "./skills.ts";
import { keptBehind } from "./skills/unfinished-note.ts";
import { wallHint, type WallHintFacts } from "./village/wall-facts.ts";
import { noChestWords, type NoChest } from "./village/warehouse.ts";

/**
 * The tasks a character looks for (spec 2026-10-03-specialisations-preferences, section 4): code perceives, the model
 * chooses. Each finder is a pure function over what the brain already knows and states a fact worth acting on, tagged
 * with the kind of work it is; the goal tier sees them beside its tastes and may ignore them all (Rule #0: nothing here
 * decides what to do).
 */
export interface Opportunity {
  /** The kinds of work it would take; several when there are several ways (food: farming, hunting or cooking); none for the chest offer. */
  readonly activities: readonly Activity[];
  readonly text: string;
  /** A shown caring need: never dropped when the prompt budget shrinks the hint list. */
  readonly pressing?: boolean;
  /** What she agreed with a friend and has not done yet: the goal tier may pick it whatever she feels like now. */
  readonly agreed?: boolean;
  /** The items the chest offer says are lacked: an own objective picked while it was shown keeps them (`own-objective.ts`). */
  readonly lacked?: readonly string[];
}

/** A material a house of her own still needs, and the work that gets it (as `get_items` would). */
export interface Shortfall {
  readonly item: string;
  readonly count: number;
  readonly activity: Activity;
}

export interface OpportunityFacts {
  readonly now: number;
  readonly snapshot: BotSnapshot;
  readonly farms: readonly KnownFarm[];
  /** The member whose plot a known farm stands on; absent or undefined: her own. */
  readonly farmMember?: (farm: KnownFarm) => string | undefined;
  /** The village's farm plots on her home's land, by their rows (`villageFarms`); absent: none, or not looked up. */
  readonly villageFarms?: readonly { readonly centre: Position; readonly member?: string }[];
  readonly nearMinutes?: (farm: KnownFarm) => Near | null;
  readonly unfinished: UnfinishedHouse | null;
  /** Whether `unfinished` is a warehouse that another member's replaced: its line gives it up, never builds it. */
  readonly unfinishedReplaced?: boolean;
  /** The persona's own username: an unfinished house built for another player is named with him (absent: no owner is compared). */
  readonly self?: string;
  /** Whether she knows a house she built for herself. */
  readonly ownHome: boolean;
  /** Her own house built with other blocks than her style's (it counts as her home), and what improving it needs. */
  readonly temporaryHouse: {
    readonly door: Position;
    /** Per role built with another block, the block the house has and the one it was built with. */
    readonly roles: readonly { readonly role: BlockRole; readonly block: string; readonly own: string }[];
    /** The step to send, when an `improve_house` with no roles would swap none of them (a small home's door). */
    readonly step?: string;
    readonly shortfall: readonly Shortfall[];
    /** The shortfall items no source is seen near for (the supply read, `not seen near`; absent: none said). */
    readonly notSeen?: readonly string[];
  } | null;
  /** Whether she has a pen made, whether an animal is listed near, whether she has a home record (the pen skill needs it), and the fences and fence gates she carries (`caringFor` reads them only while no pen is kept and an animal is near); absent for a caller that does not look it up. */
  readonly pen?: { readonly made: boolean; readonly animalNear: boolean; readonly home: boolean; readonly fences: number; readonly gates: number };
  /** Her pen notes with their last census (plan 2026-12-14-animal-farm-herd e4, 2026-12-21-several-pens D2): none or absent, no pen line; one line for all. */
  readonly penNotes?: readonly KnownPen[];
  /** What partners in reach said they need and she carries, newest first (relations/trading.ts `heardNeeds`). */
  readonly heardNeeds?: readonly { readonly partner: string; readonly item: string; readonly carried: number; readonly saidAt: number }[];
  /** Items an own objective could not get, the player partners to ask (with the chat mod, every partner) and what she can offer, biggest stack first. */
  readonly tradeNeeds?: { readonly items: readonly string[]; readonly partners: readonly string[]; readonly offer: readonly { readonly item: string; readonly count: number }[] };
  /** What she wants from a bot of this brain and why, the acquaintances to ask and what she could give; `askAnyone`: the items the line offers to ask anyone for, set only when others of her wants were asked so in vain. */
  readonly tradeHint?: TradeHint & { readonly askAnyone?: readonly string[] };
  /** The chest offer of this goal call (spec D6); absent with nothing lacked, no other house claimed, or the chest relation off. */
  readonly chestOffer?: ChestOffer;
  /**
   * The village move she is in (spec D5): offered to her best friend, or agreed as the mover (the host builds nothing). And
   * of collaboration S3: whether building the village warehouse is offered to her, how many free houses stand when building
   * one is, the friend she may invite to one and the door of the free house she may claim.
   */
  readonly village?: {
    readonly offered?: { readonly partner: string };
    readonly pending?: { readonly partner: string; readonly role: "mover" | "host"; /** The mover's house stands, still unsigned. */ readonly built?: true; /** The `build` that hangs its door, while none hangs. */ readonly doorStep?: string };
    readonly warehouse?: true;
    readonly buildFree?: { readonly standing: number };
    readonly invite?: { readonly partner: string };
    /** The player she may invite to build beside her: the friend she likes most of those she could invite (players-in-villages D3). */
    readonly invitePlayer?: { readonly partner: string };
    readonly claim?: Position;
  };
  /** Her village wall's facts and whether she is a member (spec D7): an open wall with something to build is a pressing building line (`village/wall-facts.ts`); absent: none. */
  readonly wall?: WallHintFacts;
  /** The warehouse she may use holds no chest, with the step for her bag (`village/warehouse.ts`); null or absent: not known so. */
  readonly warehouseNoChest?: NoChest | null;
}

/** Shown to the goal tier at most: more is a list to read, not a hint (the one cap on hints, `prompt-budget.ts`). */
export const MAX_OPPORTUNITIES = HINTS.lines;
/** Fallback while no estimate is usable (spec 2026-11-07-p4-08b-crops, open choice 3). */
const FARM_RECHECK_MINUTES = 20;

const TRADE_PARTNERS_SHOWN = 3;
const TRADE_OFFER_SHOWN = 5;

/** The pressing hint of a village offer (spec D5): the bot talks to its best friend about living together. */
export function villageOfferHint(partner: string): string {
  // A fact and what can be done about it: whether to go and ask now is the model's choice (Rule #0). It is also read by a
  // bot with no house or no farm yet, and by one that refused this friend, so it says nothing of work or talks before.
  return `"${partner}", your best friend, does not live with you yet: go and ask them about living together; one builds beside the other, farms shared, each keeps its house`;
}

/** The pressing hint of a player she may invite (players-in-villages D3): she talks to them about building beside her. */
export function playerInviteHint(partner: string): string {
  return `"${partner}", your good friend, could live beside you: talk to them about building a house touching your land`;
}

/** The pressing hint of an agreed move for the mover (spec D5): it builds its house beside the partner's land. */
export function villageMoveHint(partner: string): string {
  return `move beside "${partner}" as you agreed: build your own house, to live in, next to their land. You are the one who moves and "${partner}" stays: what you agreed is not done until your house stands there`;
}

/**
 * The pressing hint once the mover's house stands unsigned: the move is done when its claim is written (spec D4, D5).
 * `doorStep`: the house is a small home with no door, which is hung before any claim.
 */
export function villageSignHint(partner: string, doorStep?: string): string {
  const walk = "carry a sign and walk back to it from farther off, if the sign's spot is free";
  if (doorStep !== undefined) return `your house beside "${partner}" has no door yet: get a door, then ${doorStep}; after that it needs its claim sign: ${walk}`;
  return `your house beside "${partner}" still needs its claim sign: ${walk}`;
}

/** The claim of a free house for a pending mover (S3 D6): it takes the place of building beside the partner. */
export function villageClaimMoveHint(partner: string, door: Position): string {
  return `the free house with door ${placeText(door)} is for your move beside "${partner}": claim_house makes it your home, nothing to build`;
}

/**
 * The village move she is in: the agreed move as the mover signs the house that stands, claims a free house, or builds
 * beside the partner; an offer, of a bot or of a player, is a hint to socialise.
 */
function villageHints(facts: OpportunityFacts): Opportunity[] {
  const village = facts.village;
  if (village?.pending?.role === "mover") {
    const { partner, built, doorStep } = village.pending;
    if (built === true) return [{ activities: ["building"], text: villageSignHint(partner, doorStep), agreed: true }];
    if (village.claim === undefined) return [{ activities: ["building"], text: villageMoveHint(partner), agreed: true }];
    return [{ activities: ["building"], text: villageClaimMoveHint(partner, village.claim), agreed: true }];
  }
  if (village?.offered !== undefined) return [{ activities: ["socialising"], text: villageOfferHint(village.offered.partner) }];
  if (village?.invitePlayer !== undefined) return [{ activities: ["socialising"], text: playerInviteHint(village.invitePlayer.partner) }];
  return [];
}

/**
 * What free houses offer her outside a move (S3 D4-D6), never pressing: a friend to invite to one, one to claim, and one
 * more to build, unless a free house of hers is unfinished.
 */
export function freeHouseHints(facts: OpportunityFacts): Opportunity[] {
  const village = facts.village;
  const hints: Opportunity[] = [];
  if (village?.invite !== undefined) hints.push({ activities: ["socialising"], text: `you could invite "${village.invite.partner}", your friend, to live on your village's land: a free house stands there` });
  if (village?.claim !== undefined && village.pending?.role !== "mover") hints.push({ activities: ["building"], text: `you could claim the free house with door ${placeText(village.claim)}: claim_house makes it your home` });
  if (village?.buildFree !== undefined && facts.unfinished?.as !== "free" && keptBehind(facts.unfinished, "free") === null) {
    const { standing } = village.buildFree;
    const count = standing === 0 ? "no free house" : `${standing} free house${standing === 1 ? "" : "s"}`;
    hints.push({ activities: ["building"], text: `your village has ${count} for a newcomer: you could build ${standing === 0 ? "one on your land" : "another"}` });
  }
  return hints;
}

/** The goal hint of a village that knows no warehouse (also the objective of the warehouse bench). */
export const WAREHOUSE_HINT = "your village has no shared warehouse yet: you could build one, its chests open to every member";

/**
 * A village that knows no warehouse: a member that likes building may build one (S3 D1). One whose warehouse holds no
 * chest: a member whose bag gives a step is told it.
 */
function warehouseHint(facts: OpportunityFacts): Opportunity[] {
  const { warehouseNoChest } = facts;
  if (warehouseNoChest !== undefined && warehouseNoChest !== null && warehouseNoChest.step !== null) return [{ activities: ["building"], text: `your village's shared warehouse ${noChestWords(warehouseNoChest)}` }];
  if (facts.village?.warehouse !== true) return [];
  return [{ activities: ["building"], text: WAREHOUSE_HINT }];
}

/** Items she could not get by her own work and who might have them: the partners nearest first (those out of sight last). */
function tradeNeeds(facts: OpportunityFacts): Opportunity[] {
  const needs = facts.tradeNeeds;
  if (needs === undefined || needs.items.length === 0 || needs.partners.length === 0) return [];
  const { position, players } = facts.snapshot;
  const away = (name: string) => {
    const there = players.find((player) => player.username.toLowerCase() === name.toLowerCase())?.position;
    return there === undefined || there === null ? Infinity : Math.abs(there.x - position.x) + Math.abs(there.y - position.y) + Math.abs(there.z - position.z);
  };
  const asked = [...needs.partners].sort((a, b) => away(a) - away(b)).slice(0, TRADE_PARTNERS_SHOWN);
  // What its own near chests hold is offered too, so "have".
  const offer = stackList(needs.offer);
  return [{ activities: ["trading"], text: `trade for ${needs.items.join(", ")} you could not get: ask ${asked.join(", ")} what they would want for it${offer === "" ? "" : ` (you have ${offer})`}` }];
}

/** The biggest stacks a trade line names: `10 bread, 4 coal`. */
function stackList(stacks: readonly { readonly item: string; readonly count: number }[]): string {
  return stacks.slice(0, TRADE_OFFER_SHOWN).map((entry) => `${entry.count} ${entry.item}`).join(", ");
}

/** One acquaintance of the hint: `Cleo (you like Cleo; 42 blocks away, talked 3 min ago; they said they have bread x3; not known whether they have oak_log)`. */
function askedWords(bot: AskedBot, items: readonly string[]): string {
  const where = bot.away === null ? "out of sight" : `${bot.away} blocks away`;
  const has = bot.has === "" ? "" : `; they said they have ${bot.has}`;
  const unknown = items.filter((item) => !bot.said.includes(item));
  const not = unknown.length === 0 ? "" : `; not known whether they have ${unknown.join(", ")}`;
  return `${bot.name} (${bot.opinion}; ${where}, talked ${bot.talkedMinutes} min ago${has}${not})`;
}

/** The hint added to a failed step's record when trading may save the item (spec 2026-12-24-wild-trade F5). */
export function stepTradeWords(item: string, reason: string, ask: readonly AskedBot[]): string {
  return `trading may get ${item} instead (${reason}): ${ask.map((bot) => askedWords(bot, [item])).join(", ")}. To trade for it: {"skill": "trade", "player": ${JSON.stringify(ask[0]!.name)}}.`;
}

/** The offer to ask anyone at once, for the items left to ask for; a bare one, with nothing asked in vain, lost trades. */
function anyoneWords(items: readonly string[] | undefined): string {
  return items === undefined ? "" : ` or ask anyone for ${items.join(", ")}`;
}

/** What she would rather trade for than get, each reason once after its items, and the acquaintances she could ask. */
function acquaintanceTrade(facts: OpportunityFacts): Opportunity[] {
  const hint = facts.tradeHint;
  if (hint === undefined || hint.wants.length === 0 || hint.ask.length === 0) return [];
  const byReason = new Map<string, string[]>();
  for (const want of hint.wants) byReason.set(want.reason, [...(byReason.get(want.reason) ?? []), `${want.count} ${want.item}`]);
  const wants = [...byReason].map(([reason, items]) => `${items.join(", ")} (${reason})`).join(", ");
  const give = stackList(hint.offer);
  const anyone = anyoneWords(hint.askAnyone);
  const items = hint.wants.map((want) => want.item);
  return [{ activities: ["trading"], text: `trade for ${wants}: ask ${hint.ask.map((bot) => askedWords(bot, items)).join(", ")}${anyone}${give === "" ? "" : `; you could give ${give}`}` }];
}

/** What a partner said they need and she carries: she may offer it for something she wants (the model decides). */
function offersAsked(facts: OpportunityFacts): Opportunity[] {
  return (facts.heardNeeds ?? []).slice(0, TRADE_PARTNERS_SHOWN).map((heard) => ({
    activities: ["trading"],
    text: `${heard.partner} said ${Math.max(0, Math.round((facts.now - heard.saidAt) / 60_000))} min ago they need ${heard.item}; you have ${heard.carried}: you could offer it for something you want`,
  }));
}

function minutesSince(iso: string, now: number): number {
  return Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
}

/** The farm and how far it is: what tending it costs is in front of the model (live 2026-10-04: one 200 blocks off). */
function where(farm: KnownFarm, facts: OpportunityFacts): string {
  const { x, z } = facts.snapshot.position;
  const away = Math.round(Math.hypot(farm.centre.x - x, farm.centre.z - z));
  return `${ownerWords(facts.farmMember?.(farm))} ${farm.crop} farm around ${farm.centre.x} ${farm.centre.y} ${farm.centre.z}, ${away} blocks away,`;
}

/** Farms with ripe crops observed, a due estimate, or no usable estimate after the fallback interval. */
function farmsToHarvest(facts: OpportunityFacts): Opportunity[] {
  return facts.farms.flatMap((farm) => farmToHarvest(farm, facts));
}

/** One farm worth checking, using observed ripe cells or a fresh first-ripe estimate. */
function farmToHarvest(farm: KnownFarm, facts: OpportunityFacts): Opportunity[] {
  const minutes = minutesSince(farm.tendedAt, facts.now);
  const near = facts.nearMinutes?.(farm) ?? null;
  const usable = farm.firstRipeIn !== undefined && farm.paceFresh !== false && near !== null;
  const estimatedRipe = usable && near.near >= farm.firstRipeIn;
  if (farm.state.ripe === 0 && !estimatedRipe && (usable || minutes < FARM_RECHECK_MINUTES)) return [];
  const distance = Math.round(Math.hypot(farm.centre.x - facts.snapshot.position.x, farm.centre.z - facts.snapshot.position.z));
  const shortWhere = `${ownerWords(facts.farmMember?.(farm))} ${farm.crop} farm ${distance} blocks away`;
  if (farm.state.ripe === 0 && estimatedRipe) return [{ activities: ["farming"], text: `${shortWhere}: first crops should be ripe by now (${describeTend(farm, minutes)})` }];
  const { stage, ripeAge } = farm.state;
  const stagePart = stage !== undefined && ripeAge !== undefined ? `; stage ${stage.toFixed(1)}/${ripeAge}` : "";
  if (farm.state.ripe > 0 || stagePart !== "") return [{ activities: ["farming"], text: `${shortWhere} was tended ${minutes} min ago (${farm.state.ripe} ripe then${stagePart})` }];
  return [{ activities: ["farming"], text: `${where(farm, facts)} was tended ${minutes} min ago (${farm.state.ripe} ripe then)` }];
}

function farmsToSow(facts: OpportunityFacts): Opportunity[] {
  const carries = (item: string) => facts.snapshot.inventory.some((stack) => stack.name === item);
  // Seeds gathered for a farm are time for farming (run 11, 2026-10-14: what a thing is for is its activity).
  return facts.farms.flatMap((farm) => farm.state.empty === 0 || carries(farm.crop)
    ? []
    : [{ activities: ["farming"], text: `${where(farm, facts)} has ${farm.state.empty} empty farmland and you carry no ${farm.crop}` }]);
}

/**
 * No farm yet, and what a new one takes that she does not carry (the `farm` skill's own needs: a hoe, a bucket for its
 * water, something to plant). Run 11 (2026-10-14): the farming lovers never learnt what a farm needs until a `farm` step
 * was refused, and some never tried one. A member of a village with a farm has one to share: it is told of the nearest instead.
 */
function noFarm(facts: OpportunityFacts): Opportunity[] {
  if (!facts.ownHome || facts.farms.length > 0) return [];
  const shared = nearestPlot(facts.villageFarms ?? [], facts.snapshot.position);
  if (shared !== undefined) {
    const { x, y, z } = shared.centre;
    const away = Math.round(Math.hypot(x - facts.snapshot.position.x, z - facts.snapshot.position.z));
    return [{ activities: ["farming"], text: `your village has a farm: ${ownerWords(shared.member)}, around ${x} ${y} ${z}, ${away} blocks away` }];
  }
  const inventory = facts.snapshot.inventory;
  const missing = [
    ...(carriesFamily(inventory, "hoe") ? [] : ["no hoe"]),
    ...(inventory.some((stack) => stack.name === "bucket" || stack.name === "water_bucket") ? [] : ["no bucket"]),
  ];
  const carried = missing.length === 0 ? "" : `; you carry ${missing.join(", ")}`;
  return [{ activities: ["farming"], text: `you have no farm yet: a new one takes a hoe, a bucket for its water and seeds to plant (wheat_seeds come from breaking grass)${carried}; get_items fetches what is missing, then farm` }];
}

/**
 * The size the no-pen hint names: the smallest size a bring can use (`PEN_SIZES.min`, the lead rule's minimum; owner 2026-12-19,
 * O12 (a) with (b): 22 fences and 2 fence gates; the hint only shows one size). Plan 2026-12-19 animal-farm-capture-a2 b0,
 * plan 2026-12-14 animal-farm-pen-a6 p2.
 */
const PEN_HINT_SIZE = PEN_SIZES.min;

/**
 * The no-pen line, by what is missing first (spec 2026-12-23-r62-fixes D4): no house of her own, then no home record,
 * then the parts short, else the parts carried. The fences and gates are what she carries; the bill is the hint size's
 * (`penBillCounts`, from the pen geometry).
 */
export function noPenText(facts: { readonly ownHouse: boolean; readonly home: boolean; readonly fences: number; readonly gates: number }): string {
  const bill = penBillCounts(PEN_HINT_SIZE);
  const size = `size ${PEN_HINT_SIZE}`;
  const takes = `${size} takes ${fenceGateWords(bill.fences, bill.gates)}`;
  const keeps = "a pen keeps animals by your house to breed and cull for food";
  if (!facts.ownHouse) return `you have no pen yet, and a pen goes only by a house of your own, which you have not finished: build a house first, then pen (${takes})`;
  if (!facts.home) return `you have no pen yet, and a pen goes only by a house of your own: set_home at your house first, then pen (${takes})`;
  if (facts.fences >= bill.fences && facts.gates >= bill.gates) return `you have no pen yet: you carry the ${fenceGateWords(bill.fences, bill.gates)} (each of one kind) ${size} takes; pen build ${size}; ${keeps}`;
  return `you have no pen yet: ${takes}, and you carry ${fenceGateWords(facts.fences, facts.gates)} (each of one kind); get_items fetches or makes the rest, then pen build ${size}; ${keeps}`;
}

/** A count of fences and of fence gates in words, each in the singular for one (`1 fence and 2 fence gates`). */
function fenceGateWords(fences: number, gates: number): string {
  return `${fences} ${fences === 1 ? "fence" : "fences"} and ${gates} fence ${gates === 1 ? "gate" : "gates"}`;
}

/** No pen yet and an animal near (plan 2026-12-14-animal-farm-pen a8, spec 2026-12-23-r62-fixes D4): the line says what the pen needs. */
function noPen(facts: OpportunityFacts): Opportunity[] {
  const pen = facts.pen;
  if (pen === undefined || pen.made || !pen.animalNear) return [];
  return [{ activities: ["ranching"], text: noPenText({ ownHouse: facts.ownHome, home: pen.home, fences: pen.fences, gates: pen.gates }) }];
}

/** Her pens and their last census, read from her notes (plan 2026-12-14-animal-farm-herd e4): one hint for all of them, none with no pen note. */
function penCensus(facts: OpportunityFacts): Opportunity[] {
  const text = pensLine(facts.penNotes ?? [], facts.snapshot.position, facts.now, facts.snapshot.dimension);
  return text === null ? [] : [{ activities: ["ranching"], text }];
}

function unfinishedHouse(facts: OpportunityFacts): Opportunity[] {
  const house = facts.unfinished;
  if (house === null) return [];
  const { x, y, z } = house.site.door;
  const stage = house.stage === undefined || house.stages === undefined ? "" : ` (stage ${house.stage + 1} of ${house.stages}${house.stageName === undefined ? "" : `, ${house.stageName}`})`;
  return [{ activities: ["building"], text: `${unfinishedName(house, facts.self)}${stage}, ${STRUCTURE_WORDS[house.structure ?? "house"].entry} at ${x} ${y} ${z}: ${facts.unfinishedReplaced === true ? GIVES_UP_REPLACED : resumeStep(house)}` }];
}

/**
 * The missing materials of a house as one building line, grouped by the work that gets them: `<what> needs 22 more
 * oak_log (cutting wood); 16 more cobblestone (mining)`. A house's materials are time *for* building, whatever work
 * fetches them (run 11, 2026-10-14: tagged by that work, "a house needs 16 more cobblestone" was chosen as mining).
 */
function shortfallLines(what: string, missing: readonly Shortfall[]): Opportunity[] {
  if (missing.length === 0) return [];
  const byActivity = new Map<Activity, Shortfall[]>();
  for (const entry of missing) byActivity.set(entry.activity, [...(byActivity.get(entry.activity) ?? []), entry]);
  const parts = [...byActivity].map(([activity, items]) => `${items.map((entry) => `${entry.count} more ${entry.item}`).join(", ")} (${describeActivity(activity)})`);
  return [{ activities: ["building"], text: `${what} needs ${parts.join("; ")}` }];
}

function temporaryHouse(facts: OpportunityFacts): Opportunity[] {
  const house = facts.temporaryHouse;
  if (house === null || house.roles.length === 0) return [];
  const { x, y, z } = house.door;
  return [
    {
      activities: ["building"],
      text: `your house at door ${x} ${y} ${z} is temporary: ${house.roles.map((entry) => `${entry.role} ${entry.block}`).join(", ")} (the house's own: ${house.roles.map((entry) => entry.own).join(", ")})${house.step === undefined ? "" : `; swap it with ${house.step}`}`,
    },
    ...shortfallLines("improving your house", house.shortfall),
    ...(house.notSeen === undefined || house.notSeen.length === 0 ? [] : [{ activities: ["building" as const], text: `improving your house: not seen near: ${house.notSeen.join(", ")}; explore` }]),
  ];
}

/** The tools every player makes first; any tier counts (`wooden_sword`, `iron_pickaxe`, ...). */
const FIRST_TOOLS = ["sword", ...FIRST_TOOL_FAMILIES] as const;

/**
 * The gear she has, once she has tools at all (owner, 2026-10-07: Vex carried 100 raw iron and fought with a stone
 * sword, never thinking of better gear): what each first tool is, from the runtime's view of her
 * inventory; the model sees what she carries and judges whether better is within reach.
 */
function gear(facts: OpportunityFacts): Opportunity[] {
  const gearSeen = facts.snapshot.gear;
  if (gearSeen === undefined) return [];
  const tools = gearSeen.tools.filter((entry) => (FIRST_TOOLS as readonly string[]).includes(entry.class));
  if (tools.every((entry) => entry.item === null)) return [];
  const named = (entries: readonly { readonly class: string; readonly item: string | null }[]) => entries.map((entry) => entry.item ?? `no ${entry.class}`).join(", ");
  return [{
    activities: ["crafting"],
    text: `your gear: ${named(tools)} (better tools are crafted from what you mine and smelt)`,
  }];
}

/**
 * The chest offer (spec D6) as a hint ({@link chestOfferText}); it does not name `ask_chest`. It names no kind of work: a
 * talk posts no ask, so the model's "for" says what the lacked item serves (plan Task 12c).
 */
function chestOffers(facts: OpportunityFacts): Opportunity[] {
  const offer = facts.chestOffer;
  return offer === undefined ? [] : [{ activities: [], text: chestOfferText(offer), lacked: offer.lacked }];
}

/**
 * Every opportunity found, at most {@link MAX_OPPORTUNITIES}: shown caring needs first, then those of the drawn
 * activities, then the rest. Cut before the drawn ones were picked, a farming lover's
 * "no farm yet" never reached the prompt behind the house and bed lines (run 11, 2026-10-14).
 */
export function findOpportunities(facts: OpportunityFacts, drawn: readonly Activity[] = [], caring: readonly WeightedNeed[] = []): Opportunity[] {
  // What a trade or a village move could do for her is as pressing as a shown caring need (never dropped when the hint list shrinks).
  const pressing = [acquaintanceTrade, tradeNeeds, offersAsked, villageHints, () => wallHint(facts.wall)].flatMap((finder) => finder(facts)).map((found) => ({ ...found, pressing: true }));
  const rest = [farmsToHarvest, unfinishedHouse, farmsToSow, temporaryHouse, noFarm, noPen, penCensus, warehouseHint, freeHouseHints, chestOffers].flatMap((finder) => finder(facts));
  if (!caring.some((need) => ["weapon", "ranged", "tools"].includes(need.kind))) rest.push(...gear(facts));
  // A care offer (not pressing) follows the pressing hints, so a full list never cuts one of them.
  const hints = caringHints(caring);
  return [...hints.filter((hint) => hint.pressing !== false), ...pressing, ...hints.filter((hint) => hint.pressing === false), ...drawnFirst(rest, drawn)].slice(0, MAX_OPPORTUNITIES);
}

/** The opportunities for the drawn activities first, then the others, each group in its order: none is dropped. */
export function drawnFirst(opportunities: readonly Opportunity[], drawn: readonly Activity[]): Opportunity[] {
  const wanted = (opportunity: Opportunity) => opportunity.activities.some((activity) => drawn.includes(activity));
  return [...opportunities.filter(wanted), ...opportunities.filter((opportunity) => !wanted(opportunity))];
}

/** One line each, `- (farming) ...`, for the goal tier's situation. */
export function describeOpportunities(opportunities: readonly Opportunity[]): string {
  if (opportunities.length === 0) return "none that you know of";
  return opportunities.map((opportunity) => `\n${opportunityLine(opportunity)}`).join("");
}

/** One hint as the goal tier reads it, `- (farming) ...`, with no brackets for no kind of work; the prompt budget counts its characters from here too. */
export function opportunityLine(opportunity: Opportunity): string {
  const kinds = [...opportunity.activities.map(describeActivity), ...(opportunity.agreed === true ? ["agreed"] : [])].join(", ");
  return `- ${kinds === "" ? "" : `(${kinds}) `}${opportunity.text}`;
}
