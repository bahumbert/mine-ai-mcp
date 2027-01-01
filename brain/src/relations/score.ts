// The score of a partner: drift back to the default opinion (forgiveness below it, gratitude above it), events scaled by temperament (sensitivity; trustfulness multiplies gains and the costs of asking and divides losses), what a fight costs and gives back, and the words of a band.
import type { Persona } from "../persona.ts";
import type { HurtBy } from "../runtime-events.ts";
import { type Band, MINUTE_MS, type Relation, type Repeats, type ScoreEvent, type ScoreInput, type RelationEvent, type ScoreKind, type ScoreSettings, type Scoring, type Temperament } from "./types.ts";

const HOUR_MS = 3_600_000;
const MIN_SCORE = -100;
/** The highest score of a relation. */
export const MAX_SCORE = 100;

/** The kinds with a fixed base amount: a nudge brings its own, a hit, a kill and a settling are worked out from the fight, "earlier" is an old note's. */
type AmountKind = Exclude<ScoreKind, "nudge" | "earlier" | "hurt" | "killed" | "settled" | "order_followed" | "stock_given">;

/** The setting that holds the base amount of each such kind. */
const AMOUNT_OF: Record<AmountKind, keyof ScoreSettings["amounts"]> = {
  trade_done: "tradeDone", kept_late: "keptLate", promise_broken: "promiseBroken", gift_received: "giftReceived",
  request_helped: "requestHelped", request_refused: "requestRefused", request_ignored: "requestIgnored",
};

const hasAmount = (kind: ScoreKind): kind is AmountKind => Object.hasOwn(AMOUNT_OF, kind);

/** The score amounts and temperament of a character, from its relations settings. */
export function scoringOf(settings: Persona["settings"]["relations"]): Scoring {
  return { score: settings.score, temperament: settings.temperament, heldMinutes: settings.offersForgetMinutes };
}

/** No negative zero in a stored or shown number. */
const plain = (n: number) => (n === 0 ? 0 : n);

/** Held to the score range. */
const clamped = (score: number) => plain(Math.max(MIN_SCORE, Math.min(MAX_SCORE, score)));

/** A gain times `trustfulness`, a loss divided by it (the amount's sign decides); `fightCost`, a loss given as a positive cost, divides itself. */
const trusted = (amount: number, trustfulness: number): number => (amount > 0 ? amount * trustfulness : amount / trustfulness);

/**
 * The score moved towards the default opinion since `scoredAt`, never past it; fractions kept. Below the default opinion it
 * moves `forgiveness` points per hour, above it `gratitude` points per hour.
 */
export function drifted(r: Relation, now: number, t: Temperament): Relation {
  if (now < r.scoredAt) return r;
  const gap = t.defaultOpinion - r.score;
  const step = ((gap > 0 ? t.forgiveness : t.gratitude) * (now - r.scoredAt)) / HOUR_MS;
  const score = Math.abs(gap) <= step ? t.defaultOpinion : r.score + Math.sign(gap) * step;
  return { ...r, score, scoredAt: now };
}

/** What a late payment takes back of the same trade's broken promise: what it applied less what forgiveness has faded since. */
function takenBack(r: Relation, tradeId: string | undefined, now: number, forgiveness: number): number {
  const broken = [...r.ledger].reverse().find((e) => e.kind === "promise_broken" && e.tradeId === tradeId && tradeId !== undefined);
  if (broken === undefined) return 0;
  return plain(Math.round(Math.max(0, Math.abs(broken.delta) - (forgiveness * Math.max(0, now - broken.at)) / HOUR_MS)));
}

/** The kinds that halve on a repeat (their times are kept in `Relation.repeats`): the trades, gifts and asks scored, and the two costs of asking. */
type RepeatedKind = keyof Repeats;
const REPEATED_KINDS: readonly ScoreKind[] = ["trade_done", "gift_received", "request_helped", "order_followed", "stock_given"];
const isRepeated = (kind: ScoreKind): kind is RepeatedKind => REPEATED_KINDS.includes(kind);

/** The kinds that keep one ledger line each (the newest): an applied 0 adds none (the two costs of asking, `order_followed` and `stock_given`). */
const ONE_LINE_KINDS: readonly ScoreKind[] = ["order_followed", "stock_given"];

/** The times of the repeatable events of `kind` still inside the repeat window at `now`. */
function recentRepeats(r: Relation, kind: RepeatedKind, now: number, s: Scoring): readonly number[] {
  return r.repeats[kind].filter((at) => now - at < s.score.repeat.minutes * MINUTE_MS);
}

/** `repeats` with `kind`'s times replaced. */
function withRepeatTimes(repeats: Repeats, kind: RepeatedKind, times: readonly number[]): Repeats {
  return { ...repeats, [kind]: times };
}

/** The ledger with one more line, the newest `ledgerSize` kept. */
const appended = (ledger: readonly ScoreEvent[], line: ScoreEvent, s: Scoring): readonly ScoreEvent[] => [...ledger, line].slice(-s.score.ledgerSize);

/**
 * The base cost of a stock gift by its share of the stock: `stockGivenLeast` for a share of 0, `stockGivenMost` for all of
 * it, straight between (the share clamped to 0..1); null when the share is missing or not finite.
 */
function stockCostBase(share: number | undefined, amounts: ScoreSettings["amounts"]): number | null {
  if (share === undefined || !Number.isFinite(share)) return null;
  const along = Math.max(0, Math.min(1, share));
  return amounts.stockGivenLeast + (amounts.stockGivenMost - amounts.stockGivenLeast) * along;
}

/**
 * The delta of a cost of asking (`order_followed`, `stock_given`): its base times sensitivity and trustfulness (as a gain),
 * halved by each repeat inside the window, rounded at the end; null when a stock cost has no share.
 */
function costDelta(kind: "order_followed" | "stock_given", share: number | undefined, drift: Relation, now: number, s: Scoring): number | null {
  const { sensitivity, trustfulness } = s.temperament;
  const base = kind === "order_followed" ? s.score.amounts.orderFollowed : stockCostBase(share, s.score.amounts);
  if (base === null) return null;
  const repeats = recentRepeats(drift, kind, now, s).length;
  return plain(Math.round(base * sensitivity * trustfulness * s.score.repeat.share ** repeats));
}

/** The delta an input asks for before clamping to the score range; null when it cannot be scored. */
function wantedDelta(e: ScoreInput, drift: Relation, now: number, s: Scoring): number | null {
  const { sensitivity, forgiveness, trustfulness } = s.temperament;
  if (e.kind === "nudge") {
    if (e.nudge === undefined || !Number.isFinite(e.nudge)) return null;
    const max = s.score.nudgeMax;
    const limited = Math.max(-max, Math.min(max, Math.round(e.nudge)));
    return plain(Math.round(trusted(limited * sensitivity, trustfulness)));
  }
  if (e.kind === "order_followed" || e.kind === "stock_given") return costDelta(e.kind, e.share, drift, now, s);
  if (!hasAmount(e.kind)) return null;
  if (isRepeated(e.kind)) {
    const repeats = recentRepeats(drift, e.kind, now, s).length;
    return plain(Math.round(trusted(s.score.amounts[AMOUNT_OF[e.kind]] * sensitivity * s.score.repeat.share ** repeats, trustfulness)));
  }
  const base = Math.round(trusted(s.score.amounts[AMOUNT_OF[e.kind]] * sensitivity, trustfulness));
  return e.kind === "kept_late" ? base + takenBack(drift, e.tradeId, now, forgiveness) : base;
}

/**
 * Drifts the score to `now`, then applies one event: scaled by sensitivity and trustfulness, clamped to -100..100, the applied delta kept in the ledger.
 * A repeatable event (`REPEATED_KINDS`: a trade, a gift, a help, the two costs of asking) also keeps its time; a repeat that applies 0 keeps the time and no ledger line.
 */
export function withScoreEvent(r: Relation, e: ScoreInput, now: number, s: Scoring): Relation {
  const drift = drifted(r, now, s.temperament);
  const wanted = wantedDelta(e, drift, now, s);
  if (wanted === null) return r;
  const score = clamped(drift.score + wanted);
  const delta = plain(Math.round(score - drift.score));
  const repeated = isRepeated(e.kind) ? e.kind : null;
  const priorRepeats = repeated === null ? [] : recentRepeats(drift, repeated, now, s);
  const next = repeated === null ? drift : { ...drift, repeats: withRepeatTimes(drift.repeats, repeated, [...priorRepeats, now]) };
  const oneLine = ONE_LINE_KINDS.includes(e.kind);
  if (delta === 0 && (priorRepeats.length > 0 || oneLine)) return { ...next, score };
  const event: ScoreEvent = { kind: e.kind, delta, why: e.why, at: now, ...(e.tradeId !== undefined && { tradeId: e.tradeId }) };
  const kept = oneLine ? next.ledger.filter((line) => line.kind !== e.kind) : next.ledger;
  return { ...next, score, ledger: appended(kept, event, s) };
}

/** A thorns hit is my own swing coming back, so it is no hit of theirs. */
export const isHit = (hit: HurtBy): boolean => hit.kind !== "thorns";

const hitWhy = (hit: HurtBy): string => (hit.direct === "arrow" ? "shot you" : "hit you");

/** Whether their hit answers mine: I struck them first inside the window before it. */
function answersMyStrike(r: Relation, at: number, s: Scoring): boolean {
  return r.struckAt !== null && at >= r.struckAt && at - r.struckAt <= s.score.hit.firstStrikeMinutes * MINUTE_MS;
}

/** Whether their hit came before my claimed strike, inside the first-strike window: their hit struck first, so my claim goes. */
function hitStruckFirst(r: Relation, at: number, s: Scoring): boolean {
  return r.struckAt !== null && at < r.struckAt && r.struckAt - at <= s.score.hit.firstStrikeMinutes * MINUTE_MS;
}

/**
 * My claim once their hit lands: their hit that came before my claimed strike clears it, unless the claim before that one
 * (`earlier`, my strike from the same fight's earlier claim) answers their hit, then that claim stands.
 */
function claimAfterHit(r: Relation, at: number, earlier: number | null, s: Scoring): number | null {
  if (!hitStruckFirst(r, at, s)) return r.struckAt;
  return earlier !== null && answersMyStrike({ ...r, struckAt: earlier }, at, s) ? earlier : null;
}

/** `points` as this character feels them: times sensitivity, less when they answer my own strike, divided by trustfulness (a loss). */
function fightCost(r: Relation, points: number, at: number, s: Scoring): number {
  const share = answersMyStrike(r, at, s) ? s.score.hit.startedShare : 1;
  return Math.round((points * s.temperament.sensitivity * share) / s.temperament.trustfulness);
}

/** Drifts the score to `now`, then takes `cost` points off it; what the score range lets through joins the grudge. */
function withLoss(r: Relation, cost: number, now: number, s: Scoring): { relation: Relation; delta: number } {
  const drift = drifted(r, now, s.temperament);
  const score = clamped(drift.score - cost);
  const delta = plain(Math.round(score - drift.score));
  return { relation: { ...drift, score, grudge: drift.grudge - delta }, delta };
}

/**
 * The ledger with a hit: added to the last line when that is a hit of theirs less than `mergeSeconds` older (so a fight
 * does not push the other events out), else a new line. A hit that applied nothing adds none.
 */
function withHitLine(ledger: readonly ScoreEvent[], line: ScoreEvent, s: Scoring): readonly ScoreEvent[] {
  if (line.delta === 0) return ledger;
  const last = ledger.at(-1);
  if (last?.kind !== "hurt" || line.at - last.at >= s.score.hit.mergeSeconds * 1000) return appended(ledger, line, s);
  const why = last.why === line.why ? line.why : "hit you";
  return [...ledger.slice(0, -1), { ...last, why, delta: last.delta + line.delta, at: Math.max(last.at, line.at) }];
}

const hitTimesWithin = (r: Relation, now: number, s: Scoring): readonly number[] => r.hitTimes.filter((at) => now - at <= s.score.hit.countMinutes * MINUTE_MS);

/** How many hits of theirs lie inside the count window at `now`. */
export function hitCount(r: Relation, now: number, s: Scoring): number {
  return hitTimesWithin(r, now, s).length;
}

/** A hit from this partner: it costs by the health it took, and its time is kept (a hit that took none still counts). */
export function withHit(r: Relation, hit: HurtBy, now: number, s: Scoring, earlier: number | null = null): { relation: Relation; delta: number } {
  if (!isHit(hit)) return { relation: r, delta: 0 };
  const struckAt = claimAfterHit(r, hit.at, earlier, s);
  const { relation, delta } = withLoss(r, fightCost({ ...r, struckAt }, s.score.hit.pointsPerHealth * (hit.lost ?? 0), hit.at, s), now, s);
  const ledger = withHitLine(relation.ledger, { kind: "hurt", delta, why: hitWhy(hit), at: hit.at }, s);
  const hitTimes = [...hitTimesWithin(r, hit.at, s), hit.at].slice(-s.score.hit.countKept);
  return { relation: { ...relation, ledger, hitTimes, lastHurt: hit.at, struckAt }, delta };
}

/** Who killed me at `deathAt`: the partner whose last hit is the latest within `killerSeconds` before it, else nobody (never read from the death message). */
export function killerOf(records: readonly Relation[], deathAt: number, s: Scoring): string | null {
  const from = deathAt - s.score.hit.killerSeconds * 1000;
  const lastHit = (r: Relation) => r.lastHurt ?? -Infinity;
  const hitters = records.filter((r) => lastHit(r) >= from && lastHit(r) <= deathAt);
  return hitters.sort((a, b) => lastHit(b) - lastHit(a))[0]?.partner ?? null;
}

const KILL_WHY = "killed you";
const SETTLE_WHY = "got back at them";

/** They killed me: `killPoints` more, weighed as a hit is; kept in the ledger even when the floor lets nothing through. */
export function withKill(r: Relation, at: number, s: Scoring): { relation: Relation; delta: number } {
  const { relation, delta } = withLoss(r, fightCost(r, s.score.hit.killPoints, at, s), at, s);
  return { relation: { ...relation, ledger: appended(relation.ledger, { kind: "killed", delta, why: KILL_WHY, at }, s) }, delta };
}

/**
 * I got back at them: of `owed` (the grudge when my fight ended), `settledShare` returns, never past `dislike` and never
 * lowering the score, and that much of the grudge is done with; what they did since stays owed.
 */
export function withSettle(r: Relation, now: number, s: Scoring, owed: number = r.grudge): { relation: Relation; delta: number } {
  const drift = drifted(r, now, s.temperament);
  const settled = Math.min(owed, drift.grudge);
  const refund = Math.round(settled * s.score.hit.settledShare);
  const score = Math.min(drift.score + refund, Math.max(drift.score, s.score.bands.dislike));
  const delta = plain(Math.round(score - drift.score));
  const ledger = delta === 0 ? drift.ledger : appended(drift.ledger, { kind: "settled", delta, why: SETTLE_WHY, at: now }, s);
  return { relation: { ...drift, score, grudge: drift.grudge - settled, ledger }, delta };
}

/** A fight with them begins: I struck first at `now` unless a hit of theirs lies inside the first-strike window. */
export function withStrike(r: Relation, now: number, s: Scoring): Relation {
  const answering = r.lastHurt !== null && now - r.lastHurt <= s.score.hit.firstStrikeMinutes * MINUTE_MS;
  return answering ? r : { ...r, struckAt: now };
}

/** A journal row of what a fight did to the score, with the unsettled points after it. */
function fightRow(r: Relation, scoreKind: "hurt" | "killed" | "settled", delta: number, why: string): RelationEvent {
  return { kind: "relation", event: "scored", partner: r.partner, scoreKind, delta, score: Math.round(r.score), why, grudge: r.grudge };
}

/** The journal row of one hit, with its own amount (a merged ledger line holds the sum), the count and the grudge. */
export function hitRow(r: Relation, hit: HurtBy, delta: number): RelationEvent {
  return { ...fightRow(r, "hurt", delta, hitWhy(hit)), hits: r.hitTimes.length };
}

/** The journal row of my death at their hands, with their hit count and the grudge. */
export function killRow(r: Relation, delta: number): RelationEvent {
  return { ...fightRow(r, "killed", delta, KILL_WHY), hits: r.hitTimes.length };
}

/** The journal row of a settled grudge (written with a delta of 0 too). */
export function settleRow(r: Relation, delta: number): RelationEvent {
  return fightRow(r, "settled", delta, SETTLE_WHY);
}

/**
 * The word of a score, thresholds from the settings: the prompts' words. Code decides by the friend band only: the village
 * offer (`village/offer.ts`, and the board before a move), `isFriend` (another's area or house) and `orderShare` (the stock
 * an order may take).
 */
export function band(score: number, bands: ScoreSettings["bands"]): Band {
  if (score <= bands.enemy) return "enemy";
  if (score <= bands.dislike) return "dislike";
  if (score < bands.like) return "neutral";
  if (score < bands.friend) return "like";
  return "friend";
}

/**
 * The share of each item kind an order may take from the stock. A `member` of the village has `take.atMember` at any score
 * (owner 2026-12-26). Anyone else goes by the score (owner 2026-12-23): nothing below the friend band, `take.atFriend`
 * where the band starts, `take.atTop` at 100, straight between (the score rounded, as the prompt shows it). A friend band
 * of 100 gives `take.atTop` at 100.
 */
export function orderShare(score: number, { bands, take }: Pick<ScoreSettings, "bands" | "take">, member = false): number {
  if (member) return take.atMember;
  const rounded = Math.round(score);
  if (rounded < bands.friend) return 0;
  if (bands.friend >= MAX_SCORE) return take.atTop;
  const along = Math.min(1, (rounded - bands.friend) / (MAX_SCORE - bands.friend));
  return take.atFriend + along * (take.atTop - take.atFriend);
}

/** Whether the score is in the `friend` band (the release of another's area, a house not built for them). */
export function isFriend(score: number, bands: ScoreSettings["bands"]): boolean {
  return band(Math.round(score), bands) === "friend";
}

/** The journal row for an event of the ledger (the last by default; null when there is none), with the score as the record holds it. */
export function scoredRow(r: Relation, event: ScoreEvent | undefined = r.ledger.at(-1)): RelationEvent | null {
  if (event === undefined) return null;
  return { kind: "relation", event: "scored", partner: r.partner, scoreKind: event.kind, delta: event.delta, score: Math.round(r.score), why: event.why };
}

/** One journal row for each event `next` holds that `prev` did not (a change may score several). */
export function newScoredRows(prev: Relation | null, next: Relation): RelationEvent[] {
  const known = new Set(prev?.ledger ?? []);
  return next.ledger.filter((e) => !known.has(e)).flatMap((e) => scoredRow(next, e) ?? []);
}
