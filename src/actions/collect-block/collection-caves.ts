/** Per-invocation cave policy and the source classes observed before digging. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { BlockPosition, MineflayerBlock } from "../../navigation/index.js";
import { caveReader } from "../../world/cave.js";
import { gearExposure } from "../../world/gear-exposure.js";
import { inheritedCaveCaution, type Boldness } from "../../world/risk-score.js";
import type { CollectBlockRequest, CollectCaves } from "./contract.js";
import { cellLabel, decimal } from "./contract.js";
import { blocksDropping, expectedDropName } from "./collection-facts.js";
import { sameNeedItems } from "../../world/same-need.js";
import { findLoadedBlockPositions } from "../../world/index.js";

/** Owner-approved conversion of caution into blocks of extra target cost. */
export const CAVE_TARGET_COST = 64;
/** Approved same-need search window, independently capped again by mining admission (P4-19 A1). */
const SAME_NEED_SEARCH_LIMIT = 1_024;
type Policy = { caveBoldness: Boldness; caveCaution?: never } | { caveCaution: number; caveBoldness?: never };
type Receipt = CollectCaves["runs"][number];

/** Recipe-derived alternatives are fixed per attempt; mining permission belongs only to this scan's cells. */
export function createCollectionSubstitutes(bot: Bot, request: CollectBlockRequest, options: {
  readonly blockNames: ReadonlySet<string>;
  readonly collectable: Set<string>;
  readonly withinRange: (position: BlockPosition) => boolean;
}) {
  const asked = [...new Set([...options.blockNames].map((name) => expectedDropName(bot, name)))].sort();
  const enabled = request.allowSameNeed !== false && !request.exactTarget &&
    (request.caveBoldness !== undefined || (request.caveCaution !== undefined && request.caveCaution > 0));
  const items = new Set(enabled ? asked.flatMap((name) => sameNeedItems(bot.registry, name, request.forItem).items) : []);
  const names = new Set(blocksDropping(bot, items).filter((name) => !options.blockNames.has(name) && items.has(expectedDropName(bot, name))));
  const protectedItems = new Set(options.collectable);
  const originalItems = new Set(options.collectable);
  const stateIds = new Set([...names].flatMap((name) => {
    const block = bot.registry.blocksByName[name]!;
    return Array.from({ length: block.maxStateId - block.minStateId + 1 }, (_, i) => block.minStateId + i);
  }));
  const eligible = new Map<string, number>();
  return {
    protectedItems,
    clear: () => eligible.clear(),
    matches: (block: MineflayerBlock) => block.position != null && options.withinRange(block.position) && eligible.get(cellLabel(block.position)) === block.type,
    matchesTracked: (block: MineflayerBlock, before: MineflayerBlock | null) => before !== null && names.has(before.name) && block.type === before.type,
    admit(block: MineflayerBlock) {
      if (!names.has(block.name)) return;
      options.collectable.add(block.name);
      options.collectable.add(expectedDropName(bot, block.name));
      protectedItems.add(block.name);
      protectedItems.add(expectedDropName(bot, block.name));
    },
    additionalTargets(askedTargets: readonly { readonly position: BlockPosition }[], isCave: (position: BlockPosition) => boolean | null) {
      eligible.clear();
      if (!enabled || names.size === 0 || askedTargets.length === 0 || !askedTargets.every(({ position }) => isCave(position) === true)) return [];
      const positions = findLoadedBlockPositions(bot, { center: bot.entity.position, stateIds, limit: SAME_NEED_SEARCH_LIMIT }).filter(options.withinRange);
      for (const position of positions) {
        const block = bot.blockAt(position);
        if (block !== null && names.has(block.name)) eligible.set(cellLabel(position), block.type);
      }
      return positions;
    },
    evidence(gains: Readonly<Record<string, number>>): CollectCaves["sameNeed"] {
      const took = Object.keys(gains).filter((name) => !originalItems.has(name)).sort();
      return took.length > 0 ? { asked: asked.join(", "), took, forItem: request.forItem ?? null } : null;
    },
  };
}

/** Convert a supplied policy and the current gear exposure to its effective weight. */
export function cavePolicyFigures(policy: Policy, exposure: number): Pick<Receipt, "mode" | "boldness" | "caution" | "exposure" | "effectiveCaution"> {
  return policy.caveBoldness !== undefined
    ? { mode: "inherited", boldness: policy.caveBoldness, exposure, effectiveCaution: inheritedCaveCaution(policy.caveBoldness, exposure) }
    : { mode: "numeric", caution: policy.caveCaution, exposure, effectiveCaution: policy.caveCaution * exposure };
}

/** Explain why this scan cannot weigh cave targets. */
function notWeighed(bot: Bot, request: CollectBlockRequest, effective: number): Receipt["notWeighed"] {
  if (request.exactTarget) return "exact target";
  if (effective === 0) return "caution 0";
  if (bot.game?.difficulty === "peaceful") return "peaceful";
  const time = bot.time?.timeOfDay;
  const thunder = bot.thunderState;
  if (typeof time !== "number" || !Number.isFinite(time) || typeof thunder !== "number" || !Number.isFinite(thunder)) return "unknown conditions";
  if (time >= 12_000) return "night";
  if (thunder !== 0) return "thunder";
  return null;
}

/** Build a fresh reader and policy for one collection run; legacy requests build neither. */
export function createCollectionCaves(bot: Bot, request: CollectBlockRequest, substitutes?: ReturnType<typeof createCollectionSubstitutes>) {
  substitutes?.clear();
  const policy: Policy | undefined = request.caveBoldness !== undefined ? { caveBoldness: request.caveBoldness }
    : request.caveCaution !== undefined ? { caveCaution: request.caveCaution } : undefined;
  if (!policy) return undefined;
  const reader = caveReader(bot);
  const figures = cavePolicyFigures(policy, gearExposure(bot).exposure);
  let reason = notWeighed(bot, request, figures.effectiveCaution);
  let openInReach = false;
  let caveInReach = false;
  let passedOverCave = 0;
  let passedOverNearest: Receipt["passedOverNearest"] = null;
  const classes = new Map<string, boolean | null>();
  const key = (p: BlockPosition) => `${p.x},${p.y},${p.z}`;
  const classify = (p: BlockPosition) => {
    const value = reader.caveTarget(p);
    const old = classes.get(key(p));
    if (value !== null || old === undefined) classes.set(key(p), value);
    return value;
  };
  const targetCost = {
    beginScan() { substitutes?.clear(); reader.beginScan(); reason = notWeighed(bot, request, figures.effectiveCaution); },
    enabled: () => reason === null,
    cost(position: BlockPosition) { const cave = classify(position); return cave === null ? null : cave ? figures.effectiveCaution * CAVE_TARGET_COST : 0; },
  };
  const onScan = (scan: { readonly candidates: readonly { readonly position: BlockPosition }[]; readonly passedOver: readonly { readonly position: BlockPosition }[] }) => {
    for (const target of scan.candidates) {
      const cave = classify(target.position);
      if (cave === true) caveInReach = true;
      if (cave === false) openInReach = true;
    }
    const passed = scan.passedOver.filter(({ position }) => classes.get(key(position)) === true);
    if (passed.length > passedOverCave) {
      passedOverCave = passed.length;
      passedOverNearest = passed.reduce<Receipt["passedOverNearest"]>((nearest, { position }) => {
        const distance = bot.entity.position.distanceTo(new Vec3(position.x + 0.5, position.y + 0.5, position.z + 0.5));
        return nearest === null || distance < nearest.distance ? { ...position, distance } : nearest;
      }, null);
    }
  };
  return {
    targetCost, onScan,
    additionalTargets: (asked: readonly { readonly position: BlockPosition }[]) => reason === null ? substitutes?.additionalTargets(asked, classify) ?? [] : [],
    classOf: (position: BlockPosition): boolean | null => classes.get(key(position)) ?? null,
    receipt: (broken: readonly BlockPosition[]): Receipt => {
      const labels = broken.map((position) => classes.get(key(position)) ?? null);
      return { ...figures, weighed: reason === null, notWeighed: reason,
        brokeCave: labels.filter((label) => label === true).length,
        brokeOpen: labels.filter((label) => label === false).length,
        brokeUnknown: labels.filter((label) => label === null).length,
        openInReach, caveInReach, passedOverCave, passedOverNearest };
    },
  };
}

/** A caution in the line keeps two decimals: 0.9733 reads 0.97, not the one-decimal 1. */
function twoDecimals(value: number | undefined): number | undefined {
  return value === undefined ? undefined : Number(value.toFixed(2));
}

/** Present policy and observed sources; same-need text describes gains even after a later disabled scan. */
export function caveCollectionLines(caves: CollectCaves, registry?: Bot["registry"]): readonly string[] {
  const sameNeed = caves.sameNeed;
  const results = sameNeed?.forItem ? [sameNeed.forItem] : sameNeed && registry
    ? [...new Set(sameNeed.asked.split(", ").flatMap((name) => sameNeedItems(registry, name).results))].sort() : [];
  const recipe = results[0] ? ` (${results[0]}${results.length > 1 ? ` and ${results.length - 1} other recipes` : ""})` : "";
  const substitution = sameNeed ? [`took ${sameNeed.took.join(", ")} for the same need as ${sameNeed.asked}${recipe}; every asked-kind candidate was in a cave when alternatives joined. Replan with the carried items.`] : [];
  if (!caves.weighed) return [`Cave caution: not weighed (${caves.notWeighed}).`, ...substitution];
  const caution = twoDecimals(caves.mode === "inherited" ? caves.effectiveCaution : caves.caution);
  const inherited = caves.mode === "inherited" ? ` inherited from ${caves.boldness}` : "";
  const nearest = caves.passedOverNearest === null ? "" : ` (nearest ${decimal(caves.passedOverNearest.distance)} blocks away)`;
  const allCaves = caves.caveInReach && !caves.openInReach ? " Among classified targets, every matching block in range is in a cave." : "";
  return [`Cave caution ${caution}, gear exposure ${caves.exposure}: took ${caves.brokeOpen} open blocks and ${caves.brokeCave} in caves; passed over ${caves.passedOverCave} cave blocks${nearest}.${inherited}${allCaves}`, ...substitution];
}
