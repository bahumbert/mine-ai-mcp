import assert from "node:assert/strict";
import test from "node:test";
import { ENGINE_SETTINGS, engineSettingsSchema } from "./engine-settings.ts";

test("the fixed values are the ones every character ran on", () => {
  assert.deepEqual(ENGINE_SETTINGS, {
    combatStance: "balanced", signLineChars: 15, maxStepsPerObjective: 40, maxSameStepInARow: 3, maxSkillFailuresInARow: 6, restAfterStopSeconds: 60,
    narrateEverySeconds: 30, chatBurstMs: 1_500, goalCallsPerMinute: 6, digStraightDown: false, light: { block: "torch" },
    feelingMultipliers: { loves: 2, likes: 1.5, neutral: 1, dislikes: 0.6, hates: 0.3 },
    chat:{ burstMaxLines: 8, burstMaxChars: 1_000, burstMaxSeconds: 8, openOrdersPerRequester: 3 },
    safety: { untrustedWindowMinutes: 30 },
    conversation: {
      checkEverySeconds: 30, pairCooldownMinutes: 10, declineCooldownMinutes: 5, maxLines: 24, maxMinutes: 6, outOfRangeSeconds: 20, silenceSeconds: 60,
      groupReplyJitterMs: [1_000, 4_000], openingDistance: 16, stayingDistance: 32, gistLines: 60,
    },
    relations: {
      enabled: true, payBackMinutes: 10, startMinutes: 3, helpQuietMinutes: 15, handoffDistance: 4, offersForgetMinutes: 60, goneForGoodMinutes: 1_440, maxOpenTrades: 3,
      tradeReach: 32, seekReach: 64, chestGrantMinutes: 10,
      obey: { zeroAt: -60, chanceAtZero: 0.7, fullAt: 100, moodMinutes: 5, rerollOnChange: 10 },
      score: {
        amounts: { tradeDone: 8, keptLate: 3, promiseBroken: -20, giftReceived: 12, requestHelped: 6, requestRefused: -3, requestIgnored: -5, orderFollowed: -2, stockGivenLeast: -1, stockGivenMost: -4 }, repeat: { minutes: 30, share: 0.5 },
        hit: { pointsPerHealth: 2, killPoints: 30, killerSeconds: 5, countMinutes: 10, countKept: 50, mergeSeconds: 60, firstStrikeMinutes: 5, startedShare: 0.5, settledShare: 0.5 },
        nudgeMax: 10, ledgerSize: 10, bands: { enemy: -60, dislike: -20, like: 20, friend: 60 }, take: { atFriend: 0.25, atTop: 0.5, atMember: 1 }, requestAnswerMinutes: 2,
      },
    },
  });
});

test("the moved bounds still refuse and accept what they did", () => {
  const ok = (value: object) => engineSettingsSchema.safeParse(value).success;
  // Each budget: one below its minimum is refused, the minimum and the maximum are accepted, one above the maximum is refused.
  const bounds: [string, number, number][] = [
    ["signLineChars", 5, 45], ["maxStepsPerObjective", 1, 500], ["maxSameStepInARow", 2, 50], ["maxSkillFailuresInARow", 2, 50],
    ["restAfterStopSeconds", 0, 3_600], ["narrateEverySeconds", 0, 3_600], ["chatBurstMs", 0, 10_000],
    ["goalCallsPerMinute", 1, 120],
  ];
  assert.equal(ok({ feelingMultipliers: { hates: -0.1 } }), false, "hates -0.1 refused");
  assert.equal(ok({ feelingMultipliers: { hates: 0 } }), true, "hates 0 accepted");
  assert.equal(ok({ feelingMultipliers: { hates: 10 } }), true, "hates 10 accepted");
  assert.equal(ok({ feelingMultipliers: { hates: 10.1 } }), false, "hates 10.1 refused");
  assert.equal(ok({ feelingMultipliers: { adores: 3 } }), false, "an unknown feeling refused");
  for (const [key, min, max] of bounds) {
    assert.equal(ok({ [key]: min - 1 }), false, `${key} ${min - 1} refused`);
    assert.equal(ok({ [key]: min }), true, `${key} ${min} accepted`);
    assert.equal(ok({ [key]: max }), true, `${key} ${max} accepted`);
    assert.equal(ok({ [key]: max + 1 }), false, `${key} ${max + 1} refused`);
  }
  assert.equal(ok({ conversation: { groupReplyJitterMs: [5, 1] } }), false);
  for (const [minutes, accepted] of [[-1, false], [0, true], [1_440, true], [1_441, false]] as const) {
    assert.equal(ok({ conversation: { declineCooldownMinutes: minutes } }), accepted, `declineCooldownMinutes ${minutes}`);
  }
  assert.equal(ok({ conversation: { gistLines: 11 } }), false);
  assert.equal(ok({ conversation: { gistLines: 201 } }), false);
  assert.equal(ok({ conversation: { gistLines: 200 } }), true);
  assert.equal(ok({ relations: { payBackMinutes: 0 } }), false);
  assert.equal(ok({ relations: { payBackMinutes: 20 } }), true);
  for (const [minutes, accepted] of [[0, false], [1, true], [60, true], [61, false], [2.5, false]] as const) {
    assert.equal(ok({ relations: { chestGrantMinutes: minutes } }), accepted, `chestGrantMinutes ${minutes}`);
  }
  assert.equal(ok({ relations: { helpQuietMinutes: 0 } }), false);
  assert.equal(ok({ relations: { helpQuietMinutes: 1 } }), true);
  assert.equal(ok({ relations: { helpQuietMinutes: 60 } }), true);
  assert.equal(ok({ relations: { helpQuietMinutes: 61 } }), false);
  assert.equal(ok({ relations: { enabled: false } }), true);
  assert.equal(ok({ relations: { score: { bands: { enemy: -10, dislike: -20 } } } }), false);
  assert.equal(ok({ relations: { score: { bands: { like: 70 } } } }), false);
  assert.equal(ok({ relations: { score: { bands: { enemy: -80, dislike: -30, like: 10, friend: 50 } } } }), true);
  assert.equal(ok({ relations: { score: { take: { atFriend: 0.6, atTop: 0.5 } } } }), false, "the friend share may not be above the top share");
  assert.equal(ok({ relations: { score: { take: { atFriend: 0.2, atTop: 0.5 } } } }), true);
  assert.equal(ok({ relations: { score: { take: { atFriend: 0.5, atTop: 0.5 } } } }), true, "equal shares are allowed");
  assert.equal(ok({ relations: { score: { take: { atFriend: 0, atTop: 1 } } } }), true, "the whole 0 to 1 range is allowed");
  assert.equal(ok({ relations: { score: { take: { atFriend: -0.01 } } } }), false);
  assert.equal(ok({ relations: { score: { take: { atTop: 1.01 } } } }), false);
  assert.equal(ok({ relations: { score: { take: { atTop: 0.6, atMember: 0.5 } } } }), false, "the top share may not be above the member share");
  assert.equal(ok({ relations: { score: { take: { atTop: 0.5, atMember: 0.5 } } } }), true, "equal to the member share is allowed");
  assert.equal(ok({ relations: { score: { take: { atFriend: 0, atTop: 0, atMember: 0 } } } }), true, "a member share of 0 is allowed");
  assert.equal(ok({ relations: { score: { take: { atMember: 1.01 } } } }), false);
  assert.equal(ok({ relations: { score: { ledgerSize: 2 } } }), false);
  assert.equal(ok({ relations: { score: { amounts: { hurt: -101 } } } }), false);
  assert.equal(ok({ relations: { score: { repeat: { share: 1.5 } } } }), false);
  assert.equal(ok({ relations: { score: { repeat: { minutes: 0 } } } }), false);
  assert.equal(ok({ relations: { score: { repeat: { share: 0 } } } }), true);
  assert.equal(ok({ relations: { score: { repeat: { minutes: 1 } } } }), true);
  assert.equal(ok({ relations: { score: { repeat: { minutes: 1440 } } } }), true);
  assert.equal(ok({ relations: { score: { repeat: { minutes: 1441 } } } }), false);
  assert.equal(ok({ relations: { score: { repeat: { share: 1 } } } }), true);
  assert.equal(ok({ relations: { score: { repeat: { share: -0.1 } } } }), false);
  assert.equal(ok({ relations: { tradeReach: 256 } }), true);
  assert.equal(ok({ relations: { tradeReach: 0 } }), false);
  assert.equal(ok({ relations: { tradeReach: 257 } }), false);
  assert.equal(ok({ relations: { obey: { zeroAt: -101 } } }), false);
  assert.equal(ok({ relations: { obey: { zeroAt: 0 } } }), false);
  assert.equal(ok({ relations: { obey: { chanceAtZero: 1.5 } } }), false);
  assert.equal(ok({ relations: { obey: { fullAt: 0 } } }), false);
  assert.equal(ok({ relations: { obey: { halfAt: -4 } } }), false, "halfAt is removed");
  assert.equal(ok({ relations: { obey: { moodMinutes: 0.1 } } }), false);
  assert.equal(ok({ relations: { obey: { rerollOnChange: 0 } } }), false);
  assert.equal(ok({ relations: { obey: { zeroAt: -20, chanceAtZero: 0.5, fullAt: 50, moodMinutes: 1, rerollOnChange: 5 } } }), true);
  assert.equal(ok({ chat: { burstMaxLines: 3 } }), true);
  assert.equal(ok({ chat: { burstMaxLines: 0 } }), false);
  assert.equal(ok({ chat: { burstMaxChars: 10 } }), false);
  assert.equal(ok({ chat: { openOrdersPerRequester: 0 } }), false);
  assert.equal(ok({ safety: { untrustedWindowMinutes: 1 } }), true);
  assert.equal(ok({ safety: { untrustedWindowMinutes: 1440 } }), true);
  assert.equal(ok({ safety: { untrustedWindowMinutes: 0 } }), false);
  assert.equal(ok({ safety: { untrustedWindowMinutes: 1441 } }), false);
  assert.equal(ok({ safety: { untrustedWindowMinutes: 1.5 } }), false);
});
