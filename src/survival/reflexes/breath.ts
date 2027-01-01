import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { LETHAL_REFLEX_RETRY_TICKS, type DangerObservation, type ReflexLimits, type ResponseDecision } from "../control/contract.js";
import type { AnsweredScope } from "../state/answered.js";
import { climbsBy, risesOver, watchBodyTicks } from "../control/reflex-progress.js";
import type { ReflexDriver } from "../control/driver.js";
import { airSupplyPoints, isInWater } from "../perception/body.js";
import {
  decideBreathResponse,
  decideBuriedBlockedResponse,
  decideUnburyResponse,
  needsBreathResponse,
  type UnburyResponse,
} from "../policy/environment.js";
import { breathesByRising, swimmingRoof } from "../positioning/swim-escape.js";
import { DIVE_RESERVE_TICKS } from "../../navigation/world/swimming.js";
import { surface, type RoofDig } from "../responses/breath.js";
import { suffocatingCell, unbury, unburyDigTicks, unburyPlan, type UnburyOutcome } from "../responses/unbury.js";
import { airSupplyTicks } from "../../world/air-supply.js";
import { monotonicNow } from "../../utils/monotonic-clock.js";

/** What the runner reports as the body's owner while the bot surfaces for air. */
export const BREATH_REFLEX = "breath_reflex" as const;
/**
 * A surfacing may hold the body 40 s (the 600-tick budget is 30 s at full speed, plus 10 s for a server 30 % behind) and
 * 5 s without the air rising, the body climbing a block or a block dug; then the reflex pauses 2 s (owner 2026-10-19).
 */
const BREATH_LIMITS: ReflexLimits = { ceilingTicks: 800, noProgressTicks: 100, standDownTicks: 40 };
/** The body rising this far (in water too) toward air is progress. */
const CLIMB_BLOCKS = 1;
/** Check air every quarter second while another action or idle buoyancy owns movement. */
const CHECK_INTERVAL_TICKS = 5;
/** Air ticks on the server's meter while the bot breathes. */
const FULL_AIR_TICKS = 300;
/** Surfacing this many times within the window and radius means the action keeps diving to a place it cannot reach on one breath. */
const REPEAT_FIRINGS = 3;
const REPEAT_WINDOW_MS = 3 * 60_000;
const REPEAT_RADIUS = 4;
/** A head dig-out may hold the body this long (server ticks), the same ceiling as a long fall of gravel's column. */
const UNBURY_CEILING_TICKS = 1200;
/** Ticks without progress allowed on top of the carried tool's dig time, and the floor of that window. */
const UNBURY_NO_PROGRESS_SLACK_TICKS = 40;
const UNBURY_MINIMUM_NO_PROGRESS_TICKS = 100;

/** What the reflex senses: a covered head it can free, a covered head it may not, or a body that needs air. */
type BreathDanger =
  | { readonly kind: "submerged"; readonly air: number; readonly ownedDive: boolean }
  | { readonly kind: "buried"; readonly cell: Vec3; readonly block: string; readonly keptBecause: string | null }
  | { readonly kind: "buried_blocked"; readonly cell: Vec3; readonly block: string; readonly reason: string };

type SurfaceResponse = { readonly kind: "surface"; readonly airBefore: number; readonly maximumTicks: number; readonly ownedDive: boolean };
type BreathResponse = SurfaceResponse | UnburyResponse;

type SurfaceOutcome = {
  readonly kind: string;
  readonly dug: number;
  readonly airBefore: number;
  readonly ownedDive: boolean;
  readonly healthBefore: number;
  readonly healthAfter: number;
  readonly roofDig?: RoofDig;
  readonly airAfter?: number | null;
};
/** An unbury outcome is tagged so the reflex tells it from a surfacing's. */
type BreathOutcome = SurfaceOutcome | (UnburyOutcome & { readonly response: "unbury" });

function carriedTools(bot: Bot): { name: string; count: number }[] {
  return bot.inventory.items().map((item) => ({ name: item.name, count: item.count }));
}

/** The limits of a head dig-out: the carried tool's dig time is the window a dig may take with no progress. */
function unburyLimits(bot: Bot, cell: Vec3): ReflexLimits {
  return {
    ceilingTicks: UNBURY_CEILING_TICKS,
    noProgressTicks: Math.max(UNBURY_MINIMUM_NO_PROGRESS_TICKS, unburyDigTicks(bot, cell) + UNBURY_NO_PROGRESS_SLACK_TICKS),
    standDownTicks: BREATH_LIMITS.standDownTicks,
  };
}

/** What counts as getting somewhere while surfacing: the air rose, the body climbed a block (in water too), a block was dug. */
function surfacingProgress(bot: Bot, mark: (reason: string) => void): () => void {
  const dug = () => mark("dug");
  bot.on("diggingCompleted", dug);
  const stopTicks = watchBodyTicks(bot, mark, {
    air_rose: risesOver(() => airSupplyPoints(bot)),
    climbed: climbsBy(() => bot.entity.position.y, CLIMB_BLOCKS),
  });
  return () => {
    stopTicks();
    bot.off("diggingCompleted", dug);
  };
}

/** What the reflex senses, first the head: the body breathes nothing while the eye box sits in a full cube, whatever the air says. */
function senseBreathDanger(bot: Bot, diveBackstop: () => number | null): DangerObservation<BreathDanger> {
  const buried = suffocatingCell(bot);
  if (buried === null) return senseSubmerged(bot, diveBackstop);
  const block = bot.blockAt(buried)?.name ?? "block";
  const evidence = { cell: buried.toString(), block };
  const plan = unburyPlan(bot, buried);
  if (plan.kind !== "none") {
    const keptBecause = plan.kind === "aside" ? plan.because : null;
    return { kind: "observed", danger: { kind: "buried", cell: buried, block, keptBecause }, evidence };
  }
  // A head this body cannot free leaves the surfacing to answer when that is sensed; else the reflex says why it stands
  // down, in water too (eyes inside a block lose no air there).
  const swim = senseSubmerged(bot, diveBackstop);
  if (swim?.kind === "observed") return swim;
  return { kind: "observed", danger: { kind: "buried_blocked", cell: buried, block, reason: plan.why }, evidence: { ...evidence, refusal: plan.why } };
}

/** Under water with the air short, or past the dive's floor; `unknown` without the bot's own air. */
function senseSubmerged(bot: Bot, diveBackstop: () => number | null): DangerObservation<BreathDanger> {
  const air = airSupplyPoints(bot);
  if (air === null) return { kind: "unknown", missing: "own_air_metadata" };
  if (!isInWater(bot)) return null;
  const floor = diveBackstop();
  // Full air on the server's meter is a bot that breathes (water breathing, respiration, eyes the server puts out of
  // the water): the dive's own model of the cells never rescues it (run 15: 20 cancels at air 20).
  if (floor !== null && airSupplyTicks(bot) === FULL_AIR_TICKS) return null;
  // Where rising gives air the body keeps its reserve for the dig and the landing: neither the roof nor the dive's floor
  // is read for the decision, only the air; the roof stays in the evidence.
  if (breathesByRising(bot)) {
    if ((airSupplyTicks(bot) ?? 0) > DIVE_RESERVE_TICKS) return null;
    return { kind: "observed", danger: { kind: "submerged", air, ownedDive: floor !== null }, evidence: { air, roof: swimmingRoof(bot)?.name ?? null } };
  }
  const roof = swimmingRoof(bot)?.name ?? null;
  if (floor === null ? !needsBreathResponse(air, roof) : (airSupplyTicks(bot) ?? 0) > floor) return null;
  return { kind: "observed", danger: { kind: "submerged", air, ownedDive: floor !== null }, evidence: { air, roof } };
}

function decideBreathDanger(danger: BreathDanger): ResponseDecision<BreathResponse> {
  if (danger.kind === "buried") return decideUnburyResponse(danger.cell, danger.block, danger.keptBecause);
  if (danger.kind === "buried_blocked") return decideBuriedBlockedResponse(danger.cell, danger.block, danger.reason);
  const decision = decideBreathResponse(danger.air);
  return decision.kind === "respond"
    ? { ...decision, response: { ...decision.response, kind: "surface" as const, ownedDive: danger.ownedDive } }
    : decision;
}

function unburyFacts(bot: Bot, cell: Vec3): AnsweredScope {
  return {
    capability: "breath",
    response: "unbury",
    scope: `cell:${cell}`,
    facts: () => ({ stateId: bot.blockAt(cell)?.stateId ?? null, tools: carriedTools(bot) }),
    permissions: () => null,
  };
}

function surfaceFacts(bot: Bot): AnsweredScope {
  const origin = bot.entity.position.floored();
  return {
    capability: "breath",
    response: "surface",
    scope: `cell:${origin}`,
    facts: () => {
      const cells: (number | null)[] = [];
      // The physical method checks a two-block lateral corridor and the next swim stroke.
      for (let x = -2; x <= 2; x++)
        for (let z = -2; z <= 2; z++)
          for (let y = -1; y <= 2; y++) cells.push(bot.blockAt(origin.offset(x, y, z))?.stateId ?? null);
      return { cells, tools: carriedTools(bot) };
    },
    permissions: () => null,
  };
}

/** The breathing response owns only its registration; runtime attaches idle buoyancy separately. */
export function attachBreathReflex(bot: Bot, driver: ReflexDriver, diveBackstop: () => number | null = () => null, now: () => number = monotonicNow): AsyncDisposable {
  // Where and when the reflex recently finished a surfacing that resumed the action (live 2026-10-10 run 7: one navigate
  // dived again from the same x/z for 40 minutes, 120 times).
  let firings: { x: number; z: number; at: number }[] = [];
  return driver.register({
    name: BREATH_REFLEX,
    // Still water never changes the cells the answer reads, while the air runs out: try the surfacing again.
    retryAfterFailureTicks: LETHAL_REFLEX_RETRY_TICKS,
    intervalTicks: CHECK_INTERVAL_TICKS,
    sense: () => senseBreathDanger(bot, diveBackstop),
    decide: decideBreathDanger,
    facts: (response: BreathResponse) => (response.kind === "unbury" ? unburyFacts(bot, response.cell) : surfaceFacts(bot)),
    limits: (response: BreathResponse) => (response.kind === "unbury" ? unburyLimits(bot, response.cell) : BREATH_LIMITS),
    progress: (response: BreathResponse, mark) => {
      if (response.kind === "surface") return surfacingProgress(bot, mark);
      // The head dig-out's own progress is a dig it finished; the body is still, so air and height say nothing.
      const dug = () => mark("dug");
      bot.on("diggingCompleted", dug);
      return () => bot.off("diggingCompleted", dug);
    },
    act: async (response: BreathResponse, signal): Promise<BreathOutcome> => {
      if (response.kind === "unbury") return { ...(await unbury(bot, signal)), response: "unbury" as const };
      const healthBefore = bot.health;
      return {
        ...(await surface(bot, signal, driver.budgets, response.maximumTicks)),
        airBefore: response.airBefore,
        ownedDive: response.ownedDive,
        healthBefore,
        healthAfter: bot.health,
      };
    },
    continuation: (outcome: BreathOutcome) => {
      if ("response" in outcome) {
        if (outcome.kind === "freed") return { kind: "resume" };
        return {
          kind: "return",
          reason: outcome.kind === "stuck"
            ? `[BURIED] ${outcome.why}. Look at the block at your head before going on; if it is there, move to another spot.`
            : "[BURIED] The bot died with its head covered.",
        };
      }
      // A rescue from a dive navigation owned resumes like any other (navigation plans again from the surface) and counts
      // in the same guard, so a dive that keeps failing at one place still ends. `ownedDive` stays in the receipts.
      if (outcome.kind === "air_full") {
        const { x, z } = bot.entity.position;
        const at = now();
        firings = firings.filter((earlier) => at - earlier.at <= REPEAT_WINDOW_MS && Math.hypot(x - earlier.x, z - earlier.z) <= REPEAT_RADIUS);
        firings.push({ x, z, at });
        if (firings.length < REPEAT_FIRINGS) return { kind: "resume" };
        firings = [];
        return {
          kind: "return",
          reason: "[BREATH] The air ran short three times at this spot: the head goes under water here for longer than one breath lasts.",
        };
      }
      return {
        kind: "return",
        reason: outcome.kind === "air_unknown" ? "Own air metadata is unavailable." : "Full air was not observed.",
      };
    },
    failure: (outcome: BreathOutcome) => {
      if ("response" in outcome) return outcome.kind === "stuck" ? { kind: "stuck", why: `${outcome.why}.` } : null;
      return outcome.kind === "stuck" ? { kind: "stuck", why: "The surface attempt ended before full air was observed." } : null;
    },
    describe: (outcome: BreathOutcome) =>
      "response" in outcome ? { ...outcome, cell: outcome.cell?.toString() ?? null } : outcome,
  });
}
