// Test inputs of the brain's prompts for a hit event: the relation line at its longest, the hit's situation and the work tier's worst hit (test-only).
import { SKILL_NAMES } from "./actions.ts";
import { situationView } from "./agent/situation-options.ts";
import { type HitFact, type SituationInfo } from "./agent/situations.ts";
import type { Objective, WorkInput } from "./mind.ts";
import type { Boldness } from "./persona.ts";
import { sideText } from "./relations/items.ts";
import { describeRelation, heldWindow, newRelation, withEndedTrade, withSaid, withTrade } from "./relations/record.ts";
import { withScoreEvent } from "./relations/score.ts";
import { agreeTrade, endedByPartner, failTrade } from "./relations/trade.ts";
import type { GiveProgress, Trade } from "./relations/types.ts";
import type { BotSnapshot } from "./runtime-client.ts";
import { testScoring } from "./testing.ts";
import { crowdedSnapshotAndAreas, filler, workWorst } from "./prompt-fixtures.ts";

/**
 * The longest relation line the store's caps give (plan 2026-12-05-pvp-by-relationship-w2-a2 T3b step 3): three lately
 * events with the longest reason it writes (an ignored request of 200 characters), every count clause, the three ended
 * trades it keeps (each broken by the partner, still owed), one open trade part given and part paid, a payment held for
 * a give the partner did not take, and what the partner said it has and needs. Each trade side holds the four entries a
 * trade may name, of 30-character item ids. The store caps neither the said items, the held trades nor a failed give's
 * own words, so no longest line exists past these: four said of each, one held, the "did not take" words.
 */
export function fullRelationLine(partner: string): string {
  const scoring = testScoring();
  const side = (seed: string, count = 64) => [1, 2, 3, 4].map((index) => ({ item: `${seed}_entry_${index}`.padEnd(30, "x"), count }));
  // An agreed trade the partner paid half of; `at` is its id, so each is a trade of its own.
  const halfPaid = (at: number): Trade => ({ ...agreeTrade(null, { self: "Ayla", partner, give: side("give"), get: side("take"), first: "me", now: at }), received: side("take", 32), receivedAt: at });
  let relation = newRelation(partner, 0, -15);
  for (let at = 0; at < 3; at += 1) relation = withEndedTrade(relation, endedByPartner({ ...halfPaid(at), state: "i_gave", gaveAt: at }, at, partner, "cancelled")!);
  const held = failTrade({ ...halfPaid(3), gaveSome: side("give", 32) }, 3, `${partner} did not take ${sideText(side("give"))} (3 tries); I kept them`);
  relation = withEndedTrade(relation, held, heldWindow(3, scoring));
  const open = halfPaid(4);
  relation = withSaid(withTrade(relation, open, heldWindow(4, scoring)), side("have"), side("need"), 4);
  const why = `did not answer when you asked for ${JSON.stringify(filler(200, "request"))}`;
  for (let index = 0; index < 3; index += 1) relation = withScoreEvent(relation, { kind: "request_ignored", why }, index, scoring);
  // The longest band words ("you have no strong feeling about ...") and the gifts clause, which no trade above adds.
  relation = { ...relation, score: -15, facts: { ...relation.facts, giftsGiven: 64, giftsReceived: 64 } };
  const progress = (id: string): GiveProgress | undefined => (id === open.id ? { given: side("give", 32), waits: null, nearWithin: 16 } : undefined);
  return describeRelation(relation, partner, 5, scoring, progress);
}

/**
 * The worst hit event of the work tier (spec D7): a 16-character attacker hits the bot with a 30-character projectile,
 * three hostiles stand beside it, the health is 2.7, the attacker's relation line is the longest of
 * {@link fullRelationLine}, and the attacker is among the foes. The facts, the Weigh line and the options as the prompt
 * shows them.
 */
function hitWorstSituation(): NonNullable<WorkInput["situation"]> {
  const attacker = "Attacker".padEnd(16, "x");
  return hitSituation(attacker, fullRelationLine(attacker), ["wither_skeleton", "zombie_villager", "piglin_brute"]);
}

/**
 * A hit event (spec D7) by `attacker` with the relation line `relationLine` (null: no relations), `near` hostiles beside
 * the bot, the bot fighting the attacker at 2.7 health, and the running order of the worst case as its objective. The
 * attacker has hit 50 times in the window: the longest count line the budget tests measure.
 */
export function hitSituation(attacker: string, relationLine: string | null, near: readonly string[], boldness: Boldness = "bold"): NonNullable<WorkInput["situation"]> {
  const hit: HitFact = { attacker, direct: "long_projectile_name".padEnd(30, "x"), kind: "arrow", near: [...near], relation: relationLine, hits: 50, minutes: 10 };
  const info: SituationInfo = { kind: "hit", cause: `${attacker} hit you`, raisedAt: 0, hit };
  const snapshot: BotSnapshot = { ...crowdedSnapshotAndAreas().snapshot, health: 2.7, foes: [attacker] };
  // The running order is long, so the carry-on option names its 120-character cut (the longest label it can have).
  const objective: Objective = { text: `bring "the iron", the coal and the bread to the farm, ${filler(280, "order")}`, requester: "Player4", purpose: null };
  const view = situationView({
    info, snapshot, places: [], objective, pushed: false, skills: SKILL_NAMES, boldness, ordinary: objective,
    deaths: { total: 2, atNight: 1 }, night: false, timeOfDay: 12_100,
  });
  return { info, view, objective, running: "get_items", deciding: true };
}

/** The work tier's worst hit (spec D7): the worst case of {@link workWorst} with the worst hit event in place of the respawn. */
export function workHitWorst(): WorkInput {
  return { ...workWorst(), situation: hitWorstSituation() };
}
