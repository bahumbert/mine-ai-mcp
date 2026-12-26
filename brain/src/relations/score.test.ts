import assert from "node:assert/strict";
import test from "node:test";
import type { HurtBy } from "../runtime-events.ts";
import { WORD_SETTINGS } from "../persona-words.ts";
import { testPersona } from "../testing.ts";
import { newRelation } from "./record.ts";
import { band, drifted, hitCount, killerOf, orderShare, scoredRow, withHit, withKill, withScoreEvent, withSettle, withStrike } from "./score.ts";
import type { Relation, ScoreInput, Scoring } from "./types.ts";

const H = 3_600_000;
const MIN = 60_000;
const t0 = 10_000_000;

function scoringOf(temperament: Partial<Scoring["temperament"]> = {}, score: Partial<Scoring["score"]> = {}): Scoring {
  const { relations } = testPersona().settings;
  return { score: { ...relations.score, ...score }, temperament: { ...relations.temperament, ...temperament }, heldMinutes: relations.offersForgetMinutes };
}

const at = (score: number, defaultOpinion = 0): Relation => ({ ...newRelation("Theo", t0, defaultOpinion), score });

test("drift with no event", () => {
  const { temperament } = scoringOf();
  assert.equal(drifted(at(-40), t0 + 4 * H, temperament).score, -20);
  assert.equal(drifted(at(-40), t0 + 100 * H, temperament).score, 0);
  assert.equal(drifted(at(30, 10), t0 + 2 * H, scoringOf({ defaultOpinion: 10 }).temperament).score, 20);
  assert.equal(drifted(at(-40), t0 + 4 * H, temperament).scoredAt, t0 + 4 * H);
});

test("a speed of 0 keeps the score on its side", () => {
  assert.equal(drifted(at(-40), t0 + 50 * H, scoringOf({ forgiveness: 0, gratitude: 8 }).temperament).score, -40);
  assert.equal(drifted(at(40), t0 + 50 * H, scoringOf({ forgiveness: 2, gratitude: 0 }).temperament).score, 40);
});

test("a clock going back keeps the score and the time", () => {
  const r = drifted(at(-40), t0 - H, scoringOf().temperament);
  assert.equal(r.score, -40);
  assert.equal(r.scoredAt, t0);
});

test("drift survives frequent events", () => {
  const s = scoringOf();
  let r = at(-40);
  for (let i = 1; i <= 24; i += 1) r = withScoreEvent(r, { kind: "nudge", nudge: 0, why: "chat" }, t0 + i * 5 * MIN, s);
  assert.ok(Math.abs(r.score - -30) < 1e-9, `score ${r.score}`);
});

test("event scaled and clamped", () => {
  const touchy = withScoreEvent(at(0), { kind: "promise_broken", why: "x" }, t0, scoringOf({ sensitivity: 1.4 }));
  assert.equal(touchy.ledger.at(-1)?.delta, -28);
  assert.equal(touchy.score, -28);
  const floor = withScoreEvent(at(-90), { kind: "promise_broken", why: "did not pay" }, t0, scoringOf());
  assert.equal(floor.score, -100);
  assert.equal(floor.ledger.at(-1)?.delta, -10);
  const ceiling = withScoreEvent(at(100), { kind: "gift_received", why: "gift" }, t0, scoringOf());
  assert.equal(ceiling.score, 100);
  assert.equal(ceiling.ledger.length, 1);
  assert.equal(ceiling.ledger[0]?.delta, 0);
});

test("rounds to zero without a negative zero", () => {
  const s = scoringOf({ sensitivity: 0.2 });
  const up = withScoreEvent(at(0), { kind: "nudge", nudge: 1, why: "ok" }, t0, s);
  assert.ok(Object.is(up.ledger[0]?.delta, 0));
  const down = withScoreEvent(at(0), { kind: "nudge", nudge: -1, why: "ok" }, t0, s);
  assert.ok(Object.is(down.ledger[0]?.delta, 0));
  assert.ok(Object.is(down.score, 0));
});

test("nudge clamped; a nudge that is not a number moves nothing", () => {
  const s = scoringOf();
  assert.equal(withScoreEvent(at(0), { kind: "nudge", nudge: 40, why: "great" }, t0, s).ledger[0]?.delta, 10);
  const r = at(5);
  const same = withScoreEvent(r, { kind: "nudge", nudge: Number.NaN, why: "?" }, t0 + MIN, s);
  assert.equal(same.score, 5);
  assert.equal(same.ledger.length, 0);
});

test("ledger trimmed to the newest, newest last", () => {
  const s = scoringOf();
  let r = at(0);
  for (let i = 1; i <= 12; i += 1) r = withScoreEvent(r, { kind: "nudge", nudge: 1, why: `n${i}` }, t0 + i, s);
  assert.equal(r.ledger.length, 10);
  assert.deepEqual([r.ledger[0]?.why, r.ledger.at(-1)?.why], ["n3", "n12"]);
});

test("late payment nets keptLate", () => {
  const s = scoringOf();
  const broken = withScoreEvent(at(0), { kind: "promise_broken", why: "did not pay", tradeId: "t1" }, t0, s);
  assert.equal(broken.score, -20);
  const paid = withScoreEvent(broken, { kind: "kept_late", why: "paid late", tradeId: "t1" }, t0, s);
  assert.equal(paid.ledger.at(-1)?.delta, 23);
  assert.equal(paid.score, 3);
  const clamped = withScoreEvent(at(-95), { kind: "promise_broken", why: "x", tradeId: "t2" }, t0, s);
  assert.equal(clamped.ledger.at(-1)?.delta, -5);
  const takenBack = withScoreEvent(clamped, { kind: "kept_late", why: "y", tradeId: "t2" }, t0, s);
  assert.equal(takenBack.ledger.at(-1)?.delta, 8);
});

test("late payment after the penalty faded", () => {
  const s = scoringOf();
  const broken = withScoreEvent(at(0), { kind: "promise_broken", why: "x", tradeId: "t1" }, t0, s);
  const paid = withScoreEvent(broken, { kind: "kept_late", why: "y", tradeId: "t1" }, t0 + 4 * H, s);
  assert.equal(paid.ledger.at(-1)?.delta, 3);
  assert.equal(paid.score, 3);
  const none = withScoreEvent(at(0), { kind: "kept_late", why: "y", tradeId: "gone" }, t0, s);
  assert.equal(none.ledger.at(-1)?.delta, 3);
});

test("late payment from a liked partner takes back the penalty", () => {
  const s = scoringOf();
  const broken = withScoreEvent(at(50), { kind: "promise_broken", why: "x", tradeId: "t1" }, t0, s);
  assert.equal(broken.score, 30);
  const paid = withScoreEvent(broken, { kind: "kept_late", why: "y", tradeId: "t1" }, t0, s);
  assert.equal(paid.ledger.at(-1)?.delta, 23);
  assert.equal(paid.score, 53);
});

test("late payment 2 h later takes back half", () => {
  const s = scoringOf();
  const broken = withScoreEvent(at(0), { kind: "promise_broken", why: "x", tradeId: "t1" }, t0, s);
  const paid = withScoreEvent(broken, { kind: "kept_late", why: "y", tradeId: "t1" }, t0 + 2 * H, s);
  assert.equal(paid.ledger.at(-1)?.delta, 13);
});

test("late payment dated before its broken promise takes back no more than the penalty", () => {
  const s = scoringOf();
  const broken = withScoreEvent(at(0), { kind: "promise_broken", why: "x", tradeId: "t1" }, t0, s);
  const paid = withScoreEvent(broken, { kind: "kept_late", why: "y", tradeId: "t1" }, t0 - H, s);
  assert.equal(paid.ledger.at(-1)?.delta, 23);
});

function scoreAfterSixInARow(kind: "gift_received" | "trade_done" | "request_helped", why: string): number[] {
  const s = scoringOf({ forgiveness: 0, gratitude: 0 });
  let r = at(0);
  const scores: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    r = withScoreEvent(r, { kind, why }, t0 + i * MIN, s);
    scores.push(r.score);
  }
  return scores;
}

test("six gifts in a row give +12, +6, +3, +2, +1, +0", () => {
  assert.deepEqual(scoreAfterSixInARow("gift_received", "gave you iron"), [12, 18, 21, 23, 24, 24]);
});

test("six trades in a row give +8, +4, +2, +1, +1, +0", () => {
  assert.deepEqual(scoreAfterSixInARow("trade_done", "paid"), [8, 12, 14, 15, 16, 16]);
});

test("six helps in a row give +6, +3, +2, +1, +0, +0", () => {
  assert.deepEqual(scoreAfterSixInARow("request_helped", "helped"), [6, 9, 11, 12, 12, 12]);
});

test("a repeat 29 min 59 s later still halves; 30 min later is full", () => {
  const s = scoringOf();
  const first = withScoreEvent(at(0), { kind: "gift_received", why: "gave you iron" }, t0, s);
  const near = withScoreEvent(first, { kind: "gift_received", why: "gave you iron" }, t0 + 29 * MIN + 59_000, s);
  assert.equal(near.ledger.at(-1)?.delta, 6);
  const full = withScoreEvent(first, { kind: "gift_received", why: "gave you iron" }, t0 + 30 * MIN, s);
  assert.equal(full.ledger.at(-1)?.delta, 12);
});

test("another kind of event is not a repeat; a stranger's first gift is full", () => {
  const s = scoringOf();
  const gift = withScoreEvent(at(0), { kind: "gift_received", why: "gave you iron" }, t0, s);
  const trade = withScoreEvent(gift, { kind: "trade_done", why: "paid" }, t0 + MIN, s);
  assert.equal(trade.ledger.at(-1)?.delta, 8);
  const stranger = withScoreEvent(newRelation("Ayla", t0, 0), { kind: "gift_received", why: "gave you iron" }, t0 + MIN, s);
  assert.equal(stranger.ledger.at(-1)?.delta, 12);
});

test("a kept_late is never halved", () => {
  const s = scoringOf();
  const first = withScoreEvent(at(0), { kind: "kept_late", why: "paid late" }, t0, s);
  const second = withScoreEvent(first, { kind: "kept_late", why: "paid late" }, t0 + MIN, s);
  assert.deepEqual(second.ledger.map((e) => e.delta), [3, 3]);
});

test("sensitivity 3 gives a gift 36, then 18", () => {
  const s = scoringOf({ sensitivity: 3 });
  const first = withScoreEvent(at(0), { kind: "gift_received", why: "gave you iron" }, t0, s);
  const second = withScoreEvent(first, { kind: "gift_received", why: "gave you iron" }, t0 + MIN, s);
  assert.deepEqual(second.ledger.map((e) => e.delta), [36, 18]);
});

test("a gift at 95 applies 5 and stops at 100", () => {
  const r = withScoreEvent(at(95), { kind: "gift_received", why: "gave you iron" }, t0, scoringOf());
  assert.equal(r.score, 100);
  assert.equal(r.ledger.at(-1)?.delta, 5);
});

test("a gift at 85 applies the full 12 (red on the old 15, which would reach 100)", () => {
  const r = withScoreEvent(at(85), { kind: "gift_received", why: "gave you iron" }, t0, scoringOf());
  assert.equal(r.score, 97);
  assert.equal(r.ledger.at(-1)?.delta, 12);
});

test("twenty gifts in 30 min: the 21st applies 0 and still counts its time; the trade line stays", () => {
  const s = scoringOf({ forgiveness: 0, gratitude: 0 });
  let r = withScoreEvent(at(0), { kind: "trade_done", why: "paid" }, t0, s);
  for (let i = 1; i <= 20; i += 1) r = withScoreEvent(r, { kind: "gift_received", why: "gave you iron" }, t0 + i * MIN, s);
  assert.equal(r.repeats.gift_received.length, 20);
  const before = r.score;
  r = withScoreEvent(r, { kind: "gift_received", why: "gave you iron" }, t0 + 21 * MIN, s);
  assert.equal(r.score, before);
  assert.equal(r.repeats.gift_received.length, 21);
  assert.equal(r.ledger[0]?.kind, "trade_done");
  assert.equal(r.ledger.length, 6, "the trade and the five repeats that applied");
});

test("bands", () => {
  const { bands } = scoringOf().score;
  const names = [-60, -59, -20, -19, 19, 20, 59, 60].map((n) => band(n, bands));
  assert.deepEqual(names, ["enemy", "dislike", "dislike", "neutral", "neutral", "like", "like", "friend"]);
});

test("the share of a village member is take.atMember at any score", () => {
  const { bands } = scoringOf().score;
  const settings = { bands, take: { atFriend: 0.25, atTop: 0.5, atMember: 0.8 } };
  for (const score of [-100, -40, 0, 59, 60, 100]) assert.equal(orderShare(score, settings, true), 0.8, `a member at ${score}`);
  assert.equal(orderShare(0, scoringOf().score, true), 1, "the built-in member share is all of it");
});

test("scoredRow reports the last ledger event", () => {
  const r = withScoreEvent(at(0), { kind: "promise_broken", why: "did not pay" }, t0, scoringOf());
  assert.deepEqual(scoredRow(r), { kind: "relation", event: "scored", partner: "Theo", scoreKind: "promise_broken", delta: -20, score: -20, why: "did not pay" });
});

const blow = (lost: number | undefined, when = t0, over: Partial<HurtBy> = {}): HurtBy =>
  ({ attacker: "Theo", direct: null, kind: "player_attack", at: when, ...(lost !== undefined && { lost }), ...over });

/** The hits one after the other, each scored at its own time, with no forgiveness so the numbers are the hits' own. */
function hitBy(r: Relation, hits: readonly HurtBy[], s = scoringOf({ forgiveness: 0, gratitude: 0 })): Relation {
  return hits.reduce((now, hit) => withHit(now, hit, hit.at, s).relation, r);
}

const hurtLines = (r: Relation) => r.ledger.filter((e) => e.kind === "hurt").map((e) => [e.delta, e.why, e.at]);

test("a hit costs two points per health point it took, and the points join the grudge", () => {
  for (const [lost, cost] of [[1, -2], [7, -14], [21, -42]] as const) {
    const { relation, delta } = withHit(at(0), blow(lost), t0, scoringOf());
    assert.deepEqual([delta, relation.score, relation.grudge, hurtLines(relation)], [cost, cost, -cost, [[cost, "hit you", t0]]], `lost ${lost}`);
  }
  assert.equal(withHit(at(0), blow(1), t0, scoringOf({ sensitivity: 3 })).delta, -6);
  assert.equal(withHit(at(0), blow(0.5), t0, scoringOf()).delta, -1, "half a heart still counts");
});

test("two hits 1 ms apart both score and make one ledger line", () => {
  const r = hitBy(at(0), [blow(7, t0), blow(7, t0 + 1)]);
  assert.deepEqual([r.score, r.grudge, hurtLines(r), r.lastHurt, r.hitTimes], [-28, 28, [[-28, "hit you", t0 + 1]], t0 + 1, [t0, t0 + 1]]);
});

test("hits merge into one line 59 999 ms apart, not 60 000 ms apart, and the line's time moves with each", () => {
  const near = hitBy(at(0), [blow(1, t0), blow(1, t0 + 59_999), blow(1, t0 + 119_998)]);
  assert.deepEqual(hurtLines(near), [[-6, "hit you", t0 + 119_998]]);
  const far = hitBy(at(0), [blow(1, t0), blow(1, t0 + 60_000)]);
  assert.deepEqual(hurtLines(far), [[-2, "hit you", t0], [-2, "hit you", t0 + 60_000]]);
});

test("ten merged hits leave an earlier trade line in the ledger", () => {
  const traded = withScoreEvent(at(0), { kind: "trade_done", why: "paid" }, t0, scoringOf());
  const r = hitBy(traded, Array.from({ length: 10 }, (_, i) => blow(1, t0 + 1_000 * (i + 1))));
  assert.deepEqual(r.ledger.map((e) => [e.kind, e.delta]), [["trade_done", 8], ["hurt", -20]]);
});

test("another event between two hits starts a new line", () => {
  const traded = withScoreEvent(hitBy(at(0), [blow(1, t0)]), { kind: "trade_done", why: "paid" }, t0 + 1_000, scoringOf());
  assert.deepEqual(hitBy(traded, [blow(1, t0 + 2_000)]).ledger.map((e) => e.kind), ["hurt", "trade_done", "hurt"]);
});

test("an arrow reads 'shot you'; a line of a shot and a blow reads 'hit you'", () => {
  const shot = blow(1, t0, { direct: "arrow", kind: "arrow" });
  assert.deepEqual(hurtLines(hitBy(at(0), [shot, { ...shot, at: t0 + 1 }])), [[-4, "shot you", t0 + 1]]);
  assert.deepEqual(hurtLines(hitBy(at(0), [shot, blow(1, t0 + 1)])), [[-4, "hit you", t0 + 1]]);
});

test("a hit dated before the line's time merges without moving the line back", () => {
  assert.deepEqual(hurtLines(hitBy(at(0), [blow(1, t0 + 5), blow(1, t0)])), [[-4, "hit you", t0 + 5]]);
});

test("a thorns hit is no hit: nothing changes", () => {
  const r = at(10);
  const { relation, delta } = withHit(r, blow(3, t0, { kind: "thorns" }), t0, scoringOf());
  assert.equal(relation, r);
  assert.equal(delta, 0);
});

test("a hit that took no health, or with none reported, costs nothing and adds no line but still counts", () => {
  for (const lost of [0, undefined]) {
    const { relation, delta } = withHit(at(0), blow(lost), t0, scoringOf());
    assert.ok(Object.is(delta, 0), "no negative zero");
    assert.deepEqual([relation.score, relation.grudge, relation.ledger, relation.hitTimes, relation.lastHurt], [0, 0, [], [t0], t0]);
  }
});

test("a hit drifts the score first, and only what the floor lets through is applied and owed", () => {
  const { relation, delta } = withHit(at(-95), blow(7), t0, scoringOf());
  assert.deepEqual([delta, relation.score, relation.grudge], [-5, -100, 5]);
  const later = withHit(at(-40), blow(1, t0 + 4 * H), t0 + 4 * H, scoringOf());
  assert.deepEqual([later.delta, later.relation.score], [-2, -22]);
});

test("a hit of someone I struck first in the last 5 min costs half", () => {
  const struck = { ...at(0), struckAt: t0 };
  const cost = (hitAt: number) => withHit(struck, blow(7, hitAt), hitAt, scoringOf()).delta;
  assert.deepEqual([cost(t0), cost(t0 + 5 * MIN), cost(t0 + 5 * MIN + 1), cost(t0 - 1)], [-7, -7, -14, -14]);
  assert.equal(withHit(struck, blow(1.5), t0, scoringOf()).delta, -2, "2 x 1.5 x 0.5 = 1.5 rounds to 2");
});

test("hits are counted over the last 10 minutes of their own times", () => {
  const s = scoringOf({ forgiveness: 0, gratitude: 0 });
  const r = hitBy(at(0), [blow(1, t0), blow(1, t0 + 9 * MIN), blow(1, t0 + 18 * MIN)]);
  assert.equal(hitCount(r, t0 + 18 * MIN, s), 2);
  const one = hitBy(at(0), [blow(1, t0)]);
  assert.deepEqual([hitCount(one, t0 + 10 * MIN, s), hitCount(one, t0 + 10 * MIN + 1, s)], [1, 0]);
  const pruned = hitBy(one, [blow(1, t0 + 10 * MIN + 1)]);
  assert.deepEqual(pruned.hitTimes, [t0 + 10 * MIN + 1], "a hit outside the window is dropped when the next is written");
});

test("the note keeps the last 50 hit times", () => {
  const r = hitBy(at(0), Array.from({ length: 51 }, (_, i) => blow(0, t0 + i)));
  assert.deepEqual([r.hitTimes.length, r.hitTimes[0], r.hitTimes.at(-1)], [50, t0 + 1, t0 + 50]);
});

const hurtAt = (partner: string, lastHurt: number | null): Relation => ({ ...at(0), partner, lastHurt });

test("the killer is the partner whose hit is the latest within 5 s before the death", () => {
  const s = scoringOf();
  const death = t0 + MIN;
  assert.equal(killerOf([hurtAt("Theo", death - 5_000)], death, s), "Theo");
  assert.equal(killerOf([hurtAt("Theo", death - 5_001)], death, s), null);
  assert.equal(killerOf([hurtAt("Theo", death)], death, s), "Theo");
  assert.equal(killerOf([hurtAt("Theo", death + 1)], death, s), null, "a hit after the death did not kill");
  assert.equal(killerOf([hurtAt("Theo", death - 100), hurtAt("Ayla", death - 40), hurtAt("Vex", death - 70)], death, s), "Ayla");
  assert.equal(killerOf([hurtAt("Theo", null)], death, s), null, "never hit");
  assert.equal(killerOf([], death, s), null);
});

test("a kill costs 30 times sensitivity, half when I struck first, and joins the grudge and the ledger", () => {
  const { relation, delta } = withKill(at(0), t0, scoringOf());
  assert.deepEqual([delta, relation.score, relation.grudge, relation.ledger], [-30, -30, 30, [{ kind: "killed", delta: -30, why: "killed you", at: t0 }]]);
  assert.equal(withKill(at(0), t0, scoringOf({ sensitivity: 1.5 })).delta, -45);
  const struck = { ...at(0), struckAt: t0 };
  assert.deepEqual([withKill(struck, t0 + 5 * MIN, scoringOf()).delta, withKill(struck, t0 + 5 * MIN + 1, scoringOf()).delta], [-15, -30]);
});

test("a kill at the floor applies nothing, owes nothing more and is still remembered", () => {
  const { relation, delta } = withKill({ ...at(-100), grudge: 33 }, t0, scoringOf());
  assert.ok(Object.is(delta, 0), "no negative zero");
  assert.deepEqual([relation.score, relation.grudge, relation.ledger.map((e) => [e.kind, e.delta])], [-100, 33, [["killed", 0]]]);
});

test("a settle gives half of what was owed back, rounded, never past dislike, and empties that much of the grudge", () => {
  // score, grudge, owed (the grudge when the fight ended) -> delta, score, grudge
  for (const [score, grudge, owed, expected] of [[-70, 35, 35, [18, -52, 0]], [-25, 70, 70, [5, -20, 0]], [-70, 50, 35, [18, -52, 15]], [-70, 20, 35, [10, -60, 0]]] as const) {
    const { relation, delta } = withSettle({ ...at(score), grudge }, t0, scoringOf(), owed);
    assert.deepEqual([delta, relation.score, relation.grudge], expected, `${score}, ${grudge} owing ${owed}`);
    assert.deepEqual(relation.ledger, [{ kind: "settled", delta, why: "got back at them", at: t0 }]);
  }
});

test("a settle drifts the score first", () => {
  const { relation, delta } = withSettle({ ...at(-60), grudge: 40 }, t0 + 4 * H, scoringOf());
  assert.deepEqual([delta, relation.score], [20, -20]);
});

test("I struck first when their last hit is older than 5 min, or there was none", () => {
  const s = scoringOf();
  const struckAt = (r: Relation) => withStrike(r, t0 + 10 * MIN, s).struckAt;
  assert.equal(struckAt(at(0)), t0 + 10 * MIN);
  assert.equal(struckAt({ ...at(0), lastHurt: t0 + 5 * MIN }), null, "their hit is exactly 5 min old: I answer it");
  assert.equal(struckAt({ ...at(0), lastHurt: t0 + 5 * MIN - 1 }), t0 + 10 * MIN);
  const answering = { ...at(0), lastHurt: t0 + 9 * MIN, struckAt: t0 };
  assert.equal(withStrike(answering, t0 + 10 * MIN, s), answering, "an earlier claim of mine stands");
});

test("a hit, a kill and a settle cannot be scored as a plain event", () => {
  const r = at(5);
  for (const kind of ["hurt", "killed", "settled"] as const) assert.equal(withScoreEvent(r, { kind, why: "x" }, t0, scoringOf()), r, kind);
});

const speeds = { forgiveness: 2, gratitude: 8 };

test("forgiveness heals a score under the default opinion, gratitude one above it", () => {
  const s = scoringOf(speeds).temperament;
  assert.equal(drifted(at(-40), t0 + 4 * H, s).score, -32);
  assert.equal(drifted(at(40), t0 + 4 * H, s).score, 8);
});

test("the default opinion is the line the speed changes at, not 0", () => {
  const s = scoringOf({ ...speeds, defaultOpinion: 30 }).temperament;
  assert.equal(drifted(at(10, 30), t0 + H, s).score, 12, "below the default, though positive: forgiveness");
  assert.equal(drifted(at(50, 30), t0 + H, s).score, 42, "above the default: gratitude");
});

test("the drift stops at the default opinion, from either side", () => {
  const s = scoringOf(speeds).temperament;
  assert.equal(drifted(at(4), t0 + H, s).score, 0);
});

test("the side follows the score: a fall below the default changes the speed", () => {
  const s = scoringOf(speeds);
  assert.equal(drifted(at(5), t0 + H, s.temperament).score, 0, "above the default before the fall: gratitude");
  const hurt = withHit(at(5), blow(5), t0, s).relation;
  assert.equal(hurt.score, -5);
  assert.equal(drifted(hurt, t0 + H, s.temperament).score, -3);
});

const deltaOf = (input: ScoreInput, trustfulness: number, from = 0): number | undefined =>
  withScoreEvent(at(from), input, t0, scoringOf({ trustfulness })).ledger.at(-1)?.delta;

test("trust multiplies each gain and divides each loss, the 2 and 0.5 pairs", () => {
  assert.deepEqual([deltaOf({ kind: "trade_done", why: "x" }, 2), deltaOf({ kind: "trade_done", why: "x" }, 0.5)], [16, 4]);
  assert.deepEqual([deltaOf({ kind: "gift_received", why: "x" }, 2), deltaOf({ kind: "gift_received", why: "x" }, 0.5)], [24, 6]);
  assert.deepEqual([deltaOf({ kind: "kept_late", why: "x" }, 2), deltaOf({ kind: "kept_late", why: "x" }, 0.5)], [6, 2]);
  assert.deepEqual([deltaOf({ kind: "request_helped", why: "x" }, 2), deltaOf({ kind: "request_helped", why: "x" }, 0.5)], [12, 3]);
  assert.deepEqual([deltaOf({ kind: "promise_broken", why: "x" }, 2), deltaOf({ kind: "promise_broken", why: "x" }, 0.5)], [-10, -40]);
  assert.deepEqual([deltaOf({ kind: "request_refused", why: "x" }, 2), deltaOf({ kind: "request_refused", why: "x" }, 0.5)], [-1, -6], "-1.5 rounds to -1");
  assert.deepEqual([deltaOf({ kind: "request_ignored", why: "x" }, 2), deltaOf({ kind: "request_ignored", why: "x" }, 0.5)], [-2, -10]);
});

test("trust is applied once, after sensitivity, to the unrounded product", () => {
  const odd = scoringOf({ sensitivity: 1.4, trustfulness: 1.4 });
  assert.equal(withScoreEvent(at(0), { kind: "trade_done", why: "x" }, t0, odd).score, 16);
  assert.equal(withScoreEvent(at(0), { kind: "request_helped", why: "x" }, t0, odd).score, 12);
  assert.equal(withHit(at(0), blow(1), t0, scoringOf({ sensitivity: 1.4, trustfulness: 2 })).delta, -1);
});

test("trust scales a nudge by its own sign, after the nudge limit", () => {
  const nudge = (nudgeValue: number, trustfulness: number) => deltaOf({ kind: "nudge", nudge: nudgeValue, why: "x" }, trustfulness);
  assert.deepEqual([nudge(6, 2), nudge(6, 0.5)], [12, 3]);
  assert.deepEqual([nudge(-6, 2), nudge(-6, 0.5)], [-3, -12]);
  assert.equal(nudge(40, 2), 20, "the limit of 10 first, then times 2");
});

test("trust divides a hit and a kill", () => {
  const hitDelta = (trustfulness: number) => withHit(at(0), blow(5), t0, scoringOf({ trustfulness })).delta;
  assert.deepEqual([hitDelta(2), hitDelta(0.5)], [-5, -20]);
  assert.deepEqual([withKill(at(0), t0, scoringOf({ trustfulness: 2 })).delta, withKill(at(0), t0, scoringOf({ trustfulness: 0.5 })).delta], [-15, -60]);
});

test("a hit inside the struck-first window halves, then divides", () => {
  const struck = { ...at(0), struckAt: t0 };
  const hitDelta = (trustfulness: number) => withHit(struck, blow(5), t0, scoringOf({ trustfulness })).delta;
  assert.deepEqual([hitDelta(2), hitDelta(0.5)], [-3, -10]);
});

// Plan 2026-12-23-relation-score-range-a6 Task 25 (review slice1 S1): their hit that came before my strike, inside the window, struck first.
test("a hit of theirs before my strike, inside the window, is their first strike: my claim goes", () => {
  const s = scoringOf();
  const claimed = withStrike(at(0), t0 + 400, s);
  const first = withHit(claimed, blow(7, t0), t0 + 500, s);
  assert.deepEqual([first.delta, first.relation.struckAt], [-14, null]);
  assert.equal(withHit(first.relation, blow(7, t0 + 1_000), t0 + 1_500, s).delta, -14, "a later hit of theirs is not halved");
});

test("their hit clears my claim only from 5 min before it: exactly 5 min does, 5 min and 1 ms does not", () => {
  const s = scoringOf();
  const claimed = { ...at(0), struckAt: t0 + 10 * MIN };
  const claimAfter = (hitAt: number) => withHit(claimed, blow(1, hitAt), t0 + 10 * MIN, s).relation.struckAt;
  assert.deepEqual([claimAfter(t0 + 5 * MIN), claimAfter(t0 + 5 * MIN - 1)], [null, t0 + 10 * MIN]);
  assert.equal(claimAfter(t0 + 10 * MIN), t0 + 10 * MIN, "their hit at the time of my strike answers it: the claim stays");
});

test("their hit before my newest claim keeps the claim before it when that one answers the hit", () => {
  const s = scoringOf();
  const newest = { ...at(0), struckAt: t0 + 4 * MIN };
  const answered = withHit(newest, blow(7, t0 + 4 * MIN - 1_000), t0 + 4 * MIN + 500, s, t0);
  assert.deepEqual([answered.delta, answered.relation.struckAt], [-7, t0], "the first claim answers their hit: half of 14");
  const older = withHit(newest, blow(7, t0 + 4 * MIN - 1_000), t0 + 4 * MIN + 500, s, t0 - 2 * MIN);
  assert.deepEqual([older.delta, older.relation.struckAt], [-14, null], "a claim 6 min before their hit is outside the window: it answers nothing, my claim goes");
});

test("trust with sensitivity 2: a gift 48, a broken promise -20, a hit -10", () => {
  const s = scoringOf({ sensitivity: 2, trustfulness: 2 });
  assert.equal(withScoreEvent(at(0), { kind: "gift_received", why: "x" }, t0, s).score, 48);
  assert.equal(withScoreEvent(at(0), { kind: "promise_broken", why: "x" }, t0, s).score, -20);
  assert.equal(withHit(at(0), blow(5), t0, s).delta, -10);
});

test("a late payment at trust 2 takes back the penalty as applied, not multiplied again", () => {
  const s = scoringOf({ trustfulness: 2 });
  const broken = withScoreEvent(at(0), { kind: "promise_broken", why: "x", tradeId: "t1" }, t0, s);
  assert.equal(broken.ledger.at(-1)?.delta, -10);
  const paid = withScoreEvent(broken, { kind: "kept_late", why: "y", tradeId: "t1" }, t0, s);
  assert.equal(paid.ledger.at(-1)?.delta, 16, "6 scaled, plus the 10 taken back");
});

test("the floor holds at trust 0.5 and sensitivity 2: a kill from 0 is -100", () => {
  const { relation, delta } = withKill(at(0), t0, scoringOf({ sensitivity: 2, trustfulness: 0.5 }));
  assert.deepEqual([relation.score, delta], [-100, -100]);
});

test("the revenge refund and the drift are not scaled by trust", () => {
  const settle = (trustfulness: number) => {
    const hurt = withHit(at(-40), blow(10), t0, scoringOf({ trustfulness })).relation;
    const { relation, delta } = withSettle(hurt, t0, scoringOf({ trustfulness }));
    return [hurt.score, hurt.grudge, delta, relation.score];
  };
  assert.deepEqual(settle(2), [-50, 10, 5, -45]);
  assert.deepEqual(settle(0.5), [-80, 40, 20, -60]);
  for (const trustfulness of [0.5, 1, 2]) assert.equal(drifted(at(-40), t0 + 2 * H, scoringOf({ forgiveness: 5, trustfulness }).temperament).score, -30, `trust ${trustfulness}`);
});

// Asking costs (plan 2026-12-23-relation-score-range-a3 Task 12): an order and a stock gift cost the score, and repeats halve.
const steady = scoringOf({ forgiveness: 0, gratitude: 0 });
const order: ScoreInput = { kind: "order_followed", why: "x" };
const helped: ScoreInput = { kind: "request_helped", why: "x" };
const stock = (share: number): ScoreInput => ({ kind: "stock_given", why: "x", share });

/** The score move of each of `count` events of `input` from a neutral record, one a minute (no drift, so moves are whole). */
function movesOf(input: ScoreInput, count: number, s: Scoring = steady): number[] {
  let r = at(0);
  return Array.from({ length: count }, (_, i) => {
    const before = r.score;
    r = withScoreEvent(r, input, t0 + i * MIN, s);
    return r.score - before;
  });
}

test("an order costs 2, then 1, then nothing inside the repeat window; a cost that applies 0 adds no ledger line", () => {
  assert.deepEqual(movesOf(order, 4), [-2, -1, 0, 0]);
  assert.deepEqual(withScoreEvent(at(-100), order, t0, steady).ledger, []);
});

test("a stock gift costs by its share: 0.1 gives -1, 0.25 and 0.5 give -2, 1 gives -4; a share past 0..1 is held there; without a finite share nothing", () => {
  assert.deepEqual([0.1, 0.25, 0.5, 1, 1.5, -1].map((share) => movesOf(stock(share), 1)[0]), [-1, -2, -2, -4, -4, -1]);
  const r = at(0);
  assert.equal(withScoreEvent(r, { kind: "stock_given", why: "x" }, t0, steady), r);
  for (const share of [Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(withScoreEvent(r, stock(share), t0, steady), r);
});

test("trustfulness scales the two costs as it scales a gain: an order gives -1 and a stock gift at share 0.5 gives -1 and -2 at 0.5 and 0.7", () => {
  const trusting = (trustfulness: number) => scoringOf({ forgiveness: 0, gratitude: 0, trustfulness });
  assert.deepEqual([0.5, 0.7].map((trustfulness) => movesOf(order, 1, trusting(trustfulness))[0]), [-1, -1]);
  assert.deepEqual([0.5, 0.7].map((trustfulness) => movesOf(stock(0.5), 1, trusting(trustfulness))[0]), [-1, -2]);
});

test("for every trustfulness word, a help, an order and a stock gift of the same repeat number sum to at least 0, above 0 at repeat 0", () => {
  for (const { number: trustfulness } of Object.values(WORD_SETTINGS.trustfulness.words)) {
    const s = scoringOf({ forgiveness: 0, gratitude: 0, sensitivity: 1, trustfulness });
    assert.ok(movesOf(order, 1, s)[0] < 0 && movesOf(stock(0.5), 1, s)[0] < 0, `trust ${trustfulness}: both costs apply`);
    for (let n = 0; n <= 4; n += 1) {
      const sum = movesOf(helped, n + 1, s)[n] + movesOf(order, n + 1, s)[n] + movesOf(stock(0.5), n + 1, s)[n];
      assert.ok(sum >= 0, `trust ${trustfulness}, repeat ${n}: ${sum}`);
      if (n === 0) assert.ok(sum > 0, `trust ${trustfulness} at repeat 0: ${sum}`);
    }
  }
});

test("two orders leave one order_followed line; a third applies 0 and adds none; a stock gift replaces the older stock line; a promise_broken line stays; a late payment still takes its broken promise back", () => {
  let r = withScoreEvent(at(0), { kind: "promise_broken", why: "x", tradeId: "T1" }, t0, steady);
  r = withScoreEvent(r, order, t0 + MIN, steady);
  r = withScoreEvent(r, order, t0 + 2 * MIN, steady);
  assert.deepEqual(r.ledger.filter((e) => e.kind === "order_followed").map((e) => e.delta), [-1]);
  r = withScoreEvent(r, order, t0 + 3 * MIN, steady);
  assert.deepEqual(r.ledger.map((e) => e.kind), ["promise_broken", "order_followed"]);
  r = withScoreEvent(r, stock(0.5), t0 + 4 * MIN, steady);
  r = withScoreEvent(r, stock(1), t0 + 5 * MIN, steady);
  // The second stock gift is a repeat inside the window: -4 halved once, to -2, and it replaces the first line.
  assert.deepEqual(r.ledger.filter((e) => e.kind === "stock_given").map((e) => e.delta), [-2]);
  assert.ok(r.ledger.some((e) => e.kind === "promise_broken"));
  const paid = withScoreEvent(r, { kind: "kept_late", why: "x", tradeId: "T1" }, t0 + 3 * MIN, steady);
  assert.equal(paid.ledger.at(-1)?.delta, 23);
});
