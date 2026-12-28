/**
 * Developer tool: extracts what every mob drops in one Minecraft version from its server jar's entity loot tables into
 * `src/world/data/mob-drops/<version>.json`, the data `mob-drops.ts` serves (live 2026-10-04: with block loot tables
 * only, `get_items` planned a bed's wool from string and never thought of sheep).
 *
 * Run once per supported version and commit the file: `bun src/world/mob-drops-extract.ts <server.jar> <version>`
 * (the unbundled jar, `versions/<version>/server-<version>.jar`). The runtime never reads a jar.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { tableDrops } from "./block-drops-extract.js";
import type { MobDrop } from "./mob-drops.js";
import { readZipEntries } from "./smelting-extract.js";

/** `entities/sheep.json` (group 2 unset), and a variant's own table such as `entities/sheep/white.json` (group 2: `/white`). */
const ENTITY_TABLES = /^data\/minecraft\/loot_table\/entities\/([^/]+)(\/[^/]+)?\.json$/u;

/** One mob's loot tables: each item at its best chance over all of them, the base table's items, and each variant table's items. */
interface MobLootTables {
  readonly chances: Map<string, number>;
  readonly base: Set<string>;
  readonly variants: Set<string>[];
}

/**
 * An item only some of a mob's variant tables give (a sheep's wool colour) is marked `variant`: the mob's kind alone does
 * not decide it. An item the base table gives, or every variant table gives, is not marked.
 */
function isVariantDrop(item: string, tables: MobLootTables): boolean {
  return tables.variants.length > 0 && !tables.base.has(item) && tables.variants.some((variant) => !variant.has(item));
}

/**
 * Every mob's drops, by entity id, sorted by id: each item once, at its best chance over the mob's tables. Conditions on
 * the killer or the mob itself (killed by a player, on fire, a variant) are not about whether it can drop the item, and
 * are left out.
 */
export function extractMobDrops(jar: Uint8Array): Record<string, MobDrop[]> {
  const entries = readZipEntries(jar);
  const tablesByMob = new Map<string, MobLootTables>();
  for (const name of [...entries.keys()].sort()) {
    const match = ENTITY_TABLES.exec(name);
    if (match === null) continue;
    const mob = match[1]!;
    const tables = tablesByMob.get(mob) ?? { chances: new Map<string, number>(), base: new Set<string>(), variants: [] };
    tablesByMob.set(mob, tables);
    const drops = tableDrops(entries.get(name)!());
    for (const drop of drops) tables.chances.set(drop.item, Math.max(tables.chances.get(drop.item) ?? 0, drop.chance));
    if (match[2] === undefined) for (const drop of drops) tables.base.add(drop.item);
    else tables.variants.push(new Set(drops.map((drop) => drop.item)));
  }
  const mobs: Record<string, MobDrop[]> = {};
  for (const [mob, tables] of tablesByMob) {
    const drops = [...tables.chances]
      .map(([item, chance]): MobDrop => (isVariantDrop(item, tables) ? { item, chance, variant: true } : { item, chance }))
      .sort((a, b) => a.item.localeCompare(b.item));
    if (drops.length > 0) mobs[mob] = drops;
  }
  return mobs;
}

if (import.meta.main) {
  const [jar, version] = process.argv.slice(2);
  if (jar === undefined || version === undefined) {
    console.log("Usage: bun src/world/mob-drops-extract.ts <server.jar> <version>");
    process.exit(2);
  }
  const mobs = extractMobDrops(new Uint8Array(readFileSync(jar)));
  const file = new URL(`./data/mob-drops/${version}.json`, import.meta.url);
  writeFileSync(file, `${JSON.stringify({ version, mobs })}\n`);
  console.log(`${Object.keys(mobs).length} mob loot tables written to ${file.pathname}`);
}
