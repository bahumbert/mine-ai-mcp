// The runtime status fields the brain accepts, including optional fields from newer runtimes.
import { z } from "zod";
import { MOB_KINDS } from "#src/actions/view-status/contract.js";
import { MOB_AGES } from "#src/world/mob-age.js";
import { sightingPlaceSchema } from "#src/world/sighting-words.js";

export const positionSchema = z.object({ x: z.number(), y: z.number(), z: z.number() });
const gearSlot = z.enum(["hand", "off-hand", "head", "torso", "legs", "feet"]);

export const viewStatusSchema = z.object({
  result: z.object({
    situation: z.object({
      position: positionSchema.extend({
        onGround: z.boolean().optional(),
        inWater: z.boolean().optional(),
        inLava: z.boolean().nullable().optional(),
      }),
      dimension: z.string().default("minecraft:overworld"),
      difficulty: z.string().optional(),
      observedAt: z.string().optional(),
      lastDeath: z.unknown().optional(),
      recentDeaths: z.array(z.unknown()).optional(),
      vitals: z.object({
        health: z.number(), food: z.number(), saturation: z.number().optional(),
        armour: z.number().nullable().optional(), armourToughness: z.number().nullable().optional(),
        burn: z.object({ ticks: z.number(), hp: z.number() }).nullable().optional(),
      }),
      armourWorn: z.array(z.object({ slot: z.string(), item: z.string().nullable() })).nullable().optional(),
      armourCarried: z.array(z.object({ item: z.string(), count: z.number(), slot: z.string().optional() })).nullable().optional(),
      armourNext: z.array(z.strictObject({ slot: z.enum(["head", "torso", "legs", "feet"]), item: z.string(), table: z.boolean(), missing: z.array(z.strictObject({ item: z.string(), count: z.number().int() })), smelt: z.array(z.strictObject({ item: z.string(), count: z.number().int() })).optional() })).optional(),
      gearBetter: z.array(z.strictObject({ slot: gearSlot, item: z.string(), sourceSlot: z.number().int().nullable() })).optional(),
      gearOutclassed: z.array(z.string()).optional(),
      gearOutclassedHeld: z.array(z.strictObject({ item: z.string(), betterHeld: z.boolean(), asGood: z.number().int() })).optional(),
      gearCraftable: z.array(z.strictObject({ slot: gearSlot, item: z.string(), table: z.boolean() })).optional(),
      toolUpgrade: z.strictObject({ class: z.string(), item: z.string(), next: z.string(), ingredients: z.array(z.string()), tier: z.enum(["lags", "same", "unknown"]), harvestGain: z.number().int(), ready: z.boolean().optional(), table: z.boolean().optional(), missing: z.array(z.strictObject({ item: z.string(), count: z.number().int() })).optional() }).nullable().optional(),
      light: z.object({ sky: z.number().nullable(), block: z.number().nullable(), openSkyAbove: z.number().nullable() }).nullable().optional(),
      combat: z.object({ melee: z.string().nullable(), bow: z.string().nullable(), arrows: z.number(), shield: z.string().nullable(), exposure: z.number().optional(), rangedItems: z.object({ bow: z.string().nullable(), arrow: z.string().nullable() }).optional() }).nullable().optional(),
      respawn: z.object({ kind: z.enum(["bed", "world_spawn", "last_wake"]), position: positionSchema, distance: z.number().nullable() }).nullable().optional(),
      bedItem: z.string().nullable().optional(),
      chestItem: z.string().nullable().optional(),
      inventory: z.object({
        stacks: z.array(z.object({ name: z.string(), count: z.number(), durability: z.object({ remaining: z.number(), maximum: z.number() }).nullable().default(null), families: z.array(z.string()).default([]), location: z.string().optional(), held: z.boolean().default(false) })),
        foods: z.array(z.object({ name: z.string(), count: z.number(), points: z.number(), saturation: z.number(), cooksInto: z.object({ name: z.string(), points: z.number() }).nullable().optional() })).default([]),
        rawFood: z.object({ allow: z.enum(["emergency_only", "always", "never"]), hungerAtMost: z.number(), healthBelow: z.number(), regenerationHunger: z.number() }).optional(),
      }),
      foes: z.array(z.string()).optional(),
      pickedUp: z.object({ session: z.string(), complete: z.boolean(), items: z.record(z.string(), z.number()) }).optional(),
      nearby: z.object({
        players: z.array(z.object({ username: z.string(), position: positionSchema.nullable() })),
        /** Every hostile the combat policy counts within its range, one entry each; unset from an older runtime. */
        hostiles: z.array(z.object({ name: z.string(), position: positionSchema })).optional(),
        /** The loaded dropped items, nearest first; unset from an older runtime. */
        droppedItems: z.array(z.object({ name: z.string(), count: z.number(), distance: z.number() })).optional(),
        mobs: z.array(z.object({
          name: z.string(), kind: z.enum(MOB_KINDS).optional(), hostile: z.boolean().default(false), count: z.number(),
          /** The group's observed age; unset from an older runtime. */
          age: z.enum(MOB_AGES).optional(),
          /** Set on a grown animal group the bot can breed now (`view_status`'s `breedable`); unset from an older runtime. */
          breedable: z.object({ food: z.string(), carried: z.number(), adults: z.number() }).optional(),
          /** How many of the group's loaded animals have their feet in water (`view_status`'s `inWater`); unset when none, or from an older runtime. */
          inWater: z.number().optional(),
          /** How many of the group's loaded animals lie in a protected area of the bot's own (`view_status`'s `protected`); unset when none, or from an older runtime. */
          protected: z.number().optional(),
          /** The nearest of the group's animals outside protected areas (`view_status`'s `free`, the shape of `nearest`); unset when all are protected. */
          free: z.object({ distance: z.number(), position: positionSchema.optional() }).optional(),
          nearest: z.object({ distance: z.number(), position: positionSchema.optional() }),
        })).default([]),
      }),
      clock: z.object({
        phase: z.enum(["day", "night"]).nullable(), minutesUntilChange: z.number().nullable(),
        timeOfDay: z.number().optional(), worldAge: z.number().optional(), sleeping: z.boolean().optional(), takingBackBed: z.boolean().optional(),
        sleepersNeeded: z.number().int().positive().optional(), lastNightsMinutes: z.array(z.number().nonnegative()).optional(),
      }).optional(),
      vehicle: z.object({ name: z.string(), id: z.number() }).nullable().optional(),
      navigation: z.object({ coverExit: z.object({ at: positionSchema, plannedAt: z.string(), reached: z.boolean() }).nullable().optional() }).optional(),
      sightings: z.array(z.object({ species: z.string(), places: z.array(z.object(sightingPlaceSchema.shape)) })).optional(),
      tools: z.object({
        tools: z.array(z.object({ class: z.string(), item: z.string().nullable() })),
        armour: z.array(z.object({ class: z.string(), item: z.string().nullable() })),
      }).optional(),
    }),
  }),
  survivalPolicy: z.object({
    revision: z.string(),
    effective: z.object({
      navigation: z.object({ dig_straight_down: z.boolean().default(true), scaffold_blocks: z.array(z.string()).default([]), report_open_sky: z.boolean().optional() }),
      combat: z.object({ critical_health: z.number().optional() }).optional(),
      food: z.object({ keep: z.array(z.object({ item: z.string(), count: z.number() })).optional() }).optional(),
    }),
    /** The runtime's default combat policy (`defaults.combat`); unset when an older runtime does not send it. */
    defaults: z.object({ combat: z.record(z.string(), z.unknown()).optional() }).optional(),
    /** Every live override; its lifetime's kind decides whether the brain's stance keeps it (`standing`). */
    overrides: z.array(z.object({ path: z.string(), value: z.unknown(), lifetime: z.object({ kind: z.string() }) })).optional(),
    /** The fight, hide, evade or deflect response in force; null when none; unset when an older runtime does not send it. */
    response: z.object({ kind: z.string() }).nullable().optional(),
  }).optional(),
});
