// Picks the character's own objective from its goal when no order or work is on the stack.
import type { Activity } from "../activities.ts";
import type { AgentOptions } from "../agent.ts";
import type { WeightedNeed } from "../caring.ts";
import type { LandSurvey } from "../land/survey.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { GoalInput } from "../mind.ts";
import type { OwedItem } from "../relations/items.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { prepareGoalInput } from "./goal-input.ts";
import type { GameFacts } from "./game-facts.ts";
import type { SituationDecisions } from "./situation-host.ts";
import type { StepGuards } from "./step-guards.ts";
import type { GoalTrade } from "./trade-work.ts";
import { newWork, type Work } from "./work.ts";

/** Chances of the likeliest activities kept in the brain log with each own objective. */
const TOP_CHANCES = 5;
/** Surveyed house sites told to the work of an objective that is to build one, best first. */
const SITES_TOLD = 2;

/**
 * Whether an own objective is about a house of its own: it builds, or it is for caring while the home need is shown and
 * no basic need (which would come first) stands with it. Read from the needs, never from the objective's words.
 */
function buildsHouse(purpose: Activity | null, caring: readonly WeightedNeed[]): boolean {
  if (purpose === "building") return true;
  const shown = caring.filter((need) => need.shown);
  return purpose === "caring" && shown.some((need) => need.kind === "home") && !shown.some((need) => need.basic);
}

/** What picking an own objective reads from the agent it belongs to. The getters are read at each use: the agent changes them. */
export interface OwnObjectiveHost {
  readonly options: AgentOptions;
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  /** The agent's one land survey: the goal's normal house offer judges its spots with it. */
  readonly landSurvey: LandSurvey;
  readonly stack: Work[];
  readonly guards: StepGuards;
  readonly situations: SituationDecisions;
  runSignal(): AbortSignal;
  restUntil(): number;
  lastFailed(): { readonly objective: string; readonly reason: string } | null;
  resetModelFailures(): void;
  journalState(step: string | null): void;
  keepSettings(snapshot: BotSnapshot): Promise<BotSnapshot>;
  /** The goal draw with trading drawn only when a partner can be asked (`trade-work.ts`). */
  draw(snapshot: BotSnapshot): GoalTrade;
  /** What the goal tier is told of its relations; nothing when the character holds none. */
  relationsInput(): Pick<GoalInput, "relations">;
  /** The items its trades still owe: not spent on anything else, so no hint counts them as usable. */
  owed(): readonly OwedItem[];
  /** Whether a shut-in of the small home failed this night: the door line then names the plain dig too. */
  shutInFailed(snapshot: BotSnapshot): boolean;
}

/** Asks the goal tier for the next objective of the character's own goal; false when there is none to pick now. */
export async function pickOwnObjective(host: OwnObjectiveHost): Promise<boolean> {
  await host.situations.settled();
  if (host.runSignal().aborted || host.stack.length > 0) return true;
  const { persona, mind, runtime, log } = host.options;
  if (persona.goal === undefined || monotonicNow() < host.restUntil()) return false;
  if (!(await host.guards.waitForGoalBudget())) return true;
  const observed = await runtime.status();
  host.memory.notePosition(observed.position, observed.dimension, monotonicNow(), observed.lastDeath?.observedAt, observed.health);
  host.situations.observe(observed);
  const snapshot = await host.keepSettings(observed);
  if (host.runSignal().aborted || host.stack.length > 0 || monotonicNow() < host.restUntil()) return true;
  const source = { memory: host.memory, facts: host.facts, runtime, style: persona.style, self: persona.username, log, owed: () => host.owed(), shutInFailed: (now: BotSnapshot) => host.shutInFailed(now), landSurvey: host.landSurvey, signal: host.runSignal() };
  // Read before the preparation: the normal house offer names no spot under another's claim.
  const claims = await host.memory.refreshClaims(snapshot);
  const { caring, sites, ...prepared } = await prepareGoalInput(source, snapshot, persona, host.options.random ?? Math.random, host.draw(snapshot));
  if (host.runSignal().aborted || host.stack.length > 0 || monotonicNow() < host.restUntil()) return true;
  let chosen: Awaited<ReturnType<typeof mind.chooseObjective>>;
  try {
    chosen = await mind.chooseObjective({ persona, snapshot, stay: host.memory.stay.view(), combatStance: snapshot.combatStance, places: host.memory.knownPlaces(), areas: [...await host.memory.areasToShow(snapshot)], claims, lately: [...host.memory.lately], lastFailed: host.lastFailed(), ...prepared, ...host.relationsInput() }, host.runSignal());
  } catch (error) {
    await host.situations.settled();
    if (host.runSignal().aborted || host.stack.length > 0) return true;
    throw error;
  }
  await host.situations.settled();
  if (host.runSignal().aborted || host.stack.length > 0) return true;
  const { text, purpose } = chosen;
  host.resetModelFailures();
  // An order that arrived while it was thinking comes first; its own idea is dropped, it will think again.
  if (host.stack.length > 0 || monotonicNow() < host.restUntil()) return true;
  log(`own objective: ${JSON.stringify(text)}${purpose === null ? " (no kind of work named for it)" : ` (for ${purpose})`}`);
  const work = newWork({ text, requester: null, purpose });
  work.sites = buildsHouse(purpose, caring) ? sites.slice(0, SITES_TOLD) : [];
  host.stack.push(work);
  host.options.journal?.({ kind: "objective", event: "own", text, requester: null, opportunities: prepared.opportunities, time: prepared.time, purpose, drawn: prepared.drawn, chances: prepared.chances.slice(0, TOP_CHANCES), eligible: prepared.chances.map(({ activity }) => activity), multipliers: persona.settings.feelingMultipliers, caring: caring.map(({ kind, weighted, shown, item }) => ({ kind, weighted: weighted > Number.MAX_VALUE / 100 ? weighted : Math.round(weighted * 100) / 100, shown, ...(item === undefined ? {} : { item }) })) });
  host.journalState(null);
  return true;
}
