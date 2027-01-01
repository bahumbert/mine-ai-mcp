// Picks the character's own objective from its goal when no order or work is on the stack.
import type { AgentOptions } from "../agent.ts";
import type { LandSurvey } from "../land/survey.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { GoalInput } from "../mind.ts";
import type { OwedItem } from "../relations/items.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { VillageController } from "../village/controller.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { ChestAsks } from "../relations/chest-asks.ts";
import { prepareGoalInput } from "./goal-input.ts";
import type { GameFacts } from "./game-facts.ts";
import type { OpportunitySource } from "./house-opportunities.ts";
import type { SituationDecisions } from "./situation-host.ts";
import type { StepGuards } from "./step-guards.ts";
import type { GoalTrade } from "./trade-work.ts";
import { wayOutLine } from "./way-out.ts";
import { newWork, type Work } from "./work.ts";

/** Chances of the likeliest activities kept in the brain log with each own objective. */
const TOP_CHANCES = 5;

/** What picking an own objective reads from the agent it belongs to. The getters are read at each use: the agent changes them. */
export interface OwnObjectiveHost {
  readonly options: AgentOptions;
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  /** The agent's one land survey: the goal's normal house offer judges its spots with it. */
  readonly landSurvey: LandSurvey;
  /** The chest board whose offer the goal call is shown (spec D6); null with the chest relation off. */
  readonly chests: ChestAsks | null;
  /** The item names the bot lacks by its trade needs list, at this inventory. */
  lacking(inventory: BotSnapshot["inventory"]): readonly string[];
  /** Its part in the village: the goal tier is hinted of an offer or an agreed move, the draw leaves out covered work, and its members are told the caring needs. */
  readonly village?: (Omit<NonNullable<OpportunitySource["village"]>, "pendingMove"> & Pick<VillageController, "needsChanged" | "pendingMove">) | null;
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
  const source = { memory: host.memory, facts: host.facts, runtime, style: persona.style, self: persona.username, log, owed: () => host.owed(), shutInFailed: (now: BotSnapshot) => host.shutInFailed(now), landSurvey: host.landSurvey, signal: host.runSignal(), village: host.village, chests: host.chests, lacking: (inventory: BotSnapshot["inventory"]) => host.lacking(inventory) };
  // Read before the preparation: the normal house offer names no spot under another's claim, and a site a new row
  // covers is not named in this goal prompt (the rows are read again before the hints).
  const claims = await host.memory.refreshClaims(snapshot);
  const factsReadAt = monotonicNow();
  const { caring, ...prepared } = await prepareGoalInput(source, snapshot, persona, host.options.random ?? Math.random, host.draw(snapshot));
  host.village?.needsChanged(caring, snapshot.inventory);
  if (host.runSignal().aborted || host.stack.length > 0 || monotonicNow() < host.restUntil()) return true;
  // The pending move is read before the goal tier is asked: a move made while it thinks still counts as the one it was picked for.
  const moving = host.village?.pendingMove() ?? null;
  let chosen: Awaited<ReturnType<typeof mind.chooseObjective>>;
  try {
    chosen = await mind.chooseObjective({ persona, snapshot, stay: host.memory.stay.view(), combatStance: snapshot.combatStance, places: host.memory.knownPlaces(), areas: [...await host.memory.areasToShow(snapshot)], claims, lately: [...host.memory.lately], lastFailed: host.lastFailed(), ...prepared, ...host.relationsInput(), wayOut: await wayOutLine(runtime, host.memory, snapshot, null) }, host.runSignal());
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
  // What the chest offer it was shown said was lacked, so its first work calls can offer the ask (spec D6).
  const offerLacked = prepared.opportunities.find((hint) => hint.lacked !== undefined)?.lacked;
  const work = newWork({ text, requester: null, purpose, ...(offerLacked !== undefined && { offerLacked }) });
  work.chosenAt = factsReadAt;
  // A building objective picked while its partner is online is for that move: its end comes when the move is made (plan 2026-12-23-collab-s1-move-in Task 9m).
  if (purpose === "building" && moving?.partnerOnline === true) work.move = moving.partner;
  host.stack.push(work);
  host.options.journal?.({ kind: "objective", event: "own", text, requester: null, opportunities: prepared.opportunities, time: prepared.time, purpose, drawn: prepared.drawn, chances: prepared.chances.slice(0, TOP_CHANCES), eligible: prepared.chances.map(({ activity }) => activity), multipliers: persona.settings.feelingMultipliers, caring: caring.map(({ kind, weighted, shown, item }) => ({ kind, weighted: weighted > Number.MAX_VALUE / 100 ? weighted : Math.round(weighted * 100) / 100, shown, ...(item === undefined ? {} : { item }) })) });
  host.journalState(null);
  return true;
}
