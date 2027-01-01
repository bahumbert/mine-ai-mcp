import type { Bot } from "mineflayer";
import { pickUpPlacedWater } from "../../actions/use-bucket/use-bucket.js";
import { guardedPlacementRefusal, LIFE_SAVING_REMOVAL_MS, pendingLifeSavingPlacements, removeLifeSavingPlacements, setLifeSavingWaterHook } from "../../world/life-saving-placements.js";
import { describeProtectedRegion } from "../../world/protected-regions.js";
import { bucketAvailable, waterLandingSupply, type WorldView } from "../../navigation/index.js";
import { advancingLavaAt, lavaChangedNear } from "../../world/lava-flow.js";
import { AGE_PACKET_TICKS, ticksOnTime } from "../../world/world-age.js";
import { LETHAL_REFLEX_RETRY_TICKS, type ReflexLimits } from "../control/contract.js";
import { climbsBy, turnsTrue, watchBodyTicks } from "../control/reflex-progress.js";
import type { ReflexDriver } from "../control/driver.js";
import { isBurning, isInFire, isInLava, isInWater } from "../perception/body.js";
import { hasFireDanger, readFireDanger } from "../perception/fire-danger.js";
import { decideFireResponse, type FireFacts } from "../policy/environment.js";
import {
  FIRE_ESCAPE_RADIUS,
  FIRE_ESCAPE_RISE_IN_LAVA,
  FIRE_LETHAL_WATER_RADIUS,
  nearbyFireEscape,
  type FireEscapeReason,
} from "../positioning/fire-escape.js";
import { FIRE_ESCAPE_MAXIMUM_TICKS, type FireEscapeOutcome, type FireEscapeOptions, type FireEscapeRecord } from "../responses/fire.js";
import { escapeThenSettle, LAVA_SETTLE_MAXIMUM_TICKS, type EscapeAndSettle } from "../responses/lava-settle.js";

/**
 * Whether an escape is reachable, searched once per body position, world revision and danger: the search reads up to
 * a few thousand cells and the reflex senses every tick (20 burning bots). The exact position is the key: a hop
 * from the edge of a bank is admitted or refused by where the body's width reaches (live 2026-10-19).
 */
function escapeAvailability(bot: Bot, world: WorldView) {
  let memo: { key: string; available: boolean } | null = null;
  return (reason: FireEscapeReason, inLava: boolean, inFire: boolean): boolean => {
    const key = `${bot.entity.position}|${world.revision}|${reason}|${inLava}|${inFire}|${reason === "lethal_burn" ? bot.health : ""}`;
    if (memo?.key !== key) memo = { key, available: nearbyFireEscape(bot, world, reason) !== null };
    return memo.available;
  };
}

/** The facts a fire escape reads: exactly the primitive's search volume (floor and head included), the body, the blocks carried. */
export function fireEscapeFacts(bot: Bot) {
  const origin = bot.entity.position.floored();
  const cells: (number | null)[] = [];
  for (let x = -FIRE_LETHAL_WATER_RADIUS; x <= FIRE_LETHAL_WATER_RADIUS; x++)
    for (let z = -FIRE_LETHAL_WATER_RADIUS; z <= FIRE_LETHAL_WATER_RADIUS; z++)
      for (let y = -2; y <= FIRE_ESCAPE_RISE_IN_LAVA + 1; y++) cells.push(bot.blockAt(origin.offset(x, y, z))?.stateId ?? null);
  return {
    cells,
    body: { inLava: isInLava(bot), inFire: isInFire(bot), onGround: bot.entity.onGround },
    blocks: bot.inventory
      .items()
      .filter((item) => bot.registry.blocksByName[item.name])
      .map((item) => ({ name: item.name, count: item.count })),
  };
}

function reflexOutcomeKind(outcome: FireEscapeOutcome) {
  if (outcome === "escaped") return "dry_footing" as const;
  if (outcome === "died") return "bot_died" as const;
  return outcome === "timed_out" ? ("escape_timed_out" as const) : ("no_escape" as const);
}

/** The outcome of the wait for nearby lava to stop spreading, after an escape onto dry ground. */
function lavaWaitOutcomeKind(settle: NonNullable<EscapeAndSettle["settle"]>) {
  if (settle === "settled") return "dry_footing" as const;
  if (settle === "died") return "bot_died" as const;
  return settle === "spreading" ? ("lava_spreading" as const) : ("lava_endangered" as const);
}

/** Why the interrupted action was stopped rather than resumed, for each outcome that ended the escape without a resume. */
function stoppedActionReason(kind: ReturnType<typeof reflexOutcomeKind> | ReturnType<typeof lavaWaitOutcomeKind>) {
  if (kind === "lava_spreading")
    return "Got out of the fire onto safe ground, but lava within 4 blocks was still spreading when the settle budget ended, so the action was stopped instead of walking back into it. Wait for the lava to stop moving, or go another way.";
  if (kind === "lava_endangered")
    return "Got out of the fire onto safe ground, but while recovering the bot was in danger again (fire, lava, a lethal burn, damage taken or air running low), so the action was stopped. Reach safe ground before continuing.";
  return "Fire escape did not establish safe footing.";
}

/** What the model is told when the escape ended without safe footing: no way to go, or out of time on the wall clock. */
function fireEscapeFailure(kind: ReturnType<typeof reflexOutcomeKind> | ReturnType<typeof lavaWaitOutcomeKind>) {
  if (kind === "escape_timed_out")
    return { kind: "no_escape" as const, why: "The fire escape ran out of time before the body reached safe footing." };
  return kind === "no_escape"
    ? { kind: "no_escape" as const, why: "No supported local escape was observed." }
    : null;
}

/** What the block updates told the fire reflex: lava spreading toward the body, and when lava last changed nearby. */
interface LavaWatch {
  advancing: boolean;
  /** World age of the latest lava change in the escape's scan volume: the action resumes once it is old enough. */
  lastChangeAge: number | null;
}

/**
 * A packet handler: a throw (an unloaded chunk read while the world changes) must not leave the emit, and changes no
 * state; the next tick's sense reads the world again.
 */
function observeLavaUpdate(bot: Bot, lava: LavaWatch, before: ReturnType<Bot["blockAt"]>, after: ReturnType<Bot["blockAt"]>) {
  try {
    const changedAge = lavaChangedNear(bot, before, after, FIRE_ESCAPE_RADIUS) ? bot.time.age : lava.lastChangeAge;
    const nowAdvancing =
      after?.name === "lava" &&
      before?.stateId !== after.stateId &&
      advancingLavaAt(bot, bot.entity.position, after.position);
    lava.lastChangeAge = changedAge;
    if (nowAdvancing) lava.advancing = true;
  } catch {
    // Nothing assigned yet: the state is as before the update.
  }
}

/**
 * Escape (300 ticks), settling (200 ticks) and removal (30 s) share one claim, with two packet margins per budget.
 * No progress for 120 ticks ends it; the reflex pauses 40 ticks (owner 2026-10-19; tick limits 2026-11-18).
 */
const FIRE_LIMITS: ReflexLimits = {
  ceilingTicks: FIRE_ESCAPE_MAXIMUM_TICKS + LAVA_SETTLE_MAXIMUM_TICKS + ticksOnTime(LIFE_SAVING_REMOVAL_MS) + 4 * AGE_PACKET_TICKS,
  noProgressTicks: 120,
  standDownTicks: 40,
};

/** A rise in lava that counts as a swim up: 0.05 block over the lowest the body reached (the sinking at the start is not progress). */
const RISE_IN_LAVA_BLOCKS = 0.05;

/**
 * What counts as getting somewhere: out of the lava or fire, the fire out, every tick on safe footing (the lava wait), and
 * a body in lava rising toward the surface (the swim up of a pool two deep takes seconds, with no block crossed).
 */
function fireProgress(bot: Bot, mark: (reason: string) => void): () => void {
  const onSafeFooting = () => !isInLava(bot) && !isInFire(bot) && (bot.entity.onGround || isInWater(bot));
  const climbed = climbsBy(() => bot.entity.position.y, RISE_IN_LAVA_BLOCKS);
  return watchBodyTicks(bot, mark, {
    out_of_lava: turnsTrue(() => !isInLava(bot)),
    out_of_fire: turnsTrue(() => !isInFire(bot)),
    fire_out: turnsTrue(() => !isBurning(bot)),
    on_safe_footing: onSafeFooting,
    // `climbed` runs every tick, so its lowest point follows the body down; the lava test decides only whether it counts.
    rose_in_lava: () => climbed() && isInLava(bot),
  });
}

/** Reuse the contact/burn reading for sensing and for cleanup's danger interruption. */
function senseFire(bot: Bot, lava: LavaWatch, available: ReturnType<typeof escapeAvailability>) {
  lava.advancing &&= advancingLavaAt(bot);
  const danger = readFireDanger(bot);
  const { inLava, inFire, burning, lethalBurn } = danger;
  if (!lava.advancing && !inLava && !inFire && !burning) return null;
  const reason: FireEscapeReason = lava.advancing ? "advancing_lava" : lethalBurn && !inLava && !inFire ? "lethal_burn" : "contact";
  const facts: FireFacts = {
    ...danger, reason, advancing: lava.advancing,
    waterBucket: bucketAvailable(bot) && waterLandingSupply(bot).dimensionHoldsWater,
    health: bot.health, escapeAvailable: available(reason, inLava, inFire),
  };
  return { kind: "observed" as const, danger: facts, evidence: { ...facts } };
}

/** Escape and settle first; cleanup retains the same body hold and stops when fire danger returns. */
async function escapeAndRemove(bot: Bot, world: WorldView, signal: AbortSignal, reason: FireEscapeReason, lastChange: () => number | null, footing: FireEscapeOptions["footing"]) {
  const healthBefore = bot.health;
  const record: FireEscapeRecord = { recovered: 0, last: null, airborneTicks: 0 };
  const { escape, settle } = await escapeThenSettle(bot, world, signal, reason, lastChange, { footing, record });
  let kind = settle ? lavaWaitOutcomeKind(settle) : reflexOutcomeKind(escape);
  if (kind === "dry_footing") {
    await removeLifeSavingPlacements(bot, signal, undefined, () => hasFireDanger(bot));
    if (hasFireDanger(bot)) kind = "lava_endangered";
  }
  const leftInRegion = pendingLifeSavingPlacements(bot)
    .filter(entry => entry.dimension === bot.game.dimension)
    .map((entry) => {
      const { cell: { x, y, z }, region } = entry;
      const guarded = guardedPlacementRefusal(bot, entry);
      return { x, y, z, region: describeProtectedRegion(region), ...(guarded !== null && { guarded }) };
    });
  return {
    kind, healthBefore, healthAfter: bot.health,
    footing: { recovered: record.recovered, last: record.last }, airborneTicks: record.airborneTicks,
    burning: isBurning(bot), inFire: isInFire(bot), inLava: isInLava(bot),
    position: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
    leftInRegion,
  };
}

/** The interrupted action carries the cells still owed to another owner even when it resumes successfully. */
function placementsLeftReason(left: Awaited<ReturnType<typeof escapeAndRemove>>["leftInRegion"]): string {
  return left.map(({ x, y, z, region, guarded }) => {
    const ending = guarded ? `: ${guarded}.` : ". Return to remove it when safe or ask its owner.";
    return `left a life-saving block in ${region} at ${x} ${y} ${z}${ending}`;
  }).join(" ");
}

/** Fire owns its environmental authority; combat policy cannot prohibit escape. */
export function attachFireReflex(bot: Bot, driver: ReflexDriver, world: WorldView, footing?: FireEscapeOptions["footing"]): AsyncDisposable {
  setLifeSavingWaterHook(bot, (cell, signal) => pickUpPlacedWater(bot, cell, signal));
  const lava: LavaWatch = { advancing: false, lastChangeAge: null };
  const escapeAvailable = escapeAvailability(bot, world);
  const blockUpdate = (before: ReturnType<Bot["blockAt"]>, after: ReturnType<Bot["blockAt"]>) =>
    observeLavaUpdate(bot, lava, before, after);
  bot.on("blockUpdate", blockUpdate);
  const registration = driver.register({
    name: "fire_reflex",
    // Static lava never changes the cells the answer reads, while the body burns: try the escape again.
    retryAfterFailureTicks: LETHAL_REFLEX_RETRY_TICKS,
    sense: () => senseFire(bot, lava, escapeAvailable),
    decide: decideFireResponse,
    limits: () => FIRE_LIMITS,
    progress: (_response, mark) => fireProgress(bot, mark),
    facts: () => {
      const origin = bot.entity.position.floored();
      return {
        capability: "fire",
        response: "escape_fire",
        scope: `cell:${origin}`,
        permissions: () => null,
        facts: () => fireEscapeFacts(bot),
      };
    },
    act: (reason, signal) => escapeAndRemove(bot, world, signal, reason, () => lava.lastChangeAge, footing),
    // Resumable requests re-observe their checkpoint after the old physical
    // execution releases. A successful escape must not abandon their goal.
    continuation: (outcome) =>
      outcome.kind === "dry_footing"
        ? { kind: "resume", reason: placementsLeftReason(outcome.leftInRegion) }
        : { kind: "return", reason: `${stoppedActionReason(outcome.kind)} ${placementsLeftReason(outcome.leftInRegion)}`.trim() },
    failure: (outcome) => fireEscapeFailure(outcome.kind),
    describe: (outcome) => outcome,
  });
  return {
    async [Symbol.asyncDispose]() {
      bot.off("blockUpdate", blockUpdate);
      await registration[Symbol.asyncDispose]();
    },
  };
}
