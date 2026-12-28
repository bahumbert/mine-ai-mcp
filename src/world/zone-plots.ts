/**
 * The zone pass (collaboration S1c, spec D2-D5, D7): from the claims, signs, stored rows and releases a bot knows, the
 * homes, farms and pens of every signed zone to store as seen rows, the seen rows that are no longer there, and the
 * village flag of the others. Claims, signs and rows count wherever the bot stands, and who signs is read from the
 * remembered signs too, since a broken or unloaded door leaves no claim; new farms and pens are read from the world only
 * beside a zone plot near its feet, and a stored row is dropped only with every chunk of its box loaded (but a seen plain
 * box over blocks of the bot's own ground that counts against it, `ownGroundBefore`).
 */
import type { Bot } from "mineflayer";
import type { StoredClaim, StoredSign } from "../bot-data/sign-claims.js";
import { ownGroundBefore, sharesBlock } from "./plots.js";
import { ownGroundRows, type ProtectedRegion, type ReleasedSeen } from "./protected-regions.js";
import { groundReveal, zoneChains } from "./zone-chains.js";
import { isAreaLoaded } from "./zone-ground.js";
import { claimedHomes, freeHouses, groundReader, looseSignHomes, releasedPlots, storedPlots } from "./zone-plot-sources.js";
import { isSameBox, isTold, overlaps, takenBy, type ZoneChain, type ZonePlot } from "./zone-plot.js";
import { isGone, type SignEvidence } from "./zone-row-evidence.js";
import { handOver, unkeptRows, villageFlags, zoneAdds, type ZonePassResult } from "./zone-rows.js";

export type { ZonePassResult };

/** What a pass reads: the bot's name, its stored rows and releases, and every claim and sign it remembers. */
export interface ZonePassInput {
  readonly self: string;
  readonly regions: readonly ProtectedRegion[];
  readonly claims: readonly StoredClaim[];
  readonly signs: readonly StoredSign[];
  readonly released: readonly ReleasedSeen[];
}

/** The plots of a pass: claimed homes, stored and released rows, free houses, and the homes of signs with no claim. */
interface ZonePlotSources {
  readonly signed: readonly ZonePlot[];
  readonly stored: readonly ZonePlot[];
  readonly houses: readonly ZonePlot[];
  readonly loose: readonly ZonePlot[];
}

/**
 * The rows to add for the zones of `plots`, with the chains that judge the stored rows and the rows those do not keep.
 * The loose sign homes are in the judging chains only: no row is written for them or under their name. A claim's box
 * written as a plain box takes its ground from free houses, as a stored row does on the next pass: the chains are built
 * again until no free house lies on one, so every pass links the same. A farm or pen and another's house keep each other
 * out nowhere (`standsBeside`).
 */
function zoneRows(
  bot: Bot,
  plots: ZonePlotSources,
  known: Parameters<typeof zoneAdds>[2],
): { add: ZonePassResult["add"]; judged: ZoneChain[]; unkept: Set<number> } {
  const ground = groundReader(bot);
  const feet = bot.entity.position.floored();
  // A plot the world shows is signed for nobody: it gives way to what the stored rows take from its sort, a free house
  // also to every home signed at its door, by a claim or by a sign alone.
  const signedHomes = [...plots.signed, ...plots.stored.filter((plot) => plot.signer !== null)];
  const taken = takenBy(known.regions, known.self);
  taken.house.push(...signedHomes.map((plot) => plot.box));
  for (;;) {
    const houses = plots.houses.filter((plot) => !overlaps(plot.box, taken.house));
    const chainsWith = (more: readonly ZonePlot[]): ZoneChain[] =>
      zoneChains([...plots.signed, ...plots.stored, ...houses, ...more], groundReveal(feet, ground, taken.ground)).map(handOver);
    const chains = chainsWith([]);
    const judged = plots.loose.length === 0 ? chains : chainsWith(plots.loose);
    const unkept = unkeptRows(bot, judged, known.regions);
    const add = zoneAdds(chains, judged, { ...known, regions: known.regions.filter((row) => !unkept.has(row.regionId)) });
    const newBoxes = add.flatMap((row) => ("min" in row && !taken.house.some((box) => isSameBox(box, row)) ? [row] : []));
    if (newBoxes.length === 0) return { add, judged, unkept };
    taken.house.push(...newBoxes);
  }
}

/** What the store is to write for this dimension's signed zones; the pass itself writes nothing. */
export function zonePass(bot: Bot, input: ZonePassInput): ZonePassResult {
  const dimension = bot.game.dimension;
  const here = <Row extends { readonly dimension: string }>(rows: readonly Row[]): Row[] => rows.filter((row) => row.dimension === dimension);
  const claims = here(input.claims);
  const regions = here(input.regions);
  const toldBoxes = regions.filter((region) => region.plot === undefined && isTold(region));
  const own = ownGroundRows(regions, input.self);
  const signed = claimedHomes(claims, input.self, regions, regions.filter((region) => region.plot?.kind === "warehouse"), own);
  // With no home signed by another and no seen row there is no zone to find or to keep: nothing is read (spec D2, D3).
  if (signed.length === 0 && !regions.some((region) => region.seen === true)) return { add: [], drop: [], village: [] };
  const signs = here(input.signs);
  const released = here(input.released);
  const evidence: SignEvidence = { claims, signs, signed, self: input.self };
  // A claim's box stored over blocks the bot's own ground held before it goes too, loaded or not (spec D9).
  const liesOnOwn = (row: ProtectedRegion) => row.plot === undefined && ownGroundBefore(own, row.regionId).some((ground) => sharesBlock(row, ground));
  const gone = new Set(regions.flatMap((row) => (row.seen === true && (liesOnOwn(row) || (isAreaLoaded(bot, row) && isGone(bot, row, evidence))) ? [row.regionId] : [])));
  const left = regions.filter((row) => !gone.has(row.regionId));
  const stored = [...storedPlots(left, evidence), ...releasedPlots(released, evidence)];
  const plots = { signed, stored, houses: freeHouses(bot, signs, claims), loose: looseSignHomes(bot, toldBoxes, evidence) };
  const { add, judged, unkept } = zoneRows(bot, plots, { regions: left, released, self: input.self, dimension });
  const drop = regions.flatMap(({ regionId }) => (gone.has(regionId) || unkept.has(regionId) ? [regionId] : []));
  return { add, drop, village: villageFlags(judged, unkept) };
}
