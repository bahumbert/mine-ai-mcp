// Mob drop sources and their optional whereabouts and combat assessments from view_block_drops.
import { z } from "zod";

/** One mob an item drops from when killed; older runtimes omit the assessments. */
export const mobSourceSchema = z.strictObject({
  mob: z.string(),
  chance: z.number(),
  hostile: z.boolean(),
  spawnsInDimension: z.boolean().optional(),
  loaded: z.number().optional(),
  spawnData: z.boolean().optional(),
  biomes: z.array(z.string()).optional(),
  elsewhere: z.array(z.string()).optional(),
  explored: z.strictObject({ biome: z.string(), x: z.number(), z: z.number(), distance: z.number() }).nullable().optional(),
  lastSeen: z.strictObject({ x: z.number(), y: z.number(), z: z.number(), distance: z.number(), minutesAgo: z.number(), count: z.number() }).nullable().optional(),
  fight: z.strictObject({ margin: z.number().nullable(), fightMargin: z.number(), estimate: z.literal("species") }).optional(),
});

export type MobSource = Readonly<z.infer<typeof mobSourceSchema>>;
