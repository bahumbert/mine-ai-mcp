// The hosts of an agent's parts (chat handling, trade work, the work decision, the step runner, own objectives): each is built from the agent's shared parts and what only the agent does.
import type { Body } from "../body.ts";
import type { ConversationController } from "../conversation/controller.ts";
import type { TillFacts } from "../farming/site.ts";
import type { Inbox } from "../inbox.ts";
import type { LandSurvey } from "../land/survey.ts";
import type { ChatLine, ObjectiveEnd } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import type { TradeAsks } from "../relations/trading.ts";
import type { VillageController } from "../village/controller.ts";
import { createHelpHost } from "../village/errand.ts";
import type { WhoWasNamed } from "../who-was-named.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { AgentOptions } from "./agent-options.ts";
import { annotateLine, rememberLine } from "./chat-history.ts";
import type { HandleHost } from "./chat-orders.ts";
import { chatPenLine, type TalkState } from "./chat-routing.ts";
import type { DecideStepHost } from "./decide-step.ts";
import type { FailedSteps } from "./failed-steps.ts";
import type { GameFacts } from "./game-facts.ts";
import type { OwnObjectiveHost } from "./own-objective.ts";
import type { SituationDecisions } from "./situation-host.ts";
import { fightsEndedBy, neededWork, topWork } from "./stack.ts";
import type { StepRunner } from "./step-runner.ts";
import type { TradePlaces } from "./talk-setup.ts";
import { goalTrade, partners, type TradeWorkHost } from "./trade-work.ts";
import { wayOutLine } from "./way-out.ts";
import type { Work } from "./work.ts";
import type { WorkCalls } from "./work-call.ts";

/** What several hosts read from the agent, all made before the first of them. `runSignal` is a getter: `Agent.run` replaces the signal at start. */
export interface AgentParts {
  readonly options: AgentOptions;
  readonly body: Body;
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  readonly stack: Work[];
  readonly failedSteps: FailedSteps;
  readonly lastHeard: Map<string, number>;
  readonly state: TalkState;
  readonly asks: TradeAsks;
  readonly relations: AgentRelations | null;
  readonly village: VillageController | null;
  readonly talks: ConversationController | null;
  readonly tradePlaces: TradePlaces;
  readonly situations: SituationDecisions;
  runSignal(): AbortSignal;
  activity(): string;
  lastFailed(): { readonly objective: string; readonly reason: string } | null;
  journalState(step: string | null): void;
  resetModelFailures(): void;
  finish(work: Work, outcome: "done" | "failed", detail: string, ended: ObjectiveEnd): void;
}

/** What the chat routing and the handling of a line read from the agent. */
export function createChatHost(parts: AgentParts, agent: Pick<HandleHost, "openOrdersOf" | "stopAndRest" | "modelFailed" | "speak" | "take" | "queue" | "combatStanceView"> & { readonly history: ChatLine[]; readonly inbox: Inbox; readonly whoWasNamed: WhoWasNamed }): HandleHost {
  const { options, memory, relations, stack } = parts;
  return {
    ...agent,
    options,
    areasToShow: (snapshot) => memory.areasToShow(snapshot), ownAreas: () => memory.areas,
    refreshClaims: (snapshot) => memory.refreshClaims(snapshot),
    talks: parts.talks, tradePlaces: parts.tradePlaces,
    relations, village: parts.village, help: createHelpHost(options, memory, relations, parts.facts),
    state: parts.state,
    lastHeard: parts.lastHeard,
    stack,
    asks: parts.asks,
    activity: () => parts.activity(),
    knownPlaces: () => memory.knownPlaces(), home: () => memory.home,
    penLine: (snapshot, signal) => chatPenLine(memory, options, snapshot, signal),
    orderOnTop: () => (topWork(stack)?.objective.requester ?? null) !== null,
    fightsEndedBy: (speaker) => fightsEndedBy(stack, speaker),
    resetModelFailures: () => parts.resetModelFailures(),
    runSignal: () => parts.runSignal(),
    remember: (speaker, text) => rememberLine(agent.history, speaker, text),
    annotate: (line, to) => annotateLine(agent.history, line, to),
  };
}

/** What the talking and trading work reads from the agent. */
export function createTradeHost(parts: AgentParts, agent: Pick<TradeWorkHost, "help" | "own" | "startedAt">): TradeWorkHost {
  return {
    ...agent,
    options: parts.options, body: parts.body, memory: parts.memory, stack: parts.stack, talks: parts.talks, relations: parts.relations, village: parts.village, asks: parts.asks, tradePlaces: parts.tradePlaces,
    lastHeard: parts.lastHeard, state: parts.state,
    lastFailed: () => parts.lastFailed(), activity: () => parts.activity(), runSignal: () => parts.runSignal(),
    journalState: (step) => parts.journalState(step),
    // A routine ends its own objective: the same as the model's own end.
    finish: (work, outcome, detail) => parts.finish(work, outcome, detail, "model"),
  };
}

/** What the work tier's decision reads from the agent. */
export function createDecideHost(parts: AgentParts, agent: Pick<DecideStepHost, "workExtras" | "bodyAwayError"> & { readonly workCalls: WorkCalls }): DecideStepHost {
  const { situations } = parts;
  return {
    options: parts.options, stack: parts.stack, memory: parts.memory, relations: parts.relations, failedSteps: parts.failedSteps, villageMove: parts.village, chests: parts.relations?.chests,
    settled: () => situations.settled(), questionOpen: () => situations.questionOpen(), beginCall: () => agent.workCalls.begin(), laterInput: (work, snapshot) => situations.laterInput(work, snapshot),
    runSignal: () => parts.runSignal(), resetModelFailures: () => parts.resetModelFailures(), finish: (work, outcome, detail, ended) => parts.finish(work, outcome, detail, ended),
    workExtras: async (work, snapshot) => ({ ...await agent.workExtras(work, snapshot), wayOut: await wayOutLine(parts.options.runtime, parts.memory, snapshot, work.running) }),
    bodyAwayError: agent.bodyAwayError,
  };
}

type StepRunnerHost = ConstructorParameters<typeof StepRunner>[0];

/** What the step runner reads from the agent. */
export function createStepRunnerHost(parts: AgentParts, agent: Pick<StepRunnerHost, "trade" | "help" | "progress" | "startStep" | "endStep" | "combatStance"> & { readonly soil: TillFacts }): StepRunnerHost {
  return {
    ...agent,
    options: parts.options,
    body: parts.body,
    memory: parts.memory,
    facts: parts.facts,
    failedSteps: parts.failedSteps,
    lastHeard: parts.lastHeard,
    relations: parts.relations,
    journalState: (step) => parts.journalState(step),
    runSignal: () => parts.runSignal(),
    neededWork: (work) => neededWork(parts.stack, work),
    observe: (snapshot) => parts.situations.observe(snapshot),
    shelterKeptShut: () => parts.situations.shelterKeptShut(),
    village: parts.village, villageMove: parts.village,
  };
}

/** What picking an own objective reads from the agent. */
export function createOwnObjectiveHost(parts: AgentParts, agent: Pick<OwnObjectiveHost, "guards" | "restUntil" | "keepSettings"> & { readonly landSurvey: LandSurvey; readonly trade: TradeWorkHost }): OwnObjectiveHost {
  return {
    options: parts.options,
    memory: parts.memory,
    facts: parts.facts, landSurvey: agent.landSurvey, shutInFailed: (snapshot) => parts.failedSteps.homeShutInFailed(snapshot),
    village: parts.village, chests: parts.relations?.chests ?? null, lacking: (inventory) => parts.asks.needs.current(monotonicNow(), inventory),
    stack: parts.stack,
    guards: agent.guards,
    situations: parts.situations,
    runSignal: () => parts.runSignal(),
    restUntil: agent.restUntil,
    lastFailed: () => parts.lastFailed(),
    resetModelFailures: () => parts.resetModelFailures(),
    journalState: (step) => parts.journalState(step),
    keepSettings: agent.keepSettings,
    draw: (snapshot) => goalTrade(agent.trade, snapshot),
    relationsInput: () => parts.relations === null ? {} : { relations: parts.relations.lines(partners(agent.trade)) }, owed: () => parts.relations?.trades.owed() ?? [],
  };
}
