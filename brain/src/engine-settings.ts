// The fixed engine values (work-loop and chat budgets, activity pulls, digging straight down, the stance a character starts on, the goal-call cap, the food reserve, the light block, chat flood, safety share, conversation, trading and relationship settings): one object every character reads.
import { z } from "zod";
import { BOLDNESS_SETTING } from "../../src/world/risk-score.ts";

/**
 * The engine values every character runs on: a persona file sets none of them (it may repeat some as they are:
 * `persona.ts`); the process may set the goal-call cap (plans 2026-12-22-persona-engine-settings and
 * 2026-12-22-persona-older-settings).
 */

/** Hunger points of food carried that count as enough for now: a full bar. (unverified: an estimate of a Minecraft day's needs for a working player; the model sees the numbers and decides.) The food reserve of every character (plan 2026-12-22-persona-second-cut Task 4). */
export const ENOUGH_FOOD_POINTS = 20;

/** One word of a persona setting: the number it stands for and the phrase it prints as a trait (null: the default word, nothing). */
export type TraitWord = { readonly number: number; readonly phrase: string | null };

/** A persona setting's words: its default word, its bounds (a whole number when `whole`) and each word's entry. */
export type WordSetting = { readonly byDefault: string; readonly min: number; readonly max: number; readonly whole?: true; readonly words: Readonly<Record<string, TraitWord>> };

/**
 * The one place of each setting's words (spec 2026-12-23-temperament-words sections 1 and 5): a new word is one entry.
 * The key order is the order on the `Traits:` line. `boldness`'s entries are in `src/world/risk-score.ts` (`src/` does not import `brain/`).
 */
export const WORD_SETTINGS = {
  boldness: BOLDNESS_SETTING,
  trustfulness: {
    byDefault: "measured", min: 0.2, max: 3,
    words: {
      suspicious: { number: 0.5, phrase: "suspicious of others" },
      wary: { number: 0.7, phrase: "slow to trust" },
      measured: { number: 1, phrase: null },
      trusting: { number: 1.4, phrase: "quick to trust" },
      naive: { number: 2, phrase: "trusts far too easily" },
    },
  },
  sensitivity: {
    byDefault: "even", min: 0.2, max: 3,
    words: {
      stoic: { number: 0.5, phrase: "shrugs things off" },
      calm: { number: 0.7, phrase: "keeps a cool head" },
      even: { number: 1, phrase: null },
      sensitive: { number: 1.4, phrase: "feels things keenly" },
      intense: { number: 2, phrase: "takes everything to heart" },
    },
  },
  forgiveness: {
    byDefault: "tolerant", min: 0, max: 50,
    words: {
      unforgiving: { number: 2, phrase: "takes a very long time to forgive a wrong" },
      resentful: { number: 3, phrase: "slow to forgive a wrong" },
      tolerant: { number: 5, phrase: null },
      forgiving: { number: 8, phrase: "soon forgives a wrong" },
      carefree: { number: 12, phrase: "forgives a wrong almost at once" },
    },
  },
  gratitude: {
    byDefault: "appreciative", min: 0, max: 50,
    words: {
      ungrateful: { number: 12, phrase: "forgets a kindness almost at once" },
      forgetful: { number: 8, phrase: "soon forgets a kindness" },
      appreciative: { number: 5, phrase: null },
      grateful: { number: 3, phrase: "long remembers a kindness" },
      devoted: { number: 2, phrase: "remembers a kindness for a very long time" },
    },
  },
  defaultOpinion: {
    byDefault: "neutral", min: -100, max: 100, whole: true,
    words: {
      enemy: { number: -70, phrase: "treats a stranger as an enemy" },
      dislike: { number: -30, phrase: "dislikes strangers" },
      neutral: { number: 0, phrase: null },
      like: { number: 30, phrase: "likes a stranger from the start" },
      friend: { number: 70, phrase: "sees a stranger as a friend" },
    },
  },
  sociability: {
    byDefault: "approachable", min: 0, max: 1,
    words: {
      solitary: { number: 0.05, phrase: "keeps to oneself" },
      reserved: { number: 0.15, phrase: "reserved" },
      approachable: { number: 0.3, phrase: null },
      talkative: { number: 0.5, phrase: "talkative" },
      gregarious: { number: 0.75, phrase: "loves company" },
    },
  },
} as const satisfies Record<string, WordSetting>;

/** The longest window an untrusted speaker's gives are counted over: a day; the tally forgets anything older. */
export const UNTRUSTED_WINDOW_MAX_MINUTES = 1_440;

/** The points one kind of relations event moves a score by: a whole number, -100 to 100. */
const scoreAmount = (fallback: number) => z.number().int().min(-100).max(100).default(fallback);

/** A feeling's pull in the activity draw: 0 (never) to 10. */
const feelingMultiplier = (fallback: number) => z.number().min(0).max(10).default(fallback);

/** The fixed engine settings: the work-loop and chat budgets, the activity pulls, digging straight down, the combat stance a character starts on, the goal-call cap, the food reserve (`ENOUGH_FOOD_POINTS`, outside this object), the light block, and chat, safety, conversation and relations, each with the bounds and defaults they have always had. */
export const engineSettingsSchema = z.strictObject({
  /** Sign line width in characters: the same sign for every character (15 is the owner's value; spec 2026-11-15-p4-21-signs). */
  signLineChars: z.number().int().min(5).max(45).default(15),
  /** Steps one objective may take before the character gives it up. */
  maxStepsPerObjective: z.number().int().min(1).max(500).default(40),
  /** The same step ending the same way this many times in a row means it is going nowhere: it gives the objective up. */
  maxSameStepInARow: z.number().int().min(2).max(50).default(3),
  /**
   * One skill failing this many times in a row, whatever its input, means it is going round in circles (live
   * 2026-10-07: explore failed in every direction in turn for 12 minutes): it gives the objective up.
   */
  maxSkillFailuresInARow: z.number().int().min(2).max(50).default(6),
  /** After a "stop", how long it rests before going back to its own goal. */
  restAfterStopSeconds: z.number().int().min(0).max(3_600).default(60),
  /** Working on an order, at most one line about what it does now every this many seconds (0: at each change); a fact that asks something of a player is said at once. */
  narrateEverySeconds: z.number().int().min(0).max(3_600).default(30),
  /**
   * Lines from one player less than this many ms apart are read together as one message and get one answer (spec
   * 2026-10-09-chat-handling); 0 reads every line alone. Every reply waits at least this long after the last line.
   */
  chatBurstMs: z.number().int().min(0).max(10_000).default(1_500),
  /** Model calls a minute for each character's own goal; orders and chat are never held back. The process may set it (`--goal-calls-per-minute`, `brain-args.ts`). */
  goalCallsPerMinute: z.number().int().min(1).max(120).default(6),
  /** Players never dig the block under their feet: routes then descend by staircase (runtime survival policy). */
  digStraightDown: z.boolean().default(false),
  /** The block `light_zone` places when the step names none, and the one the caring hint offers to craft (owner 2026-12-22: the base torch; a house style gets its own field the day one needs another lamp). */
  light: z.strictObject({ block: z.string().default("torch") }).prefault({}),
  /** The combat stance every character starts on; in game it picks among the three built-in stances (`combat_stance`). */
  combatStance: z.string().default("balanced"),
  /**
   * How strongly each feeling pulls when it picks its own objective (spec 2026-10-09-activity-draw): the chance of an
   * activity is its feeling's multiplier over the sum of them all. Never 0 by default, since a character does a hated
   * thing sometimes. Defaults are the owner's pick, 2026-10-09.
   */
  feelingMultipliers: z.strictObject({
    loves: feelingMultiplier(2),
    likes: feelingMultiplier(1.5),
    neutral: feelingMultiplier(1),
    dislikes: feelingMultiplier(0.6),
    hates: feelingMultiplier(0.3),
  }).prefault({}),
  /** Bounds a player's chat flood puts on what the chat tier reads (spec 2026-11-18-chat-flood-bounds D1, D4). */
  chat: z.strictObject({
    /** A waiting message holds at most this many lines; older ones are left out and counted. */
    burstMaxLines: z.number().int().min(1).max(100).default(8),
    /** ... and at most this many characters (lines joined with a space). */
    burstMaxChars: z.number().int().min(50).max(10_000).default(1_000),
    /** A message is ready this many seconds after its first line, however fast the lines keep coming. */
    burstMaxSeconds: z.number().int().min(1).max(120).default(8),
    /** The most requests (orders on its stack, later ones included) it holds for one player at a time. */
    openOrdersPerRequester: z.number().int().min(1).max(20).default(3),
  }).prefault({}),
  /** The window of an untrusted speaker's orders that give or drop items (spec 2026-11-18-destructive-order-checks A); the share it may take is set by its score (`orderShare`). */
  safety: z.strictObject({
    untrustedWindowMinutes: z.number().int().min(1).max(UNTRUSTED_WINDOW_MAX_MINUTES).default(30),
  }).prefault({}),
  /** Conversations with the characters and players in talk range (spec 2026-10-18-conversations-design). */
  conversation: z.strictObject({
    /** Seconds between two checks for an opening. */
    checkEverySeconds: z.number().int().min(1).max(3_600).default(30),
    /** After a conversation, minutes before the same pair may open another by chance. */
    pairCooldownMinutes: z.number().min(0).max(1_440).default(10),
    /** Lines (all members) after which the conversation is wound up. */
    maxLines: z.number().int().min(2).max(500).default(24),
    /** Minutes after which the conversation is wound up. */
    maxMinutes: z.number().min(1).max(240).default(6),
    /** A member out of talk range this long leaves the conversation. */
    outOfRangeSeconds: z.number().int().min(1).max(3_600).default(20),
    /** No line from anyone this long ends the conversation. */
    silenceSeconds: z.number().int().min(1).max(3_600).default(60),
    /** In a group, a line naming nobody is answered after a random wait between these two ms values. */
    groupReplyJitterMs: z.tuple([z.number().int().min(0).max(30_000), z.number().int().min(0).max(30_000)])
      .refine(([from, to]) => from <= to, "the first value must not exceed the second").default([1_000, 4_000]),
    /** A conversation opens between characters at most this many blocks apart (Manhattan). */
    openingDistance: z.number().int().min(1).max(512).default(16),
    /** Vanilla servers (no localized chat): the distance a member may stay at (Manhattan). */
    stayingDistance: z.number().int().min(1).max(512).default(32),
    /** The most lines of one conversation its gist reads (its last ones when it ran longer). */
    gistLines: z.number().int().min(12).max(200).default(60),
  }).prefault({}),
  /** Relationship records and trading between characters (spec 2026-10-19-relations-trading-design). */
  relations: z.strictObject({
    enabled: z.boolean().default(true),
    /** Minutes after I hand my side over before an unpaid trade is broken. */
    payBackMinutes: z.number().positive().max(1_440).default(10),
    /** Minutes before an unanswered proposal is cancelled, and before "nobody has given yet" is told. */
    startMinutes: z.number().positive().max(1_440).default(3),
    /** A gain in the inventory may come from a partner at most this many blocks away (Manhattan). */
    handoffDistance: z.number().int().min(1).max(64).default(4),
    /** Minutes after which what a partner said it has or needs is forgotten. */
    offersForgetMinutes: z.number().positive().max(10_080).default(60),
    /** Trades open at once, one per partner. */
    maxOpenTrades: z.number().int().min(1).max(20).default(3),
    /** A trade partner counts only when seen and at most this many blocks away (Manhattan). */
    tradeReach: z.number().int().min(1).max(256).default(32),
    /** A trade partner is sought (drawn, planned, walked to or called) when seen and at most this many blocks away (Manhattan): the Localized Chat talk range, so a partner who hears the bot counts. The hand-over terms keep `tradeReach`. */
    seekReach: z.number().int().min(1).max(256).default(64),
    /** Whether an order is taken is a roll on the speaker's score (owner 2026-10-31): the chance is 0 at `zeroAt`, `chanceAtZero` at 0 and 100 % at `fullAt`, in straight lines; a name in the persona's `authority` is not rolled. */
    obey: z.strictObject({
      /** The score at which the chance of taking an order is 0 (-100..-1); the chance rises in a straight line from there to 0. */
      zeroAt: z.number().int().min(-100).max(-1).default(-60),
      /** The chance (0..1) of taking an order at score 0. */
      chanceAtZero: z.number().min(0).max(1).default(0.7),
      /** The score at which the chance reaches 100 % (1..100); it stays at 100 % above it. */
      fullAt: z.number().int().min(1).max(100).default(100),
      /** Minutes one roll holds for a speaker. */
      moodMinutes: z.number().min(0.5).max(120).default(5),
      /** A score move of at least this many points since the roll rolls again. */
      rerollOnChange: z.number().int().min(1).max(100).default(10),
    }).prefault({}),
    /** The one-way score of each partner, -100..100: what moves it and by how much. */
    score: z.strictObject({
      amounts: z.strictObject({
        tradeDone: scoreAmount(8), keptLate: scoreAmount(3), promiseBroken: scoreAmount(-20), giftReceived: scoreAmount(12),
        requestHelped: scoreAmount(6), requestRefused: scoreAmount(-3), requestIgnored: scoreAmount(-5),
        /** An order taken costs this much (before the repeat halving, sensitivity and trustfulness). */
        orderFollowed: scoreAmount(-2),
        /** A stock gift costs `stockGivenLeast` at a share of 0 and `stockGivenMost` at 1, between them by the share. */
        stockGivenLeast: scoreAmount(-1), stockGivenMost: scoreAmount(-4),
      }).prefault({}),
      /** A hit, a kill and their settling: the score goes with the health taken, not with a count of hits. */
      hit: z.strictObject({
        /** Points one health point taken costs (before trustfulness and sensitivity). */
        pointsPerHealth: z.number().min(0).max(20).default(2),
        /** Points my death by their hand costs on top of the health (before trustfulness and sensitivity). */
        killPoints: z.number().int().min(0).max(100).default(30),
        /** Seconds before my death within which their last hit makes them my killer. */
        killerSeconds: z.number().min(1).max(600).default(5),
        /** Minutes back over which their hits are counted. */
        countMinutes: z.number().min(1).max(1_440).default(10),
        /** The most hit times a note keeps. */
        countKept: z.number().int().min(1).max(1_000).default(50),
        /** Hits less than this many seconds apart are one line of the ledger. */
        mergeSeconds: z.number().min(0).max(600).default(60),
        /** Minutes after I struck first during which their hits count as an answer. */
        firstStrikeMinutes: z.number().min(0).max(1_440).default(5),
        /** The share of an answering hit's cost that applies. */
        startedShare: z.number().min(0).max(1).default(0.5),
        /** The share of the grudge a revenge gives back. */
        settledShare: z.number().min(0).max(1).default(0.5),
      }).prefault({}),
      /** A trade, gift, request helped, order taken or stock given of a partner scores `share` to the power of how many of the same kind were scored in the last `minutes`. */
      repeat: z.strictObject({
        minutes: z.number().min(1).max(1_440).default(30),
        share: z.number().min(0).max(1).default(0.5),
      }).prefault({}),
      /** The largest change one conversation's nudge makes (before trustfulness and sensitivity). */
      nudgeMax: z.number().int().min(0).max(50).default(10),
      /** Events kept in a relation's ledger. */
      ledgerSize: z.number().int().min(3).max(30).default(10),
      /** Words for the score in prompts ("you dislike him"); `friend` also sets the trust checks (`orderShare`, `isFriend` in `score.ts`); `dislike` caps a settled score. */
      bands: z.strictObject({
        enemy: z.number().int().min(-100).max(100).default(-60), dislike: z.number().int().min(-100).max(100).default(-20),
        like: z.number().int().min(-100).max(100).default(20), friend: z.number().int().min(-100).max(100).default(60),
      }).refine((b) => b.enemy < b.dislike && b.dislike < b.like && b.like < b.friend, "bands must rise: enemy < dislike < like < friend").prefault({}),
      /** The share of each item kind an order may take from the stock (owner 2026-12-23): `atFriend` where the friend band starts, `atTop` at score 100, straight between, nothing below the band. */
      take: z.strictObject({
        atFriend: z.number().min(0).max(1).default(0.25), atTop: z.number().min(0).max(1).default(0.5),
      }).refine((t) => t.atFriend <= t.atTop, "take must not fall: atFriend <= atTop").prefault({}),
      /** Minutes a request waits for any answer before it counts as ignored. */
      requestAnswerMinutes: z.number().min(0.5).max(60).default(2),
    }).prefault({}),
  }).prefault({}),
});

export type EngineSettings = z.infer<typeof engineSettingsSchema>;

/** The engine values of every character: the schema's defaults, parsed once. Copy before a persona takes them (`structuredClone`). */
export const ENGINE_SETTINGS: EngineSettings = engineSettingsSchema.parse({});
