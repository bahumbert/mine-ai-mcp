// Whose word may make a character let go of what it has, and the check of an ordered step against it (specs
// 2026-11-18-destructive-order-checks A, 2026-11-29-destructive-orders-rest A).
import { dropEntries, type Step } from "./actions.ts";
import { STRUCTURE_WORDS, type StructureId } from "./building/structures.ts";
import { same } from "./conversation/state.ts";
import { carried, type Stacks } from "./gathering/stacks.ts";
import { sameOwner } from "../../src/world/plots.ts";
import { areaWords } from "../../src/world/protected-regions.ts";
import type { Objective } from "./mind.ts";
import { UNTRUSTED_WINDOW_MAX_MINUTES, type Persona } from "./persona.ts";
import type { ProtectedArea } from "./runtime-regions.ts";
import { isFriend, orderShare } from "./relations/score.ts";
import { villageMembers } from "./village/land.ts";

/** The code a step's failure starts with when an untrusted speaker's order would have it let go of too much. */
export const NOT_TRUSTED = "[NOT_TRUSTED]";
/** The words of a give or drop refused for the stock: the requester may not take that much of it (both leads say them). */
const STOCK_REFUSED = "may not take that much of your stock";
/** The last sentence of a give or drop refusal: the requester does not hear it, so a "say" in the answer tells them (spec 2026-12-23-relation-score-range-a2 Task 8). */
const SAY_HINT = (name: string): string => ` ${name} does not see this: a "say" in your next answer tells them`;
const SAY_HINT_PATTERN = / \S+ does not see this: a "say" in your next answer tells them/u;

/**
 * In the trusted list of a persona built in a test: everybody is trusted, no step is checked. No persona file can set it
 * (the `trusted` key is gone).
 */
const EVERYBODY = "*";
const MINUTE_MS = 60_000;
/** `share × count` is floored: 0.29 × 100 is 28.999… in floating point, and must give 29. */
const FLOOR_SLACK = 1e-9;

const lowerCased = (names: readonly string[]): ReadonlySet<string> => new Set(names.map((name) => name.toLowerCase()));

/**
 * The names whose word may make the character let go: every name of its `authority` (always obeyed, another bot
 * included), compared without case. A persona built in a test may add names through `settings.safety.trusted` (`*`
 * there trusts everybody); no persona file can (the `trusted` key is gone).
 */
export function trustedNames(persona: Persona): readonly string[] {
  const listed = lowerCased(persona.authority);
  return [...persona.authority, ...(persona.settings.safety.trusted ?? []).filter((name) => !listed.has(name.toLowerCase()))];
}

/**
 * Whether `name`'s word may make the character let go of what it has; names compare without case. `*` trusts everybody,
 * in a persona built in a test only.
 */
export function isTrusted(persona: Persona, name: string): boolean {
  const names = trustedNames(persona);
  return names.includes(EVERYBODY) || lowerCased(names).has(name.toLowerCase());
}

/** Whether the persona's `authority` holds `name` (any case): its orders are always taken, with no obey roll and no weighing of their risk (ADR-037, ADR-040). */
export function alwaysObeys(persona: Persona, name: string): boolean {
  return lowerCased(persona.authority).has(name.toLowerCase());
}

/**
 * Items let go to an untrusted requester by its orders, and items lent to any asker, kept on the monotonic clock: an
 * in-memory budget, never written or shown.
 */
export class LetGoTally {
  private readonly entries = new Map<string, { readonly count: number; readonly at: number; readonly loan?: object }[]>();

  /** Counts `count` of `item` let go at `requester`'s word at `now`; entries older than the longest window are forgotten. */
  record(requester: string, item: string, count: number, now: number): void {
    if (count <= 0) return;
    const key = tallyKey(requester, item);
    const kept = (this.entries.get(key) ?? []).filter((entry) => now - entry.at <= UNTRUSTED_WINDOW_MAX_MINUTES * MINUTE_MS);
    this.entries.set(key, [...kept, { count, at: now }]);
  }

  /**
   * Sets what `loan` counts of `item` for `requester`, in an entry of its own: an order's takes stay as they are. While
   * the loan is `open` the entry is as of `now`, so it counts however long the loan runs; after, it ages as any other.
   */
  countLoan(requester: string, item: string, loan: object, { count, open, now }: { readonly count: number; readonly open: boolean; readonly now: number }): void {
    const key = tallyKey(requester, item);
    const entries = this.entries.get(key) ?? [];
    const old = entries.find((entry) => entry.loan === loan);
    this.entries.set(key, [...entries.filter((entry) => entry !== old), { count, at: open || old === undefined ? now : old.at, loan }]);
  }

  /** How many of `item` went at `requester`'s word in the `windowMs` up to `now`, its first ms included. */
  inWindow(requester: string, item: string, now: number, windowMs: number): number {
    return (this.entries.get(tallyKey(requester, item)) ?? []).filter((entry) => now - entry.at <= windowMs).reduce((sum, entry) => sum + entry.count, 0);
  }
}

const tallyKey = (requester: string, item: string): string => `${requester.toLowerCase()}\n${item.toLowerCase()}`;

export interface ConsentInput {
  readonly persona: Persona;
  /** The other bots of this world, as known now. */
  readonly otherAgents: readonly string[];
  readonly objective: Objective;
  readonly step: Step;
  /** What it carries before the step. */
  readonly inventory: Stacks;
  /** How many of an item go free of the share: what this order's work fetched, and what the requester's earlier orders fetched and left them (`OrderStock`). */
  readonly gained: (item: string) => number;
  /** How many of an item an agreed trade or a held payment owes the requester (`TradeController.owedTo`): a give of them may take that beside the share; undefined: none. */
  readonly owed?: (item: string) => number;
  /** How many of an item in its stock came out of its chests or an old death pile (stock-log.ts); undefined: none known. */
  readonly fromChests?: (item: string) => number;
  /** How many of an item the bag made from its own stock, and the stock kinds the made ones came from (`madeFromStock`, stock-log.ts); undefined: none known. */
  readonly fromCrafts?: (item: string) => { readonly count: number; readonly of: readonly string[] };
  /** Its own protected areas. */
  readonly areas: readonly ProtectedArea[];
  /** It has a home record: a refused store into the warehouse then names the home store, which lets nothing go. */
  readonly hasHome?: boolean;
  /** Whom the unfinished house is built for (`UnfinishedHouse.owner`: the asker, or its own username); undefined: none, or an older record. */
  readonly houseOwner?: string | undefined;
  /** The unfinished record's structure (`UnfinishedHouse.structure`): its noun names it in a refusal; undefined: a house. */
  readonly houseStructure?: StructureId | undefined;
  readonly tally: LetGoTally;
  /** The monotonic clock, as the tally was recorded with. */
  readonly now: number;
  /** How the character rates the requester now (the drifted score, or the first impression of a stranger). */
  readonly score: number;
  /** Whether the requester is a member of its village (`isMemberBot`): the share is then `take.atMember`. */
  readonly member?: boolean;
}

/**
 * Whether `name` is a member of the character's village for the share: another bot of this world (`otherAgents`, those of
 * other processes too) whose home the village records hold now (`villageMembers`). A player the records list is no member
 * (owner 2026-12-26: "bots of the same village").
 */
export function isMemberBot(name: string, { persona, otherAgents, areas }: Pick<ConsentInput, "persona" | "otherAgents" | "areas">): boolean {
  return otherAgents.some((other) => sameOwner(other, name)) && villageMembers(areas, persona.username).some((member) => sameOwner(member, name));
}

/**
 * Why this step must not run on its requester's word, else null. Never checked: an own goal or a trade's hand-off (no
 * requester), a trusted requester, a step that lets nothing go. Checked: releasing an area not the requester's, giving
 * up a house not built for them (both only from the friend band on), and giving or dropping more of an item kind than
 * the requester's share allows (`allowedToLetGo`: the score's, or a member's).
 */
export function consentRefusal(input: ConsentInput): string | null {
  const { objective, persona } = input;
  const requester = objective.requester;
  if (requester === null || objective.handoff !== undefined) return null;
  if (isTrusted(persona, requester)) return null;
  const trusted = trustedNames(persona);
  const refusal = refusalOfStep(input, requester, trusted);
  if (refusal === null) return null;
  const rated = Math.round(input.score);
  const bot = lowerCased(input.otherAgents).has(requester.toLowerCase());
  const lead = takesFromStock(input.step) ? stockLead(requester, rated, bot) : bot
    ? `${requester} is another bot of this world and you do not trust it enough (you rate it ${rated})`
    : `you do not trust ${requester} enough for that (you rate them ${rated})`;
  return `${NOT_TRUSTED} ${lead}: ${refusal}`;
}

/** A step whose items leave the bot's stock: a give, a drop, or a store into the village's shared warehouse. */
export type StockStep = Extract<Step, { skill: "give_item" | "drop_item" }> | (Extract<Step, { skill: "store_items" }> & { readonly to: "warehouse" });

/**
 * Whether the step takes from the stock. Every member takes freely from the shared warehouse, so what goes into it is let
 * go (plan 2026-12-25-collab-after-trust Task 1b); a store into its own home chest stays the bot's.
 */
export const takesFromStock = (step: Step): step is StockStep => step.skill === "give_item" || step.skill === "drop_item" || (step.skill === "store_items" && step.to === "warehouse");

/** The lead of a give or drop refused on an untrusted word: the requester may not take that much of the stock. */
function stockLead(requester: string, rated: number, bot: boolean): string {
  return bot
    ? `${requester} is another bot of this world and ${STOCK_REFUSED} (you rate it ${rated})`
    : `${requester} ${STOCK_REFUSED} (you rate them ${rated})`;
}

/** Whether a step's failure detail is a give or drop refused for the stock (a release or house refusal is not). */
export function isStockRefusal(detail: string): boolean {
  return detail.startsWith(NOT_TRUSTED) && detail.includes(STOCK_REFUSED);
}

/** The detail without its "say" hint, for the narration: the hint speaks to the model, the requester hears the narration (our own words only). */
export function withoutSayHint(detail: string): string {
  return detail.replace(SAY_HINT_PATTERN, "");
}

/** What the step would do that an untrusted requester may not have it do, else null (a step that lets nothing go included). */
function refusalOfStep(input: ConsentInput, requester: string, trusted: readonly string[]): string | null {
  const { step } = input;
  if (step.skill === "release_area") return areaRefusal(input, requester, step.area);
  if (step.skill === "abandon_house") return houseRefusal(input, requester, trusted);
  const asked = askedToLetGo(step, input.inventory);
  return asked === null ? null : shareRefusal(input, requester, trusted, asked);
}

/**
 * Giving up the unfinished house: on the word of the player it is built for (owner Q1, 2026-11-29), else refused. Its own
 * house, and an older record that names nobody, go only for its own goal or on a trusted word.
 */
function houseRefusal(input: ConsentInput, requester: string, trusted: readonly string[]): string | null {
  const owner = input.houseOwner;
  if (owner !== undefined && owner.toLowerCase() === requester.toLowerCase()) return null;
  if (isFriend(input.score, input.persona.settings.relations.score.bands)) return null;
  const noun = STRUCTURE_WORDS[input.houseStructure ?? "house"].noun;
  const orTrusted = trusted.length > 0 ? ` or on the word of someone you trust (${namesWords(trusted, "or")})` : "";
  if (owner === undefined || owner.toLowerCase() === input.persona.username.toLowerCase()) return `you give up your ${noun} only for your own goal${orTrusted}`;
  return `you give up the ${noun} you build for ${owner} only on ${owner}'s word${orTrusted}`;
}

/** A release of an area the requester does not own, from the friend band on only; an unknown id is left to the skill, which fails as it always did. */
function areaRefusal(input: ConsentInput, requester: string, regionId: number): string | null {
  const area = input.areas.find((candidate) => candidate.regionId === regionId);
  if (area === undefined || area.owner.toLowerCase() === requester.toLowerCase()) return null;
  if (isFriend(input.score, input.persona.settings.relations.score.bands)) return null;
  const words = areaWords(area);
  const owner = area.owner.toLowerCase() === input.persona.username.toLowerCase() ? "you" : words.owner;
  return `only ${owner} or someone you trust may have you release area #${area.regionId} ${words.label}`;
}

/** How many of each item kind a stock step takes out (a drop or store entry without a count: all carried of it), else null. */
function askedToLetGo(step: Step, inventory: Stacks): ReadonlyMap<string, number> | null {
  if (!takesFromStock(step)) return null;
  if (step.skill === "give_item") return new Map([[step.item, step.count]]);
  const asked = new Map<string, number>();
  for (const entry of step.skill === "drop_item" ? dropEntries(step) : step.items) asked.set(entry.item, (asked.get(entry.item) ?? 0) + (entry.count ?? carried(inventory, entry.item)));
  return asked;
}

/**
 * The refusal of a give or drop asking more of some kind than `allowedToLetGo`, naming what is still allowed of each, and
 * what is carried when the ask is above it: then a trusted word would not help, so no name to ask is given for it. A give
 * to the requester may also take what a trade owes them.
 */
function shareRefusal(input: ConsentInput, requester: string, trusted: readonly string[], asked: ReadonlyMap<string, number>): string | null {
  const { step } = input;
  const owed = (item: string) => (step.skill === "give_item" && same(step.player, requester) ? input.owed?.(item) ?? 0 : 0);
  // A member who may have all that is carried is refused nothing by asking for more: the give itself says how many there are.
  const over = [...asked].map(([item, count]) => ({ item, count, held: carried(input.inventory, item), allowed: allowedToLetGo(input, requester, item) + owed(item) }))
    .filter((kind) => kind.count > kind.allowed && !(input.member && kind.allowed >= kind.held));
  if (over.length === 0) return null;
  const limits = over.map((kind) => {
    const carriedNote = kind.count > kind.held ? ` (you carry ${kind.held === 0 ? "none" : kind.held})` : "";
    return `${kind.allowed === 0 ? "no" : `at most ${kind.allowed}`} more ${kind.item}${carriedNote}`;
  }).join(" and ");
  const verb = input.step.skill === "drop_item" ? "drop" : "give";
  const hints = [
    ...(trusted.length > 0 && over.some((kind) => kind.count <= kind.held) ? [`ask ${namesWords(trusted, "or")}`] : []),
    ...(over.some((kind) => kind.allowed > 0) ? [`${verb} fewer`] : []),
    ...(step.skill === "store_items" && input.hasHome ? ['keep them at home with "to":"home"'] : []),
  ];
  const hintText = hints.length > 0 ? ` (${hints.join(", or ")})` : "";
  const fromChests = over.flatMap((kind) => ((input.fromChests?.(kind.item) ?? 0) > 0 ? [`${input.fromChests?.(kind.item) ?? 0} of your ${kind.item} came out of your chests or an old pile of yours`] : []));
  const craftNotes = over.flatMap((kind) => {
    const made = input.fromCrafts?.(kind.item);
    return made !== undefined && made.count > 0 ? [`${made.count} of your ${kind.item} were made from your own ${made.of.join(" and ")}`] : [];
  });
  const stockNotes = [...fromChests, ...craftNotes];
  const stockNote = stockNotes.length === 0 ? "" : ` ${stockNotes.join("; ")}: collect_block and hunt take from the world, get_items empties your chests and uses what you carry first.`;
  return `on their word you may give or drop ${limits} for now${hintText}.${stockNote} What you fetch from the world for this order you may hand over; your stock they can trade for.${SAY_HINT(requester)}`;
}

/**
 * What a `share` leaves of `own` of an item when `before` of it went already, orders and loans alike:
 * `max(0, floor(share × (own + before)) − before)`.
 */
export const shareLeft = (share: number, own: number, before: number): number => Math.max(0, Math.floor(share * (own + before) + FLOOR_SLACK) - before);

/**
 * How many of `item` the requester's orders may still take: what the order's own work fetched (`free`), plus the share
 * (`orderShare`: the score's, or a member's) of the rest and of what went to them in the window, less what went
 * ({@link shareLeft}).
 */
function allowedToLetGo(input: ConsentInput, requester: string, item: string): number {
  const { untrustedWindowMinutes } = input.persona.settings.safety;
  const share = orderShare(input.score, input.persona.settings.relations.score, input.member);
  const held = carried(input.inventory, item);
  const free = Math.min(Math.max(0, input.gained(item)), held);
  const before = input.tally.inWindow(requester, item, input.now, untrustedWindowMinutes * MINUTE_MS);
  return free + shareLeft(share, held - free, before);
}

/**
 * What a give or drop step let go, per item kind, less what the order's own work had fetched: the tally's entries.
 * `before` and `after` are the inventories around the step; `gained` is read on `before`.
 */
export function letGo(step: Step, before: Stacks, after: Stacks, gained: (item: string) => number): readonly { readonly item: string; readonly count: number }[] {
  const asked = askedToLetGo(step, before);
  if (asked === null) return [];
  return [...asked.keys()].map((item) => {
    const held = carried(before, item);
    const free = Math.min(Math.max(0, gained(item)), held);
    return { item, count: Math.max(0, held - carried(after, item) - free) };
  }).filter((entry) => entry.count > 0);
}

/**
 * The prompt's three lines on whom the character trusts with what it has, as the guard does (`trustedNames`; none when
 * it trusts everybody), one subject each: what it owns (all of it for the names, a share for a friend, the shares from
 * the settings through `shareWords`), what it fetches for an order (handed over to the one who asked), and its houses
 * and protected areas (given up for the names or a friend; for anyone else only when it was made for them).
 * The numbers of the friend band and of the top are not said: in chat the relation line names the band, and a
 * stranger's line shows a band word and no number. Each clause keeps its owner, as the guard does: the model must not
 * refuse a player their own area or house (owner Q1). `villagers` (the other bots that are members of her village, Task 3b of
 * plan 2026-12-26-collab-share-and-lend) adds, right after the trusted names, that they may ask for all of it: a name
 * already trusted is left out, its clause says it. The share they are given is `take.atMember`, the wording of that rule.
 */
export function describeTrust(persona: Persona, villagers: readonly string[] = []): string {
  const names = trustedNames(persona);
  if (names.includes(EVERYBODY)) return "";
  const { take } = persona.settings.relations.score;
  const owns = names.length === 0 ? "" : ` ${namesWords(names, "and")} may have all of it.`;
  const members = villagers.filter((name) => !names.includes(name));
  const village = members.length === 0 ? "" : ` ${namesWords(members, "and")} ${members.length === 1 ? "lives" : "live"} in your village and may ask for all of it.`;
  return [
    `What you own, in your bag and your chests:${owns}${village} A friend may ask for part of it: ${shareWords(take.atFriend)} of each kind, up to ${shareWords(take.atTop)} as the friendship grows. With anyone else you trade it.`,
    "What you fetch because someone asked: you hand it over to them.",
    `Your houses and protected areas: only ${namesWords([...names, "a friend"], "or")} may ask you to give one up, unless it was made for them.`,
  ].join("\n");
}

/** A share as the prompt says it: "a quarter", "half", else a percentage. */
function shareWords(share: number): string {
  if (share === 0.25) return "a quarter";
  if (share === 0.5) return "half";
  return `${Number((share * 100).toFixed(1))} %`;
}

/** "Server", "Server and Tom", "Server, Tom and Mia" (or "or"). */
function namesWords(names: readonly string[], joiner: "and" | "or"): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} ${joiner} ${names.at(-1)}`;
}
