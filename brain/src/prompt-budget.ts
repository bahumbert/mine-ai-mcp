// The prompt budget: token budget per tier, the ledger of reserved room, and `fitPrompt` which shrinks a prompt to fit.
import type { MindTier } from "./brain-log.ts";

/**
 * The prompt budget of the brain (spec 2026-11-06-p4-02a-prompt-budget): a first-turn token budget per tier, a ledger
 * of the room promised to features not landed yet, and `fitPrompt`, which shrinks a user message made of parts until it
 * fits. The system prompt is never cut: a cut persona is what Ollama does to us when a prompt passes the window.
 */

/** First-turn prompt tokens a tier may use (spec D1, open choice 1). */
export const PROMPT_BUDGET: Readonly<Record<MindTier, number>> = {
  chat: 6000,
  // The raises of phase5-poc before the join of 2026-12-17 (their work values were below the one kept now):
  // The work tier: 6400 for the situation event part (plan 2026-11-15-p4-18-night-reflex-l2 T5, master decision 2026-11-16);
  // 6500 for the house-template build line after the phase5-poc merge: own-family template ids only and trimmed prose
  // still measured 6343 against 6250 at the worst case (owner 2026-11-22); 6650 for others' sign claims: one short claim
  // measured 6391 and one full claim 6469 against 6350 at the worst case (plan 2026-11-25-sign-claims T5a, master decision 2026-11-25);
  // cut back to 6650: the `ignore_claims` clauses left the usage lines, measured 6477 against 6450 at 6600, the first
  // 50-step red (plan 2026-11-25-sign-claims-a2 T10).
  // 6660 for the build line's door clause: +20 characters measured 6505 against 6500 at 6650 (plan 2026-11-28-sign-claims-a5 T22).
  // 6690 for other bots' areas in the list the model reads (no id, quoted words): the worst case of 15 peer areas measured
  // 6531 against 6510 at 6660 (plan 2026-11-29-destructive-orders-rest T2 step 6).
  // 6750 for whom the character trusts with what it has, in the persona prompt: the worst case measured 6586 against 6540
  // at 6690 (6531 before the line), then 6591 against 6590 at 6740 once the house clause named whose house it is
  // (plan 2026-11-29-destructive-orders-rest T1b step 4 and its review item 1).
  // 6870 for the walls clause of the build line: 406 characters (about 119 tokens) measured the work worst case 6710
  // against 6600 (6750 less 150 reserved), so the allowance is 6720 (plan 2026-11-29-build-engine-stages-order-registry-a1 T10).
  // 6890 for the walls clause's send-first order (WALL_FIRST_CLAUSE): measured 6737 against 6720 at the worst case,
  // so the excess 17 rounds up to 20 (plan 2026-11-29-build-engine-stages-order-registry-a3 T16, measured again after
  // T22 reverted the done-at-once rule and the axes line, which had raised the budget to 6940).
  // 6940 for the `wait` skill's usage line: measured 6783 against 6740 at the worst case (T3's shorter level_area line
  // included), so the excess 43 rounds up to 50 (plan 2026-12-10-order-completion T4).
  // 6090 for the same walls clause in the goal prompt: measured 5779 against 5700 (6000 less 300 reserved), the allowance
  // 5790 (plan 2026-11-29-build-engine-stages-order-registry-a1 T10).
  // 6110 for the walls clause's send-first order in the goal prompt too: measured 5803 against 5790 at the worst case,
  // so the excess 13 rounds up to 20 (plan 2026-11-29-build-engine-stages-order-registry-a3 T16).
  // 6160 for the `wait` skill's usage line: measured 5852 against 5810 at the worst case, so the excess 42 rounds up to
  // 50 (plan 2026-12-10-order-completion T4).
  // The raises of main:
  // Death places + recover_items: maximum floor 7196 against room 7170; raise 7320 -> 7350 (master 2026-12-05).
  // Carried-bed night option (plan 2026-12-07-l4b-shelter-bed-2 T6): work floor 7207 against room 7200; raise 7350 -> 7360 (master 2026-12-08).
  // A refused situation pick asked again (plan 2026-12-07-l4b-shelter-bed-3 T16): work floor 7439 against room 7210; raise 7360 -> 7600 (master 2026-12-08).
  // The go_to x z and explore texts (plan 2026-12-11-l5-place-texts T1): work floor 7463 against room 7450 (deficit 13); raise 7600 -> 7650 (7463 + 150 rounded up to the next 50; room 7500).
  // The death-trip facts (plan 2026-12-11-l5-death-trips T2): the respawn worst keeps its facts line whole at 8538 against room 8600 (budget 8750); at 8500 the fit sheds it; raise 7650 -> 8750.
  // The go_to usage line and the work rule "A place named by two numbers is x z" (plan 2026-12-11-l5-place-texts T11): work floor 7517 against room 7500 (deficit 17); raise 7650 -> 7700 (7517 + 150 rounded up to the next 50; room 7550).
  // The merged tree (2026-12-11, merge of claude/phase4-level5 cf5f5be8, Task 11's longer work rule): the respawn worst (death-trip facts, all parts shrinkable) has its facts line whole at room 8532 (budget 8682, estimate 8532) and sheds it at room 8450 (budget 8600); the floor with every part at its floor is 6784 (facts shed there). Work set to 8682, the smallest budget that keeps the facts line whole (measured with step 1 between 8600 and 8700).
  // The work texts of Task 3b (plan 2026-12-11-l5-brain-prompts T3b): the death-trip facts line is red at 8700, 8725, 8737, 8744 and 8747, green at 8748, 8749 and 8750 (step 1 in the death-trip test); raise 8682 -> 8748, the smallest budget that keeps that facts line whole.
  // The work texts of Task 1b (plan 2026-12-11-l5-brain-prompts T1b, changes 2, 3 and 7): the death-trip facts line is red at 8750, 8775, 8788, 8794 and 8796, green at 8797, 8800 (step 1 in the death-trip test); raise 8748 -> 8797, the smallest budget that keeps that facts line whole.
  // The animals line of Task 2 (plan 2026-12-11-l5-brain-prompts T2): the death-trip facts line is red at 8797 and at every budget below 8875, green from 8875 to 9100 (step 1 in the death-trip test, the exception of the plan's budget rule); raise 8797 -> 8875, the smallest budget that keeps that facts line whole.
  // the story of each raise is in `.agent/knowledge/facts/prompt-budget-raises-older.md` and `prompt-budget-raises-newer.md`.
  // The build line's list form (plan 2026-12-11-l5-home-record T1, spec D1: 190 more characters in the build usage): the death-trip facts line is red at 8890, 8900 and 8905, green at 8910 and 8950 (a bisection in steps of 5 and 10, not 1); raise 8875 -> 8910, the smallest budget measured that keeps that facts line whole.
  // The set_home usage line (plan 2026-12-11-l5-home-record T3: one more skill line of 172 characters): the death-trip facts line is red at 8935, 8950 and 8955, green at 8960 (a bisection in steps of 5 and 10, not 1); raise 8910 -> 8960, the smallest budget measured that keeps that facts line whole.
  // The chest contents in the home line, the store hint and the get_items clause (plan 2026-12-11-l6-storage-stock Task 4, P4-13 row claimed): the death-trip facts line, measured with the store usage line (hasHome), is red at 9000, 9020, 9040, 9050 and 9051, green at 9052 (estimate 9052), 9060 and 9100 (a bisection down to step 1); raise 8960 -> 9052, the smallest budget measured that keeps that facts line whole.
  // The light_zone usage line (plan 2026-12-11-l6-light-at-home T4: one more skill line of 206 characters, shown to every bot): the death-trip facts line, measured with hasHome, is red at 9052, 9100, 9105, 9110 and 9111, green at 9112 (estimate 9112), 9113, 9115 and 9120 (a bisection down to step 1); raise 9052 -> 9112, the smallest budget measured that keeps that facts line whole.
  // The held-kinds store hint (plan 2026-12-11-l6-storage-stock-a2 Task 13: the junk hint names only the kinds the home chests do not hold a full stack of): the death-trip facts line is red at 9112, 9150, 9170, 9185 and 9186, green at 9187, 9189, 9193, 9200 and 9300 (a bisection down to step 1); raise 9112 -> 9187, the smallest budget measured that keeps that facts line whole.
  // The drop_item usage clause "and does not hold a full stack of that item yet" (plan 2026-12-11-l6-storage-stock-a2 Task 13b: 45 more characters in a skill line shown to every bot): the death-trip facts line is red at 9187, 9198, 9199 and 9200, green at 9201, 9204, 9210 and 9250 (a bisection down to step 1); raise 9187 -> 9201, the smallest budget measured that keeps that facts line whole.
  // The farm usage line of Task 11 (plan 2026-12-11-l5-brain-prompts T11: the size back as `<3|5|7|9>` and what each size plants, a longer skill line shown to every bot): the death-trip facts line is red at 9201, 9212 and 9215, green at 9216, 9218 and 9225 (a bisection down to step 1); raise 9201 -> 9216, the smallest budget measured that keeps that facts line whole.
  // The searches part of the last hour (plan 2026-12-16-l6-explore-enough Task 3: five targets of 30-character words, 12 misses each, in the work worst case): the death-trip facts line is red at every budget from 9200 to 9235 (estimate 8907, facts shed) and green from 9236 (estimate 9236) to 9400 (a scan in steps of 1); the same case with no searches keeps it from 9148. Raise 9216 -> 9236, the smallest budget measured that keeps that facts line whole.
  // The animals line's uses and its rule (plan 2026-12-16-l6-explore-enough Task 8: ten animals each with a 30-character food drop and its food words, the first also a 30-character bed ingredient, and the rule in the system prompt): the death-trip facts line is red at every budget from 9236 to 9502 (estimate 9174 at 9502, facts shed) and green from 9503 (estimate 9503) to 10200 (a scan in steps of 1); the same case with no uses keeps it from 9236. Raise 9236 -> 9503, the smallest budget measured that keeps that facts line whole.
  // The search record removed (plan 2026-12-16-l6-explore-enough-a1 A4): the death-trip facts line is red at every budget from 5000 to 9357 (estimate 9029 at 9350) and green from 9358 (estimate 9358) to 9600 (a scan in steps of 1); lower 9503 -> 9358, the smallest budget measured that keeps that facts line whole.
  // The farm line's seed clause (plan 2026-12-20-farm-by-home-a2 T3, master decision 2026-12-20): the death-trip facts line's edge moves from 9346 to 9373 (a scan in steps of 1 from 9000; 9373 is the smallest budget that keeps it whole); the ordinary work worst goes from 9222 to 9249 (3.4 characters per token). Raise 9358 -> 9378: the measured deficit 15, rounded up to the next 10 above it (9378).
  // The join of origin/main into phase5-poc (branch claude/join-main): the work-prompt text of both sides (phase5-poc's own budget went 6400 -> 6940, main's 9216) in one prompt: the death-trip facts line is red at 9216 and green at 10069, the smallest budget that keeps it whole (a bisection down to step 1, the respawn worst of the death-trip test).
  // The join of pvp-relations (branch claude/join-pvp): the two fight usage lines (fight_player, call_off_fight) in every work prompt: the death-trip facts line is red at 10069 and 10263, green at 10264 (estimate 10264, a bisection down to step 1); raise 10069 -> 10264 (owner 2026-12-20: raise as measured). The worst hit's floor is 9450.
  // The merge of main (10264) into level 6 (9378 = 9216 + 162 of level-6 text): both sides' work texts are in one prompt: the death-trip facts line is red at every budget from 9000 to 10410 and green from 10411 (estimate 10411) to 11000 (a scan in steps of 1, 2026-12-23); 10411 is the smallest budget that keeps it whole (the sum of the two sides' raises, 10264 + 162 = 10426, was 15 over).
  // A pending village move's end of the `build` line (plan 2026-12-23-collab-s1-move-in Task 6; never shed, its room line is shed first): at its worst (16-character partner) the death-trip facts line is shed below 10438 (estimate +32 over 10406; a scan in steps of 1 from 9000 to 11500, 2026-12-24); raise 10411 -> 10438, the smallest budget that keeps it whole.
  // The work prompt's wall line (plan 2026-12-23-collab-s5-walls Task 16: a member's stretch list, four stretches of 16-character holders in the work worst case): the death-trip facts line's edge moves from 10438 to 10589 (a scan in steps of 1 from 10400 to 10700, 2026-12-25); the budget rises 10438 -> 10589.
  // The wall list's true worst (four gates at five-digit coordinates and a fifth run, four 16-character holders who dislike building): the edge moves to 10604 (a scan in steps of 1 from 10400 to 10900, 2026-12-25); raise 10589 -> 10604.
  // Each entry of that list says what it takes and whether the bot carries it (plan 2026-12-23-collab-s5-walls Task 18b): the edge moves to 10638 (a scan in steps of 1 from 10550 to 10850, 2026-12-25); raise 10604 -> 10638.
  // A short count names its block (the same task's review): four short stretches of the longest block name move the edge to 10667 (a scan in steps of 1 from 10600 to 10900, 2026-12-25); raise 10638 -> 10667.
  // The wall list opens with which step builds this wall and writes that step whole once per kind (the same plan's Task 18c; on every entry the edge is 10780): the edge moves to 10728 (a scan in steps of 1 from 10500, 2026-12-25); raise 10667 -> 10728.
  // The raises above are the collaboration track's, the ones below main's; each measured its own tree.
  // The health line of the shelter (plan 2026-12-23-r62-fixes T3, spec D3: the dig_shelter usage and fact texts name the closed cell and the food clause): the death-trip facts line is red at every budget from 10000 to 10448 and green from 10449 (estimate 10449) to 11000 (a scan in steps of 1, 2026-12-23); raise 10411 -> 10449, the smallest budget that keeps it whole (38 over the old edge).
  // The farm usage line's "on an objective of your own" (plan 2026-12-22-live-test-faults Task 3, 30 characters): the death-trip facts line is red at every budget from 10400 to 10457 and green from 10458 (estimate 10458) to 10500 (a scan in steps of 1, 2026-12-23); raise 10449 -> 10458, the smallest budget that keeps it whole (9 over the old edge, as measured).
  // The offer label's repeat part (plan 2026-12-23-trips-and-hunts T1, spec D1; the worst respawn of prompt-fixtures `situationWorst`:
  // two deaths at the pile, 999 items lost, the trips at 8 of 8), with that farm line: the death-trip facts line is red at every budget
  // from 10000 to 10572 and green from 10573 (a scan in steps of 1 to 12500, 2026-12-23); raise 10458 -> 10573 (115 over the old edge).
  // The give_item usage field "in_return" (ticket #27, 2026-12-22: 47 more characters in a skill line shown to every bot), joined
  // on top: the death-trip facts line is red at every budget from 10000 to 10586 and green from 10587 to 12500 (a scan in steps
  // of 1, 2026-12-26); raise 10573 -> 10587, the smallest budget that keeps it whole.
  // The raises of the relation-score track, joined on top of the level 6 ones above; each edge below is that track's own:
  // The join of the relation-score range (plan 2026-12-23-relation-score-range Task 1 step 4: the trust line worded by points,
  // about 115 more characters in the persona prompt) with the persona track (whose own edge was 10406): the death-trip facts line
  // is whole from 10446 (estimate 10446) to 11000 and at no budget from 9000 to 10445 (a scan in steps of 1, 2026-12-23);
  // raise 10411 -> 10446, the smallest budget that keeps it whole.
  // The temperament words as traits (plan 2026-12-23-temperament-words Task 7): the worst persona (`bigPersona`) carries the longest phrase of each
  // word setting, seven phrases on the Traits line: the death-trip facts line is red at 10510 and green from 10511 (estimate 10511; a scan in steps of 1
  // from 9000, 2026-12-24); raise 10446 -> 10511, the smallest budget that keeps it whole.
  // The trust line of the persona in its new wording (plan 2026-12-23-relation-score-range-a2 Task 3: the stock rule in words, the friend band and the top
  // from the settings): the death-trip facts line is red at 10526 and green from 10527 (a scan in steps of 1 from 10011 to 11011, 2026-12-24); raise
  // 10511 -> 10527, the smallest budget that keeps it whole.
  // The Weigh line's boldness part names the five words or the scale (plan 2026-12-23-temperament-words Task 11, `weighBoldness`): the death-trip
  // facts line is red at 10531 and green from 10532 (a scan in steps of 1 from 10527, 2026-12-24); raise 10527 -> 10532, the smallest budget that keeps it whole.
  // The trust line as three labelled lines (plan 2026-12-23-relation-score-range-a5 Task 19): the death-trip facts line is red at 10522 and green from
  // 10523 (checked at both sides by its test, 2026-12-24); lower 10532 -> 10523, the smallest budget that keeps it whole.
  // The give_item usage field "in_return" (ticket #27, 2026-12-22: 47 more characters in a skill line shown to every bot; 10411 -> 10425 on main alone), joined
  // with the relation-score track: the death-trip facts line is red from 9000 to 10537 and green from 10538 (estimate 10538) to 11000 (a scan in steps
  // of 1, 2026-12-26); raise 10523 -> 10538, the smallest budget that keeps it whole.
  // The join of origin/main into the collaboration track (2026-12-26, plan 2026-12-25-collab-after-trust Task 1): the track's village
  // move and wall texts and main's persona, trust and give_item texts in one prompt: the death-trip facts line is red at every budget
  // from 9000 to 10859 and green from 10860 to 12000 (a scan in steps of 1); 10860, the smallest budget that keeps it whole.
  // The join of the two (2026-12-26): the death-trip facts line is red at every budget from 10000 to 10703 and green from 10704 (estimate 10704) to 12500
  // (a scan in steps of 1), the two tracks' edges added up (10420 + 167 + 118) less one; raise 10573 and 10538 -> 10704, the smallest budget that keeps it whole (owner 2026-12-26).
  // The second join of origin/main into the collaboration track (2026-12-26): main's joined texts above (10538 -> 10704, 166 tokens) on top of the
  // track's 10859 edge: the death-trip facts line, with the track's move room and wall list, is red at every budget from 9000 to 11024 and green
  // from 11025 to 13000 (a scan in steps of 1); raise 10860 and 10704 -> 11025, the smallest budget that keeps it whole.
  // The farm line says whose a member's harvest is (plan 2026-12-27-collab-live-finds Task 3, 57 characters): the
  // death-trip facts line is whole from 11042; raise 11025 -> 11042, the smallest budget that keeps it whole.
  // No change for the shorter "steps so far" rule (plan 2026-12-26-l7-talk-cost Task 3): the facts line's edge is the test's constant `DEATH_TRIP_FACTS_EDGE` (`llm-mind-budget.test.ts`), under the budget.
  // The third join of origin/main (level 7) into the collaboration track (2026-12-31), no change: the facts line is whole from 10990 and the asked-again
  // form keeps its trip deaths from 11014 (a scan in steps of 1 from 10000 to 13000), both under the budget.
  // The farm line's new clause (plan 2027-01-01-interview-haiku-texts Task 8, 49 characters): the line grows from 702 to 751 characters; the death-trip facts line is whole from 11033 (a scan in steps of 1 from 11018 to 11039, 2027-01-02: red up to 11032, green from 11033), the asked-again form keeps its trip deaths from 11057 (the scan of the test's shed check at 11056, 2027-01-02); raise 11042 -> 11057, the smallest budget that keeps both whole.
  work: 11057,
  // Combined goal floor 5947 against room 5920; raise 6220 -> 6250 (same master decision).
  // Bed take-back sleep line: goal floor 5958 against room 5950 (deficit 8); raise 6250 -> 6260 (master 2026-12-08, plan 2026-12-07-l4b-bed-take-back T3).
  // Carried-bed night option (plan 2026-12-07-l4b-shelter-bed-2 T6): goal floor 5969 against room 5960 (deficit 9); raise 6260 -> 6270 (master 2026-12-08).
  // The go_to x z and explore texts (plan 2026-12-11-l5-place-texts T1): goal floor 5993 against room 5970 (deficit 23); raise 6270 -> 6300 (5993 + 300 rounded up to the next 50; room 6000).
  // The go_to usage line and the work rule for a place named by two numbers (plan 2026-12-11-l5-place-texts T11): goal floor 6025 against room 6000 (deficit 25, the stance worst); raise 6300 -> 6350 (6025 + 300 rounded up to the next 50; room 6050).
  // The work and goal texts of Task 3b (plan 2026-12-11-l5-brain-prompts T3b): goal floor 6078 against room 6050 (deficit 28, the stance worst); raise 6350 -> 6400 (6078 + 300 rounded up to the next 50; room 6100).
  // The chest need's hint line (plan 2026-12-11-l6-storage-stock-a1 Task 12, the fixture's longest craft clause): goal worst unlimited 5160 with it against 5174 without (the hint cap of six lines drops a farm line for it), floor 3745 against 3688 (+57); room 6250 (6400 less the reserved 150); no raise, the worst fits.
  goal: 6400,
  narrate: 6000,
  sign: 6000,
  // Conversation openings and gists: their parts are never shrunk (no shrink order), the budget only tells a prompt that runs over.
  conversation: 6000,
  // 3740 for the order check: its worst case measured 3736 at level 0 with the plain question's rules, rounded up to 10 (3750 for 3749 with the parts rules: plan 2026-12-10-order-completion-a4 T15; plan 2026-12-10-order-completion-a8 T36).
  // 3772 for the order check (plan 2026-12-23-relation-score-range Task 1, the trust line's new wording in the persona): the worst
  // case measured 3772 at level 0 (3762 shrinks the steps), raise 3740 -> 3772 (the smallest budget with no cut, not rounded).
  // 3836 for the order check (plan 2026-12-23-temperament-words Task 7, the worst persona's seven Traits phrases): the worst case is 3836 at level 0
  // (3835 shrinks the steps), raise 3772 -> 3836 (the smallest budget with no cut, not rounded; a scan in steps of 1 from 3000, 2026-12-24).
  // 3853 for the order check (plan 2026-12-23-relation-score-range-a2 Task 3, the trust line's stock rule in words): the smallest budget at which the
  // worst case shrinks nothing is 3853 (3852 cuts the steps; a scan in steps of 1 from 3700 to 4200, 2026-12-24); raise 3836 -> 3853.
  // The trust line as three labelled lines (plan 2026-12-23-relation-score-range-a5 Task 19): the worst case shrinks nothing from 3844 and cuts the steps
  // at 3843 (checked at both sides by its test, 2026-12-24); lower 3853 -> 3844.
  check: 3844,
};

/** Window kept for the reply, its thinking and up to six repair rounds (measured growth max 874 tokens). */
export const REPLY_RESERVE = 2048;
/** The smallest budget: a window this small cannot hold the system prompt anyway, so the parts go to their floors. */
export const MIN_BUDGET = 1024;
/** Characters per token until a model's own replies give a ratio (under the measured p1 of 3.48: errs high). */
export const DEFAULT_CHARS_PER_TOKEN = 3.4;
/** One cap on the activity hints of the goal prompt (spec D3). */
export const HINTS = { lines: 6, chars: 1600 } as const;

/** Room promised to a Phase 4 line that has not landed yet. */
export interface Reservation {
  readonly feature: string;
  readonly tiers: readonly MindTier[];
  readonly tokens: number;
}

/**
 * The ledger. A feature claims its room by adding its line as a part (with shrink levels), adding it to the
 * worst-case fixtures (`prompt-fixtures.ts`) of the ledger test in `prompt-parts.test.ts`, and deleting its row here in the same commit. A feature
 * needing more than its row changes `PROMPT_BUDGET` in its own commit, visibly. Token figures are estimates.
 */
export const RESERVED: readonly Reservation[] = [
  { feature: "P4-14 long-goal progress", tiers: ["goal"], tokens: 150 },
];

/** The tokens of the {@link RESERVED} rows that name a tier. */
export function reservedTokens(tier: MindTier): number {
  return RESERVED.filter((row) => row.tiers.includes(tier)).reduce((sum, row) => sum + row.tokens, 0);
}

/** One block of a user message, with the shrink levels it can take. */
export interface PromptPart {
  readonly key: string;
  /** Level 0 is today's text; higher levels are shorter. "" omits the part. */
  readonly render: (level: number) => string;
  /** 0 = never shrunk. */
  readonly maxLevel: number;
  /** What the log says when the part is shrunk; default `${key} level ${level}`. */
  readonly label?: (level: number) => string;
  /** The separator before the part; default "\n\n". */
  readonly before?: string;
}

/** A prompt as it will be sent. */
export interface FittedPrompt {
  /** The user message. */
  readonly text: string;
  /** Estimated first-turn prompt tokens (system and text). */
  readonly estimated: number;
  /** The budget the estimate was fitted into. */
  readonly tokens: number;
  /** The labels of the parts shown shorter than their level 0. */
  readonly shrunk: readonly string[];
  /** Still over the budget with every part at its floor. */
  readonly overBudget: boolean;
}

const DEFAULT_SEPARATOR = "\n\n";

/** Tokens a text of that many characters takes at that ratio. */
export function estimateTokens(characters: number, charsPerToken: number): number {
  return Math.ceil(characters / charsPerToken);
}

/** The budget of a call: the table value, cut to the window minus the reply room, never under {@link MIN_BUDGET}. */
export function budgetFor(tier: MindTier, window: number | null): number {
  if (window === null) return PROMPT_BUDGET[tier];
  return Math.max(MIN_BUDGET, Math.min(PROMPT_BUDGET[tier], window - REPLY_RESERVE));
}

/** The user message of the parts at these levels: the non-empty renders, each after its separator (none before the first). */
function renderParts(parts: readonly PromptPart[], levels: readonly number[]): string[] {
  return parts.map((part, index) => part.render(levels[index] ?? 0));
}

function joinRendered(parts: readonly PromptPart[], rendered: readonly string[]): string {
  let text = "";
  parts.forEach((part, index) => {
    const piece = rendered[index] ?? "";
    if (piece === "") return;
    text += text === "" ? piece : (part.before ?? DEFAULT_SEPARATOR) + piece;
  });
  return text;
}

/**
 * Raises one part by one useful level: skips the levels that render the same text as the current one. Returns the new
 * level, or null when no higher level renders anything different (the part is at its floor).
 */
function nextUsefulLevel(part: PromptPart, level: number): number | null {
  const current = part.render(level);
  for (let next = level + 1; next <= part.maxLevel; next += 1) {
    if (part.render(next) !== current) return next;
  }
  return null;
}

/**
 * Fits a user message into `tokens` (estimated at `charsPerToken`). While it is over, one part of `order` goes up one
 * level, walking `order` cyclically so every list gets shorter before one is cut hard; it stops as soon as it fits. Parts
 * with `maxLevel` 0 or outside `order` are never shrunk. All parts at their floor and still over: sent as it is, marked
 * `overBudget`.
 */
export function fitPrompt(
  system: string,
  parts: readonly PromptPart[],
  order: readonly string[],
  tokens: number,
  charsPerToken: number,
): FittedPrompt {
  const levels = parts.map(() => 0);
  // Each part once, at the place of its first mention: a key named twice would keep the loop below from ever ending.
  const shrinkable = [...new Set(order.map((key) => parts.findIndex((part) => part.key === key)))].filter(
    (index) => index >= 0 && (parts[index]?.maxLevel ?? 0) > 0,
  );
  const atFloor = new Set<number>();
  let rendered = renderParts(parts, levels);
  let text = joinRendered(parts, rendered);
  let estimated = estimateTokens(system.length + text.length, charsPerToken);
  let cursor = 0;
  while (estimated > tokens && atFloor.size < shrinkable.length) {
    const partIndex = shrinkable[cursor % shrinkable.length] as number;
    cursor += 1;
    if (atFloor.has(partIndex)) continue;
    const part = parts[partIndex] as PromptPart;
    const next = nextUsefulLevel(part, levels[partIndex] as number);
    if (next === null) {
      atFloor.add(partIndex);
      continue;
    }
    levels[partIndex] = next;
    if (next >= part.maxLevel) atFloor.add(partIndex);
    rendered = renderParts(parts, levels);
    text = joinRendered(parts, rendered);
    estimated = estimateTokens(system.length + text.length, charsPerToken);
  }
  const shrunk = parts.flatMap((part, index) => {
    const level = levels[index] as number;
    if (level === 0 || rendered[index] === part.render(0)) return [];
    return [part.label ? part.label(level) : `${part.key} level ${level}`];
  });
  return { text, estimated, tokens, shrunk, overBudget: estimated > tokens };
}

/** The calibration clamp (4 as the monitor, `monitor/src/mind.ts`) and how many calls of a model it remembers. */
const MIN_CHARS_PER_TOKEN = 2.5;
const MAX_CHARS_PER_TOKEN = 4;
const CALIBRATION_SAMPLES = 50;
/** A server count at or over this share of the window was taken after Ollama cut the prompt: not a sample. */
const CUT_SHARE_OF_WINDOW = 0.95;

/**
 * What each model has shown about itself: characters per token (the median of its last {@link CALIBRATION_SAMPLES}
 * first replies that came with a server count, clamped) and the context window it last reported.
 */
export class ModelCalibration {
  private readonly ratios = new Map<string, number[]>();
  private readonly windows = new Map<string, number>();

  /** The last window the model reported, null before its first answer (or when it never says). */
  window(model: string): number | null {
    return this.windows.get(model) ?? null;
  }

  /** The median ratio of the model's samples clamped to 2.5..4; {@link DEFAULT_CHARS_PER_TOKEN} before any sample. */
  charsPerToken(model: string): number {
    const samples = [...(this.ratios.get(model) ?? [])].sort((a, b) => a - b);
    if (samples.length === 0) return DEFAULT_CHARS_PER_TOKEN;
    const middle = samples.length >> 1;
    const median = samples.length % 2 === 1 ? samples[middle]! : (samples[middle - 1]! + samples[middle]!) / 2;
    return Math.min(MAX_CHARS_PER_TOKEN, Math.max(MIN_CHARS_PER_TOKEN, median));
  }

  /** Reads the first reply of a call: `characters` of system and user message against the server's `promptTokens`. */
  learn(model: string, characters: number, promptTokens: number | null, contextTokens: number | null): void {
    if (contextTokens !== null) this.windows.set(model, contextTokens);
    if (promptTokens === null || promptTokens <= 0) return;
    if (contextTokens !== null && promptTokens >= CUT_SHARE_OF_WINDOW * contextTokens) return;
    const samples = this.ratios.get(model) ?? [];
    samples.push(characters / promptTokens);
    this.ratios.set(model, samples.slice(-CALIBRATION_SAMPLES));
  }
}

/**
 * Whole lines in order until a cap. The first line and every line `keep` marks are always kept and count in the caps;
 * a single line over `maxChars` is kept whole.
 */
export function capLines(
  lines: readonly string[],
  maxLines: number,
  maxChars: number,
  keep: (index: number) => boolean = () => false,
): string[] {
  const chosen = new Set<number>();
  let characters = 0;
  lines.forEach((line, index) => {
    if (index === 0 || keep(index)) {
      chosen.add(index);
      characters += line.length;
    }
  });
  for (let index = 0; index < lines.length; index += 1) {
    if (chosen.has(index)) continue;
    const length = (lines[index] as string).length;
    if (chosen.size + 1 > maxLines || characters + length > maxChars) break;
    chosen.add(index);
    characters += length;
  }
  return lines.filter((_, index) => chosen.has(index));
}

/** A shrink level's cap on a list (the last level's value for a level past the table). */
export function shownAt(table: readonly number[], level: number): number {
  return table[Math.min(level, table.length - 1)] ?? Infinity;
}

/** The text cut to `maxChars` characters, the last one an ellipsis; unchanged when it already fits. */
export function cut(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}
