/** Per-invocation cave policy and the source classes observed before digging. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { BlockPosition } from "../../navigation/index.js";
import { caveReader } from "../../world/cave.js";
import { gearExposure } from "../../world/gear-exposure.js";
import { inheritedCaveCaution, type Boldness } from "../../world/risk-score.js";
import type { CollectBlockRequest, CollectCaves } from "./contract.js";

/** Owner-approved conversion of caution into blocks of extra target cost. */
export const CAVE_TARGET_COST = 64;
type Policy = { caveBoldness: Boldness; caveCaution?: never } | { caveCaution: number; caveBoldness?: never };
type Receipt = CollectCaves["runs"][number];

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
export function createCollectionCaves(bot: Bot, request: CollectBlockRequest) {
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
    beginScan() { reader.beginScan(); reason = notWeighed(bot, request, figures.effectiveCaution); },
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
