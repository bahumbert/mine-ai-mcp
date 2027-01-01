// The rules that price and confirm a route's block breaks: liquids a break would open, the terrain penalty, and the refusals.
import type { Bot } from "mineflayer";
import type { BreakEvaluation, PolicyDecision } from "../movements/policy.js";
import { BREAK_OPENS_INTO_LIQUID, BREAK_UNDER_WATER, unharvestableRefusal } from "../movements/policy.js";
import { guardedBreak } from "../../world/chest-owner.js";
import { packKey, type BlockObservation, type BlockPosition, type LoadedBlock, type WorldView } from "../world/world.js";
import { sealedPitRefusal } from "./sealed-pit-refusal.js";
import { type BreakPlan, breakPlanner, StateTable, stateCount } from "./break-plans.js";
import type { MineflayerMovementPolicyOptions } from "./movement-policy-options.js";
import type { RegionRefusal } from "./region-refusal.js";

/** Whether the cell holds water or lava, and whether as a source; null when it holds neither or is not loaded. */
function liquidAt(world: WorldView, x: number, y: number, z: number): "source" | "flowing" | null {
  const block = world.blockAt(x, y, z);
  if (block.kind !== "loaded" || block.traits.liquid === null) return null;
  return block.traits.liquidSource ? "source" : "flowing";
}

/**
 * Whether removing this block would let an adjacent liquid enter the route.
 *
 * Start with Baritone's default `avoidBreaking` liquid rule: any liquid directly
 * above is unsafe; a horizontal source is unsafe; and horizontal flowing
 * liquid is unsafe unless it already continues downward in its own column.
 * An empty cell above also connects the excavation to liquid beside that cell:
 * the new drop can redirect a flow that previously drained elsewhere. This
 * includes plants such as nether sprouts, which vanish with their support.
 * Liquid below cannot flow upward. Mining preparation and excavation footing
 * checks separately prevent dropping a dry miner through an aquifer roof.
 */
function opensIntoLiquid(world: WorldView, x: number, y: number, z: number): boolean {
  return liquidsOpenedInto(world, x, y, z).length > 0;
}

/** What a liquid cell a break would open into is: lava, a water source, or flowing water. */
type OpenedLiquid = "lava" | "source" | "flowing";

/** Every liquid cell that breaking the block would open into, by the rule of `opensIntoLiquid`. */
function liquidsOpenedInto(world: WorldView, x: number, y: number, z: number): OpenedLiquid[] {
  const opened: OpenedLiquid[] = [];
  const note = (cx: number, cy: number, cz: number) => {
    const block = world.blockAt(cx, cy, cz);
    if (block.kind === "loaded" && block.traits.liquid !== null)
      opened.push(block.traits.liquid === "lava" ? "lava" : block.traits.liquidSource ? "source" : "flowing");
  };
  const above = world.blockAt(x, y + 1, z);
  if (above.kind === "loaded" && above.traits.liquid !== null) note(x, y + 1, z);
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    if (above.kind === "loaded" && above.traits.empty && liquidAt(world, x + dx, y + 1, z + dz)) note(x + dx, y + 1, z + dz);
    const adjacent = liquidAt(world, x + dx, y, z + dz);
    if (adjacent === null) continue;
    if (adjacent === "source" || liquidAt(world, x + dx, y - 1, z + dz) === null) note(x + dx, y, z + dz);
  }
  return opened;
}

/**
 * Whether breaking the block would let in flowing water only: every liquid it opens into is a non-source water cell, and
 * at least one is (a break that opens into nothing needs no exception). A source or any lava keeps the refusal. Asked
 * by an escape leg alone (owner, 2026-10-18, Sana: falling water beside her cell shut her in for 164 minutes).
 */
export function opensOnlyIntoFlowingWater(world: WorldView, x: number, y: number, z: number): boolean {
  const opened = liquidsOpenedInto(world, x, y, z);
  return opened.length > 0 && opened.every((liquid) => liquid === "flowing");
}

/**
 * What breaking one block costs a route beyond the ticks spent digging it.
 *
 * Baritone's `blockBreakAdditionalPenalty` is two, which in its cost units is
 * about half a block of sprinting — enough to break a tie and nothing more.
 * That suits a client whose whole purpose is mining. A bot asked to walk
 * somewhere is not mining, and at two it will happily open a hole in a wall to
 * save a corner: it left a house through its back wall rather than the door
 * beside it, and tunnelled through a cliff rather than climbing it. Six blocks
 * of walking per block destroyed keeps the shortcut available where it saves
 * real distance and refuses it where it only saves a few steps.
 *
 * Actions whose purpose is to change terrain say so by passing their own.
 */
export const TERRAIN_BREAK_PENALTY = 25;

/** The allowed step decision, shared: search asks about every cell it could stand in, and the answer names no cell. */
export const ALLOWED_STEP: PolicyDecision = { kind: "allowed" };
const OPENS_INTO_LIQUID: PolicyDecision = {
  kind: "prohibited",
  cause: "opens_into_liquid",
  reason: BREAK_OPENS_INTO_LIQUID,
};
/**
 * Never mine under water, whatever the occasion (owner, 2026-10-02): a submerged block is reached by diving, and a dive
 * that closes its own surface ends in the breath reflex pulling the bot out, again and again (live: dirt for a house
 * site taken from a pond bottom). Gathering and routes take what is on land instead.
 */
const UNDER_WATER: PolicyDecision = { kind: "prohibited", reason: BREAK_UNDER_WATER };

/** The break refusals of one policy: by state, by cell, and the unloaded and prohibited evaluations it shares. */
function createStateBreaks(bot: Bot, options: MineflayerMovementPolicyOptions, protectedNames: readonly string[]) {
  const allowDoors = options.allowDoors ?? true;
  const protectedBlockIds = new Set(
    [...protectedNames, ...(options.protectedBlockNames ?? [])].flatMap((name) => {
      const block = bot.registry.blocksByName[name];
      return block ? [block.id] : [];
    }),
  );
  const states = stateCount(bot.registry);
  const planner = breakPlanner(bot);
  // The refusals name no cell, so each is one shared evaluation.
  const unavailable = (reason: string): BreakEvaluation => ({
    decision: { kind: "prohibited", reason },
    tool: { itemType: null, expectedTicks: 20 },
  });
  const unloaded = unavailable("movement policy cannot break an unloaded block");
  const prohibited = unavailable("movement policy prohibits breaking this block");
  const terrainBreak: PolicyDecision = {
    kind: "penalized",
    reason: "prefer a route that preserves terrain",
    cost: options.breakPenalty ?? TERRAIN_BREAK_PENALTY,
  };
  /** A break the calling task must have asked for by cell: a container, a door, a sign. */
  const needsRequest = (observation: LoadedBlock, plan: BreakPlan) =>
    plan.requiresExplicitRemoval || observation.traits.interactive || (allowDoors && observation.traits.openable);

  // What breaking a state costs before its cell is known: prohibited outright,
  // breakable with the plan's tool and the terrain penalty, or breakable but
  // not with anything carried. Forgotten with the tool plans it is built on.
  const breakByState = new StateTable<BreakEvaluation>(states);
  let breakTableVersion = planner.version;
  const stateBreak = (observation: LoadedBlock): BreakEvaluation => {
    if (planner.version !== breakTableVersion) {
      breakByState.clear();
      breakTableVersion = planner.version;
    }
    const known = breakByState.lookup(observation);
    if (known !== undefined) return known;
    const plan = planner.plan(observation.stateId);
    if (
      !observation.traits.safeToBreak ||
      (needsRequest(observation, plan) && !options.isRequestedBreak) ||
      protectedBlockIds.has(plan.blockType)
    ) {
      return breakByState.remember(observation, prohibited);
    }
    if (options.requireHarvestTool && !plan.harvestable) return breakByState.remember(observation, unharvestableRefusal(plan.blockType));
    // A web is no terrain to preserve: breaking it is the only way through, priced by the best carried tool's time.
    if (observation.traits.entangling) return breakByState.remember(observation, { decision: ALLOWED_STEP, tool: plan.tool });
    return breakByState.remember(observation, { decision: terrainBreak, tool: plan.tool });
  };

  /** A break refused by the cell it is in: not requested where a request is needed, or a cell the caller protects. */
  const refusedAtCell = (observation: LoadedBlock, position: BlockPosition): boolean =>
    (options.isRequestedBreak !== undefined &&
      needsRequest(observation, planner.plan(observation.stateId)) &&
      !options.isRequestedBreak(observation, position)) ||
    (options.protectedCells?.has(packKey(position.x, position.y, position.z)) ?? false);
  return { stateBreak, refusedAtCell, unloaded, prohibited };
}

/**
 * The three hooks of a movement policy that price and confirm a break: `priceBreak` answers by state alone, the other two
 * by cell too. Built once per policy, so the `prohibited` verdict is one object per policy.
 */
export function createBreakRules(
  bot: Bot,
  options: MineflayerMovementPolicyOptions,
  protectedNames: readonly string[],
  regionRefusal: RegionRefusal,
) {
  const { stateBreak, refusedAtCell, unloaded, prohibited } = createStateBreaks(bot, options, protectedNames);
  /** The region or sealed pit refusing a break here; a build's village wall cell passes a member's plot edge. */
  const refusedByPlace = ({ x, y, z }: BlockPosition): PolicyDecision | null =>
    regionRefusal(x, y, z, options.villageWallCells?.has(packKey(x, y, z))) ?? sealedPitRefusal(bot, x, y, z);
  return {
    priceBreak: (observation: BlockObservation): BreakEvaluation =>
      observation.kind === "unloaded" ? unloaded : stateBreak(observation),
    confirmBreak: (observation: BlockObservation, position: BlockPosition, world: WorldView): PolicyDecision => {
      if (observation.kind === "unloaded") return unloaded.decision;
      if (refusedAtCell(observation, position)) return prohibited.decision;
      const owned = guardedBreak(bot, position);
      if (owned !== null) return { kind: "prohibited", reason: owned };
      const refused = refusedByPlace(position);
      if (refused !== null) return refused;
      if (liquidAt(world, position.x, position.y + 1, position.z) !== null) return UNDER_WATER;
      return opensIntoLiquid(world, position.x, position.y, position.z) ? OPENS_INTO_LIQUID : ALLOWED_STEP;
    },
    evaluateBreak: (observation: BlockObservation, position: BlockPosition, world: WorldView): BreakEvaluation => {
      if (observation.kind === "unloaded") return unloaded;
      const verdict = stateBreak(observation);
      if (verdict === prohibited) return verdict;
      // The rules that need the cell, in the order the reasons were always
      // given: a requested break is judged by cell, and a protected cell
      // refuses before the tool is questioned.
      if (refusedAtCell(observation, position)) return prohibited;
      const owned = guardedBreak(bot, position);
      if (owned !== null) return { decision: { kind: "prohibited", reason: owned }, tool: verdict.tool };
      const refused = refusedByPlace(position);
      if (refused !== null) return { decision: refused, tool: verdict.tool };
      if (verdict.decision.kind === "prohibited" && verdict.decision.cause === "unharvestable") return verdict;
      if (liquidAt(world, position.x, position.y + 1, position.z) !== null) return { decision: UNDER_WATER, tool: verdict.tool };
      // Last, and with the tool it would have used: a caller that owns the
      // target break needs to know this refusal is the flood rule rather than
      // an unbreakable block, and it needs the pickaxe the break will take.
      if (opensIntoLiquid(world, position.x, position.y, position.z)) {
        return { decision: OPENS_INTO_LIQUID, tool: verdict.tool };
      }
      return verdict;
    },
  };
}
