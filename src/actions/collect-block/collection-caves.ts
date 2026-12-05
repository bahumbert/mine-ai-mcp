/** Per-invocation cave policy and the source classes observed before digging. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { BlockPosition, MineflayerBlock } from "../../navigation/index.js";
import { caveReader } from "../../world/cave.js";
import { gearExposure } from "../../world/gear-exposure.js";
import { cautionChance, CAUTION_CURVE_VERSION, OVERWORLD_CAVE_DANGER, type Boldness, type CautionDraw } from "../../world/risk-score.js";
import type { CollectBlockRequest, CollectCaves } from "./contract.js";
import { cellLabel, decimal, sameNeedClause } from "./contract.js";
import { blocksDropping, expectedDropName } from "./collection-facts.js";
import { sameNeedItems } from "../../world/same-need.js";
import { findLoadedBlockPositions } from "../../world/index.js";

/** Owner-approved conversion of caution into blocks of extra target cost. */
export const CAVE_TARGET_COST = 64;
/** Approved same-need search window, independently capped again by mining admission (P4-19 A1). */
const SAME_NEED_SEARCH_LIMIT = 1_024;
type Policy = { caveBoldness: Boldness; caveCaution?: never } | { caveCaution: number; caveBoldness?: never };
type Receipt = CollectCaves["runs"][number];
type CaveScan = { readonly candidates: readonly { readonly position: BlockPosition }[]; readonly passedOver: readonly { readonly position: BlockPosition }[] };
type ScanEvidence = Pick<Receipt, "openInReach" | "caveInReach" | "passedOverCave" | "passedOverNearest"> & {
  eligibleScans: number; appliedScans: number; eligible: boolean; applied: boolean; counted: boolean;
};

/** Recipe-derived alternatives are fixed per attempt; mining permission belongs only to this scan's cells. */
export function createCollectionSubstitutes(bot: Bot, request: CollectBlockRequest, options: {
  readonly blockNames: ReadonlySet<string>;
  readonly collectable: Set<string>;
  readonly withinRange: (position: BlockPosition) => boolean;
}) {
  const asked = [...new Set([...options.blockNames].map((name) => expectedDropName(bot, name)))].sort();
  const enabled = request.drop === undefined && request.allowSameNeed !== false && !request.exactTarget &&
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
export function cavePolicyFigures(policy: Policy, exposure: number, draw = 0): Pick<Receipt, "mode" | "boldness" | "caution" | "exposure" | "effectiveCaution" | "risk"> {
  if (policy.caveBoldness === undefined) return { mode: "numeric", caution: policy.caveCaution, exposure, effectiveCaution: policy.caveCaution * exposure };
  const chance = cautionChance(policy.caveBoldness, exposure);
  const risk: CautionDraw = { curveVersion: CAUTION_CURVE_VERSION, danger: OVERWORLD_CAVE_DANGER, factor: 1, chance, draw, playSafe: draw < chance };
  return { mode: "inherited", boldness: policy.caveBoldness, exposure, effectiveCaution: risk.playSafe ? 1 : 0, risk };
}

/** Explain why this scan cannot weigh cave targets. */
function notWeighed(bot: Bot, request: CollectBlockRequest, effective: number): Receipt["notWeighed"] {
  if (request.exactTarget) return "exact target";
  if (effective === 0) return "caution 0";
  if (bot.game?.difficulty === "peaceful") return "peaceful";
  const time = bot.time?.timeOfDay;
  const thunder = bot.thunderState;
  if (typeof time !== "number" || !Number.isFinite(time) || typeof thunder !== "number" || !Number.isFinite(thunder)) return "unknown conditions";
  return null;
}

/** Keep the scan's observed application separate from the final policy and retain the largest witness. */
function recordCaveScan(evidence: ScanEvidence, scan: CaveScan, classify: (position: BlockPosition) => boolean | null, classes: ReadonlyMap<string, boolean | null>, feet: Vec3): void {
  let knownCandidate = false;
  for (const target of scan.candidates) {
    const cave = classify(target.position);
    if (cave !== null) knownCandidate = true;
    if (cave === true) evidence.caveInReach = true;
    if (cave === false) evidence.openInReach = true;
  }
  if (!evidence.counted) {
    if (evidence.eligible && knownCandidate) evidence.eligibleScans++;
    if (evidence.applied) evidence.appliedScans++;
    evidence.counted = true;
  }
  const passed = scan.passedOver.filter(({ position }) => classes.get(cellLabel(position)) === true);
  if (passed.length <= evidence.passedOverCave) return;
  evidence.passedOverCave = passed.length;
  evidence.passedOverNearest = passed.reduce<Receipt["passedOverNearest"]>((nearest, { position }) => {
    const distance = feet.distanceTo(new Vec3(position.x + 0.5, position.y + 0.5, position.z + 0.5));
    return nearest === null || distance < nearest.distance ? { ...position, distance } : nearest;
  }, null);
}

/** Build a fresh reader and policy for one collection run; legacy requests build neither. */
export function createCollectionCaves(bot: Bot, request: CollectBlockRequest, substitutes?: ReturnType<typeof createCollectionSubstitutes>, random: () => number = Math.random) {
  substitutes?.clear();
  const policy: Policy | undefined = request.caveBoldness !== undefined ? { caveBoldness: request.caveBoldness }
    : request.caveCaution !== undefined ? { caveCaution: request.caveCaution } : undefined;
  if (!policy) return undefined;
  const reader = caveReader(bot);
  const figures = cavePolicyFigures(policy, gearExposure(bot).exposure, policy.caveBoldness !== undefined ? random() : 0);
  const baseSkip = () => notWeighed(bot, request, figures.risk ? 1 : figures.effectiveCaution);
  const skip = () => baseSkip() ?? (figures.risk?.playSafe === false ? "chance draw" : null);
  let reason = skip();
  const evidence: ScanEvidence = { eligibleScans: 0, appliedScans: 0, eligible: baseSkip() === null, applied: false, counted: false,
    openInReach: false, caveInReach: false, passedOverCave: 0, passedOverNearest: null };
  const classes = new Map<string, boolean | null>();
  const classify = (p: BlockPosition) => {
    const value = reader.caveTarget(p);
    const old = classes.get(cellLabel(p));
    if (value !== null || old === undefined) classes.set(cellLabel(p), value);
    return value;
  };
  const targetCost = {
    beginScan() {
      substitutes?.clear(); reader.beginScan(); reason = skip();
      evidence.eligible = baseSkip() === null; evidence.applied = false; evidence.counted = false;
    },
    enabled: () => reason === null,
    cost(position: BlockPosition) {
      const cave = classify(position);
      if (reason === null && cave !== null) evidence.applied = true;
      return cave === null ? null : cave ? figures.effectiveCaution * CAVE_TARGET_COST : 0;
    },
  };
  return {
    targetCost, onScan: (scan: CaveScan) => recordCaveScan(evidence, scan, classify, classes, bot.entity.position),
    additionalTargets: (asked: readonly { readonly position: BlockPosition }[]) => reason === null ? substitutes?.additionalTargets(asked, classify) ?? [] : [],
    classOf: (position: BlockPosition): boolean | null => classes.get(cellLabel(position)) ?? null,
    /** Counts the given cells by the label `labelOf` gives them (the attempt's first-seen class; the scan's current one by default). */
    receipt: (broken: readonly BlockPosition[], labelOf: (position: BlockPosition) => boolean | null = (position) => classes.get(cellLabel(position)) ?? null): Receipt => {
      const labels = broken.map(labelOf);
      return { ...figures, weighed: reason === null, notWeighed: reason,
        ...(figures.risk && { risk: { ...figures.risk }, eligibleScans: evidence.eligibleScans, appliedScans: evidence.appliedScans }),
        brokeCave: labels.filter((label) => label === true).length,
        brokeOpen: labels.filter((label) => label === false).length,
        brokeUnknown: labels.filter((label) => label === null).length,
        openInReach: evidence.openInReach, caveInReach: evidence.caveInReach,
        passedOverCave: evidence.passedOverCave, passedOverNearest: evidence.passedOverNearest };
    },
  };
}

/** The cave fields of a collection attempt: its breaks and the first class seen for each cell, and the receipts so far. */
export type CaveRun = { broken: BlockPosition[]; brokenClasses: Map<string, boolean | null>; caves?: CollectCaves };
export type CollectionCaves = ReturnType<typeof createCollectionCaves>;

/** Count every physical break while freezing each cell's first observed class for the attempt. */
export function recordCollectionBreak(run: CaveRun, caves: CollectionCaves, position: BlockPosition): void {
  const key = cellLabel(position);
  if (!run.brokenClasses.has(key)) run.brokenClasses.set(key, caves?.classOf(position) ?? null);
  run.broken.push({ ...position });
}

/** Finalize interrupted runs, credit each cell only once, and retain the maximum scan's witness. */
export function finishCollectionCaveRun(run: CaveRun, caves: CollectionCaves, firstBreak: number, sameNeed: CollectCaves["sameNeed"]): void {
  if (!caves) return;
  const priorCells = new Set(run.broken.slice(0, firstBreak).map(cellLabel));
  const newCells = [...new Map(run.broken.slice(firstBreak).map((position) => [cellLabel(position), position] as const)).entries()]
    .filter(([key]) => !priorCells.has(key)).map(([, position]) => position);
  const receipt = caves.receipt(newCells, (position) => run.brokenClasses.get(cellLabel(position)) ?? null);
  const before = run.caves;
  const witness = before && before.passedOverCave >= receipt.passedOverCave ? before : receipt;
  run.caves = {
    ...receipt,
    brokeCave: (before?.brokeCave ?? 0) + receipt.brokeCave,
    brokeOpen: (before?.brokeOpen ?? 0) + receipt.brokeOpen,
    brokeUnknown: (before?.brokeUnknown ?? 0) + receipt.brokeUnknown,
    openInReach: (before?.openInReach ?? false) || receipt.openInReach,
    caveInReach: (before?.caveInReach ?? false) || receipt.caveInReach,
    passedOverCave: witness.passedOverCave,
    passedOverNearest: witness.passedOverNearest,
    sameNeed,
    runs: [...(before?.runs ?? []), receipt],
  };
}

/** A caution in the line keeps two decimals: 0.9733 reads 0.97, not the one-decimal 1. */
function twoDecimals(value: number | undefined): number | undefined {
  return value === undefined ? undefined : Number(value.toFixed(2));
}

/** Full-precision draw text keeps near-boundary decisions readable, including skipped and zero-break runs. */
function caveDrawLine(receipt: Receipt): string {
  const risk = receipt.risk!;
  const skipped = receipt.weighed ? "" : ` not weighed (${receipt.notWeighed});`;
  const nearest = receipt.passedOverNearest === null ? "" : ` (nearest ${decimal(receipt.passedOverNearest.distance)} blocks away)`;
  const allCaves = receipt.caveInReach && !receipt.openInReach ? " Among classified targets, every matching block in range is in a cave." : "";
  return `Cave preference chance ${Number((risk.chance * 100).toPrecision(12))}%, draw ${risk.draw}: ${risk.playSafe ? "on" : "off"}; gear exposure ${receipt.exposure}, danger ${risk.danger}, factor ${risk.factor};${skipped} took ${receipt.brokeOpen} open blocks and ${receipt.brokeCave} in caves (${receipt.brokeUnknown} unknown); passed over ${receipt.passedOverCave} cave blocks${nearest}; scans ${receipt.appliedScans}/${receipt.eligibleScans} applied/eligible; inherited from ${receipt.boldness}.${allCaves}`;
}

/** Present policy and observed sources; same-need text describes gains even after a later disabled scan. */
export function caveCollectionLines(caves: CollectCaves, registry?: Bot["registry"]): readonly string[] {
  const sameNeed = caves.sameNeed;
  const results = sameNeed?.forItem ? [sameNeed.forItem] : sameNeed && registry
    ? [...new Set(sameNeed.asked.split(", ").flatMap((name) => sameNeedItems(registry, name).results))].sort() : [];
  const recipe = results[0] ? ` (${results[0]}${results.length > 1 ? ` and ${results.length - 1} other recipes` : ""})` : "";
  const substitution = sameNeed ? [sameNeedClause(sameNeed, recipe)] : [];
  const draws = caves.runs.filter((receipt) => receipt.risk !== undefined);
  if (draws.length > 0) return [...draws.map(caveDrawLine), ...substitution];
  if (!caves.weighed) return [`Cave caution: not weighed (${caves.notWeighed}).`, ...substitution];
  const caution = twoDecimals(caves.mode === "inherited" ? caves.effectiveCaution : caves.caution);
  const inherited = caves.mode === "inherited" ? ` inherited from ${caves.boldness}` : "";
  const nearest = caves.passedOverNearest === null ? "" : ` (nearest ${decimal(caves.passedOverNearest.distance)} blocks away)`;
  const allCaves = caves.caveInReach && !caves.openInReach ? " Among classified targets, every matching block in range is in a cave." : "";
  return [`Cave caution ${caution}, gear exposure ${caves.exposure}: took ${caves.brokeOpen} open blocks and ${caves.brokeCave} in caves; passed over ${caves.passedOverCave} cave blocks${nearest}.${inherited}${allCaves}`, ...substitution];
}
