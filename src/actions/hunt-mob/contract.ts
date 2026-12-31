import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { actionResultSchema, type ActionOutput } from "../action.js";
import { registryNameSchema } from "../registry-name.js";

export const COLLECT_MOB_DROP = "collect_mob_drop" as const;
export const COLLECT_MOB_DROP_DESCRIPTION =
  "Collect an observed inventory gain of one exact drop from loaded mobs of one exact type. Approaches the selected quarry, delegates fighting to the shared combat controller under the current combat policy, then collects observed drops. Arrow collection automatically disables bow use for the entire request, including defensive interruptions, so collected arrows are not spent. Other combat permissions are preserved. This resource objective does not grant weapon, terrain, recovery, or engagement-health permissions. Automatic defensive pursuit preferences do not remove the explicitly requested quarry. Hostile quarry is refused outright unless a shield is carried and permitted, or allow_without_shield is passed to accept unblocked hits; passive quarry is unaffected. An animal standing inside another owner's region or one of the bot's own built boxes (its own plots do not count) is never hunted without region_id (a hostile one there still is); an answer that found no other quarry counts those left alone. A species that outmatches the bot (its melee margin under fight_margin, or unknown) is refused before the first step and on each later target unless allow_below_margin is passed. Completion is the requested inventory gain: once it is carried the call answers succeeded, and what came after it (an unsafe handoff, an interruption) is reported in afterGoal, never as a failure. Results separate collection termination from safe, unsafe, or interrupted handoff, and name observed mobs and item entities, positions, and pickup evidence. Item sightings alone do not identify which mob dropped them; disappearance alone does not prove pickup or destruction. Use set_survival_policy to change combat permissions. With no drop_name the goal is kills: max_kills (1-64) ends the hunt, loose drops are picked up and listed as gained, and the result counts the kills; region_id (one of your own protected areas) makes the quarry only the grown animals of that type standing inside it (built boxes included), and keep_adults leaves that many grown ones alive there.";

export const huntMobInputSchema = z
  .strictObject({
    mob_name: registryNameSchema.describe("Exact entity registry name, such as sheep, blaze, or enderman."),
    drop_name: registryNameSchema.optional().describe(
      "Exact item registry name whose inventory gain is requested, such as white_wool. Leave it out for a hunt whose goal is kills (give max_kills).",
    ),
    max_kills: z.number().int().min(1).max(64).optional().describe(
      "A hunt with no drop_name: it ends after this many kills of the quarry (1-64). Loose drops are picked up and listed as gained. Not with drop_name.",
    ),
    region_id: z.number().int().positive().safe().optional().describe(
      "One of your own protected areas (by its id): the quarry is only the grown animals of mob_name standing inside it. Needs max_kills; refused when the id is not one of your areas.",
    ),
    keep_adults: z.number().int().min(0).max(64).optional().describe(
      "With region_id: the hunt ends when this many grown animals or fewer of mob_name stand inside the area, counted again before each engagement and each attack. 0 allows emptying the grown ones; the number is yours, there is no default.",
    ),
    count: z.number().int().positive().safe().default(1).describe("How many new drop items to collect."),
    observe_for_ms: z
      .number()
      .int()
      .nonnegative()
      .safe()
      .default(0)
      .describe(
        "Without camping: one finite observation window after the first absence of loaded quarry; zero returns immediately and the window never renews. With camp_spawner: required positive wait before returning, and a second wait of the same duration at the spawner. No quarry there returns observation_exhausted. Reflex suspension does not renew either deadline. Game time at 20 ticks a second (45 000 = 900 world ticks at any server speed), ending at the first server time packet after it; a wall-clock backstop of 3 x (ticks + 20) x 50 ms ends it on a stopped server; with no server time heard it is real milliseconds.",
      ),
    camp_spawner: z
      .boolean()
      .default(false)
      .describe(
        "Remember the closest loaded spawner at admission. After the absence wait, navigate back near that same spawner and wait once more for quarry. Requires positive observe_for_ms. Does not verify spawner mob type or spawn eligibility. Missing/destroyed spawners or failed return routes stop the request.",
      ),
    allow_without_shield: z
      .boolean()
      .default(false)
      .describe(
        "Fight a hostile species with no shield. Leave this out and a hostile quarry - skeleton, blaze, creeper, and every other mob in the hostile category, which includes hoglins, phantoms, slimes, magma cubes and ghasts - is refused before the first step unless a shield is carried and the combat policy permits shield use. Passing true is a deliberate choice to take unblocked hits for this request; it is not a fallback to retry with. Passive quarry such as chickens never needs it.",
      ),
    allow_below_margin: z.boolean().default(false).describe(
      "Fight a species that outmatches the bot: its melee margin under fight_margin, or unknown. Leave it out and such a hunt is refused before the first step and on each later target. Passing true is a deliberate choice for this request.",
    ),
  })
  .refine((value) => !value.camp_spawner || value.observe_for_ms > 0, {
    message: "camp_spawner requires a positive observe_for_ms to bound each absence wait.",
    path: ["observe_for_ms"],
  })
  .superRefine((value, context) => {
    const refuse = (path: string, message: string) => context.addIssue({ code: "custom", message, path: [path] });
    const goalIsKills = value.drop_name === undefined;
    if (!goalIsKills) {
      for (const name of ["max_kills", "region_id", "keep_adults"] as const)
        if (value[name] !== undefined) refuse(name, `${name} belongs to a hunt whose goal is kills: leave drop_name out.`);
      return;
    }
    if (value.max_kills === undefined) refuse("drop_name", "Give drop_name (the item to collect), or max_kills for a hunt whose goal is kills.");
    if (value.keep_adults !== undefined && value.region_id === undefined) refuse("keep_adults", "keep_adults counts the grown animals of one area: give region_id too.");
    if (value.camp_spawner || value.observe_for_ms > 0) refuse("observe_for_ms", "A hunt whose goal is kills does not wait or camp: leave observe_for_ms and camp_spawner out.");
  });

/** The goal of a hunt with no drop: kills. `regionId` limits the quarry to one own region's grown animals; `keepAdults` is the floor. */
export interface CullGoal {
  readonly maxKills: number;
  readonly regionId?: number;
  readonly keepAdults?: number;
}

export interface HuntMobRequest {
  readonly mobName: string;
  /** The requested drop; the empty string in a hunt whose goal is kills (`cull`). */
  readonly dropName: string;
  /** Set when the goal is kills (no drop_name): `count` then holds `cull.maxKills`. */
  readonly cull?: CullGoal;
  readonly count: number;
  readonly observeForMs: number;
  readonly campSpawner: boolean;
  /** Consent to fight a hostile species unshielded; meaningless for passive quarry. */
  readonly allowWithoutShield: boolean;
  /** Consent to fight below the policy's melee margin, or when it is unknown. */
  readonly allowBelowMargin: boolean;
}

export function parseHuntMobRequest(input: unknown): HuntMobRequest {
  const value = huntMobInputSchema.parse(input ?? {});
  return {
    mobName: value.mob_name,
    dropName: value.drop_name ?? "",
    ...(value.drop_name === undefined && {
      cull: {
        maxKills: value.max_kills!,
        ...(value.region_id !== undefined && { regionId: value.region_id }),
        ...(value.keep_adults !== undefined && { keepAdults: value.keep_adults }),
      },
    }),
    count: value.drop_name === undefined ? value.max_kills! : value.count,
    observeForMs: value.observe_for_ms,
    campSpawner: value.camp_spawner,
    allowWithoutShield: value.allow_without_shield,
    allowBelowMargin: value.allow_below_margin,
  };
}

/**
 * One loaded mob the hunt saw, as it stood when the pursuit last scanned.
 *
 * The status view lists entities within sixteen blocks because it is built for
 * the fight, so nothing told a model where a rabbit sixty-five blocks off was
 * standing. The hunt's own sightings are what close that gap: a model that
 * reads a stop with a position in it can navigate closer and ask again.
 */
export const huntTargetSightingSchema = z.strictObject({
  species: z.string(),
  id: z.number().int(),
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
  /** Blocks between the bot and the mob when the sighting was taken. */
  distance: z.number().nonnegative(),
});

export type HuntTargetSighting = z.output<typeof huntTargetSightingSchema>;

export const huntDropSightingSchema = z.strictObject({
  id: z.number().int(),
  item: z.string(),
  /** Last readable stack size, not a sum across merging entities or partial pickups. */
  observedCount: z.number().int().positive(),
  position: z.strictObject({ x: z.number(), y: z.number(), z: z.number() }),
  /** Loaded block cells at the last item observation; null means unknown, not air. */
  blocks: z.strictObject({
    atPosition: z.string().nullable().describe("Block containing the item's last observed position; null if unloaded."),
    belowPosition: z
      .string()
      .nullable()
      .describe("Block one cell below that position; null if unloaded. This is not necessarily its landing surface."),
  }),
  /** Time of the sighting, so evidence from a terminated attempt is not mistaken for a fresh world scan. */
  observedAt: z.string().datetime(),
  firstSeen: z.enum(["already_loaded", "during_hunt"]),
  state: z.enum(["loaded", "no_longer_observed"]),
  /** A collection event identifies the collector; inventory gain remains the hunt's success proof. */
  collectedByBot: z.boolean(),
  collectedByOther: z.boolean(),
});
export type HuntDropSighting = z.output<typeof huntDropSightingSchema>;

export const huntRetargetSchema = z.strictObject({
  fromTargetId: z.number().int(),
  toTargetId: z.number().int(),
  position: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() }),
  distance: z.number().nonnegative(),
  reason: z.string(),
});

/** What a hunt whose goal is kills reports beside the common evidence (`HuntMobRequest.cull`). */
export const cullEvidenceSchema = z.strictObject({
  maxKills: z.number().int().positive(),
  regionId: z.number().int().nullable(),
  keepAdults: z.number().int().nonnegative().nullable(),
  /** Why it ended done: the kill bound, the floor, or no room for the drops; null when it ended another way. */
  end: z.enum(["max_kills", "keep_adults", "inventory_full"]).nullable(),
  /** The grown animals of the quarry's kind left in the region when the hunt ended; null without a region. */
  grownLeft: z.number().int().nonnegative().nullable(),
  /** The inventory's net gain over the hunt, item by item: loose drops picked up, not attributed to a kill. */
  gains: z.array(z.strictObject({ item: z.string(), count: z.number().int().positive() })),
});

export const huntEvidenceSchema = z.strictObject({
  mob: z.string(),
  /** The requested drop; empty in a hunt whose goal is kills, where `requested` is `max_kills` and `gained` the kills. */
  drop: z.string(),
  /** Quarry that died by this bot's attacks in this hunt. */
  kills: z.number().int().nonnegative().optional(),
  /** Loaded animals of the quarry's kind left alone inside protected areas at the hunt's end. */
  skippedInRegions: z.number().int().nonnegative().optional(),
  cull: cullEvidenceSchema.optional(),
  /** The drop is in the item family `arrow`: the hunt reserved the bow for the pickup (the result text says so). */
  arrowHunt: z.boolean().optional(),
  requested: z.number().int().positive(),
  gained: z.number().int().nonnegative(),
  inventoryBefore: z.number().int().nonnegative(),
  inventoryAfter: z.number().int().nonnegative(),
  targetsEngaged: z.number().int().nonnegative(),
  /** Actual selected-entity changes; excludes the first selection and same-target retries. */
  retargets: z.number().int().nonnegative(),
  targetChanges: z.array(huntRetargetSchema),
  targetDeathsObserved: z.number().int().nonnegative(),
  attacks: z.number().int().nonnegative(),
  /** Every way the controller fought across the hunt's engagements. */
  combatStyles: z.array(z.enum(["bow", "shielded_melee", "melee"])),
  /** Ranged windups - bow draws, blaze charges - met with a raised shield. */
  projectileGuards: z.number().int().nonnegative(),
  /** Items other than the requested drop picked up from the kills. */
  otherDropsCollected: z.number().int().nonnegative(),
  /** Every loaded mob the pursuit announced, nearest first; animals inside protected regions are not announced. */
  targets: z.array(huntTargetSightingSchema),
  /** Observed item entities, including reflex-time drops; no claim that every item came from a hunted mob. */
  drops: z.array(huntDropSightingSchema),
});

export type HuntEvidence = z.output<typeof huntEvidenceSchema>;
export const huntHandoffSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("safe"),
    observedAt: z.number(),
    basis: z.enum(["clear", "separated", "sheltered"]),
    position: z.strictObject({ x: z.number(), y: z.number(), z: z.number() }),
  }),
  z.strictObject({
    kind: z.literal("unsafe"),
    observedAt: z.number(),
    reason: z.string(),
    position: z.strictObject({ x: z.number(), y: z.number(), z: z.number() }),
  }),
  z.strictObject({ kind: z.literal("interrupted"), reason: z.string() }),
]);
export const huntTerminationSchema = z.enum([
  "quantity_collected",
  "no_loaded_targets",
  "drop_not_given",
  "observation_exhausted",
  "spawner_unavailable",
  "spawner_unreachable",
  "targets_unreachable",
  "shield_required",
  "outmatched",
  "capability_blocked",
  "inventory_full",
  "inventory_changed",
  "interrupted",
  "execution_failed",
  "invalid_request",
]);
export type HuntTermination = z.output<typeof huntTerminationSchema>;
export const huntMobResultSchema = actionResultSchema({
  hunt: huntEvidenceSchema,
  termination: huntTerminationSchema,
  handoff: huntHandoffSchema,
});
export type HuntMobResult = z.output<typeof huntMobResultSchema>;
export type HuntMobOutput = ActionOutput<typeof COLLECT_MOB_DROP, HuntMobResult>;

export const huntMobAnnotations = {
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} satisfies ToolAnnotations;

export const huntMobOutcomes = {
  outmatched: (mob: string, margin: number, fightMargin: number, weapon: string | null, armor: number) =>
    `[HUNT_OUTMATCHED] Refused before approaching: a fresh ${mob} leaves a melee margin of ${margin.toFixed(2)}, under fight_margin ${fightMargin}, with ${weapon ?? "bare hands"} and armour ${armor}; a better weapon or armour raises it.`,
  outmatchedUnknown: (mob: string) =>
    `[HUNT_OUTMATCHED] Refused before approaching: a ${mob}'s melee damage varies and none has been observed, so the margin is unknown.`,
  outmatchedLater: (mob: string, margin: number | null, fightMargin: number, carried: number, count: number) =>
    `[HUNT_OUTMATCHED] Refused to go on: the selected ${mob} leaves a melee margin of ${margin === null ? "unknown" : margin.toFixed(2)}, under fight_margin ${fightMargin}; ${carried} of ${count} carried.`,
  /**
   * A hostile hunt admitted with nothing to block with.
   *
   * The refusal names the parameter that overrides it because a stop a model
   * cannot act on is a stop it will retry unchanged, and it says what the
   * override costs so that granting it stays a decision rather than a reflex.
   */
  shieldNotCarried: (mob: string, facts: string) =>
    `[HUNT_NO_SHIELD] Refused before approaching: ${mob} is a hostile mob and no shield is carried; ${facts}; ` +
    `allow_without_shield: true accepts unblocked hits.`,
  shieldNotPermitted: (mob: string) =>
    `[HUNT_NO_SHIELD] Refused before approaching: ${mob} is a hostile mob and, though a shield is carried, the combat policy forbids shield use, so the fight would be unshielded. ` +
    `Permit shields with set_survival_policy, or repeat this request with allow_without_shield: true to accept unblocked hits from this species.`,
  /**
   * A shield that was carried when the hunt began and is gone at a later check. The hunt has started, so the
   * refusal says so and names the drops it already carries; the admission text would send the model back to
   * the start of a hunt that is past it.
   */
  shieldGone: (carried: number, count: number) =>
    `[HUNT_NO_SHIELD] Refused to go on: no shield remains after the hunt began; ${carried} of ${count} carried; ` +
    `allow_without_shield: true accepts unblocked hits.`,
  unknownMob: (mob: string) => `[UNKNOWN_HUNT_MOB] Minecraft has no entity registry entry named ${mob}.`,
  unknownDrop: (drop: string, similar: readonly string[] = [], mobAnswer: string | null = null) =>
    mobAnswer !== null
      ? `[UNKNOWN_HUNT_DROP] ${mobAnswer}.`
      : `[UNKNOWN_HUNT_DROP] Minecraft has no item registry entry named ${drop}.${similar.length === 0 ? "" : ` Its closest item ids are ${similar.join(", ")}.`}`,
  /** The code and the start `No loaded` stay for `l6fix-counts.py` and the recorded benches; the young case is the only new variant. */
  noLoadedTarget: (mob: string, drop: string, gained: number, requested: number, onlyYoungLoaded = false) =>
    onlyYoungLoaded
      ? `[HUNT_TARGET_NOT_LOADED] Only young ${mob} loaded (they drop nothing) after observing ${drop} ${gained}/${requested}.`
      : `[HUNT_TARGET_NOT_LOADED] No loaded ${mob} remained after observing ${drop} ${gained}/${requested}.`,
  /** Before the body: the region is not one of this bot's own in this dimension (never made, released, someone else's). */
  regionNotOwn: (regionId: number) =>
    `[HUNT_REGION_NOT_OWN] Region #${regionId} is not one of your protected areas here (it does not exist, was released, is in another dimension or belongs to someone else), so nothing was hunted. Use the id protect_region gave for your own area.`,
  /** The own region was released while the hunt ran: the kills so far stand, the rest of the area is no longer the bot's to cull. */
  regionReleased: (regionId: number, kills: number) =>
    `[HUNT_REGION_NOT_OWN] Region #${regionId} stopped being one of your protected areas during the hunt (released), after ${kills} kills; nothing more was hunted.`,
  /** A hunt whose goal is kills found no more quarry: the same code and start as the drop form. In an area, only its grown animals are culled. */
  noLoadedKillTarget: (mob: string, regionId: number | undefined, kills: number, maxKills: number) =>
    `[HUNT_TARGET_NOT_LOADED] No loaded ${mob} remained${regionId === undefined ? "" : ` in region #${regionId}`} after ${kills} kills of ${maxKills}.` +
    (regionId === undefined ? "" : " Only grown animals standing inside the area are culled (young ones never are): look at what is left there before asking again."),
  /** No room for the drops: with no kill yet the hunt did nothing, with kills it ends done (see `formatHuntMobResult`). */
  inventoryFullAfter: (kills: number) =>
    `[INVENTORY_FULL] No free slot or matching stack space for the drops: inventory full after ${kills} kills. Make room (drop or store items), then hunt again.`,
  /** `variant`: only some of the mob's variants drop it (a sheep's colour), so the kills may have been of another colour or kind. */
  dropNotGiven: (mob: string, drop: string, kills: number, chance: number | null = null, variant = false) =>
    variant
      ? `[HUNT_DROP_NOT_GIVEN] ${kills} ${mob} killed and none gave ${drop}: either these ${mob} were of another colour or kind (only some give ${drop}), or the drops were not picked up: look where they died, then for other ${mob}, or use another item.`
      : `[HUNT_DROP_NOT_GIVEN] ${kills} ${mob} killed and none gave ${drop}` +
        (chance !== null && chance >= 1
          ? `: a ${mob} always drops it, so the drops were not picked up (out of reach, despawned or taken). Look for them where the ${mob} died, or check the inventory is not full.`
          : (chance === null
              ? ": it is dropped only under a condition (a cooked drop only when the mob burns as it dies). "
              : `, which a ${mob} drops with a chance of ${Number((chance * 100).toPrecision(3))} % per kill: getting nothing in ${kills} kills is under 1 % luck, so it is dropped only under a condition (a cooked drop only when the mob burns as it dies). `) +
            `Hunt ${mob} for its raw drop and cook that (smelt_item) instead of hunting more.`),
  tooHurt: (mob: string, health: number, minimum: number) =>
    `[HUNT_TOO_HURT] Health ${health} is below the ${minimum} needed to start a fight with a ${mob}; eat or rest first.`,
  /** The pursuit's own reason names where the mob was and how far, so the model can walk closer and ask again. */
  approachStopped: (mob: string, reason: string) =>
    `[HUNT_APPROACH_STOPPED] Could not complete an engagement with the selected ${mob}: ${reason}`,
  attackFailed: (mob: string, observation: string) =>
    `[HUNT_ATTACK_FAILED] Combat with the selected ${mob} failed: ${observation}`,
  combatStopped: (mob: string) => `[HUNT_COMBAT_STOPPED] The session stopped the fight with the selected ${mob}.`,
  botDied: (mob: string) => `[HUNT_BOT_DIED] The bot died fighting the selected ${mob}.`,
  dropApproachStopped: (drop: string, reason: string) =>
    `[HUNT_DROP_APPROACH_STOPPED] Pathfinder could not reach the observed ${drop} item: ${reason}.`,
  dropNotCollected: (drop: string) =>
    `[HUNT_DROP_NOT_COLLECTED] Pathfinder reached the observed ${drop} item without an inventory gain.`,
} as const;
