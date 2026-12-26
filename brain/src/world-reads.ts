// Reads of the world the brain asks for: the view_block_drops replies (drop sources, where mobs are, what words are) and the nearest explored biome.
import { z } from "zod";
import { mobSourceSchema, mobWhereaboutsSchema, nameFactsSchema, type MobWhereabouts, type NameFacts } from "./gathering/mob-source.ts";
import { biomesSeenSql, nearestBiomeSql } from "./bot-data-sql.ts";
import type { KnowledgeRead } from "./runtime-query.ts";
import type { Position } from "./runtime-client.ts";

/** A tool call of the runtime: the tool, its arguments and the rationale the call log keeps; the reply is the tool's `response.data`. */
export type ToolCall = (name: string, args: Readonly<Record<string, unknown>>, rationale: string) => Promise<unknown>;

/** A food the automatic eaters may choose, as `view_block_drops` `foods` lists it: its points and the cooked form it smelts into. */
export interface Food {
  readonly name: string;
  readonly points: number;
  readonly cooksInto: { readonly name: string; readonly points: number } | null;
}

/** The reads of the world the brain asks the runtime for. */
export interface WorldReadsRuntime {
  /** Every food the automatic eaters may choose, best points first (`view_block_drops` `foods`); kept once read, a failed read is asked again. */
  foods(): Promise<readonly Food[]>;
  /** Where each named mob spawns, was last seen and is loaded, keyed by mob (`view_block_drops` `mobs`); a name that is no entity is left out. */
  mobWhereabouts(mobs: readonly string[]): Promise<Readonly<Record<string, MobWhereabouts>>>;
  /** What the server's registries say each word is, keyed by word (`view_block_drops` `names`). */
  nameFacts(names: readonly string[]): Promise<Readonly<Record<string, NameFacts>>>;
  /** The middle and distance of the nearest explored chunk in the dimension she is in whose biome samples include `biome`; null when none. */
  nearestBiome(biome: string, from: Position): Promise<{ readonly x: number; readonly z: number; readonly distance: number } | null>;
  /** The biomes sampled in the explored chunks of the dimension she is in, by name in name order; rejects when the read fails. */
  biomesSeen(): Promise<readonly string[]>;
}

const replyEnvelopeSchema = z.object({ result: z.unknown() });

/** A `view_block_drops` reply (`result.drops`), read loosely: only the fields the brain uses; unknown keys are ignored. */
const blockDropsSchema = z.object({
  result: z.object({
    error: z.string().optional(),
    drops: z.object({
      items: z.array(z.object({
        item: z.string(),
        sources: z.array(z.object({ block: z.string(), chance: z.number(), planted: z.boolean(), seed: z.string().optional() })),
        mobs: z.array(mobSourceSchema).default([]),
      })),
      blocks: z.array(z.object({
        block: z.string(),
        drops: z.array(z.object({ item: z.string(), tool: z.string().optional() })),
      })).default([]),
    }).optional(),
  }),
});

/**
 * The drop data a `view_block_drops` reply holds. A read that ended as a runtime failure holds none and throws: an empty
 * answer would say nothing drops what was asked (review 2026-12-26). A "failed" one for an unknown name still holds the rest.
 */
export function answeredDrops(reply: unknown) {
  const { result } = blockDropsSchema.parse(reply);
  if (result.drops === undefined) throw new Error(`could not read what drops (${result.error ?? "no data"}): try again`);
  return result.drops;
}

const foodSchema = z.object({ name: z.string(), points: z.number(), cooksInto: z.object({ name: z.string(), points: z.number() }).nullable() });
const foodsReplySchema = z.object({ result: z.object({ drops: z.object({ foods: z.array(foodSchema) }) }) });

/**
 * A reader of the foods (`view_block_drops` `foods`): asked once, its answer kept for the session; a failed or malformed read
 * is not kept, so the next ask reads again.
 */
export function createFoodsReader(call: ToolCall): () => Promise<readonly Food[]> {
  let kept: Promise<readonly Food[]> | null = null;
  return () => {
    if (kept === null) {
      const read = call("view_block_drops", { foods: true }, "Work out which foods the bot may eat.").then((reply) => foodsReplySchema.parse(reply).result.drops.foods);
      kept = read;
      read.catch(() => { if (kept === read) kept = null; });
    }
    return kept;
  };
}

const mobsReplySchema = z.object({ drops: z.object({ mobs: z.array(mobWhereaboutsSchema) }) });
const namesReplySchema = z.object({ drops: z.object({ names: z.array(nameFactsSchema) }) });

/** The whereabouts in a `view_block_drops` result (`drops.mobs`), keyed by mob; a malformed one throws. */
export function parseMobWhereabouts(result: unknown): Record<string, MobWhereabouts> {
  return Object.fromEntries(mobsReplySchema.parse(result).drops.mobs.map((mob) => [mob.mob, mob]));
}

/** The name facts in a `view_block_drops` result (`drops.names`), keyed by word; a malformed one throws. */
export function parseNameFacts(result: unknown): Record<string, NameFacts> {
  return Object.fromEntries(namesReplySchema.parse(result).drops.names.map((fact) => [fact.name, fact]));
}

/** Where each named mob is (`view_block_drops` `mobs`), keyed by mob. */
export async function readMobWhereabouts(call: ToolCall, mobs: readonly string[]): Promise<Record<string, MobWhereabouts>> {
  const { result } = replyEnvelopeSchema.parse(await call("view_block_drops", { mobs: [...mobs] }, "Work out where those mobs are."));
  return parseMobWhereabouts(result);
}

/** What the registries say each word is (`view_block_drops` `names`), keyed by word. */
export async function readNameFacts(call: ToolCall, names: readonly string[]): Promise<Record<string, NameFacts>> {
  const { result } = replyEnvelopeSchema.parse(await call("view_block_drops", { names: [...names] }, "Work out what those words are."));
  return parseNameFacts(result);
}

type QueryRows = readonly (readonly (string | number | null)[])[];

/**
 * The middle and distance (blocks, rounded) of the explored chunk nearest to `from` in `dimension` holding `biome` in its
 * biome samples; null when none, or when the biome or dimension cannot go in the SQL (no query is sent then).
 */
export async function readNearestBiome(
  query: (sql: string) => Promise<QueryRows>,
  biome: string,
  from: Position,
  dimension: string,
): Promise<{ readonly x: number; readonly z: number; readonly distance: number } | null> {
  const sql = nearestBiomeSql(biome, from, dimension);
  if (sql === null) return null;
  const row = (await query(sql))[0];
  if (row === undefined) return null;
  const x = Number(row[0]);
  const z = Number(row[1]);
  return { x, z, distance: Math.round(Math.hypot(x - from.x, z - from.z)) };
}

/**
 * The biomes sampled in the explored chunks of `dimension`, by name in name order. Rejects when the statement cannot be
 * made or the page is incomplete (a truncated or failed read is never an answer, so it never names a biome as new).
 */
export async function readBiomesSeen(query: (sql: string) => Promise<KnowledgeRead<readonly (string | number | null)[]>>, dimension: string): Promise<readonly string[]> {
  const sql = biomesSeenSql(dimension);
  if (sql === null) throw new Error("biomes seen: the dimension cannot go in the SQL");
  const read = await query(sql);
  if (!read.complete) throw new Error("biomes seen: the read is incomplete");
  return read.values.map((row) => String(row[0]));
}
