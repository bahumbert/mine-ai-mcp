import { readFile } from "node:fs/promises";
import { z } from "zod";
import { SKILL_NAMES, type SkillName } from "./actions.ts";
import { ACTIVITIES, NEUTRAL_ACTIVITIES } from "./activities.ts";
import { BOLDNESS } from "../../src/world/risk-score.ts";
import { findStance, normaliseStanceName, stancesOf } from "./combat-stances.ts";
import { ENGINE_SETTINGS, ENOUGH_FOOD_POINTS, type EngineSettings } from "./engine-settings.ts";
import { STYLES } from "./building/styles.ts";
export { BOLDNESS, type Boldness } from "../../src/world/risk-score.ts";
export { UNTRUSTED_WINDOW_MAX_MINUTES } from "./engine-settings.ts";

/** How an agent relates to players by default (ADR-005: later a per-relation value, one global stance for now). */
export const STANCES = ["companion", "neutral", "rival"] as const;
export type Stance = (typeof STANCES)[number];

/** How a character feels about activities, strongest liking first (ADR-015). */
export const FEELINGS = ["loves", "likes", "dislikes", "hates"] as const;
export type Feeling = (typeof FEELINGS)[number];

/**
 * A specialisation is what a character prefers and avoids (ADR-015, refining ADR-005): one activity it loves, one it
 * likes, one it dislikes and one it hates, all different; every other activity is neutral. The fixed shape keeps every
 * character contrasted. They act only through the prompts, never as a switch: a character still does what it hates.
 */
export const preferencesSchema = z.strictObject({
  loves: z.enum(ACTIVITIES),
  likes: z.enum(ACTIVITIES),
  dislikes: z.enum(ACTIVITIES),
  hates: z.enum(ACTIVITIES),
}).refine((preferences) => new Set(FEELINGS.map((feeling) => preferences[feeling])).size === FEELINGS.length, "loves, likes, dislikes and hates name four different activities")
  .refine((preferences) => FEELINGS.every((feeling) => !NEUTRAL_ACTIVITIES.has(preferences[feeling])), "travelling and sheltering are nobody's love or hate: name another activity");

export type Preferences = z.infer<typeof preferencesSchema>;

/** The LLM tiers of a mind (ADR-008). */
export const TIERS = ["chat", "action", "planner"] as const;
export type Tier = (typeof TIERS)[number];

/** A Minecraft username: 3 to 16 letters, digits or `_`. */
const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/u;

/** The log id of a character: its username in lower case, `_` written `-` (`Dark_Knight` gives `dark-knight`). */
export function derivedId(username: string): string {
  return username.toLowerCase().replaceAll("_", "-");
}

/** A combat stance's field value, as the runtime's combat policy writes it (spec 2026-11-08-p4-06d-combat-stance, D1). */
const stanceValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.strictObject({ dig: z.boolean().optional(), place: z.boolean().optional() }),
]);

/** A persona's own stance: at most 20 fields, and engage_min_health must not exceed recover_to_health when both are named. */
const ownCombatStance = z.record(z.string(), stanceValue)
  .refine((combat) => Object.keys(combat).length <= 20, "a stance sets at most 20 fields")
  .refine((combat) => {
    const engage = combat.engage_min_health;
    const recover = combat.recover_to_health;
    return typeof engage !== "number" || typeof recover !== "number" || recover >= engage;
  }, "recover_to_health must not be below engage_min_health");

/** The persona's own stances by name: 6 at most, and no two equal after normalisation (`defend_run`, `defendrun`). */
const ownCombatStances = z.record(z.string().regex(/^[a-z][a-z0-9_]{1,23}$/u, "a stance name: lower case, 2-24 characters, starts with a letter"), ownCombatStance)
  .refine((stances) => Object.keys(stances).length <= 6, "a persona has at most 6 own stances")
  .refine((stances) => new Set(Object.keys(stances).map(normaliseStanceName)).size === Object.keys(stances).length, "two own stances are equal after normalisation");

/** The work-loop and chat budgets that became fixed values (`engine-settings.ts`): a file that still names one is refused. */
type FixedSettingName = "signLineChars" | "maxStepsPerObjective" | "maxSameStepInARow" | "maxSkillFailuresInARow" | "restAfterStopSeconds" | "narrateEverySeconds" | "chatBurstMs";

/** A setting that became a fixed value: a file that still names it is refused with the reason. */
const fixedNow = (key: FixedSettingName) =>
  z.never({ error: `${key} is fixed at ${ENGINE_SETTINGS[key]} for every character now: delete the line` }).optional();

/** A setting that became a fixed value: a file may repeat the fixed value; any other is refused with the reason. */
const repeatedOnly = <T extends number | boolean>(value: T, error: string) => z.literal(value, { error }).optional();

/** A feeling's multiplier became a fixed value: the file may repeat it (`engine-settings.ts`). */
const feelingFixed = (name: keyof EngineSettings["feelingMultipliers"]) => repeatedOnly(
  ENGINE_SETTINGS.feelingMultipliers[name],
  `feelingMultipliers.${name} is fixed at ${ENGINE_SETTINGS.feelingMultipliers[name]} for every character now: delete the line`,
);

const MODELS_GONE = "models is not a persona setting now: delete the line, and set MINE_AI_LLM_<TIER>_MODEL (or --<tier>-model) for every bot";

/**
 * A character, as data (ADR-004). The Minecraft username must match the `--username` of the bot's host, because
 * that is the account the character speaks and acts through.
 */
export const personaSchema = z.strictObject({
  /** Fixed for every character (`ENOUGH_FOOD_POINTS`): a file may repeat it, another value is refused with the reason. */
  foodReserve: z.literal(ENOUGH_FOOD_POINTS, { error: `foodReserve is fixed at ${ENOUGH_FOOD_POINTS} for every character now: delete the line` }).optional(),
  /** Derived from `username` (`derivedId`); a file that still carries it must carry the derived value (superRefine). */
  id: z.unknown().optional(),
  username: z.string().regex(USERNAME_PATTERN, "a valid Minecraft username"),
  /** Derived from `username` (the name it logs in with); a file that still carries it must carry that value. */
  displayName: z.unknown().optional(),
  stance: z.enum(STANCES),
  description: z.string().trim().min(1).max(1_000),
  traits: z.array(z.string().trim().min(1).max(40)).max(8).default([]),
  boldness: z.enum(BOLDNESS).default("steady"),
  voice: z.string().trim().min(1).max(400),
  /** What it prefers and avoids doing; none: it feels the same about everything. */
  preferences: preferencesSchema.optional(),
  /** A house style shipped in `brain/building-styles/` (the list is read from the files); another name is refused. */
  style: z.string().trim().refine((name) => STYLES.has(name), {
    error: (issue) => `style "${issue.input}" is not a house style (shipped: ${[...STYLES.keys()].join(", ")}): name one of them, or delete the line`,
  }).optional(),
  /** Its own combat stances (spec D1); the built-ins are always there. A stance of a built-in name replaces it. */
  combatStances: ownCombatStances.optional(),
  /**
   * Removed (owner 2026-12-22): every player is heard, and the chat tier decides whether a line is for this character.
   * A file that still carries the empty list parses; a list of names is refused with the reason.
   */
  listensTo: z.array(z.string()).max(0, "listensTo is gone: every player is heard; delete the line").optional(),
  /**
   * Whose orders come first, most important first (ADR-011); `*` = any other player. "Server" is the console
   * operator. Told to the model, which decides; later derived from relationships (Phase 5). A name listed here (not `*`) is never turned down by the obey roll.
   */
  authority: z.array(z.string().min(1).max(16)).min(1).default(["*"]),
  /** The character's own long-term goal, worked on when nobody gives it an order; none = it waits for orders. */
  goal: z.string().trim().min(1).max(600).optional(),
  /** Skills this character's body can use at all; default: the whole catalog. */
  skills: z.array(z.enum(SKILL_NAMES)).min(1).optional(),
  /** Preferences as settings, not code paths (ADR-011). */
  settings: z.strictObject({
    /** The combat stance it starts with: a built-in or one of its own, by name (normalised names match too). */
    combatStance: z.string().default("balanced"),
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
    /**
     * Whose word may make it let go of what it has (spec 2026-11-18-destructive-order-checks A, `order-consent.ts`): on
     * anyone else's it releases no area that is not theirs, keeps its house, and gives or drops at most a share of each item.
     * The share and the window are fixed (`engine-settings.ts`).
     */
    safety: z.strictObject({
      /** Names trusted; absent: its authority without `*` and without the other bots; `*`: everybody (no check). */
      trusted: z.array(z.string().min(1).max(16)).max(16).optional(),
    }).prefault({}),
    /** Fixed for every character (`engine-settings.ts`): a file may repeat `false`, not set it to `true`. */
    digStraightDown: repeatedOnly(ENGINE_SETTINGS.digStraightDown, "digStraightDown is fixed at false for every character now: delete the line"),
    /** Ignored since P4-18 (spec D7), as `maxStepMinutes`; persona files that still carry it parse. */
    shelterAtNight: z.boolean().optional(),
    /** Removed (owner 2026-12-22): the runtime's critical health applies. Any value is refused with the reason. */
    lowHealthAt: z.never({ error: "lowHealthAt is gone: the runtime's critical health applies: delete the line" }).optional(),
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
      /** Chance, at each check with someone near, that the character opens a conversation. */
      sociability: z.number().min(0).max(1).default(0.3),
    }).prefault({}),
    /** Relationships (spec 2026-10-19-relations-trading-design): only the temperament is the character's own; the rest is fixed (`engine-settings.ts`). */
    relations: z.strictObject({
      /** How this character takes what happens with someone (spec 2026-10-28-relationships-step1-design). */
      temperament: z.strictObject({
        /** The score of someone new, and what a score drifts back to. */
        firstImpression: z.number().int().min(-30).max(30).default(0),
        /** Multiplies the amount of every score event. */
        sensitivity: z.number().min(0.2).max(3).default(1),
        /** Score points per hour the score drifts back towards the first impression. */
        forgiveness: z.number().min(0).max(50).default(5),
      }).prefault({}),
    }).prefault({}),
    /**
     * Lighting its home (plan 2026-12-11-l6-light-at-home). The owner asked for torches; `block` is the one choice the
     * plan needs: the block `light_zone` places when the step names none, and the block the caring hint offers to craft.
     * No spacing key: the owner will parameterise the spacing later (O2, 2026-12-11), so the strict object refuses one.
     */
    light: z.strictObject({ block: z.string().min(1).default("torch") }).prefault({}),
  }).prefault({}),
  /** Removed (owner 2026-12-22): models are the process's. An empty object parses, and the parsed persona holds one; anything else is refused. */
  models: z.record(z.string(), z.unknown(), { error: MODELS_GONE }).refine((models) => Object.keys(models).length === 0, { error: MODELS_GONE }).optional(),
}).superRefine((file, ctx) => {
  // Only once the username is valid: an issue about id would otherwise name a derived value the file cannot have.
  if (typeof file.username !== "string" || !USERNAME_PATTERN.test(file.username)) return;
  const id = derivedId(file.username);
  if (file.id !== undefined && file.id !== id) {
    ctx.addIssue({ code: "custom", path: ["id"], message: `id is derived from username ("${id}") now: delete the line` });
  }
  const shown = file.displayName === undefined ? undefined : z.string().safeParse(file.displayName);
  if (shown !== undefined && (!shown.success || shown.data.trim() !== file.username)) {
    ctx.addIssue({ code: "custom", path: ["displayName"], message: `displayName is the username ("${file.username}") now: delete the line` });
  }
}).refine(
  (persona) => findStance(stancesOf(persona), persona.settings.combatStance) !== undefined,
  "settings.combatStance names no built-in or own stance",
).transform(({ listensTo: _gone, id: _id, displayName: _name, foodReserve: _food, ...persona }) => {
  // The fixed values join the persona here, so the parsed persona keeps its shape; each parse gets its own copy.
  const { safety, conversation, relations, ...fixed } = structuredClone(ENGINE_SETTINGS);
  const { settings } = persona;
  return {
    ...persona,
    // The file's food reserve is dropped: the parsed type keeps `foodReserve?: number` for the readers, never set by a parse.
    ...({} as { foodReserve?: number }),
    id: derivedId(persona.username),
    displayName: persona.username,
    models: {} as Partial<Record<Tier, string>>,
    settings: {
      ...settings,
      ...fixed,
      safety: { ...safety, ...settings.safety },
      conversation: { ...conversation, ...settings.conversation },
      relations: { ...relations, ...settings.relations },
    },
  };
});

export type Persona = z.infer<typeof personaSchema>;

export async function loadPersona(path: string): Promise<Persona> {
  const parsed = personaSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
  if (!parsed.success) throw new Error(`[PERSONA_INVALID] ${path}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** The skills that come with `build`: a character who may build a house may also improve it, give it up and look up other families' houses. */
const HOUSE_SKILLS = ["improve_house", "abandon_house", "list_houses"] as const satisfies readonly SkillName[];

/** The basic functions every character has, whatever its own list says: results ask for them (a player must move first). */
const BASIC_SKILLS = ["wait"] as const satisfies readonly SkillName[];

/** The skills a character may use: its own list or the whole catalog, plus the house skills when it may build, and the basic ones. */
export function personaSkills(persona: Pick<Persona, "skills">): readonly SkillName[] {
  const skills = persona.skills ?? SKILL_NAMES;
  const granted: readonly SkillName[] = skills.includes("build") ? [...HOUSE_SKILLS, ...BASIC_SKILLS] : BASIC_SKILLS;
  return [...skills, ...granted.filter((skill) => !skills.includes(skill))];
}
