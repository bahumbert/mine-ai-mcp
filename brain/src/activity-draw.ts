import type { SkillName } from "./actions.ts";
import { ACTIVITIES, awaitingSkill, SKILL_ACTIVITIES, type Activity } from "./activities.ts";
import { freeAnimals } from "./animals-nearby.ts";
import { FEELINGS, type Persona, type Preferences } from "./persona.ts";
import type { BotSnapshot } from "./runtime-client.ts";
import { RECENT_MINUTES } from "./time-spent.ts";

/**
 * The chance of each activity when a character picks its own objective (spec 2026-10-09-activity-draw): tastes are a
 * ratio of time, not "always the loved one". Pure functions; the agent feeds them and the goal tier is only told the
 * result (Rule #0: no code rejects what the model then picks).
 */

/** How strongly each feeling pulls (`persona.settings.feelingMultipliers`). */
export type FeelingMultipliers = Persona["settings"]["feelingMultipliers"];

/**
 * Never drawn: getting there is never a purpose (spec 2026-10-04), following and fighting players need someone and come
 * from requests. The activities no skill does yet (guarding) are out by having no skill; storing is out the same
 * way: `store_items` is an errand with no activity.
 */
const NOT_DRAWN: ReadonlySet<Activity> = new Set(["travelling", "sheltering", "following", "pvp"]);

/** Activities that can be offered for an own objective, before skill and situation checks (not those awaiting a skill). */
export const DRAWABLE_ACTIVITIES: readonly Activity[] = ACTIVITIES.filter((activity) => !NOT_DRAWN.has(activity) && !awaitingSkill(activity));

/**
 * The activities a character can take on now: one a skill of its own does ({@link SKILL_ACTIVITIES}), judged from what
 * is in sight where it needs a target (ranching an animal that is not hostile, hunting one of them outside protected areas,
 * mob combat a hostile mob, socialising someone to talk with: `company`, trading someone of `partners` and something to give).
 * Caring also needs a current need (spec 2026-11-08-p4-10 D1). In {@link ACTIVITIES} order.
 */
export function availableActivities(skills: readonly SkillName[], snapshot: BotSnapshot, partners: readonly string[] = [], caringNeeds?: number, company: readonly string[] = partners): Activity[] {
  const can = new Set<Activity>(skills.flatMap((skill) => SKILL_ACTIVITIES[skill]));
  const animals = snapshot.mobs.filter((mob) => !mob.hostile);
  const quarry = animals.some((mob) => freeAnimals(mob) !== null);
  const monsters = snapshot.mobs.some((mob) => mob.hostile);
  return DRAWABLE_ACTIVITIES.filter((activity) => {
    if (!can.has(activity)) return false;
    if (activity === "caring") return (caringNeeds ?? 0) > 0;
    if (activity === "hunting") return quarry;
    if (activity === "ranching") return animals.length > 0;
    if (activity === "mob_combat") return monsters;
    if (activity === "socialising") return company.length > 0;
    if (activity === "trading") return partners.length > 0 && hasStackToGive(snapshot);
    return true;
  });
}

/** Something to offer: any carried stack, but a single worn armour piece is not a stack she can give. */
function hasStackToGive(snapshot: BotSnapshot): boolean {
  const worn = new Set((snapshot.gear?.armour ?? []).flatMap((piece) => (piece.item === null ? [] : [piece.item])));
  return snapshot.inventory.some((stack) => stack.count > (worn.has(stack.name) ? 1 : 0));
}

/** The preference a persona has for an activity, neutral when unnamed. */
export function feelingOf(activity: Activity, preferences: Preferences | undefined): keyof FeelingMultipliers {
  if (preferences === undefined) return "neutral";
  return FEELINGS.find((feeling) => preferences[feeling].includes(activity)) ?? "neutral";
}

export interface ActivityChance {
  readonly activity: Activity;
  readonly chance: number;
}

/**
 * Each available activity's chance: its feeling's multiplier, times what is left of the last hour not yet spent for it
 * (`minutesFor`, in minutes: 15 of 60 leaves 0.75; the minutes come from `minutesForDraw`, which counts a minute for its
 * work and for its purpose). The 1/n of the spec's formula is the same for all and cancels.
 * When the whole hour went to the available activities, recency is dropped for that draw; when the multipliers are all
 * 0, every activity is equally likely. Most likely first.
 */
export function activityChances(available: readonly Activity[], preferences: Preferences | undefined, multipliers: FeelingMultipliers, minutesFor: (activity: Activity) => number): ActivityChance[] {
  if (available.length === 0) return [];
  const pull = (activity: Activity) => multipliers[feelingOf(activity, preferences)];
  const weigh = (recency: (activity: Activity) => number) => available.map((activity) => ({ activity, weight: pull(activity) * recency(activity) }));
  let weights = weigh((activity) => Math.max(0, 1 - minutesFor(activity) / RECENT_MINUTES));
  if (weights.every(({ weight }) => weight === 0)) weights = weigh(() => 1);
  if (weights.every(({ weight }) => weight === 0)) weights = available.map((activity) => ({ activity, weight: 1 }));
  const total = weights.reduce((sum, { weight }) => sum + weight, 0);
  return weights.map(({ activity, weight }) => ({ activity, chance: weight / total })).sort((a, b) => b.chance - a.chance);
}

/** One activity picked by chance; `random` is a number in [0, 1). */
function pick(chances: readonly ActivityChance[], random: number): ActivityChance {
  const total = chances.reduce((sum, { chance }) => sum + chance, 0);
  let left = random * total;
  for (const entry of chances) {
    if (left < entry.chance) return entry;
    left -= entry.chance;
  }
  return chances.at(-1)!;
}

/**
 * Two different activities drawn by their chances (the second from the rest): what the character is told it feels like
 * doing now, "this, or else that". Fewer when fewer are available. `covered` activities (a member does that work for it,
 * spec S2b D6) are never drawn; they stay in `chances`, so the character may still name one. `random` is injected, so
 * tests are deterministic.
 */
export function drawTwo(chances: readonly ActivityChance[], random: () => number, covered: ReadonlySet<Activity> = new Set()): Activity[] {
  const open = chances.filter((entry) => !covered.has(entry.activity));
  if (open.length === 0) return [];
  const first = pick(open, random());
  const rest = open.filter((entry) => entry !== first);
  return rest.length === 0 ? [first.activity] : [first.activity, pick(rest, random()).activity];
}

/**
 * The agreed activity (a pending move's work the bot has agreed to) takes the second place of the draw, as trading does
 * (plan 2026-12-23-collab-s1-move-in-ref Task 9l): not when none is agreed, when it is not among the `chances`, or when
 * it is drawn already. The first place stays the character's own feeling. A trade to make takes the second place over it
 * after this (`withTrading`, `trade-work.ts`).
 */
export function withAgreed(drawn: readonly Activity[], chances: readonly ActivityChance[], agreed: Activity | null): Activity[] {
  if (agreed === null || !chances.some((entry) => entry.activity === agreed) || drawn.includes(agreed)) return [...drawn];
  return drawn[0] === undefined ? [agreed] : [drawn[0], agreed];
}
