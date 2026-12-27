import { sleepMs } from "./wall-timers.ts";
import type { Step } from "./actions.ts";
import { Body, HUMAN_TYPING } from "./body.ts";
import { BodyDown, bodyDownState, bodyDownWait } from "./body-down.ts";
import { ModelUnavailable } from "./chat-model.ts";
import { BUILT_IN_STANCES, type CombatStanceView } from "./combat-stances.ts";
import { ConversationController } from "./conversation/controller.ts";
import type { Conversation } from "./conversation/state.ts";
import { TillFacts } from "./farming/site.ts";
import { keptFarmsText } from "./farming/farm-take-up.ts";
import { summariseFights } from "./fight-record.ts";
import { Inbox, burstLimitsOf, type Heard } from "./inbox.ts";
import { offersOf, RoomSurvey } from "./land/room-survey.ts";
import { MAX_ERROR_WAIT_MS, ModelFailures } from "./model-wait.ts";
import { monotonicNow } from "./monotonic-clock.ts";
import type { ChatLine, Objective, ObjectiveEnd, WorkInput } from "./mind.ts";
import { trustedNames, withoutSayHint } from "./order-consent.ts";
import { journalPreferences, personaSkills } from "./persona.ts";
import { offersPen } from "./prompt-parts.ts";
import { bodyAway } from "./runtime-errors.ts";
import { BodyStopped } from "./runtime-stopped.ts";
import { AgentRelations } from "./relations/agent-relations.ts";
import { itemsYieldedBy, withoutMinedHad } from "./relations/chat-trade.ts";
import { describeHandoff, isGiveTo, type Handoff } from "./relations/handoff.ts";
import { OwnWork } from "./relations/own-work.ts";
import { TradeAsks } from "./relations/trading.ts";
import { readStartupFights, type BotSnapshot, type PlayerMessage, type Position } from "./runtime-client.ts";
import { loopVerdict } from "./step-loop-rules.ts";
import { WhoWasNamed, supersedesFor } from "./who-was-named.ts";
import { AgentMemory } from "./agent/agent-memory.ts";
import type { AgentOptions } from "./agent/agent-options.ts";
import { BodyWait } from "./agent/body-wait.ts";
import { answerOrderEnd, dropStoppedAsk, handleLine, type HandleHost } from "./agent/chat-orders.ts";
import { chatPenLine, takeMessage, type TalkState } from "./agent/chat-routing.ts";
import { ConversationLook } from "./agent/conversation-look.ts";
import { FailedSteps } from "./agent/failed-steps.ts";
import { GameFacts } from "./agent/game-facts.ts";
import { endTexts, madeSoFar, observe } from "./agent/made-so-far.ts";
import { AgentNarration } from "./agent/narration.ts";
import { pickOwnObjective, type OwnObjectiveHost } from "./agent/own-objective.ts";
import { SituationDecisions } from "./agent/situation-host.ts";
import { StanceKeeper } from "./agent/stance-keeper.ts";
import { START_READ_TRIES, untilBodyAnswers, type StartReader, type StartReadHost } from "./agent/start-reads.ts";
import { keepAgentSettings } from "./agent/settings-keeper.ts";
import { fightsEndedBy, neededWork, pushAbove, pushHandoff, putBelow, stopAll, stopWorkOf, topWork } from "./agent/stack.ts";
import { StepGuards } from "./agent/step-guards.ts";
import { reservedKinds, writeHomeHung } from "./agent/reserved-kinds.ts";
import { StepRunner } from "./agent/step-runner.ts";
import { createTalkParts, type TalkSetupHost, type TradePlaces } from "./agent/talk-setup.ts";
import { createHelpHost, errandClose, errandInput, errandOver, moveOver } from "./village/errand.ts";
import { wallExtra } from "./village/wall-facts.ts";
import { goalTrade, handoffStep, partners, socialiseStep, tickRelations, tradeStep, type TradeWorkHost } from "./agent/trade-work.ts";
import { fetchTradeStep, readAsk } from "./agent/fetch-trade.ts";
import { decideStep, type DecideStepHost } from "./agent/decide-step.ts";
import { WorkCalls } from "./agent/work-call.ts";
import { activityText, newWork, runningWords, type Work } from "./agent/work.ts";
import { DEFAULT_POLL_MS } from "./agent/loop-limits.ts";
import { annotateLine, rememberLine, rememberOwnLine } from "./agent/chat-history.ts";
import { endTalkNow } from "./agent/end-talk.ts";
import { createVillage, type VillageController } from "./village/controller.ts";

export type { AgentOptions };

/**
 * One character (ADR-008, ADR-011). Every message it hears goes to the chat tier, which answers in character and
 * decides whether to take something on. What it takes on goes on top of a stack of objectives (an order sets aside
 * what was below, which resumes afterwards); a work loop asks the model for one step at a time towards the top
 * objective and runs it. With nothing on the stack, the character picks objectives towards its own goal, at most
 * `settings.goalCallsPerMinute` model calls a minute. Code decides nothing else (Rule #0): it runs skills.
 */
export class Agent {
  private readonly body: Body;
  /** What it hears, before the chat tier reads it: quick lines of one player are one message. */
  private readonly inbox: Inbox;
  private readonly history: ChatLine[] = [];
  /** Whom each player's lines named last: a line naming nobody is read as following the one that did. */
  private readonly whoWasNamed: WhoWasNamed;
  private readonly soil: TillFacts;
  /** What it knows and keeps across restarts: places, farms, protected areas, its own outcomes, activity time, the unfinished house. */
  private readonly memory: AgentMemory;
  /** When each player (lower case) last said anything: a follow they asked for ends after a long silence. */
  private readonly lastHeard = new Map<string, number>();
  /** Game facts learnt from the runtime, kept for the session: block tags by name, foods seen, how items are got. */
  private readonly facts: GameFacts;
  private readonly stack: Work[] = [];
  /** Its last own objective, when it failed (the goal tier sends it back once if chosen again as it was). */
  private lastFailed: { readonly objective: string; readonly reason: string } | null = null;
  private readonly failedSteps = new FailedSteps();
  /** What the chat routing and the handling of a line read from this agent. */
  private readonly chatHost: HandleHost;
  /** What the talking and trading work reads from this agent. */
  private readonly tradeHost: TradeWorkHost;
  /** What the work tier's decision reads from this agent. */
  private readonly decideHost: DecideStepHost;
  /** Runs the step the model chose and keeps what it did. */
  private readonly runner: StepRunner;
  /** The survey's wiring for the work prompt: step ends, judges started beside the land, the room text (land/room-survey.ts). */
  private readonly rooms: RoomSurvey;
  private readonly ownObjective: OwnObjectiveHost;
  /** The goal tier's pace. */
  private readonly guards: StepGuards;
  private readonly narration: AgentNarration;
  private readonly situations: SituationDecisions;
  private readonly stanceKeeper: StanceKeeper;
  private combatStance: CombatStanceView | undefined;
  private stanceObservation = 0;
  private restUntil = 0;
  private wake: (() => void) | null = null;
  private runSignal: AbortSignal = new AbortController().signal;
  /** The work loop showed "my body is down…" and no call has gone through since (see {@link workLoop}). */
  private bodyDownShown = false;
  private readonly workCalls = new WorkCalls(); // the work-tier call in flight, stopped by a night or bedtime question (`situation-host.ts` `raise`)
  /** Calls of any tier in a row that found the model server away (reset by any answer): sets how long the next wait is. */
  private readonly modelFailures: ModelFailures;
  /** Wakes the chat loop when a line arrives (it sleeps until the burst window of the last one ends). */
  private wakeChat: (() => void) | null = null;
  /** The wait while the body is stopped (logged once, a minute per try, said back once it answers). */
  private readonly bodyWait: BodyWait;

  /** Its conversations; null when the brain runs without them. */
  private readonly talks: ConversationController | null;
  /** Its relations and trades (spec 2026-10-19-relations-trading-design); null when `settings.relations.enabled` is false. */
  private readonly relations: AgentRelations | null;
  /** Its part in a village move (village/controller.ts); null without a village board or relations. */
  private readonly village: VillageController | null;
  /** What the steps and hand-offs explain in the bag: their yields and own-work flag, for the relations tick and one more (relations/own-work.ts). */
  private readonly own = new OwnWork();
  /** What an own objective could not get and who refused to trade it, for ten minutes (relations/trading.ts). */
  private readonly asks = new TradeAsks((partner) => this.talks?.silentByVote(partner) ?? null);
  private readonly tradePlaces: TradePlaces;
  /** When this agent started (wall clock): the window of trading's share of the time begins here, so a restart starts it again. */
  private readonly startedAt = Date.now();
  /** Who is online, where players stood at the last look, who was a member before their line. */
  private readonly state: TalkState = { onlineNames: [], lastLook: null, noPositionSince: new Map(), memberBeforeLine: new Map() };
  /** The background look that keeps conversations going. */
  private readonly conversationLook: ConversationLook;

  constructor(private readonly options: AgentOptions) {
    this.bodyWait = new BodyWait(options.log, (step) => this.journalState(step), (ms) => this.idle(ms));
    options.runtime.onBodyBack = () => this.bodyWait.back();
    this.modelFailures = new ModelFailures(options.log, options.pollMs ?? DEFAULT_POLL_MS, options.random ?? Math.random);
    this.soil = options.soil ?? new TillFacts();
    this.body = new Body(options.runtime, options.log, options.typing ?? HUMAN_TYPING);
    this.facts = new GameFacts(options.runtime, options.log, () => ({ home: this.memory.home, pens: this.memory.pens, places: this.memory.places, self: options.persona.username }), options.gameData);
    this.memory = new AgentMemory(options, this.body, () => this.runner.landSurvey.invalidate());
    this.stanceKeeper = new StanceKeeper({ runtime: options.runtime, stances: BUILT_IN_STANCES, log: options.log,
      journal: (entry) => { options.journal?.(entry); if (entry.by === "model") void this.publishCombatStance(); },
      note: async (name) => { this.memory.noteCombatStance(name); }, fights: () => summariseFights(options.runtime.recentFights(), (revision) => this.stanceKeeper.stanceAt(revision)),
    }, options.persona.settings.combatStance);
    this.narration = new AgentNarration({ options, stack: this.stack, history: this.history, runSignal: () => this.runSignal, speak: (line, whisperTo) => void this.speak(line, undefined, undefined, whisperTo) });
    this.situations = new SituationDecisions({ options, stack: this.stack, places: () => this.memory.knownPlaces(), farmOffered: () => this.memory.farmOffered(), claims: () => this.memory.claims, areas: () => this.memory.areas, relationLine: (partner) => this.relations?.lineOf(partner) ?? null, recentHits: (partner) => this.relations?.recentHits(partner) ?? 0, seen: (snapshot) => this.relations?.trades.saw(snapshot), runSignal: () => this.runSignal, wake: () => this.wake?.(), stopWorkCall: (reason) => this.workCalls.stop(reason), journal: (event) => options.journal?.(event), narrate: (work, line) => { void this.narration.narrate(work.objective.text, "event", line, work.whisperTo); }, speak: (line) => void this.speak(line, undefined, undefined, null), combatStanceView: (snapshot) => this.stanceKeeper.view(snapshot), pileTried: (pile, snapshot) => this.failedSteps.pileTried(pile, snapshot), tripOutcomes: (snapshot) => this.failedSteps.tripOutcomes(snapshot), shutInFailed: (snapshot) => this.failedSteps.homeShutInFailed(snapshot), homeHung: (door, dimension, hung) => writeHomeHung(this.memory, door, dimension, hung), reservedKinds: (snapshot) => reservedKinds(snapshot, { memory: this.memory, persona: options.persona, work: topWork(this.stack), owed: this.relations?.trades.owed() }), owed: () => this.relations?.trades.owed() ?? [] });
    this.guards = new StepGuards({
      options,
      pollMs: options.pollMs ?? DEFAULT_POLL_MS,
      runSignal: () => this.runSignal,
      top: () => topWork(this.stack),
      idle: (ms) => this.idle(ms),
      interrupted: () => this.stack.at(-1)?.situation != null,
    });
    this.inbox = new Inbox(options.persona.settings.chatBurstMs, burstLimitsOf(options.persona.settings.chat), monotonicNow, supersedesFor(options.persona.username, () => options.otherAgents.names()));
    const setup: TalkSetupHost = { options, body: this.body, inbox: this.inbox, history: this.history, stack: this.stack, state: this.state, takeHandoff: (h) => this.takeHandoff(h), openOrdersOf: (name) => this.openOrdersOf(name), speak: (...line) => this.speak(...line), memorize: (memory) => this.memory.memorize(memory), ownAreas: () => this.memory.areas };
    // The village is made between the relations it reads and the conversations it speaks in.
    ({ relations: this.relations, village: this.village, talks: this.talks, tradePlaces: this.tradePlaces } = createTalkParts(setup, (relations) => createVillage(options, this.memory, relations)));
    this.whoWasNamed = new WhoWasNamed(options.persona.username, () => options.otherAgents.names());
    this.conversationLook = new ConversationLook({ options, talks: this.talks, state: this.state, memory: this.memory, stack: this.stack, lastFailed: () => this.lastFailed, activity: () => this.activity, runSignal: () => this.runSignal });
    this.chatHost = {
      options,
      history: this.history,
      inbox: this.inbox,
      areasToShow: (snapshot) => this.memory.areasToShow(snapshot), ownAreas: () => this.memory.areas,
      refreshClaims: (snapshot) => this.memory.refreshClaims(snapshot),
      talks: this.talks, tradePlaces: this.tradePlaces,
      relations: this.relations, village: this.village, help: createHelpHost(options, this.memory, this.relations, this.facts),
      state: this.state,
      whoWasNamed: this.whoWasNamed,
      lastHeard: this.lastHeard,
      stack: this.stack,
      asks: this.asks,
      activity: () => this.activity,
      knownPlaces: () => this.memory.knownPlaces(), home: () => this.memory.home,
      penLine: (snapshot, signal) => chatPenLine(this.memory, options, snapshot, signal),
      orderOnTop: () => (topWork(this.stack)?.objective.requester ?? null) !== null,
      openOrdersOf: (name) => this.openOrdersOf(name),
      stopAndRest: (speaker) => this.stopAndRest(speaker),
      fightsEndedBy: (speaker) => fightsEndedBy(this.stack, speaker),
      modelFailed: (error) => this.modelFailures.failed(error), resetModelFailures: () => this.modelFailures.reset(),
      runSignal: () => this.runSignal,
      remember: (speaker, text) => rememberLine(this.history, speaker, text),
      annotate: (line, to) => annotateLine(this.history, line, to),
      speak: (...line) => this.speak(...line),
      take: (objective, whisperTo, duringTrade) => this.take(objective, whisperTo, duringTrade),
      queue: (objective, whisperTo, duringTrade) => this.queue(objective, whisperTo, duringTrade),
      combatStanceView: (snapshot) => this.stanceKeeper.view(snapshot),
    };
    this.tradeHost = {
      options, body: this.body, memory: this.memory, stack: this.stack, talks: this.talks, relations: this.relations, village: this.village, help: this.chatHost.help, own: this.own, asks: this.asks, tradePlaces: this.tradePlaces,
      startedAt: () => this.startedAt, lastHeard: this.lastHeard, state: this.state,
      lastFailed: () => this.lastFailed, activity: () => this.activity, runSignal: () => this.runSignal,
      journalState: (step) => this.journalState(step),
      // A routine ends its own objective: the same as the model's own end.
      finish: (work, outcome, detail) => this.finish(work, outcome, detail, "model"),
    };
    this.decideHost = { options, stack: this.stack, memory: this.memory, relations: this.relations, failedSteps: this.failedSteps, villageMove: this.village, chests: this.relations?.chests, settled: () => this.situations.settled(), questionOpen: () => this.situations.questionOpen(), beginCall: () => this.workCalls.begin(), laterInput: (work, snapshot) => this.situations.laterInput(work, snapshot), runSignal: () => this.runSignal, resetModelFailures: () => this.modelFailures.reset(), finish: (work, outcome, detail, ended) => this.finish(work, outcome, detail, ended),
      workExtras: (work, snapshot) => this.workExtras(work, snapshot), bodyAwayError: (error) => this.bodyAwayError(error) };
    this.runner = new StepRunner({
      options,
      body: this.body,
      memory: this.memory,
      facts: this.facts,
      failedSteps: this.failedSteps,
      soil: this.soil,
      lastHeard: this.lastHeard,
      relations: this.relations, trade: this.tradeHost,
      progress: (work, fact, now) => this.narration.progress(work, fact, now),
      journalState: (step) => this.journalState(step),
      runSignal: () => this.runSignal,
      neededWork: (work) => neededWork(this.stack, work),
      observe: (snapshot) => this.situations.observe(snapshot),
      startStep: (work, controller, step) => this.startStep(work, controller, step),
      endStep: (work, controller) => this.endStep(work, controller),
      combatStance: this.stanceKeeper,
      village: this.village, villageMove: this.village, help: this.chatHost.help,
    });
    this.rooms = new RoomSurvey({ survey: this.runner.landSurvey, runtime: options.runtime, self: options.persona.username, soil: this.soil, signal: () => this.runSignal, log: (line) => options.log(line) });
    this.ownObjective = {
      options,
      memory: this.memory,
      facts: this.facts, landSurvey: this.runner.landSurvey, shutInFailed: (snapshot) => this.failedSteps.homeShutInFailed(snapshot),
      village: this.village, chests: this.relations?.chests ?? null, lacking: (inventory) => this.asks.needs.current(monotonicNow(), inventory),
      stack: this.stack,
      guards: this.guards,
      situations: this.situations,
      runSignal: () => this.runSignal,
      restUntil: () => this.restUntil,
      lastFailed: () => this.lastFailed,
      resetModelFailures: () => this.modelFailures.reset(),
      journalState: (step) => this.journalState(step),
      keepSettings: (snapshot) => this.keepSettings(snapshot),
      draw: (snapshot) => goalTrade(this.tradeHost, snapshot),
      relationsInput: () => this.relations === null ? {} : { relations: this.relations.lines(partners(this.tradeHost)) }, owed: () => this.relations?.trades.owed() ?? [],
    };
  }

  /** The conversation it is in now, if any. */
  get conversation(): Conversation | null {
    return this.talks?.current ?? null;
  }

  /** Ends the conversation at once, as a takeover does, and resolves once its memory is saved (`end-talk.ts`). */
  endTalk(): Promise<void> { return endTalkNow(this.talks); }

  get activity(): string { return activityText(this.stack); }

  async run(signal: AbortSignal): Promise<void> {
    this.runSignal = signal;
    signal.addEventListener("abort", () => { this.situations.stopFor(null); this.wake?.(); }, { once: true });
    const { persona } = this.options;
    this.options.journal?.({ kind: "persona", name: persona.displayName, stance: persona.stance ?? "", goal: persona.goal ?? null, preferences: journalPreferences(persona.preferences), boldness: persona.boldness, chatSafety: persona.settings.chatSafety, trusted: trustedNames(persona) });
    const host: StartReadHost = { signal, log: this.options.log, stopped: (error) => this.bodyWait.enter(error), showBodyDown: (error) => this.showBodyDown(error), clearBodyDown: () => this.clearBodyDown(), tries: START_READ_TRIES };
    const reads: StartReader = (what, read) => untilBodyAnswers(what, read, host);
    // The runtime keeps chat and hits from before this brain started; answering or scoring them now would be confusing (its fights are loaded).
    await readStartupFights(this.options.runtime, persona.username, this.options.log, reads);
    const recalled = await this.memory.recallMemory(reads);
    if (signal.aborted) return;
    if (recalled !== null) {
      this.talks?.recalled(recalled.conversations);
      this.relations?.load(recalled);
      this.village?.load(recalled.village, recalled);
    }
    if (this.memory.combatStance !== null && !this.stanceKeeper.setStart(this.memory.combatStance)) this.options.log(`remembered combat stance ${JSON.stringify(this.memory.combatStance)} is not one of its stances; starts with ${this.stanceKeeper.chosen}`);
    await this.memory.rotateActivityNotes();
    await this.memory.recallAreas(reads);
    // One failed read must not end the brain (live 2026-10-05: an unreadable modded item on the ground failed
    // view_status, and the brain stopped before its first step): the status read is never given up.
    const started = await untilBodyAnswers("status", async () => {
      const snapshot = await this.options.runtime.status();
      this.situations.observe(snapshot);
      const configured = await this.keepSettings(snapshot);
      const stance = configured.combatStance!;
      this.options.journal?.({ kind: "combat_stance", name: stance.name, by: "start", applied: stance.inForce, refused: stance.refused });
      await this.village?.startRun(configured);
    }, { ...host, tries: Number.POSITIVE_INFINITY });
    if (!started.done) return;
    this.options.log(`listening as ${this.options.persona.username}${this.options.persona.stance === undefined ? "" : ` (${this.options.persona.stance})`}`);
    const working = this.workLoop(signal);
    const chatting = this.chatLoop(signal);
    // Logged once while the runtime stays down, and again only after a read worked (review R17).
    let unreadable = false;
    try {
      while (!signal.aborted) {
        unreadable = await this.readChat(unreadable);
        this.conversationLook.lookAtConversations();
        tickRelations(this.tradeHost, signal);
        void this.situations.poll().catch(() => undefined);
        await sleepMs(this.options.pollMs ?? DEFAULT_POLL_MS, signal).catch(() => undefined);
      }
    } finally {
      this.stopAll();
      this.wakeChat?.();
      await working;
      await chatting;
    }
  }

  /**
   * One poll of the chat. Reading never waits for the chat tier: lines that come while it thinks are heard at once (and
   * may supersede its reply), so a "stop" is not stuck behind a queue of calls. A runtime restarting under a poll fails
   * the read: the next poll tries again (review B5). `unreadable`: the last poll failed; returns whether this one did.
   */
  private async readChat(unreadable: boolean): Promise<boolean> {
    try {
      const { messages, hurts, combat } = await this.options.runtime.readEvents();
      // The hits are scored first, so a raised hit's relation line already shows them. A failed status read loses that read's hits (logged, not retried).
      const scored = Promise.resolve(this.relations?.combat(combat));
      void this.situations.raiseHits(hurts, scored).catch((error: unknown) => this.options.log(`could not raise the hits of this read (not retried): ${String(error)}`));
      for (const message of messages) if (takeMessage(this.chatHost, message)) this.wakeChat?.();
      return false;
    } catch (error) {
      if (!unreadable) this.options.log(`chat unreadable, retrying at the next poll (not logged again until a read works): ${String(error)}`);
      return true;
    }
  }

  /** The chat loop: one message at a time to the chat tier, once its speaker has paused for the burst window. */
  private async chatLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const { speakerBudget } = this.options;
      const heard = this.inbox.next((speaker) => speakerBudget?.tryTake(speaker) ?? true);
      if (heard === null) {
        const wait = Math.min(this.options.pollMs ?? DEFAULT_POLL_MS, this.inbox.readyIn((speaker) => speakerBudget?.waitMs(speaker) ?? 0) ?? Number.POSITIVE_INFINITY);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, wait);
          function done() {
            clearTimeout(timer);
            resolve();
          }
          this.wakeChat = done;
        });
        this.wakeChat = null;
        continue;
      }
      await this.handle(heard.message, heard).catch((error: unknown) => this.options.log(`could not handle "${heard.message.message}": ${String(error)}`));
    }
  }

  /**
   * Reacts to one incoming message. Returns once the reply is queued, not spoken, so "stop" is never stuck behind work.
   * `heard`: the message as the inbox gave it; when its speaker has said something since, see `replyFate`
   * (a "stop" still stops: only its line is dropped).
   */
  async handle(message: PlayerMessage, heard?: Heard): Promise<void> {
    return handleLine(this.chatHost, message, heard);
  }

  /** The requests on the stack asked by `name` (any case); hand-offs and the character's own goals have no requester and never count. */
  private openOrdersOf(name: string): number {
    return this.stack.filter(({ objective }) => objective.requester?.toLowerCase() === name.toLowerCase()).length;
  }

  /** Puts something the character took on above what it was doing, which is set aside (its step stopped) and resumes later. */
  private take(objective: Objective, whisperTo: string | null = null, duringTrade?: string): void {
    // A member's request is worked on while the conversation goes on, as a chance conversation does; anything else takes the body.
    if (objective.requester === null || this.state.memberBeforeLine.get(objective.requester.toLowerCase()) !== true) this.talks?.end("taken_over", this.runSignal);
    this.situations.dropWaitingChoice("an order");
    const current = this.stack.at(-1);
    current?.step?.abort();
    pushAbove(this.stack, newWork(objective, whisperTo));
    this.journalObjective("taken", objective, duringTrade);
    this.wake?.();
  }

  /** A trade's hand-off goes on top of what it does, like an order that takes the body; its own decision, so no authority is asked. A player's running order is not interrupted: the hand-off waits just below it, except the give for that player's own trade, and the trade the order was to make, which go on top of the order (its step is set aside and resumes). A situation on top is not interrupted either (`pushHandoff`). */
  private takeHandoff(h: Handoff): void {
    const objective = { text: describeHandoff(h), requester: null, purpose: null, handoff: h };
    const { requester: running = null, errand } = topWork(this.stack)?.objective ?? {};
    if (running !== null && !("partner" in h && h.partner === errand?.partner) && !isGiveTo(h, running)) return this.queue(objective);
    this.journalObjective(pushHandoff(this.stack, newWork(objective)) ? "queued" : "taken", objective);
    this.wake?.();
  }

  /** The step runs: its controller stops it, and the items it is out to get are its own work, never a partner's payment. */
  private startStep(work: Work, controller: AbortController, step: Step): void {
    work.step = controller;
    this.own.startStep(itemsYieldedBy(step));
  }

  /** The step's yields wait for the ticks that see the inventory after the step (and one more); cleared only while the step is still this one's. */
  private endStep(work: Work, controller?: AbortController): void {
    if (controller === undefined || work.step === controller) work.step = null;
    this.own.endStep();
  }

  /** Takes something on for later: below the current objective on the stack (an errand below all but own goals). */
  private queue(objective: Objective, whisperTo: string | null = null, duringTrade?: string): void {
    putBelow(this.stack, newWork(objective, whisperTo));
    this.journalObjective("queued", objective, duringTrade);
    this.wake?.();
  }

  /** The work loop: one model decision and one step at a time for the top objective; own goal when idle. */
  private async workLoop(signal: AbortSignal): Promise<void> {
    // The same error again and again (live 2026-10-09: a runtime that exited gave 1090 lines in 10 minutes) waits
    // longer each time, up to a minute, and is logged at its 1st, 10th, 100th... occurrence.
    let repeated = { error: "", count: 0 };
    while (!signal.aborted) {
      const work = this.stack.at(-1);
      try {
        if (work !== undefined) await (work.objective.handoff === undefined ? this.advance(work) : handoffStep(this.tradeHost, work, work.objective.handoff));
        else if (!(await pickOwnObjective(this.ownObjective))) await this.idle(this.options.pollMs ?? DEFAULT_POLL_MS);
        repeated = { error: "", count: 0 };
        this.clearBodyDown();
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof BodyStopped) {
          await this.bodyWait.enter(error);
          continue;
        }
        if (error instanceof ModelUnavailable) {
          await this.waitForModel(error);
          continue;
        }
        const text = String(error);
        repeated = text === repeated.error ? { error: text, count: repeated.count + 1 } : { error: text, count: 1 };
        if (Number.isInteger(Math.log10(repeated.count))) this.options.log(`work loop error${repeated.count > 1 ? ` (${repeated.count} times)` : ""}: ${text}`);
        const poll = this.options.pollMs ?? DEFAULT_POLL_MS;
        const usual = Math.min(poll * 2 ** (repeated.count - 1), Math.max(poll, MAX_ERROR_WAIT_MS));
        // Only a call that went through ends "my body is down": a 503 while it starts leaves the state.
        if (error instanceof BodyDown) {
          this.showBodyDown(error);
          await this.idle(bodyDownWait(usual, error.restart, poll, Date.now()));
          continue;
        }
        if (text.includes("[BODY_RESTARTED]")) this.clearBodyDown();
        await this.idle(usual);
      }
    }
  }

  /** The supervisor keeps the body down: the monitor shows when it starts again. */
  private showBodyDown(error: BodyDown): void {
    this.bodyDownShown = true;
    this.journalState(bodyDownState(error.restart, Date.now()));
  }

  /** A call went through, or the body restarted under it: "my body is down…" is no longer true. */
  private clearBodyDown(): void {
    if (!this.bodyDownShown) return;
    this.bodyDownShown = false;
    this.journalState(null);
    this.memory.unfinishedSaver.request(); // a house recorded while the body was down could not be saved
  }

  /**
   * The model server did not answer the work or goal tier: waits (an order taken meanwhile ends the wait) and lets the
   * work loop ask again. The objective stays where it is however long the server is away; nothing is counted against it.
   */
  private async waitForModel(error: ModelUnavailable): Promise<void> {
    const delay = this.modelFailures.failed(error);
    this.journalState("waiting for the model");
    await this.idle(delay);
    this.journalState(null);
  }

  /** Takes one step towards `work`: one model call, then the chosen skill. */
  private async advance(work: Work): Promise<void> {
    await this.situations.settled();
    if (this.runSignal.aborted || this.stack.at(-1) !== work) return;
    const { persona, runtime } = this.options;
    if (work.situation === null && work.objective.requester === null && !(await this.guards.waitForGoalBudget())) return;
    if (this.stack.at(-1) !== work || errandOver(this.village, this.chatHost.help, work, (outcome, detail) => this.finish(work, outcome, detail, "need-over")) || moveOver(this.village, work, (outcome, detail) => this.finish(work, outcome, detail, "move-made"))) return;
    if (work.situation === null && work.objective.requester === null && work.objective.purpose === "socialising") return socialiseStep(this.tradeHost, work);
    if (work.situation === null && (work.objective.errand !== undefined || (work.objective.requester === null && work.objective.purpose === "trading"))) return tradeStep(this.tradeHost, work);
    let snapshot = await runtime.status();
    this.memory.notePosition(snapshot.position, snapshot.dimension, monotonicNow(), snapshot.lastDeath?.observedAt, snapshot.health);
    this.situations.observe(snapshot);
    if (this.stack.at(-1) !== work) return;
    snapshot = await this.keepSettings(snapshot);
    await this.village?.atStatus(snapshot);
    if (this.runSignal.aborted || this.stack.at(-1) !== work) return;
    observe(work, snapshot, monotonicNow());
    readAsk(this.tradeHost, work);
    // A planned step (a situation's, decided when it was raised) runs without a model call, once.
    const decision = work.planned ?? (await decideStep(this.decideHost, work, snapshot));
    await this.situations.settled();
    // Set aside or stopped while it was thinking: it thinks again once the objective is back on top.
    if (decision === null || this.stack.at(-1) !== work) return;
    work.planned = null;
    if (decision.say !== undefined && work.situation === null) void this.speak(decision.say, undefined, undefined, work.whisperTo);
    if (decision.kind === "done") return this.finish(work, "done", decision.summary, "model", decision.say !== undefined);
    if (decision.kind === "give_up") return this.finish(work, "failed", decision.reason, decision.guard === true ? "refused" : "model", decision.say !== undefined);
    if (work.taken >= persona.settings.maxStepsPerObjective) return this.finish(work, "failed", `still not done after ${work.taken} steps`, "step-cap", decision.say !== undefined);
    work.taken += 1;
    if (decision.kind === "trade") return fetchTradeStep(this.tradeHost, work, decision);
    // The farms known when the step was chosen: a tend is judged from where it began, in the dimension it began in.
    const farmsBefore = [...this.memory.farms];
    const run = await this.runner.runChosenStep(work, decision, snapshot);
    const record = await this.runner.recordStep(work, decision, run, snapshot);
    this.rooms.stepEnded(decision.step, snapshot, run.after?.position ?? snapshot.position, farmsBefore);
    if (record === null) return;
    const verdict = loopVerdict(work, record, decision.step.skill, persona.settings);
    if (verdict !== null) this.finish(work, "failed", verdict.text, verdict.ended);
  }

  /**
   * What the work prompt reads of the land, the animals and the farms (`decide-step.ts` adds it to the work call's
   * input), and the site judges it starts.
   */
  private async workExtras(work: Work, snapshot: BotSnapshot): Promise<Partial<WorkInput>> {
    const { persona, runtime } = this.options;
    // A situation work turns the pen line off (offersPen), as the prompt's own rule does; its question (laterInput) is built last, after this call's reads.
    const farmOffered = this.memory.farmOffered(); const skills = personaSkills(persona, farmOffered);
    // The judges start without a wait; the room text reads what the survey knows now (a judge under way adds later).
    // No farm place once as many farms are kept as can be; a failed read offers it, as the farm step refuses it anyway.
    const farmsKept = skills.includes("farm") ? await keptFarmsText({ runtime, soil: this.soil, self: persona.username, farms: this.memory.farms, home: () => this.memory.home }, this.memory.areas, snapshot).catch(() => null) : null;
    const offers = offersOf(snapshot.position, snapshot.dimension, this.memory.home, {
      farm: skills.includes("farm") && farmsKept === null,
      pen: offersPen({ hasHome: this.memory.home !== null, situation: work.situation ?? undefined }) && skills.includes("pen"),
    });
    this.rooms.startJudges(offers, snapshot.dimension, snapshot.position);
    const room = this.rooms.room(offers, this.memory.areas, snapshot.dimension, snapshot.position);
    return { ...await wallExtra({ memory: { member: this.memory.wall.member, skill: skills.includes("wall"), wall: this.memory.wall.facts }, board: this.options.villageBoard, self: persona.username, areas: this.memory.areas, at: snapshot.position, dimension: snapshot.dimension, inventory: snapshot.inventory, kindsOf: (names) => this.facts.kindsOf(names) }),
      animalUses: await this.facts.animalUses(work, snapshot, persona.foodReserve), animalLearned: this.memory.animalLearned(),
      animalPen: await this.facts.penUses(work, snapshot), penBill: await this.facts.penBillFor(snapshot), breedFood: await this.facts.breedFood(snapshot),
      farms: this.memory.farms, pens: this.memory.pens, home: this.memory.home, ...(room === undefined ? {} : { room }),
      built: work.built, farmOffered, canBreed: this.facts.breedableNear(snapshot), ...errandInput(this.chatHost.help, work.objective),
    };
  }

  /** The error to hand the work loop when the body was stopped, lost or restarted while the model thought: no reply was given, so none is bad. Null otherwise. */
  private bodyAwayError(error: unknown): unknown {
    const stopped = error instanceof BodyStopped ? error : this.options.runtime.bodyStopped();
    return stopped ?? (bodyAway(error) ? error : null);
  }

  /** Ends an objective: an order is reported in character, unless its answer's line (`told`) already told it; its own objectives are remembered for the goal tier. */
  private finish(work: Work, outcome: "done" | "failed", detail: string, ended: ObjectiveEnd, told = false): void {
    // An objective no longer on the stack was stopped: a late result of its step or its model call says nothing (BRN-08).
    const index = this.stack.indexOf(work);
    if (index < 0) return;
    this.stack.splice(index, 1);
    const { objective } = work;
    ({ outcome, detail } = errandClose(this.chatHost.help, objective, outcome, detail));
    const made = madeSoFar(work, monotonicNow());
    const { recorded, progress, reason, label } = endTexts(made, work.doneSteps, outcome, detail);
    this.options.log(`objective ${JSON.stringify(objective.text)} (${objective.requester ?? "own goal"}): ${label} (${reason})`);
    this.options.journal?.({ kind: "objective", event: "finished", text: objective.text, requester: objective.requester, outcome: recorded, ended, detail, made: made === null ? null : { gained: made.gained, used: made.used, doneSteps: made.doneSteps, stepsTaken: made.stepsTaken } });
    this.journalState(null); answerOrderEnd(this.relations, work, outcome);
    if (work.situation !== null) { this.situations.closed(work, detail); return; }
    if (objective.requester === null) {
      const outcomeLine = `${JSON.stringify(objective.text)}: ${label} (reason ${reason})`;
      if (objective.needErrand === undefined) this.lastFailed = recorded !== "done" ? { objective: objective.text, reason } : null;
      // A trading objective's own failure is not a new need: the ask would never time out. An errand's is the poster's.
      // A mined block had by its drop is no need (`withoutMinedHad`); the others keep the count the work wanted.
      const lacked = new Set(withoutMinedHad(work.wanted.keys(), work.mined, work.lastSnapshot?.inventory ?? []));
      if (outcome === "failed" && objective.purpose !== "trading" && objective.needErrand === undefined) this.asks.failed(new Map([...work.wanted].filter(([item]) => lacked.has(item))), this.state.lastLook?.inventory ?? [], monotonicNow());
      this.memory.rememberOwnOutcome(outcomeLine);
      this.memory.memorize({ kind: "own_objective", outcome: outcomeLine });
      return;
    }
    if (!told) void this.narration.narrate(objective.text, outcome, withoutSayHint(recorded === "partly" ? `${progress}; then: ${detail}` : detail), work.whisperTo);
  }
  /** Sleeps until `ms` pass, something is taken on, or the agent stops. */
  private idle(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
      if (this.runSignal.aborted) done();
    });
  }

  /**
   * Settings the runtime keeps (ADR-011: preferences are settings, not code paths). Checked from each snapshot because
   * navigation settings may reset on death; standing combat settings are repaired after a runtime restart.
   */
  private async keepSettings(snapshot: BotSnapshot): Promise<BotSnapshot> {
    const observation = ++this.stanceObservation;
    const fresh = await keepAgentSettings(snapshot, { ...this.options, keeper: this.stanceKeeper });
    if (observation === this.stanceObservation) {
      this.combatStance = fresh.combatStance;
      this.journalState(this.stack.at(-1)?.running ? runningWords(this.stack.at(-1)!.running!) : null);
    }
    return fresh;
  }

  /** A model choice can finish beside a running step; publish its fresh state without waiting for that step. */
  private async publishCombatStance(): Promise<void> {
    const observation = ++this.stanceObservation;
    try {
      const snapshot = await this.options.runtime.status();
      if (observation !== this.stanceObservation) return;
      this.combatStance = this.stanceKeeper.view(snapshot);
      this.journalState(this.stack.at(-1)?.running ? runningWords(this.stack.at(-1)!.running!) : null);
    } catch (error) { this.options.log(`combat stance state unreadable: ${String(error)}; refreshed before the next step`); }
  }

  private journalObjective(event: "taken" | "queued" | "own", objective: Objective, duringTrade?: string): void {
    this.options.journal?.({ kind: "objective", event, text: objective.text, requester: objective.requester, purpose: objective.purpose, ...(duringTrade !== undefined && { duringTrade }) });
    this.journalState(null);
  }

  /** The stack as it is now (top last) and the step running, for the monitor. */
  private journalState(step: string | null): void {
    this.options.journal?.({ kind: "state", stack: this.stack.map(({ objective }) => ({ text: objective.text, requester: objective.requester })), step, ...(this.combatStance && { combatStance: { name: this.combatStance.name, inForce: this.combatStance.inForce, refused: this.combatStance.refused } }) });
  }

  /** "stop": everything on the stack ends, its own goal included. */
  private stopAll(): void {
    this.situations.stopFor(null);
    const removed = [...this.stack];
    stopAll(this.stack);
    for (const work of removed) { this.situations.closed(work, "stopped"); errandClose(this.chatHost.help, work.objective, "failed", "stopped"); }
    this.journalState(null);
    this.wake?.();
  }

  /** "stop" from a player: only that player's share of the stack ends (see `stopWorkOf`). */
  private stopWorkOf(speaker: string): void {
    this.situations.stopFor(speaker);
    const before = [...this.stack];
    stopWorkOf(this.stack, speaker);
    for (const work of before) if (!this.stack.includes(work)) { this.situations.closed(work, `stopped by ${speaker}`); errandClose(this.chatHost.help, work.objective, "failed", "stopped"); dropStoppedAsk(this.relations, work); }
    this.journalState(null);
    this.wake?.();
  }

  /**
   * A player's "stop": everything ends (only `speaker`'s work and the character's own goals when given), and no goal
   * of its own starts for the persona's rest time.
   */
  private stopAndRest(speaker?: string): void {
    this.talks?.end("taken_over", this.runSignal);
    if (speaker === undefined) this.stopAll();
    else this.stopWorkOf(speaker);
    this.restUntil = monotonicNow() + this.options.persona.settings.restAfterStopSeconds * 1_000;
  }

  /** `since`: when the message being answered was heard (thinking time counts as typing time). Resolves once the line is sent; rejects (after logging) when the runtime threw. A refusal the runtime reports without throwing still resolves (`Body.say` only logs it). */
  private speak(text: string, since = monotonicNow(), to?: readonly string[], whisperTo: string | null = null, shout = false, place?: Position): Promise<void> {
    if (text.trim() === "") return Promise.resolve();
    rememberOwnLine(this.history, this.options.persona.username, text, to);
    this.village?.told([...(to ?? []), ...(whisperTo === null ? [] : [whisperTo])]);
    const sent = this.body.say(text, since, whisperTo ?? undefined, shout, place);
    sent.catch((error: unknown) => this.options.log(`say failed: ${String(error)}`));
    return sent;
  }
}
