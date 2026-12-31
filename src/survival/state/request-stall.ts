// A request that keeps being answered by hostile fights and evades without getting closer to its objective is handed back to the model.
import type { RequestEvidence, RequestSnapshot } from "../../session/request.js";
import { serverPacedWallMs } from "../../world/world-age.js";

/**
 * Evades of one request, with no objective progress between them, after which the request is returned: twice the most
 * stall evades a succeeded request needed (5, fortress-withdrawal t00990, 660 ticks).
 */
export const STALL_EVADES = 10;
/** World ticks without objective progress, with at least two completed fight or evade responses, after which the request is returned. */
export const STALL_TICKS = 1680;
export const STALLED_CODE = "[HOSTILE_STALLED]";
/** The words a hold that ran out with the threat still near ends with (`recover.ts`): a fetch whose failure carries them is stalled too. */
export const HELD_BY_THREAT_WORDS = "the threat still prevents leaving cover";

export interface StallFacts {
  readonly requestId: string;
  readonly action: string;
  /** Completed fight and evade responses since the last progress (an evade counts in both numbers). */
  readonly responses: number;
  readonly evades: number;
  /** World ticks since the last progress; null until a world age was heard. */
  readonly ticks: number | null;
  readonly threats: readonly { readonly id: number; readonly name: string }[];
  readonly best: number | null;
  readonly current: number | null;
  /** The limit reached: the evade count, the world ticks, or the real-time backstop of a stopped server. */
  readonly limit: "evades" | "ticks" | "wall" | null;
  /** The objective counts work done (kills, blocks, pickups): only the evade count bounds it. */
  readonly evadesOnly?: boolean;
  /**
   * Where the separated flights since the last progress ended: the nearest and farthest end of the fled mobs, and who
   * they were. Null when one evade did not separate or no end distance is known.
   */
  readonly ends?: { readonly min: number; readonly max: number; readonly who: readonly { readonly id: number; readonly name: string }[] } | null;
}

/** One evade's flight as the stall count reads it: whether it separated, and each fled mob's end distance (null: unknown). */
export interface EvadeFlight {
  readonly separated: boolean;
  readonly ends: readonly { readonly id: number; readonly name: string; readonly distance: number | null }[];
}

interface Tracker {
  readonly requestId: string;
  readonly action: string;
  best: number | null;
  current: number | null;
  responses: number;
  evades: number;
  progressAge: number | null;
  progressMs: number;
  evadesOnly: boolean;
  readonly threats: Map<number, string>;
  /** The end distances of the separated flights since the last progress; null until one is counted. */
  flights: { min: number; max: number; readonly who: Map<number, string> } | null;
  /** One evade since the last progress did not separate, or had no distance to count: the ends are not stated. */
  endsMixed: boolean;
}

/**
 * The stall of one request at a time, kept by (request id, generation) across resumes and holds. The newest generation
 * heard is kept whether or not a request is tracked, so a late call of an older life is refused after any later reading.
 */
export class RequestStalls {
  #tracker: Tracker | null = null;
  #generation = 0;

  /** Read the request's evidence: first reading, progress, or nothing. */
  observe(request: RequestSnapshot | null, generation: number, age: number | null, nowMs: number): void {
    this.#read(request, generation, age, nowMs);
  }

  /** Count one completed fight or evade of the request; the facts carry `limit` when the request must be returned. */
  recordResponse(
    request: RequestSnapshot | null,
    generation: number,
    response: "fight" | "evade",
    threats: readonly { id: number; name: string }[],
    age: number | null,
    nowMs: number,
    flight?: EvadeFlight,
  ): StallFacts | null {
    const tracker = this.#read(request, generation, age, nowMs);
    if (!tracker) return null;
    tracker.responses++;
    if (response === "evade") {
      tracker.evades++;
      recordFlight(tracker, flight);
    }
    for (const threat of threats) tracker.threats.set(threat.id, threat.name);
    return factsOf(tracker, age, nowMs);
  }

  /** The limit as it stands, counting no response (the held release decides with it). */
  check(request: RequestSnapshot | null, generation: number, age: number | null, nowMs: number): StallFacts | null {
    const tracker = this.#read(request, generation, age, nowMs);
    return tracker ? factsOf(tracker, age, nowMs) : null;
  }

  /**
   * The limit the running fight would reach if it ended now, read without moving `best` or the count: only the
   * response start, its finalize and the held release record progress. Null for another life, another request, a request
   * with no objective, evidence that would count as progress, and fewer than two responses counting the running one.
   */
  limitIfCounted(request: RequestSnapshot | null, generation: number, age: number | null, nowMs: number): StallFacts["limit"] {
    const tracker = this.#tracker;
    if (!tracker || generation !== this.#generation || request?.id !== tracker.requestId) return null;
    if (request.evidence !== null && (request.evidence.objective === undefined || progressed(tracker, request.evidence))) return null;
    return factsOf({ ...tracker, responses: tracker.responses + 1 }, age, nowMs).limit;
  }

  /** Forget the count; the newest generation heard stays, so a late finalize of the life that ended is still refused. */
  clear(): void {
    this.#tracker = null;
  }

  /**
   * The tracker of this request after its reading; null for an old life, for no request, and for a request that
   * publishes no objective (which also drops what was counted before: it keeps no state).
   */
  #read(request: RequestSnapshot | null, generation: number, age: number | null, nowMs: number): Tracker | null {
    if (generation < this.#generation) return null;
    if (generation > this.#generation) {
      this.#generation = generation;
      this.#tracker = null;
    }
    const known = this.#tracker;
    const sameRequest = request !== null && known !== null && known.requestId === request.id;
    if (sameRequest && request.evidence === null) {
      // An observer that failed this once reads nothing new: the count stays and the age is still heard.
      known.progressAge ??= age;
      return known;
    }
    if (!request || request.evidence === null || request.evidence.objective === undefined) {
      this.#tracker = null;
      return null;
    }
    const tracker = sameRequest
      ? known
      : (this.#tracker = { requestId: request.id, action: request.action, best: null, current: null,
        responses: 0, evades: 0, progressAge: age, progressMs: nowMs, evadesOnly: false, threats: new Map(),
        flights: null, endsMixed: false });
    tracker.progressAge ??= age;
    const { objective } = request.evidence;
    if (objective) tracker.evadesOnly = objective.evadesOnly === true;
    tracker.current = objective?.remaining ?? null;
    // The first reading sets `best` and is no progress; every later one is judged against it.
    const first = objective && tracker.best === null;
    const moved = progressed(tracker, request.evidence);
    if (first) tracker.best = objective.remaining;
    if (!moved) return tracker;
    if (objective) tracker.best = objective.remaining;
    tracker.responses = 0;
    tracker.evades = 0;
    tracker.flights = null;
    tracker.endsMixed = false;
    tracker.progressAge = age;
    tracker.progressMs = nowMs;
    return tracker;
  }
}

/** A reading is progress when its completion is observed, or its remaining distance is a full tolerance under the best so far; the first reading, with no best yet, is none. */
function progressed(tracker: Tracker, evidence: RequestEvidence): boolean {
  const { objective, completion } = evidence;
  return completion.observed
    || (objective !== undefined && objective !== null && tracker.best !== null && objective.remaining <= tracker.best - objective.tolerance);
}

/** Count one evade's flight: a separated flight's fled mobs widen the range, any other flight (or an unknown distance) makes it mixed. */
function recordFlight(tracker: Tracker, flight: EvadeFlight | undefined): void {
  const ends = flight?.separated ? flight.ends : [];
  const known = ends.filter((end): end is { id: number; name: string; distance: number } => end.distance !== null);
  if (known.length === 0 || known.length < ends.length) {
    tracker.endsMixed = true;
    return;
  }
  const range = tracker.flights ?? { min: Infinity, max: -Infinity, who: new Map<number, string>() };
  for (const end of known) {
    range.min = Math.min(range.min, end.distance);
    range.max = Math.max(range.max, end.distance);
    range.who.set(end.id, end.name);
  }
  tracker.flights = range;
}

/** The fled mobs' end range since the last progress, or null when one evade did not separate or none was counted. */
function endsOf(tracker: Tracker): StallFacts["ends"] {
  if (tracker.endsMixed || tracker.flights === null) return null;
  const { min, max, who } = tracker.flights;
  return { min, max, who: [...who].map(([id, name]) => ({ id, name })) };
}

function factsOf(tracker: Tracker, age: number | null, nowMs: number): StallFacts {
  const ticks = age !== null && tracker.progressAge !== null ? age - tracker.progressAge : null;
  const chained = tracker.responses >= 2;
  const limit = tracker.evades >= STALL_EVADES ? "evades"
    : tracker.evadesOnly ? null
    : chained && ticks !== null && ticks >= STALL_TICKS ? "ticks"
    : chained && nowMs - tracker.progressMs >= serverPacedWallMs(STALL_TICKS) ? "wall"
    : null;
  return {
    requestId: tracker.requestId, action: tracker.action, responses: tracker.responses, evades: tracker.evades, ticks,
    threats: [...tracker.threats].map(([id, name]) => ({ id, name })),
    best: tracker.best, current: tracker.current, limit, evadesOnly: tracker.evadesOnly, ends: endsOf(tracker),
  };
}

const blocks = (distance: number | null): string => (distance === null ? "unknown" : distance.toFixed(1));

/** Where the flights ended, when the evade limit returned the request and every flight since progress separated. */
function flightsSentence(stall: StallFacts): string {
  const { ends } = stall;
  if (!ends || ends.who.length === 0 || stall.limit !== "evades") return "";
  const many = ends.who.length > 1;
  const nearest = Math.round(ends.min);
  const farthest = Math.round(ends.max);
  const range = nearest === farthest ? `${nearest}` : `${nearest} to ${farthest}`;
  const pronoun = many ? "them" : "it";
  const names = ends.who.map((mob) => `${mob.name}#${mob.id}`).join(", ");
  return `${stall.evades} flights from ${names} ended ${range} blocks from ${pronoun}, and the order walked back to ${pronoun} each time; `;
}

/** What the model reads when the request is returned instead of resumed (explicit MCP wording, spec D5). */
export function stallReason(stall: StallFacts): string {
  const who = stall.threats.map((threat) => `${threat.name}#${threat.id}`).join(", ");
  const over = stall.ticks === null ? "an unknown number of" : String(stall.ticks);
  // Work done is a count, not a distance: its best and now values say nothing the model can act on.
  const distance = stall.evadesOnly ? "" : ` (best remaining ${blocks(stall.best)}, now ${blocks(stall.current)})`;
  return `${STALLED_CODE} ${stall.responses} hostile responses (${stall.evades} evades) from ${who} over ${over} server ticks without progress on ${stall.action}`
    + `${distance}; ${flightsSentence(stall)}the reflex still protects the body; choose the next action.`;
}
