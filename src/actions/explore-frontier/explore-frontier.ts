import { exploreCheckpointSchema } from "../checkpoint-schemas.js";
/** Expand one remembered world boundary through short, observable Pathfinder legs. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  nearestFrontierQuery,
  refreshNearestFrontier,
  snapshotBotStatus,
  type NearestFrontierTarget,
  type SqlBotData,
} from "../../bot-data/index.js";
import { waitForStore } from "../../bot-data/store-wait.js";
import {
  advanceGoal,
  createMovements,
  type Navigate,
  type NavigationResult,
  type NavigationRuntime,
} from "../../navigation/index.js";
import type { FrontierChunk, SessionFrontier } from "../../runtime/frontier.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import type { RequestExecution, ActionContext } from "../action.js";
import { defineSqlAction, sqlActionSource, type SqlAction } from "../sql-action.js";
import {
  exploreOutcomes,
  parseExploreFrontierRequest,
  EXPLORE_FRONTIER,
  EXPLORE_FRONTIER_DESCRIPTION,
  exploreFrontierInputSchema,
  exploreFrontierResultSchema,
  unitVectorForHeading,
  type ExploreFrontierRequest,
  type ExploreFrontierResult,
  type UnitVector,
} from "./contract.js";

const LEG_DISTANCE = 16;
// One scaffold must save roughly 16 walking blocks (5 ticks each). Exploration
// can follow a shore instead of spending its expedition supplies on a bridge.
const EXPLORATION_PLACEMENT_PENALTY = 80;
/** A leg is judged at the feet cell's centre; the settled bot may stand up to half a block short of it. */
const ARRIVAL_SLACK = 0.5;
const MIN_FORWARD_PROGRESS = 0.5;
const EXPLORE_FRONTIER_QUERIES = [nearestFrontierQuery] as const;

export interface ExploreFrontierDependencies {
  readonly createMovements: typeof createMovements;
  readonly navigate: Navigate;
}

function productionDependencies(navigate: Navigate): ExploreFrontierDependencies {
  return { createMovements, navigate };
}

interface RecordedExpansion {
  readonly baseline: number;
  readonly chunkKeys: Set<string>;
  furthestBoundary: number;
  expandedChunks: number;
}

/** Execute one data-bound exploration request. */
export async function exploreFrontier(
  bot: Bot,
  request: ExploreFrontierRequest,
  context: ActionContext,
  frontier: SessionFrontier,
  dependencies: ExploreFrontierDependencies,
  botData?: SqlBotData,
): Promise<ExploreFrontierResult> {
  return beginExploreFrontier(bot, request, frontier, dependencies, botData)(context);
}

/** What one exploration request keeps across its attempts. */
interface Exploration {
  readonly bot: Bot;
  readonly request: ExploreFrontierRequest;
  readonly frontier: SessionFrontier;
  readonly dependencies: ExploreFrontierDependencies;
  readonly botData: SqlBotData | undefined;
  readonly start: Vec3;
  readonly dimension: string;
  readonly vector: UnitVector;
  recorded: RecordedExpansion | null;
  enteredBiome: { x: number; y: number; z: number } | null;
}

/** Keep the requested boundary and observed expansion across interrupted attempts. */
export function beginExploreFrontier(
  bot: Bot,
  request: ExploreFrontierRequest,
  frontier: SessionFrontier,
  dependencies: ExploreFrontierDependencies,
  botData?: SqlBotData,
): RequestExecution<ExploreFrontierResult> {
  const exploration: Exploration = {
    bot,
    request,
    frontier,
    dependencies,
    botData,
    start: bot.entity.position.clone(),
    dimension: bot.game.dimension,
    vector: unitVectorForHeading(request.heading),
    recorded: null,
    enteredBiome: null,
  };
  return (context) => exploreAttempt(exploration, context);
}

/** One attempt: it listens for the chunks written, walks its legs and settles; a cut attempt keeps what it saw. */
async function exploreAttempt(exploration: Exploration, context: ActionContext): Promise<ExploreFrontierResult> {
  const { bot, request, frontier, dimension, vector } = exploration;
  reportProgress(exploration, context);
  let unsubscribe: (() => void) | undefined;
  const biomeStop = new AbortController();
  const observeBiome = () => observeEnteredBiome(exploration, biomeStop);

  try {
    context.signal?.throwIfAborted();
    if (request.biome) {
      if (!bot.registry.biomesArray.some((biome) => biome.name === request.biome)) {
        return await settleAttempt(exploration, context, exploreOutcomes.unknownBiome(request.biome));
      }
      observeBiome();
      if (exploration.enteredBiome !== null && bot.game.dimension === dimension) {
        return await settleAttempt(exploration, context, null);
      }
      bot.on("physicsTick", observeBiome);
    }
    await waitForStore(frontier.idle(), context.signal, "read");
    context.signal?.throwIfAborted();

    const frontierError = frontier.status().error;
    if (frontierError) {
      return await settleAttempt(exploration, context, exploreOutcomes.frontierError(frontierError));
    }

    if (bot.game.dimension !== dimension) {
      return await settleAttempt(exploration, context, exploreOutcomes.dimensionChanged(dimension, bot.game.dimension));
    }

    // Subscribe before the baseline read, so a chunk written after the read
    // is not lost in a gap. A chunk announced before the reply is kept apart
    // and counts only when it is beyond the baseline (the farthest chunk the
    // read found): one at or short of it may be in the baseline, which the
    // store answers in the order it ran. RULE for the store's executor (plan
    // 2026-12-21-bot-data-off-main-thread B9): each reply is handled, with its
    // continuations, before the next one. Two replies handled in one turn of
    // the event loop could announce a chunk written after the read, short of
    // the baseline, before this continuation runs: it would not be counted.
    // A resumed attempt has its baseline and counts at once.
    // Only records observed during exploration count, as before. A resumed
    // attempt adds to the same evidence without accepting shared writes or
    // retaining a listener while another response owns the bot. A cut
    // attempt still hears the chunks seen before the cut and not yet written.
    const toldBeforeBaseline: FrontierChunk[] = [];
    unsubscribe = frontier.onRecorded((chunk) => {
      if (exploration.recorded) rememberRecordedChunk(exploration.recorded, chunk, dimension, vector);
      else toldBeforeBaseline.push(chunk);
    });

    if (exploration.recorded === null) {
      const baseline = await waitForStore(frontier.boundary(dimension, vector), context.signal, "read");
      if (baseline === null) {
        return await settleAttempt(exploration, context, exploreOutcomes.emptyFrontier(dimension), freshExpansion(0));
      }

      exploration.recorded = freshExpansion(baseline);
      rememberChunksBeyondBaseline(exploration.recorded, toldBeforeBaseline, dimension, vector);
    }
    const stopError = await walkLegs(exploration, exploration.recorded, context, biomeStop, observeBiome);
    return await settleAttempt(exploration, context, stopError);
  } finally {
    // Preserve columns already corroborated by this attempt's movement even
    // when a takeover aborts navigation before its result can be inspected.
    const cutFrontier = unsubscribe && context.signal?.aborted ? frontier : undefined;
    if (exploration.recorded) keepExpansion(exploration.recorded, exploration, cutFrontier);
    unsubscribe?.();
    if (request.biome) bot.off("physicsTick", observeBiome);
  }
}

/** Tells the runner where the request stands, read again each time it asks. */
function reportProgress(exploration: Exploration, context: ActionContext): void {
  const { request, start, dimension } = exploration;
  context.observeProgress?.(() => {
    const { recorded, enteredBiome } = exploration;
    return { baseline: { start: position(start), dimension },
      checkpoint: { phase: "exploring", expandedChunks: recorded?.expandedChunks ?? 0, requested: request.chunks,
        enteredBiome: enteredBiome ? { ...enteredBiome } : null },
      completion: { kind: "current", observed: request.biome ? enteredBiome !== null : (recorded?.expandedChunks ?? 0) >= request.chunks,
        owes: "Observe the requested frontier expansion or enter the requested biome with supported footing." },
    };
  });
}

/** Keeps the requested biome once the grounded bot stands in it, and stops the leg that reached it. */
function observeEnteredBiome(exploration: Exploration, biomeStop: AbortController): void {
  const { bot, request, dimension } = exploration;
  if (!request.biome || exploration.enteredBiome || bot.game.dimension !== dimension || !bot.entity.onGround) return;
  const feet = bot.entity.position.floored();
  // World returns biome ID 0 for an unloaded column. Only a loaded column
  // and the connection's registry establish the biome at these feet.
  if (!bot.world.getColumnAt(feet)) return;
  if (bot.registry.biomes[bot.world.getBiome(feet)]?.name !== request.biome) return;
  exploration.enteredBiome = position(feet);
  biomeStop.abort(`Observed ${request.biome} at the grounded bot's feet.`);
}

/** Settles the attempt on what the request has kept, ending with `error` when it stopped short. */
function settleAttempt(
  exploration: Exploration,
  context: ActionContext,
  error: string | null,
  expansion: RecordedExpansion = exploration.recorded ?? freshExpansion(0),
): Promise<ExploreFrontierResult> {
  const { bot, request, vector, dimension, start, enteredBiome, botData } = exploration;
  return settleExploration({ bot, request, vector, dimension, recorded: expansion, start, enteredBiome, error, botData, signal: context.signal });
}

/** The chunk columns gained where the bot stands now, kept on the expansion. */
function measureExpansion({ bot, start, vector }: Exploration, expansion: RecordedExpansion): number {
  expansion.expandedChunks = eligibleExpandedChunks(expansion, start, bot.entity.position, vector);
  return expansion.expandedChunks;
}

/** Walks legs along the heading until the request is met; returns why they stopped short of it, or `null`. */
async function walkLegs(
  exploration: Exploration,
  expansion: RecordedExpansion,
  context: ActionContext,
  biomeStop: AbortController,
  observeBiome: () => void,
): Promise<string | null> {
  const { bot, request, frontier, dependencies, dimension, vector } = exploration;
  // Standard bot movements with digging and scaffolding enabled allow
  // the bot to navigate natural uneven terrain, scale hills/cliffs, break
  // obstructing foliage, and bridge gaps during frontier exploration.
  const movements = dependencies.createMovements(bot, { placementPenalty: EXPLORATION_PLACEMENT_PENALTY });

  while (exploration.enteredBiome === null && measureExpansion(exploration, expansion) < request.chunks) {
    context.signal?.throwIfAborted();
    const legStart = bot.entity.position.clone();
    let route: NavigationResult;
    try {
      // A short horizontal leg can require a long climb or excavation.
      // Request scope and Pathfinder's failure/cancellation own its end;
      // the former 30-second deadline cut off a progressing Nether ascent.
      // The leg asks for ground gained along the heading, not a point on
      // it: a point over the lava sea was bridged rather than walked round.
      route = await dependencies.navigate({
        movements,
        goal: advanceGoal(legStart, vector, LEG_DISTANCE),
        signal: context.signal,
        ...(request.biome && { stopSignal: biomeStop.signal }),
      });
    } catch (cause) {
      context.signal?.throwIfAborted();
      // The chunks the failed leg loaded count once the store has written them; a store failure leaves the walk's text.
      try {
        await waitForStore(frontier.idle(), context.signal, "read");
      } catch {
        context.signal?.throwIfAborted();
      }
      return exploreOutcomes.executionFailed(cause);
    }

    await waitForStore(frontier.idle(), context.signal, "read");
    context.signal?.throwIfAborted();
    observeBiome();

    if (bot.game.dimension !== dimension) return exploreOutcomes.dimensionChanged(dimension, bot.game.dimension);
    if (exploration.enteredBiome !== null || measureExpansion(exploration, expansion) >= request.chunks) break;

    const currentFrontierError = frontier.status().error;
    if (currentFrontierError) return exploreOutcomes.frontierError(currentFrontierError);
    const progress = forwardProgress(legStart, bot.entity.position, vector);
    if (route.status === "stopped") return exploreOutcomes.routeStopped(route.reason);
    if (progress < MIN_FORWARD_PROGRESS) return exploreOutcomes.noForwardProgress(request.heading);
  }
  return null;
}

function freshExpansion(baseline: number): RecordedExpansion {
  return { baseline, chunkKeys: new Set(), furthestBoundary: baseline, expandedChunks: 0 };
}

/**
 * The columns an ending attempt keeps, judged where it ends. `cutFrontier` (a cut attempt) still has to write chunks
 * seen before the cut: they count when written, at the same end, wherever the bot has been taken meanwhile.
 */
function keepExpansion(
  expansion: RecordedExpansion,
  walk: { bot: Bot; start: Vec3; dimension: string; vector: UnitVector },
  cutFrontier: SessionFrontier | undefined,
): void {
  const { bot, start, dimension, vector } = walk;
  const inDimension = bot.game.dimension === dimension;
  const end = bot.entity.position.clone();
  const keep = () => {
    if (inDimension) expansion.expandedChunks = eligibleExpandedChunks(expansion, start, end, vector);
  };
  keep();
  cutFrontier?.onPendingRecorded((chunk) => {
    rememberRecordedChunk(expansion, chunk, dimension, vector);
    keep();
  });
}

function rememberRecordedChunk(
  expansion: RecordedExpansion,
  chunk: FrontierChunk,
  dimension: string,
  vector: UnitVector,
): void {
  if (chunk.dimension !== dimension) return;
  expansion.chunkKeys.add(`${chunk.dimension}|${chunk.chunkX}|${chunk.chunkZ}`);
  expansion.furthestBoundary = Math.max(expansion.furthestBoundary, chunkProjection(chunk, vector));
}

/** The chunks told before the baseline's reply that lie beyond it: the farthest chunk the read found bounds the ones it holds. */
function rememberChunksBeyondBaseline(
  expansion: RecordedExpansion,
  told: readonly FrontierChunk[],
  dimension: string,
  vector: UnitVector,
): void {
  for (const chunk of told) {
    if (chunkProjection(chunk, vector) > expansion.baseline) rememberRecordedChunk(expansion, chunk, dimension, vector);
  }
}

function chunkProjection(chunk: Pick<FrontierChunk, "chunkX" | "chunkZ">, vector: UnitVector): number {
  return chunk.chunkX * vector.x + chunk.chunkZ * vector.z;
}

function positionProjection(position: Pick<Vec3, "x" | "z">, vector: UnitVector): number {
  return position.x * vector.x + position.z * vector.z;
}

function eligibleExpandedChunks(expansion: RecordedExpansion, start: Vec3, current: Vec3, vector: UnitVector): number {
  const committed = Math.max(0, Math.floor(expansion.furthestBoundary - expansion.baseline + 1e-9));
  // A late spawn-ring packet is locally committed evidence, but it is not
  // exploration. Corroborate directional expansion with the distance this
  // action actually travelled, allowing only the arrival slack of a settled leg.
  const travelled = Math.max(0, forwardProgress(start, current, vector));
  const travelledChunkColumns = Math.floor((travelled + ARRIVAL_SLACK) / LEG_DISTANCE);
  return Math.max(expansion.expandedChunks, Math.min(committed, travelledChunkColumns));
}

function forwardProgress(start: Vec3, end: Vec3, vector: UnitVector): number {
  return positionProjection(end, vector) - positionProjection(start, vector);
}

function position(position: Vec3): { x: number; y: number; z: number } {
  const cell = position.floored();
  return { x: cell.x, y: cell.y, z: cell.z };
}

/** `null`: none is recorded. `undefined`: it was not read (the wait was cut, or the query failed). */
async function bestEffortNearestFrontier(
  botData: SqlBotData | undefined,
  bot: Bot,
  signal: AbortSignal | undefined,
): Promise<NearestFrontierTarget | null | undefined> {
  if (!botData) return null;
  try {
    return await waitForStore(refreshNearestFrontier(botData, snapshotBotStatus(bot)), signal, "read");
  } catch {
    return undefined;
  }
}

interface SettleInput {
  readonly bot: Bot;
  readonly request: ExploreFrontierRequest;
  readonly vector: UnitVector;
  readonly dimension: string;
  readonly recorded: RecordedExpansion;
  readonly start: Vec3;
  readonly enteredBiome: { x: number; y: number; z: number } | null;
  readonly error: string | null;
  readonly botData?: SqlBotData;
  /** The nearest-frontier wait is best effort on the store: a cancel of this signal ends it at once. */
  readonly signal?: AbortSignal;
}

async function settleExploration(input: SettleInput): Promise<ExploreFrontierResult> {
  const expanded =
    input.bot.game.dimension === input.dimension
      ? eligibleExpandedChunks(input.recorded, input.start, input.bot.entity.position, input.vector)
      : input.recorded.expandedChunks;
  const nearestFrontier = await bestEffortNearestFrontier(input.botData, input.bot, input.signal);
  const explored = {
    dimension: input.dimension,
    heading: input.request.heading,
    requestedChunks: input.request.chunks,
    expandedChunks: expanded,
    newChunksRecorded: input.recorded.chunkKeys.size,
    start: position(input.start),
    end: position(input.bot.entity.position),
    ...(nearestFrontier !== undefined && { nearestFrontier }),
    ...(input.request.biome !== undefined && {
      biome:
        input.enteredBiome === null
          ? { status: "not_observed" as const, name: input.request.biome }
          : { status: "entered" as const, name: input.request.biome, position: input.enteredBiome },
    }),
  };
  const source = sqlActionSource(EXPLORE_FRONTIER_QUERIES);
  const reached = input.request.biome ? input.enteredBiome !== null : expanded >= input.request.chunks;
  // The goal is read before the stop: the columns were expanded (or the biome entered), so what stopped after it is `afterGoal`.
  if (reached) return { status: "succeeded", explored, source, ...(input.error !== null && { afterGoal: input.error }) };
  const failure =
    input.error ??
    (input.request.biome
      ? exploreOutcomes.biomeNotObserved(input.request.biome, expanded, input.request.chunks)
      : exploreOutcomes.boundaryNotReached(expanded, input.request.chunks));
  return expanded > 0
    ? { status: "partial", error: failure, explored, source }
    : { status: "failed", error: failure, explored, source };
}

export function formatExploreFrontierResult(result: ExploreFrontierResult): string {
  const { explored } = result;
  const nearest = explored.nearestFrontier
    ? `chunk ${explored.nearestFrontier.chunkX},${explored.nearestFrontier.chunkZ} (${explored.nearestFrontier.distanceBlocks} blocks, heading ${explored.nearestFrontier.heading}°)`
    : "None recorded";
  const evidence = [
    `Expanded **${explored.expandedChunks}/${explored.requestedChunks}** requested chunk columns heading **${explored.heading}°** in \`${explored.dimension}\`.`,
    `- New chunks recorded: ${explored.newChunksRecorded}`,
    `- Start: \`${explored.start.x}, ${explored.start.y}, ${explored.start.z}\``,
    `- End: \`${explored.end.x}, ${explored.end.y}, ${explored.end.z}\``,
    ...(explored.nearestFrontier === undefined ? [] : [`- Nearest frontier: ${nearest}`]),
    ...(explored.biome
      ? [
          explored.biome.status === "entered"
            ? `- Biome entered: \`${explored.biome.name}\` at \`${explored.biome.position.x}, ${explored.biome.position.y}, ${explored.biome.position.z}\` (observed at the grounded bot's feet)`
            : `- Biome not observed at the grounded bot's feet: \`${explored.biome.name}\``,
        ]
      : []),
  ].join("\n");
  return result.status === "succeeded" ? evidence : `${evidence}\n\n**Observed stop:** ${result.error}`;
}

export function createExploreFrontierAction(
  bot: Bot,
  navigation: NavigationRuntime,
  frontier: SessionFrontier,
  botData?: SqlBotData,
  dependencies: ExploreFrontierDependencies = productionDependencies(navigation.navigate),
): SqlAction<typeof EXPLORE_FRONTIER, ExploreFrontierRequest, ExploreFrontierResult> {
  return defineSqlAction({
    checkpointSchema: exploreCheckpointSchema,
    name: EXPLORE_FRONTIER,
    description: EXPLORE_FRONTIER_DESCRIPTION,
    inputSchema: exploreFrontierInputSchema,
    resultSchema: exploreFrontierResultSchema,
    queries: EXPLORE_FRONTIER_QUERIES,
    formatResult: formatExploreFrontierResult,
    movement: "travel",
    execution: { kind: "resumable_task", prepare: (signal) => prepareBotForMovement(bot, navigation, signal) },
    annotations: {
      title: EXPLORE_FRONTIER,
      destructiveHint: false,
      openWorldHint: true,
    },
    parse: parseExploreFrontierRequest,
    begin: (request) => beginExploreFrontier(bot, request, frontier, dependencies, botData),
  });
}
