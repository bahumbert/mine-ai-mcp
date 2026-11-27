// Picks the character's own objective from its goal when no order or work is on the stack.
import { activityChances, availableActivities, drawTwo } from "../activity-draw.ts";
import type { AgentOptions } from "../agent.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { personaSkills } from "../persona.ts";
import { lastOfPlay, minutesByActivity, minutesByPurpose } from "../time-spent.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { opportunitiesFor } from "./house-opportunities.ts";
import type { GameFacts } from "./game-facts.ts";
import type { SituationDecisions } from "./situation-host.ts";
import type { StepGuards } from "./step-guards.ts";
import { newWork, type Work } from "./work.ts";

/** Chances of the likeliest activities kept in the brain log with each own objective. */
const TOP_CHANCES = 5;

/** What picking an own objective reads from the agent it belongs to. The getters are read at each use: the agent changes them. */
export interface OwnObjectiveHost {
  readonly options: AgentOptions;
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  readonly stack: Work[];
  readonly guards: StepGuards;
  readonly situations: SituationDecisions;
  runSignal(): AbortSignal;
  restUntil(): number;
  lastFailed(): { readonly objective: string; readonly reason: string } | null;
  resetModelFailures(): void;
  journalState(step: string | null): void;
}

/** Asks the goal tier for the next objective of the character's own goal; false when there is none to pick now. */
export async function pickOwnObjective(host: OwnObjectiveHost): Promise<boolean> {
  await host.situations.settled();
  if (host.runSignal().aborted || host.stack.length > 0) return true;
  const { persona, mind, runtime, log } = host.options;
  if (persona.goal === undefined || monotonicNow() < host.restUntil()) return false;
  if (!(await host.guards.waitForGoalBudget())) return true;
  const snapshot = await runtime.status();
  host.situations.observe(snapshot);
  host.memory.notePosition(snapshot.position, snapshot.dimension, monotonicNow());
  const hour = lastOfPlay(host.memory.times);
  const time = minutesByActivity(hour);
  // What it feels like doing now (spec 2026-10-09-activity-draw): two activities drawn by their chances, which count
  // the hour's time spent *for* each, not the kind of work the body did.
  const spent = new Map(minutesByPurpose(hour).map(({ activity, minutes }) => [activity, minutes]));
  const chances = activityChances(availableActivities(personaSkills(persona), snapshot), persona.preferences, persona.settings.feelingMultipliers, (activity) => spent.get(activity) ?? 0);
  const drawn = drawTwo(chances, host.options.random ?? Math.random);
  const opportunities = await opportunitiesFor({ memory: host.memory, facts: host.facts, runtime, style: persona.style, log }, snapshot, drawn);
  let chosen: Awaited<ReturnType<typeof mind.chooseObjective>>;
  try {
    chosen = await mind.chooseObjective({ persona, snapshot, places: host.memory.knownPlaces(), areas: [...host.memory.areas], lately: [...host.memory.lately], lastFailed: host.lastFailed(), opportunities, time, drawn, chances }, host.runSignal());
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
  host.stack.push(newWork({ text, requester: null, purpose }));
  host.options.journal?.({ kind: "objective", event: "own", text, requester: null, opportunities, time, purpose, drawn, chances: chances.slice(0, TOP_CHANCES) });
  host.journalState(null);
  return true;
}
