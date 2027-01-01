/**
 * Developer tool: extracts what every block drops in one Minecraft version from its server jar's loot tables into
 * `src/world/data/block-drops/<version>.json`, the data `block-drops.ts` serves. minecraft-data's `blockLoot` for
 * 1.21.4 is the 1.20 file (old names such as `grass`, shears conditions missing), so hand-written lists grew around it
 * (`collection-facts.ts`, the brain's gathering); the jar holds the real tables as data.
 *
 * Run once per supported version and commit the file: `bun src/world/block-drops-extract.ts <server.jar> <version>`.
 * The runtime never reads a jar.
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { BlockDrop } from "./block-drops.js";
import { readZipEntries } from "./smelting-extract.js";

const BLOCK_TABLES = /^data\/minecraft\/loot_table\/blocks\/([^/]+)\.json$/u;

interface Condition {
  readonly condition: string;
  readonly chance?: number;
  readonly chances?: readonly number[];
  readonly unenchanted_chance?: number;
  readonly properties?: Readonly<Record<string, string>>;
  readonly predicate?: { readonly items?: string | readonly string[]; readonly predicates?: Readonly<Record<string, unknown>> };
  readonly terms?: readonly Condition[];
}

interface Entry {
  readonly type: string;
  readonly name?: string;
  readonly conditions?: readonly Condition[];
  readonly children?: readonly Entry[];
  readonly functions?: readonly LootFunction[];
  /** How often a roll draws this entry against the pool's others; 1 when unset. */
  readonly weight?: number;
}

/** A number a table gives, or draws: evenly from `min` to `max` (uniform), or `n` times with chance `p` (binomial). */
type LootNumber = number | { readonly min?: number; readonly max?: number; readonly n?: number; readonly p?: number };

interface Pool {
  readonly rolls?: LootNumber;
  readonly conditions?: readonly Condition[];
  readonly entries: readonly Entry[];
  readonly functions?: readonly LootFunction[];
}

/** What a table does to the stack it drops, as far as its size goes. */
interface LootFunction {
  readonly function: string;
  readonly count?: LootNumber;
  readonly add?: boolean;
  readonly parameters?: { readonly extra?: number };
  readonly limit?: number | { readonly max?: number };
}

function mostNumber(drawn: LootNumber | undefined): number {
  return typeof drawn === "number" ? drawn : drawn?.max ?? drawn?.n ?? 1;
}

/**
 * The largest stack the functions leave of one item, at no fortune (a bonus counts only what it adds without the
 * enchantment). Functions that ask for a block state (a candle's count, a snow layer's) are all taken: the most of any state.
 */
function mostOf(functions: readonly LootFunction[]): number {
  let most = 1;
  let added = 0;
  for (const { function: name, count, add, parameters, limit } of functions) {
    if (name === "minecraft:set_count") {
      if (add === true) added += mostNumber(count);
      else most = Math.max(most, mostNumber(count));
    } else if (name === "minecraft:apply_bonus") added += parameters?.extra ?? 0;
    else if (name === "minecraft:limit_count") {
      const cap = typeof limit === "number" ? limit : limit?.max ?? Infinity;
      return Math.min(cap, most + added);
    }
  }
  return most + added;
}

/** The share of one non-add `set_count`'s draws that give at least one item (uniform from `min`, binomial with `p`). */
function shareOfCount(count: LootNumber | undefined): number {
  if (typeof count !== "object") return 1;
  if (count.n !== undefined && count.p !== undefined) return 1 - (1 - count.p) ** count.n;
  if (count.min !== undefined && count.max !== undefined && count.min < 1) return count.max / (count.max - count.min + 1);
  return 1;
}

/** The share of a stack's draws that are not empty: the largest share among the functions that set its count. */
function shareOf(functions: readonly LootFunction[]): number {
  const shares = functions
    .filter(({ function: name, add }) => name === "minecraft:set_count" && add !== true)
    .map(({ count }) => shareOfCount(count));
  return shares.length > 0 ? Math.max(...shares) : 1;
}

/** What a set of conditions asks of a break, as far as gathering cares: how likely, which tool, which block state. */
interface Requirement {
  readonly chance: number;
  readonly tool?: string;
  readonly state?: Readonly<Record<string, string>>;
}

function shortId(id: string): string {
  return id.startsWith("minecraft:") ? id.slice("minecraft:".length) : id;
}

/** The tool a `match_tool` asks for: silk touch by enchantment, else the item (or tag) it names. */
function toolOf(condition: Condition): string | null {
  if (condition.condition === "minecraft:match_tool") {
    if (condition.predicate?.predicates?.["minecraft:enchantments"] !== undefined) return "silk_touch";
    const items = condition.predicate?.items;
    if (items === undefined) return null;
    return (typeof items === "string" ? [items] : items).map(shortId).join(" or ");
  }
  if (condition.condition === "minecraft:any_of") {
    const tools = (condition.terms ?? []).map(toolOf);
    return tools.every((tool) => tool !== null) ? tools.join(" or ") : null;
  }
  return null;
}

/**
 * Fold conditions into a requirement. Chances count at no fortune (`table_bonus`'s first level). An inverted tool
 * condition is what an ordinary break already is, so it asks nothing; explosions, locations and entities are not
 * about a break by hand and are left out.
 */
function requirementOf(conditions: readonly Condition[] | undefined, outer: Requirement): Requirement {
  let { chance, tool, state } = outer;
  for (const condition of conditions ?? []) {
    if (condition.condition === "minecraft:random_chance") chance *= condition.chance ?? 1;
    else if (condition.condition === "minecraft:table_bonus") chance *= condition.chances?.[0] ?? 1;
    else if (condition.condition === "minecraft:random_chance_with_enchanted_bonus") chance *= condition.unenchanted_chance ?? 1;
    else if (condition.condition === "minecraft:block_state_property") state = { ...state, ...condition.properties };
    else tool = toolOf(condition) ?? tool;
  }
  return { chance, ...(tool !== undefined && { tool }), ...(state !== undefined && { state }) };
}

type State = Readonly<Record<string, string>>;

/**
 * One drop of a pool: the most the pool gives of it, the block states in which an alternative listed before it drops
 * instead, the share of its `set_count` draws that give one, and the share of breaks whose rolls draw its entry.
 */
interface PoolDrop {
  readonly drop: BlockDrop;
  readonly most: number;
  readonly unless: readonly State[];
  readonly share: number;
  readonly poolShare: number;
}

/**
 * The chance the pool's rolls draw `entry` at least once. A roll draws one entry by weight among those that can be drawn:
 * the entries with no condition of their own, and this one (conditioned entries exclude each other: magma cube froglights).
 */
function poolShareOf(pool: Pool, entry: Entry): number {
  const weightOf = ({ weight = 1 }: Entry) => weight;
  const rivals = pool.entries.filter((other) => other !== entry && (other.conditions ?? []).length === 0);
  const share = weightOf(entry) / rivals.reduce((sum, rival) => sum + weightOf(rival), weightOf(entry));
  const most = mostNumber(pool.rolls);
  const least = typeof pool.rolls === "object" ? pool.rolls.min ?? most : most;
  if (share === 1) return 1;
  let drawn = 0;
  for (let rolls = least; rolls <= most; rolls++) drawn += 1 - (1 - share) ** rolls;
  return drawn / (most - least + 1);
}

/** The states in which one of these entries is sure to drop: those that ask for nothing but a state of the block. */
function certainStates(entries: readonly Entry[]): State[] {
  return entries.flatMap(({ conditions = [] }) => conditions.length > 0 && conditions.every(({ condition }) => condition === "minecraft:block_state_property")
    ? [requirementOf(conditions, { chance: 1 }).state ?? {}] : []);
}

/** The item entries under one entry of a pool in loot order, nested alternatives and groups flattened under their conditions. */
function itemDrops(pool: Pool, entry: Entry, outer: Requirement, poolShare: number, unless: readonly State[] = []): PoolDrop[] {
  const requirement = requirementOf(entry.conditions, outer);
  if (entry.type === "minecraft:item" && entry.name !== undefined) {
    const drop = { item: shortId(entry.name), chance: Number(requirement.chance.toFixed(6)), ...(requirement.tool !== undefined && { tool: requirement.tool }), ...(requirement.state !== undefined && { state: requirement.state }) };
    const functions = [...entry.functions ?? [], ...pool.functions ?? []];
    return [{ drop, most: mostNumber(pool.rolls) * mostOf(functions), unless, share: shareOf(functions), poolShare }];
  }
  const children = entry.children ?? [];
  return children.flatMap((child, i) => itemDrops(pool, child, requirement, poolShare, entry.type === "minecraft:alternatives" ? [...unless, ...certainStates(children.slice(0, i))] : unless));
}

/** Every item drop of a pool, each with the share of its top entry. */
function poolDrops(pool: Pool): PoolDrop[] {
  const requirement = requirementOf(pool.conditions, { chance: 1 });
  return pool.entries.flatMap((entry) => itemDrops(pool, entry, requirement, poolShareOf(pool, entry)));
}

/** The most of `item` the pools give together in one break: at most one entry of each, all in one state of the block. */
function mostTogether(pools: readonly (readonly PoolDrop[])[], item: string, state: State = {}, unless: readonly State[] = []): number {
  const [pool, ...others] = pools;
  if (pool === undefined) return unless.some((other) => Object.entries(other).every(([key, value]) => state[key] === value)) ? -Infinity : 0;
  const possible = pool.filter(({ drop }) => drop.item === item && Object.entries(drop.state ?? {}).every(([key, value]) => (state[key] ?? value) === value));
  return Math.max(mostTogether(others, item, state, unless), ...possible.map((one) => one.most + mostTogether(others, item, { ...state, ...one.drop.state }, [...unless, ...one.unless])));
}

/**
 * The drops of one loot table file (its JSON text), every pool in loot order. `scaleBySetCount` (the block extractor's
 * option) scales a chance by the share of a `set_count` draw that gives at least one item: a stack that can be empty
 * drops less often than its table's chance; `most` is unchanged.
 */
export function tableDrops(json: string, { scaleBySetCount = false }: { readonly scaleBySetCount?: boolean } = {}): BlockDrop[] {
  const pools = ((JSON.parse(json) as { pools?: readonly Pool[] }).pools ?? []).map(poolDrops);
  return pools.flat().map(({ drop: { item, chance, ...asks }, share, poolShare }) => {
    const most = mostTogether(pools, item);
    return { item, chance: Number((chance * poolShare * (scaleBySetCount ? share : 1)).toFixed(6)), ...(most > 1 && { most }), ...asks };
  });
}

/** Every block's drops, by block id, sorted by id. */
export function extractBlockDrops(jar: Uint8Array): Record<string, BlockDrop[]> {
  const entries = readZipEntries(jar);
  const blocks: Record<string, BlockDrop[]> = {};
  for (const name of [...entries.keys()].sort()) {
    const block = BLOCK_TABLES.exec(name)?.[1];
    if (block === undefined) continue;
    blocks[block] = tableDrops(entries.get(name)!(), { scaleBySetCount: true });
  }
  return blocks;
}

if (import.meta.main) {
  const [jar, version] = process.argv.slice(2);
  if (jar === undefined || version === undefined) {
    console.log("Usage: bun src/world/block-drops-extract.ts <server.jar> <version>");
    process.exit(2);
  }
  const blocks = extractBlockDrops(new Uint8Array(readFileSync(jar)));
  const file = new URL(`./data/block-drops/${version}.json`, import.meta.url);
  writeFileSync(file, `${JSON.stringify({ version, blocks })}\n`);
  console.log(`${Object.keys(blocks).length} block loot tables written to ${file.pathname}`);
}
