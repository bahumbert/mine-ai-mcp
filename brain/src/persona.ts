// check-reads: brain/src/persona-texts/family-safe.txt
// check-reads: brain/src/persona-texts/family-safe-request.txt
/// <reference path="./text-import.d.ts" />
import familySafeText from "./persona-texts/family-safe.txt" with { type: "text" };
import familySafeRequestText from "./persona-texts/family-safe-request.txt" with { type: "text" };
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { SKILL_NAMES, type SkillName } from "./actions.ts";
import { ACTIVITIES, NEUTRAL_ACTIVITIES, type Activity } from "./activities.ts";
import { BOLDNESS_SETTING } from "../../src/world/risk-score.ts";
import { ENGINE_SETTINGS, ENOUGH_FOOD_POINTS, type EngineSettings } from "./engine-settings.ts";
import { WORD_SETTINGS, type WordSetting } from "./persona-words.ts";
import { STYLES } from "./building/styles.ts";
export { BOLDNESS, type Boldness } from "../../src/world/risk-score.ts";
export { UNTRUSTED_WINDOW_MAX_MINUTES } from "./engine-settings.ts";

/** How an agent relates to players by default (ADR-005: later a per-relation value, one global stance for now). */
export const STANCES = ["companion", "neutral", "rival"] as const;
export type Stance = (typeof STANCES)[number];

/** How a character feels about activities, strongest liking first (ADR-015). */
export const FEELINGS = ["loves", "likes", "dislikes", "hates"] as const;
export type Feeling = (typeof FEELINGS)[number];

/** A character's feelings; old single-word values are normalized to lists. */
const preferenceLevel = z.union([z.enum(ACTIVITIES), z.array(z.enum(ACTIVITIES)).max(3)])
  .transform((value) => typeof value === "string" ? [value] : value);

export const preferencesSchema = z.strictObject({
  loves: preferenceLevel,
  likes: preferenceLevel,
  dislikes: preferenceLevel,
  hates: preferenceLevel,
}).superRefine((preferences, context) => {
  const all = FEELINGS.flatMap((feeling) => preferences[feeling]);
  const seen = new Set<Activity>();
  for (const activity of all) {
    if (seen.has(activity)) context.addIssue({ code: "custom", message: `an activity stands in one feeling only: ${activity}` });
    seen.add(activity);
  }
  if (all.length > 8) context.addIssue({ code: "custom", message: "at most 8 activities across the four feelings" });
  if (all.some((activity) => NEUTRAL_ACTIVITIES.has(activity))) context.addIssue({ code: "custom", message: "travelling and sheltering are nobody's love or hate: name another activity" });
});

export type PersonaPreferences = Readonly<Record<Feeling, readonly Activity[]>>;
export type Preferences = PersonaPreferences;
export type PreferenceInput = Readonly<Record<Feeling, Activity | readonly Activity[]>>;

/** A persona file's `preferences`: four empty feelings are no preferences. */
export const personaPreferencesSchema = preferencesSchema.optional().transform((preferences): PersonaPreferences | undefined =>
  preferences !== undefined && FEELINGS.some((feeling) => preferences[feeling].length > 0) ? preferences : undefined);

/** The journal keeps every non-empty feeling as a list. */
export function journalPreferences(preferences: Preferences | undefined): Readonly<Partial<Record<Feeling, readonly Activity[]>>> | null {
  if (preferences === undefined) return null;
  return Object.fromEntries(FEELINGS.flatMap((feeling) =>
    preferences[feeling].length === 0 ? [] : [[feeling, preferences[feeling]]],
  ));
}

/** The LLM tiers of a mind (ADR-008). */
export const TIERS = ["chat", "action", "planner"] as const;
export type Tier = (typeof TIERS)[number];

/** A Minecraft username: 3 to 16 letters, digits or `_`. */
const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/u;

/** Words the chat tier's reading uses for no particular player: never a persona's username. */
export const ADDRESSEE_WORDS: readonly string[] = ["everyone", "unclear", "you"];
/** The name the server console's lines are spoken under; a persona may list it in `authority`, never take it. */
export const CONSOLE_NAME = "Server";

/** The work-loop and chat budgets that became fixed values (`engine-settings.ts`): a file that still names one is refused. */
type FixedSettingName = "signLineChars" | "maxStepsPerObjective" | "maxSameStepInARow" | "maxSkillFailuresInARow" | "restAfterStopSeconds" | "narrateEverySeconds" | "chatBurstMs";

/** A setting that became a fixed value: a file that still names it is refused with the reason. */
const fixedNow = (key: FixedSettingName) =>
  z.never({ error: `${key} is fixed at ${ENGINE_SETTINGS[key]} for every character now: delete the line` }).optional();

/** A setting that became a fixed value: a file may repeat the fixed value; any other is refused with the reason. */
const repeatedOnly = <T extends number | boolean | string>(value: T, error: string) => z.literal(value, { error }).optional();

/** A feeling's multiplier became a fixed value: the file may repeat it (`engine-settings.ts`). */
const feelingFixed = (name: keyof EngineSettings["feelingMultipliers"]) => repeatedOnly(
  ENGINE_SETTINGS.feelingMultipliers[name],
  `feelingMultipliers.${name} is fixed at ${ENGINE_SETTINGS.feelingMultipliers[name]} for every character now: delete the line`,
);

const MODELS_GONE = "models is not a persona setting now: delete the line, and set MINE_AI_LLM_<TIER>_MODEL (or --<tier>-model) for every bot";

/** Chance, at each check with someone near, that the character opens a conversation (solitary 0.05 to gregarious 0.75, a number 0 to 1; the model may still say no): one try on average after 10 min, 3.3 min, 1.7 min, 1 min, 40 s. */
const sociabilitySchema = wordOrNumber("sociability", WORD_SETTINGS.sociability);
/** The refusal text of a word-or-number setting: its words, then its number range (`a whole number` when whole). */
function wordOrNumberMessage(label: string, setting: WordSetting): string {
  const range = setting.whole ? "a whole number" : "a number";
  return `${label} takes one of ${Object.keys(setting.words).join(", ")} or ${range} from ${setting.min} to ${setting.max}`;
}

/** A persona key that takes one of a setting's words or a number in its range (spec 2026-12-23-temperament-words section 1). The marks `words` and `byDefault` are for the persona forge's form (`scripts/forge-export.ts`). */
function wordOrNumber<S extends WordSetting>(label: string, setting: S): z.ZodType<(keyof S["words"] & string) | number> {
  const message = wordOrNumberMessage(label, setting);
  const numberSchema = setting.whole ? z.number().int(message) : z.number();
  const words = Object.keys(setting.words) as [keyof S["words"] & string, ...Array<keyof S["words"] & string>];
  const numbers = Object.fromEntries(Object.entries(setting.words).map(([word, { number }]) => [word, number]));
  return z.union([z.enum(words), numberSchema.min(setting.min, message).max(setting.max, message)], message).meta({ words: numbers, byDefault: setting.byDefault });
}

/** The number a word or a number stands for; an absent value gives the default word's number. */
function wordNumber(setting: WordSetting, value: string | number | undefined): number {
  if (value === undefined) return setting.words[setting.byDefault]!.number;
  return typeof value === "number" ? value : setting.words[value]!.number;
}

/** The one refusal of the old key `firstImpression`, for a bad value of either kind: it is `defaultOpinion` now. */
const FIRST_IMPRESSION_RENAMED = "temperament.firstImpression is temperament.defaultOpinion now: rename it (it takes a word or a whole number from -100 to 100)";

/** How this character takes what happens with someone (spec 2026-10-28-relationships-step1-design; the words: spec 2026-12-23-temperament-words). The parsed temperament holds numbers only. */
const temperamentSchema = z.strictObject({
  /** The opinion of a stranger, and what every opinion returns to: enemy -70, dislike -30, neutral 0, like 30, friend 70 (a number -100 to 100). A stranger's order is taken 0 %, 35 %, 70 %, 79 %, 91 % of the time. */
  defaultOpinion: wordOrNumber("temperament.defaultOpinion", WORD_SETTINGS.defaultOpinion).optional().meta({ description: "What it thinks of someone new, and what every opinion comes back to.", group: "Behaviour" }),
  /** The old name of `defaultOpinion` (released files): a whole number from -100 to 100 still loads as the new one; a word or any other number is refused with the rename text. A file gives one of the two. */
  firstImpression: z.number({ error: FIRST_IMPRESSION_RENAMED }).int(FIRST_IMPRESSION_RENAMED).min(-100, FIRST_IMPRESSION_RENAMED).max(100, FIRST_IMPRESSION_RENAMED).optional().meta({ deprecated: true }),
  /** Multiplies every score event alike: a gift +6, +8, +12, +17, +24; a sword hit -5, -7, -10, -14, -20 (stoic 0.5 to intense 2, a number 0.2 to 3). */
  sensitivity: wordOrNumber("temperament.sensitivity", WORD_SETTINGS.sensitivity).optional().meta({ description: "How strongly each event changes its opinion.", group: "Behaviour" }),
  /** Points an hour the score heals back towards the default opinion while it is below it: unforgiving 2 to carefree 12, a number 0 to 50; 0 never heals. A sword hit (-10) is gone in 5 h, 3 h 20, 2 h, 1 h 15, 50 min. */
  forgiveness: wordOrNumber("temperament.forgiveness", WORD_SETTINGS.forgiveness).optional().meta({ description: "How fast it gets over a bad opinion of someone, in points an hour.", group: "Behaviour" }),
  /** Points an hour the score fades back towards the default opinion while it is above it: ungrateful 12 to devoted 2, a number 0 to 50; 0 never fades. A gift (+12) still counts for 1 h, 1 h 30, 2 h 24, 4 h, 6 h. A number in `forgiveness` alone sets it too. */
  gratitude: wordOrNumber("temperament.gratitude", WORD_SETTINGS.gratitude).optional().meta({ description: "How fast it forgets the good someone did, in points an hour: the lower, the longer it remembers.", group: "Behaviour" }),
  /** Multiplies the gains of the score and divides its losses; the two costs of asking are multiplied by it too: suspicious 0.5 to naive 2, a number 0.2 to 3. A sword hit costs 20, 14, 10, 7, 5; going from neutral to friend takes 10, 8, 5, 4, 3 gifts (+12 each at base, more than 30 minutes apart, the fade not counted). */
  trustfulness: wordOrNumber("temperament.trustfulness", WORD_SETTINGS.trustfulness).optional().meta({ description: "How easily it comes to trust someone: the higher, the more a kindness counts and the less a wrong does.", group: "Behaviour" }),
}).superRefine((temperament, ctx) => {
  if (temperament.defaultOpinion !== undefined && temperament.firstImpression !== undefined) {
    ctx.addIssue({ code: "custom", path: ["firstImpression"], message: "temperament.defaultOpinion is set twice: delete temperament.firstImpression" });
  }
});

/** A temperament as written, as numbers: a word read from its table, an absent key its default; a numeric `forgiveness` alone sets `gratitude`; `firstImpression` is the old `defaultOpinion`. */
function temperamentNumbers({ firstImpression, defaultOpinion, sensitivity, forgiveness, gratitude, trustfulness }: z.infer<typeof temperamentSchema>) {
  return {
    defaultOpinion: wordNumber(WORD_SETTINGS.defaultOpinion, defaultOpinion ?? firstImpression),
    sensitivity: wordNumber(WORD_SETTINGS.sensitivity, sensitivity),
    forgiveness: wordNumber(WORD_SETTINGS.forgiveness, forgiveness),
    gratitude: wordNumber(WORD_SETTINGS.gratitude, gratitude ?? (typeof forgiveness === "number" ? forgiveness : undefined)),
    trustfulness: wordNumber(WORD_SETTINGS.trustfulness, trustfulness),
  };
}

/** The word tables whose words print a trait: every table but `boldness`, which `personaPrompt` phrases from `persona.boldness` itself (plan 2026-12-23-temperament-words Task 6). */
const TRAIT_SETTINGS: ReadonlyArray<readonly [string, WordSetting]> = Object.entries(WORD_SETTINGS).filter(([name]) => name !== "boldness");

/** The phrases of the words a file wrote, in the tables' order: a number, an absent key or a default word prints none. */
function wordTraitsOf(written: Readonly<Record<string, string | number | undefined>>): readonly string[] {
  return TRAIT_SETTINGS.flatMap(([name, setting]) => {
    const value = written[name];
    const phrase = typeof value === "string" ? setting.words[value]?.phrase : null;
    return phrase ? [phrase] : [];
  });
}

/** Whether the family-safe rule is on. */
const chatSafetySchema = z.boolean();
/** The hunger at or under which a bot that carries no food is asked what to do. */
const hungryAtSchema = z.number().int().min(0).max(12);
/** The fruitless explores after which an own objective ends. */
const maxFruitlessExploresSchema = z.number().int().min(1).max(50);
/** The list of the gone `trusted` key: still read, so that an old file parses or is told why not. */
const trustedSchema = z.array(z.string().min(1).max(16)).max(16);
/** Gone (owner 2026-12-22): the names in `authority` are the trusted ones; a file that names another is refused with this. */
const TRUSTED_GONE = "trusted is gone: the names in authority are the trusted ones: add the names to authority (* means nobody there) or delete the line";
/** The light block is fixed (`engine-settings.ts`): a file may repeat `torch`; any other value is refused with the reason. */
const lightBlockSchema = repeatedOnly(ENGINE_SETTINGS.light.block, "lightBlock is torch for every character now: delete the line");

/** A value a file may give at the top level or at its old nested place, never both: the old place is named in the refusal. */
const FLAT_PAIRS = [
  { key: "sociability", place: "settings.conversation.sociability" },
  { key: "temperament", place: "settings.relations.temperament" },
  { key: "trusted", place: "settings.safety.trusted" },
  { key: "lightBlock", place: "settings.light.block" },
  { key: "chatSafety", place: "settings.chatSafety" },
  { key: "hungryAt", place: "settings.hungryAt" },
  { key: "maxFruitlessExplores", place: "settings.maxFruitlessExplores" },
] as const;

/** The value at a path of the parsed file, or undefined where the path is absent. */
const valueAt = (file: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>((node, key) => (typeof node === "object" && node !== null ? (node as Record<string, unknown>)[key] : undefined), file);

/** The file's list without the old `*`, the console put first when the file does not name it (owner 2026-12-22). */
function obeyedNames(names: readonly string[]): string[] {
  const listed = names.filter((name) => name !== "*");
  return listed.some((name) => name.toLowerCase() === CONSOLE_NAME.toLowerCase()) ? listed : [CONSOLE_NAME, ...listed];
}

/**
 * A character, as data (ADR-004). The Minecraft username must match the `--username` of the bot's host, because
 * that is the account the character speaks and acts through.
 */
export const personaSchema = z.strictObject({
  /** Fixed for every character (`ENOUGH_FOOD_POINTS`): a file may repeat it, another value is refused with the reason. */
  foodReserve: z.literal(ENOUGH_FOOD_POINTS, { error: `foodReserve is fixed at ${ENOUGH_FOOD_POINTS} for every character now: delete the line` }).optional().meta({ deprecated: true }),
  /** The username; a file that still carries it may hold the username or an old lower-case form of it (superRefine). */
  id: z.unknown().optional().meta({ deprecated: true }),
  username: z.string().regex(USERNAME_PATTERN, "a valid Minecraft username").meta({ description: "The name the character logs in with: 3 to 16 letters, digits or underscores.", group: "Identity" }),
  /** Derived from `username` (the name it logs in with); a file that still carries it must carry that value. */
  displayName: z.unknown().optional().meta({ deprecated: true }),
  /** Not documented since 2026-12-22 (the description says it); a file that carries it still reaches the prompt. */
  stance: z.enum(STANCES).optional().meta({ deprecated: true }),
  description: z.string().trim().min(1).max(1_000).meta({ description: "Who the character is, how it treats players and other characters, and how it talks.", group: "Identity" }),
  traits: z.array(z.string().trim().min(1).max(40)).max(8).default([]).meta({ description: "A few words about its nature.", group: "Identity" }),
  /** How often it plays safe when a cave or the night is risky for its gear (timid 90 %, cautious 60 %, steady 30 %, bold 5 %, reckless 0 %, middling gear; a number from 0 to 4 gives the chance of the level between them) and how far from home still counts as close at dusk (92, 107, 122, 137, 152 blocks). */
  boldness: wordOrNumber("boldness", BOLDNESS_SETTING).default(BOLDNESS_SETTING.byDefault).meta({ description: "How much risk it accepts.", group: "Identity" }),
  /** Not documented since 2026-12-22 (the description says it); a file that carries it still reaches the prompt. */
  voice: z.string().trim().min(1).max(400).optional().meta({ deprecated: true }),
  /** What it prefers and avoids doing; none: it feels the same about everything. */
  preferences: personaPreferencesSchema.meta({ description: "What it loves, likes, dislikes and hates doing: a few activities for each.", group: "Tastes" }),
  /** A house style shipped in `brain/building-styles/` (the list is read from the files); another name is refused. */
  style: z.string().trim().refine((name) => STYLES.has(name), {
    error: (issue) => `style "${issue.input}" is not a house style (shipped: ${[...STYLES.keys()].join(", ")}): name one of them, or delete the line`,
  }).optional().meta({ description: "The way it builds its house.", group: "Tastes" }),
  /** Removed (owner 2026-12-22): every character has the three built-in stances. Any value is refused with the reason. */
  combatStances: z.never({ error: "combatStances is gone: every character has the three built-in stances and picks one in game: delete it" }).optional().meta({ deprecated: true }),
  /**
   * Removed (owner 2026-12-22): every player is heard, and the chat tier decides whether a line is for this character.
   * A file that still carries the empty list parses; a list of names is refused with the reason.
   */
  listensTo: z.array(z.string()).max(0, "listensTo is gone: every player is heard; delete the line").optional().meta({ deprecated: true }),
  /**
   * Names whose orders the character always carries out, most important first (ADR-037). The console is always one
   * (added first when the file does not name it); any other player may ask and is answered in character. `*` of older
   * files parses and is dropped.
   */
  authority: z.array(z.string().min(1).max(16)).default([]).meta({ description: "Players it always obeys and trusts with what it has, the most important first.", group: "Behaviour" }),
  /** The character's own long-term goal, worked on when nobody gives it an order; none = it waits for orders. */
  goal: z.string().trim().min(1).max(600).optional().meta({ description: "What it works towards when nobody needs it. Without one it waits for requests.", group: "Tastes" }),
  /** Skills this character's body can use at all; default: the whole catalog. */
  skills: z.array(z.enum(SKILL_NAMES)).min(1).optional().meta({ description: "The only things it may choose to do. Waiting is always allowed, and building a house also allows looking after it. Choose none to allow everything.", group: "Behaviour" }),
  // The values of the flat layout: a file needs no `settings` object. Each one's old place is under `settings`. `trusted` and `lightBlock` are read only so that an old file parses or is told why not; the others set something.
  /** Chance, at each check with someone near, that the character opens a conversation (default 0.3). */
  sociability: sociabilitySchema.optional().meta({ description: "How likely it is to start a conversation.", group: "Behaviour" }),
  /** How this character takes what happens with someone. */
  temperament: temperamentSchema.optional().meta({ description: "How it takes what happens between it and someone else.", group: "Behaviour" }),
  /** Gone (2026-12-22): a list within `authority` parses and is dropped; another is refused. */
  trusted: trustedSchema.optional().meta({ deprecated: true }),
  /** The light block is `torch` for every character (`engine-settings.ts`): a file may repeat it. */
  lightBlock: lightBlockSchema.meta({ deprecated: true }),
  /** The family-safe rule in the init prompt of the tiers that write for players (spec 2026-12-20-family-safe-chat D1); on when absent: a user turns it off only by writing false. */
  // Not offered by the persona forge: the family-safe rule is on unless a user writes this line by hand (spec 2026-12-20-family-safe-chat D1), and a switch on a page would remove that step.
  chatSafety: chatSafetySchema.optional().meta({ forge: false }),
  /**
   * Hunger at or under which a bot that carries no food is asked what to do (the hungry situation; 0 asks only at food 0); `HUNGRY_AT_DEFAULT` (6) when absent.
   * Not offered by the persona forge: the owner said this should not be a persona property (ADR-038, 2026-12-22: "hungryAt sounds like another property that shouldn't be there"). A file that carries it is still read.
   */
  hungryAt: hungryAtSchema.optional().meta({ forge: false }),
  /**
   * Explores for one target in one own objective that went their whole way and found nothing: at this many the objective
   * ends as failed and the goal tier picks again (spec 2026-12-16-l6-explore-enough D2; 50 never ends one before the step cap). Default 4.
   * Not offered by the persona forge: the owner said this should not be a persona property (ADR-038, 2026-12-22: "Same for maxfruitlessexplores obviously"). A file that carries it is still read.
   */
  maxFruitlessExplores: maxFruitlessExploresSchema.optional().meta({ forge: false }),
  /** Preferences as settings, not code paths (ADR-011). */
  settings: z.strictObject({
    /** Fixed for every character (`engine-settings.ts`): the stance it starts on is `balanced`; a file that names one is refused with the reason. */
    combatStance: z.never({ error: "combatStance is gone: every character starts on balanced and picks its stance in game: delete the line" }).optional(),
    /** Removed (owner 2026-12-22): the process sets the goal-call cap (`--goal-calls-per-minute`); 6 is the fixed value a file may repeat. */
    goalCallsPerMinute: repeatedOnly(
      ENGINE_SETTINGS.goalCallsPerMinute,
      "goalCallsPerMinute is not a persona setting now: delete the line, and set MINE_AI_GOAL_CALLS_PER_MINUTE (or --goal-calls-per-minute) for every bot",
    ),
    /** Removed (owner, 2026-10-10: a step stops when it gains nothing, not on the clock); persona files that still carry it parse. */
    maxStepMinutes: z.number().optional(),
    /** The fixed budgets, refused here with the reason (plan 2026-12-22-persona-older-settings). */
    signLineChars: fixedNow("signLineChars"),
    maxStepsPerObjective: fixedNow("maxStepsPerObjective"),
    maxSameStepInARow: fixedNow("maxSameStepInARow"),
    maxSkillFailuresInARow: fixedNow("maxSkillFailuresInARow"),
    restAfterStopSeconds: fixedNow("restAfterStopSeconds"),
    narrateEverySeconds: fixedNow("narrateEverySeconds"),
    chatBurstMs: fixedNow("chatBurstMs"),
    /** The old place of `maxFruitlessExplores`: parses with the same meaning. */
    maxFruitlessExplores: maxFruitlessExploresSchema.optional(),
    /**
     * Only the old place of `trusted` is left here. Whose word may make it let go of what it has is `authority` (spec 2026-11-18-destructive-order-checks A, `order-consent.ts`): on
     * anyone else's it releases no area that is not theirs, keeps its house, and gives or drops at most a share of each item.
     * The share and the window are fixed (`engine-settings.ts`).
     */
    safety: z.strictObject({
      /** Gone (2026-12-22): a list within `authority` parses and is dropped; another is refused. */
      trusted: trustedSchema.optional(),
    }).prefault({}),
    /** Fixed for every character (`engine-settings.ts`): a file may repeat `false`, not set it to `true`. */
    digStraightDown: repeatedOnly(ENGINE_SETTINGS.digStraightDown, "digStraightDown is fixed at false for every character now: delete the line"),
    /** The old place of `chatSafety`: parses with the same meaning. */
    chatSafety: chatSafetySchema.optional(),
    /** Ignored since P4-18 (spec D7), as `maxStepMinutes`; persona files that still carry it parse. */
    shelterAtNight: z.boolean().optional(),
    /** Removed (owner 2026-12-22): the runtime's critical health applies. Any value is refused with the reason. */
    lowHealthAt: z.never({ error: "lowHealthAt is gone: the runtime's critical health applies: delete the line" }).optional(),
    /** The old place of `hungryAt`: parses with the same meaning. */
    hungryAt: hungryAtSchema.optional(),
    /** Fixed for every character (`engine-settings.ts`): a file may repeat each value, another is refused with the reason. */
    feelingMultipliers: z.strictObject({
      loves: feelingFixed("loves"),
      likes: feelingFixed("likes"),
      neutral: feelingFixed("neutral"),
      dislikes: feelingFixed("dislikes"),
      hates: feelingFixed("hates"),
    }, { error: "feelingMultipliers is fixed for every character now: delete the line" }).optional(),
    /** Conversations with those in talk range (spec 2026-10-18-conversations-design): only the chance to open one is the character's own; the rest is fixed (`engine-settings.ts`). */
    conversation: z.strictObject({
      /** The old place of `sociability`: parses with the same meaning. */
      sociability: sociabilitySchema.optional(),
    }).prefault({}),
    /** Relationships (spec 2026-10-19-relations-trading-design): only the temperament is the character's own; the rest is fixed (`engine-settings.ts`). */
    relations: z.strictObject({
      /** The old place of `temperament`: parses with the same meaning. */
      temperament: temperamentSchema.optional(),
    }).prefault({}),
    /**
     * Lighting its home (plan 2026-12-11-l6-light-at-home). The owner asked for torches. No spacing key: the owner will
     * parameterise the spacing later (O2, 2026-12-11), so the strict object refuses one.
     */
    light: z.strictObject({
      /** The old place of `lightBlock`: a file may repeat `torch` here too; a value given at both places is refused. */
      block: lightBlockSchema,
    }).prefault({}),
  }).prefault({}).meta({ deprecated: true }),
  /** Removed (owner 2026-12-22): models are the process's. An empty object parses, and the parsed persona holds one; anything else is refused. */
  models: z.record(z.string(), z.unknown(), { error: MODELS_GONE }).refine((models) => Object.keys(models).length === 0, { error: MODELS_GONE }).optional().meta({ deprecated: true }),
}).superRefine((file, ctx) => {
  // A value given both at the top level and at its old place: refused, with the old place named (any username).
  for (const { key, place } of FLAT_PAIRS) {
    const oldPath = place.split(".");
    if (valueAt(file, [key]) !== undefined && valueAt(file, oldPath) !== undefined) {
      ctx.addIssue({ code: "custom", path: oldPath, message: `${key} is set twice: delete ${place}` });
    }
  }
  // Gone (2026-12-22): a list within `authority` parses and is dropped; a name outside it, or `*`, is refused (once: "set twice" is the one issue).
  const bothPlaces = valueAt(file, ["trusted"]) !== undefined && valueAt(file, ["settings", "safety", "trusted"]) !== undefined;
  const obeyed = obeyedNames(file.authority).map((name) => name.toLowerCase());
  for (const trustedPath of [["trusted"], ["settings", "safety", "trusted"]]) {
    const listed = valueAt(file, trustedPath);
    if (!Array.isArray(listed) || bothPlaces) continue;
    if (listed.some((name) => typeof name !== "string" || !obeyed.includes(name.toLowerCase()))) {
      ctx.addIssue({ code: "custom", path: trustedPath, message: TRUSTED_GONE });
    }
  }
  // Only once the username is valid: an issue about id would otherwise name a value the file cannot have.
  if (typeof file.username !== "string" || !USERNAME_PATTERN.test(file.username)) return;
  // A name the chat reading or the console already uses for something else: refused (any case; the readers compare without case).
  const lowerName = file.username.toLowerCase();
  if (ADDRESSEE_WORDS.includes(lowerName)) {
    ctx.addIssue({ code: "custom", path: ["username"], message: `username "${file.username}" is a word the chat reading uses for no particular player (everyone, unclear, you): choose another username` });
  } else if (lowerName === CONSOLE_NAME.toLowerCase()) {
    ctx.addIssue({ code: "custom", path: ["username"], message: `username "${file.username}" is the name the server console speaks under: choose another username` });
  }
  // The username, or its old lower-case form (`dark_knight`, `dark-knight`): the files of the earlier cuts still carry one.
  const forms = [file.username, file.username.toLowerCase(), file.username.toLowerCase().replaceAll("_", "-")];
  if (file.id !== undefined && (typeof file.id !== "string" || !forms.includes(file.id))) {
    ctx.addIssue({ code: "custom", path: ["id"], message: `id is the username ("${file.username}") now: delete the line` });
  }
  const shown = file.displayName === undefined ? undefined : z.string().safeParse(file.displayName);
  if (shown !== undefined && (!shown.success || shown.data.trim() !== file.username)) {
    ctx.addIssue({ code: "custom", path: ["displayName"], message: `displayName is the username ("${file.username}") now: delete the line` });
  }
}).transform(({ listensTo: _gone, id: _id, displayName: _name, foodReserve: _food, sociability, temperament, trusted: _trusted, lightBlock: _lightBlock, chatSafety, hungryAt, maxFruitlessExplores, ...persona }) => {
  // The fixed values join the persona here, so the parsed persona keeps its shape; each parse gets its own copy.
  const { safety, conversation, relations, ...fixed } = structuredClone(ENGINE_SETTINGS);
  const { settings } = persona;
  const hunger = hungryAt ?? settings.hungryAt;
  // The character's own values: the top-level key, else its old place (a top-level key replaces the old place whole).
  const writtenTemperament = temperament ?? settings.relations.temperament ?? {};
  const writtenSociability = sociability ?? settings.conversation.sociability;
  return {
    ...persona,
    // The file's food reserve is dropped: the parsed type keeps `foodReserve?: number` for the readers, never set by a parse.
    ...({} as { foodReserve?: number }),
    id: persona.username,
    displayName: persona.username,
    authority: obeyedNames(persona.authority),
    models: {} as Partial<Record<Tier, string>>,
    settings: {
      ...settings,
      ...fixed,
      // The character's own values, from the top level or their old place.
      chatSafety: chatSafety ?? settings.chatSafety ?? true,
      maxFruitlessExplores: maxFruitlessExplores ?? settings.maxFruitlessExplores ?? 4,
      ...(hunger === undefined ? {} : { hungryAt: hunger }),
      // `trusted` is gone: a parse never sets it (the names in `authority` are the trusted ones).
      safety: { ...safety, ...({} as { trusted?: string[] }) },
      conversation: { ...conversation, ...settings.conversation, sociability: wordNumber(WORD_SETTINGS.sociability, writtenSociability) },
      relations: { ...relations, ...settings.relations, temperament: temperamentNumbers(writtenTemperament) },
    },
    wordTraits: wordTraitsOf({ ...writtenTemperament, sociability: writtenSociability }),
  };
});

export type Persona = z.infer<typeof personaSchema>;

/** The family-safe rule's text, trimmed to one line (spec 2026-12-20-family-safe-chat D2: the model reads it and decides; no word filter). */
export const FAMILY_SAFE_RULE = familySafeText.trim();

/** The rule a persona's init prompt carries: the text when `settings.chatSafety` is on, else nothing. */
export function chatSafetyRule(persona: Pick<Persona, "settings">): string {
  return persona.settings.chatSafety ? FAMILY_SAFE_RULE : "";
}

/** The chat tier's request line: its `request` field keeps no unfit part of the player's line (plan 2026-12-20-family-safe-chat Task 1b). */
export const FAMILY_SAFE_REQUEST_CLAUSE = familySafeRequestText.trim();

/** The request clause the chat prompt carries: the text when `settings.chatSafety` is on, else nothing. */
export function chatSafetyRequestClause(persona: Pick<Persona, "settings">): string {
  return persona.settings.chatSafety ? FAMILY_SAFE_REQUEST_CLAUSE : "";
}

export async function loadPersona(path: string): Promise<Persona> {
  const parsed = personaSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
  if (!parsed.success) throw new Error(`[PERSONA_INVALID] ${path}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** The skills that come with `build`: a character who may build a house may also improve it, give it up and look up other families' houses. */
const HOUSE_SKILLS = ["improve_house", "abandon_house", "list_houses"] as const satisfies readonly SkillName[];

/** The basic functions every character has, whatever its own list says: results ask for them (a player must move first). */
const BASIC_SKILLS = ["wait"] as const satisfies readonly SkillName[];

/** The skills a character may use: its own list or the whole catalog, plus the house skills when it may build, and the basic ones; `farm` only when it is offered. */
export function personaSkills(persona: Pick<Persona, "skills">, farmOffered = true): readonly SkillName[] {
  const skills = persona.skills ?? SKILL_NAMES;
  const granted: readonly SkillName[] = skills.includes("build") ? [...HOUSE_SKILLS, ...BASIC_SKILLS] : BASIC_SKILLS;
  const all = [...skills, ...granted.filter((skill) => !skills.includes(skill))];
  return farmOffered ? all : all.filter((skill) => skill !== "farm");
}
