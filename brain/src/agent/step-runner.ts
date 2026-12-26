// Runs the step the model chose under a no-gain watch, gives the skill what it needs, and keeps what the step did.
import { describeStep, SKILL_TRAITS, stepKey, targetItems, type Step } from "../actions.ts";
import type { AgentOptions } from "../agent.ts";
import { OWN_PURPOSE, type ActionTime, type ActivityPhase } from "../activities.ts";
import { MEMORY_TOOLS, type Body } from "../body.ts";
import { BodyDown } from "../body-down.ts";
import { caringAnswer } from "../caring.ts";
import { prefersRanged } from "../caring-finders.ts";
import { resolveCavePolicy } from "../cave-caution.ts";
import { createCaveEvidence } from "../cave-evidence.ts";
import { watchDeath, type DeathWatch } from "../death-watch.ts";
import type { TillFacts } from "../farming/site.ts";
import { GAIN_SAMPLE_MS, NO_GAIN_MINUTES, watchGain, type GainWatch } from "../gain-watch.ts";
import { withMaterialsKept } from "../gathering/materials-kept.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import { FULL_INVENTORY, junkHint, storeHintFor } from "../inventory-room.ts";
import { stepDetailWithHint, type StepRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { isMemberBot, isStockRefusal, NOT_TRUSTED } from "../order-consent.ts";
import { same } from "../conversation/state.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { heldKinds, owedUsed } from "../relations/items.ts";
import { GIVE_OUTSIDE_TRADE, stepGiveRefusal } from "../relations/order-refusal.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { errandStep, isHandOver } from "../village/errand.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { failureWindowOf, type FailedSteps } from "./failed-steps.ts";
import { learnFromStep } from "./herd-store.ts";
import { memoryContext } from "./memory-context.ts";
import { censusNow } from "./pen-census.ts";
import { penKey, type KnownPen } from "../memory.ts";
import { fellShort, TradeStepHints } from "./trade-step-hint.ts";
import type { TradeWorkHost } from "./trade-work.ts";
import { LandSurvey } from "../land/survey.ts";
import { penForStep } from "../skills/pen-choice.ts";
import { helpNotice, isOwnGoal } from "../village/help-notice.ts";
import type { HelpHost } from "../village/help.ts";
import type { VillageMoveState } from "../village/move.ts";
import { markWallStale } from "../village/wall-read.ts";
import { wallMemoFor } from "../village/wall-watch.ts";
import { OrderStock, type ConsentFacts } from "./order-stock.ts";
import type { GameFacts } from "./game-facts.ts";
import { ClaimVisits, visitHouses } from "./claim-visit.ts";
import { PenGateWatch } from "./pen-gate-watch.ts";
import { reservedKinds } from "./reserved-kinds.ts";
import { noteDone, observe } from "./made-so-far.ts";
import { carriedOf, ENDS, getsAnimalUses, releaseWanted, SET_ASIDE, type StepDecision, type StepRun, trimSteps, type Work, wantFromStep } from "./work.ts";

/** The error the runtime client throws when the body restarted under a call (see McpBotRuntime). */
const BODY_RESTARTED = "[BODY_RESTARTED]";
/** A step shorter than this is not worth a memory note (it still counts until the brain stops). */
const MIN_RECORDED_MS = 5_000;

/** The step's pen, picked at its start (spec D3): the key of the pen, null with none. A pen the step saves becomes its pen. */
interface PenPick {
  key: string | null;
}

/** What the step runner reads from the agent it belongs to. `runSignal` is a getter: `Agent.run` replaces the signal at start. */
interface StepRunnerHost {
  readonly combatStance?: import("./stance-keeper.ts").StanceKeeper;
  readonly options: AgentOptions;
  readonly body: Body;
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  readonly failedSteps: FailedSteps;
  /** The block names a till failed on: `options.soil`, or the agent's own when none was given. */
  readonly soil: TillFacts;
  /** When each player (lower case) last said anything. */
  readonly lastHeard: ReadonlyMap<string, number>;
  /** Its relations and trades; null when `settings.relations.enabled` is false. */
  readonly relations: AgentRelations | null;
  /** What the trade hint of a step reads (`trade-step-hint.ts`); a runner without it hints nothing. */
  readonly trade?: TradeWorkHost;
  /** The village it asks for help (`village/help.ts`); absent: none. */
  readonly help?: HelpHost;
  /** Its part in a village move: after a farm step the members are told a farm or pen it added or released, a bot a skill whispered is told this bot's card, and it sees each status a step reads (its position is told to an errand's taker). */
  readonly village?: { tellIfPlotsChanged(): void; told(names: readonly string[]): void; saw?(snapshot: BotSnapshot): void } | null;
  /** Its village agreement, whose pending move a build and a claim read (`village/move.ts`); null or absent: none. */
  readonly villageMove?: VillageMoveState | null;
  /** The step runs: its controller stops it, and the items it is out to get are its own work, never a partner's payment. */
  startStep(work: Work, controller: AbortController, step: Step): void;
  /** The step's yields wait for the ticks that see the inventory after the step (and one more). */
  endStep(work: Work, controller: AbortController): void;
  progress(work: Work, fact: string, now?: true | "ask"): void;
  journalState(step: string | null): void;
  runSignal(): AbortSignal;
  neededWork(work: Work): Work;
  observe?(snapshot: BotSnapshot): void;
}

/**
 * A `dig_shelter` step, and a `sleep` step that may dig one, can be asked to end cooperatively: the ask goes on the
 * running record, and the skill gets the hooks that answer it and report back to that record.
 */
function wireShelter(running: NonNullable<Work["running"]>): Pick<SkillContext, "shelterExitRequested" | "shelterBegunByDay" | "shelterPhase"> {
  if (running.step.skill !== "dig_shelter" && running.step.skill !== "sleep") return {};
  let exitRequested = false;
  running.requestShelterExit = (requested) => { exitRequested = requested; };
  return {
    shelterExitRequested: () => exitRequested,
    shelterBegunByDay: (byDay) => { running.shelterBegunByDay = byDay; },
    shelterPhase: (on) => { running.shelterPhase = on; },
  };
}

/** What `ask_chest` needs of the brain: the chest board and where its whisper is recorded. Left out with relations off: no bot could be answered. */
function chestContext(host: StepRunnerHost): Pick<SkillContext, "chestBoard" | "recordOwnWhisper"> {
  const { chestBoard } = host.options;
  if (chestBoard === undefined || host.relations === null) return {};
  const { recordOwnWhisper } = host.relations;
  return { chestBoard, ...(recordOwnWhisper !== undefined && { recordOwnWhisper }) };
}

/** What the bot's move of house and its claim of a free one need: the pending move (with a village only) and the memory. */
function moveContext(host: StepRunnerHost): Pick<SkillContext, "villageMove" | "houseClaim"> {
  const { memory, options, villageMove } = host;
  return { houseClaim: { memory, log: options.log }, ...(villageMove != null && { villageMove }) };
}

/** What `ask_help` needs: the village to ask, and whether the goal is the bot's own. Left out with no village. */
function helpContext(host: StepRunnerHost, work: Work): Pick<SkillContext, "help" | "ownObjective"> {
  return host.help === undefined ? {} : { help: host.help, ownObjective: isOwnGoal(work) };
}

/**
 * What a `wall` step needs: the board its claim goes on, the memo the wall watch reads into (marked stale once the step
 * changed the wall) and the `village_built` note of the cells it placed. Left out with no village board.
 */
function wallContext(host: StepRunnerHost): Pick<SkillContext, "wall"> {
  const board = host.options.villageBoard;
  if (board === undefined) return {};
  const { memory } = host;
  return { wall: {
    board,
    memo: (home) => wallMemoFor(memory.wall, home), stale: () => markWallStale(memory.wall.memo),
    built: () => memory.wall.built,
    noteBuilt: (cells) => { memory.keepWallBuilt(cells); }, forget: (cells) => { memory.keepWallBuilt([], cells); },
    unseen: (cells) => { memory.wall.unsettled = [...memory.wall.unsettled, ...cells]; },
  } };
}

/**
 * Puts the running step on the body: no action but a memory note is sent once the bot has died during the step, and
 * every action is told to both watches and timed. The returned release clears only what is still this step's: a newer
 * step may have replaced it while this one unwound.
 */
function wireBody(body: Body, death: DeathWatch, gain: GainWatch, actions: ActionTime[]): () => void {
  const gate: NonNullable<Body["beforeSubmit"]> = (tool) => MEMORY_TOOLS.has(tool) ? Promise.resolve(false) : death.check();
  const report: NonNullable<Body["onAction"]> = (tool, input, ms, outcome) => {
    gain.alive();
    death.actionEnded(outcome);
    if (!MEMORY_TOOLS.has(tool)) actions.push({ tool, input, ms, ended: monotonicNow() });
  };
  body.beforeSubmit = gate;
  body.onAction = report;
  return () => {
    if (body.beforeSubmit === gate) body.beforeSubmit = null;
    if (body.onAction === report) body.onAction = null;
  };
}

/**
 * The record a step's run ends in: a death or the no-gain watch ends it, a stop is set aside, else its result. A gate the step left open
 * is the detail's last words (the watch's `leftOpen`, named at an end away from the pen).
 */
export function recordOf(label: string, run: StepRun): StepRecord {
  const { result, stalled, died } = run;
  const record: StepRecord = died !== null
    ? { step: label, outcome: "interrupted", detail: died }
    : stalled !== null && (result.status !== "done" || result.partly === true)
      ? { step: label, outcome: "failed", detail: stalled }
      : result.status === "stopped"
        ? { step: label, outcome: "interrupted", detail: SET_ASIDE }
        : { step: label, outcome: result.status, detail: result.detail, ...(result.status === "done" && result.partly === true && { partly: true as const }), ...(result.status === "failed" && result.bill !== undefined && { bill: result.bill }), ...(result.status === "failed" && result.stageBill !== undefined && { stageBill: result.stageBill }),
          ...(result.status === "done" && result.goesOn !== undefined && { goesOn: result.goesOn }), ...(result.status === "done" && result.sendAgain && { sendAgain: result.sendAgain }), ...(result.status === "done" && result.unconfirmed && { unconfirmed: result.unconfirmed }), ...(result.site !== undefined && { site: result.site }) };
  return run.leftOpen === undefined ? record : { ...record, detail: `${record.detail}; ${run.leftOpen}` };
}

export class StepRunner {
  /** What each run started with: the life it was chosen in, and the stock log's length (a charge reads the stock then). */
  private readonly starts = new WeakMap<StepRun, { readonly life: number; readonly stockMark: number }>();
  private readonly hostileInterruptions = new HostileInterruptions(monotonicNow);
  private readonly visits = new ClaimVisits();
  private readonly gates = new PenGateWatch();
  /** What the land's places are worth in flattening work, judged once per land (one per bot: its counts are its own). */
  readonly landSurvey = new LandSurvey((line) => this.host.options.log(line));
  /** What each order's requester may have of the bag: the stock log, the tally and the fetches (order-stock.ts). */
  private readonly orderStock = new OrderStock();
  private readonly tradeHints = new TradeStepHints();
  /** The trade hint named after a result that fell short: appended to the step's record, never to what is remembered. */
  private readonly tradeHintWords = new WeakMap<SkillResult, string>();

  constructor(private readonly host: StepRunnerHost) {
    // A gift's hand-off reads and uses up the same record of what was fetched as the order's steps.
    host.relations?.keepStock(this.orderStock);
  }

  /** A status the step reads is recorded under the stance in force, and a pen the bot stands in is noted for its gate (record only: no policy set, no read of its own). */
  private recordReading(snapshot: BotSnapshot): BotSnapshot {
    this.host.memory.notePosition(snapshot.position, snapshot.dimension, monotonicNow(), snapshot.lastDeath?.observedAt, snapshot.health);
    this.host.combatStance?.view(snapshot);
    this.host.village?.saw?.(snapshot);
    this.gates.note(this.host.memory.pens, snapshot);
    this.orderStock.noteReading(snapshot);
    return snapshot;
  }

  /**
   * Notes what the step wants and reads the status it starts from. The model's snapshot is old by now: a death during its
   * call is not "during this step", and the bag a fetch counts from may have changed.
   */
  private async startReading(work: Work, step: Step, snapshot: BotSnapshot): Promise<{ readonly fresh: BotSnapshot | null; readonly baseline: BotSnapshot["lastDeath"]; readonly pick: PenPick }> {
    const { options } = this.host;
    if (step.skill === "collect_block") await this.wantMinedDrops(work, step.block);
    const fresh = await options.runtime.status().then((current) => this.recordReading(current), () => null);
    wantFromStep(work, step, (fresh ?? snapshot).inventory, options.localizedChat === undefined);
    // The step's pen is picked from the status at its start, not from the snapshot the model answered with (spec D3).
    return { fresh, baseline: fresh === null ? snapshot.lastDeath : fresh.lastDeath, pick: this.pickPen(step, fresh ?? snapshot) };
  }

  /** Runs the step the model chose under a no-gain watch, timing it and the runtime actions and phases it went through. */
  async runChosenStep(work: Work, decision: StepDecision, snapshot: BotSnapshot): Promise<StepRun> {
    const { options, body } = this.host;
    const label = describeStep(decision.step);
    options.log(`step ${work.taken} for ${JSON.stringify(work.objective.text)}: ${label}${decision.thought === "" ? "" : ` (${decision.thought})`}`);
    this.orderStock.noteBagBeforeStep(options.persona, work, snapshot);
    const refused = this.refusalOf(work, decision.step, snapshot);
    if (refused !== null) return { label, result: { status: "failed", detail: refused }, started: monotonicNow(), actions: [], phases: [], after: null, stalled: null, died: null };
    const stockMark = this.orderStock.mark;
    const controller = new AbortController();
    this.host.startStep(work, controller, decision.step);
    const running: NonNullable<Work["running"]> = { step: decision.step, controller };
    const shelter = wireShelter(running);
    work.running = running;
    this.host.journalState(label);
    const started = monotonicNow();
    // The runtime actions the step runs, timed: what a get_items step mostly did is its activity, and its walking is
    // travelling; a skill's phases (the house's site preparation) change the activity from then on.
    const actions: ActionTime[] = [];
    // The step runs: its earlier refusals are forgotten (rule 2 counts refusals with no run in between).
    work.refused.delete(stepKey(decision.step));
    const { fresh, baseline, pick } = await this.startReading(work, decision.step, snapshot);
    const start = { life: this.host.memory.stay.life, stockMark };
    const death = watchDeath({ baseline, controller, status: () => options.runtime.status().then((current) => this.recordReading(current)), log: options.log });
    const gain = watchGain(decision.step, snapshot, controller, { runtime: options.runtime, log: options.log, ...(options.noGain ?? { minutes: NO_GAIN_MINUTES, sampleMs: GAIN_SAMPLE_MS }), onSnapshot: [death.sample, (s) => this.host.observe?.(s), (s) => this.recordReading(s)] });
    const releaseBody = wireBody(body, death, gain, actions);
    const phases: ActivityPhase[] = [];
    const choice = "caves" in decision.step ? decision.step.caves : undefined;
    const evidence = createCaveEvidence(choice === "accept");
    let sealed = false;
    let result: SkillResult;
    let after: BotSnapshot | null = null;
    let left: string | null = null;
    const context = this.stepContext(work, controller, gain, started, phases, { caves: choice, pick }, (receipt) => { if (!sealed) evidence.record(receipt); });
    Object.assign(context, shelter);
    try {
      const canStart = work.situation?.canStart;
      if (work.situation !== null) delete work.situation.canStart;
      result = canStart?.(fresh, true) === false ? { status: "stopped" } : await this.answerOrRun(work, decision.step, context, snapshot);
      after = await options.runtime.status().then((current) => this.recordReading(current), () => null);
      // A step that sent no action (a wait) has no cancelled action to betray a death: only its last read can.
      if (after !== null && actions.length === 0) death.sample(after);
      if (!context.signal.aborted && death.died() === null && result.status !== "stopped" && after !== null
        && after.lastDeath?.observedAt === baseline?.observedAt) {
        await this.checkVisit(context, after);
        // The visit's own awaits (a sign read, a model call, a placement) can change the snapshot: read it again once.
        after = await options.runtime.status().then((current) => this.recordReading(current), () => after);
        // A step's end with no situation on the stack: the gates at the bot are shut, and a gate left open in a pen is named (`endGates`).
        const ends = await this.endGates(context, work, after);
        after = ends.after;
        left = ends.left;
      }
    } catch (error) {
      // A body the supervisor keeps down is no failed step: nothing is recorded or remembered; the work loop waits.
      if (error instanceof BodyDown) { if (decision.step.skill === "recover_items") this.host.failedSteps.endPileTripSpan(); throw error; }
      ({ result, after } = await this.thrown(error, after));
    } finally {
      delete running.requestShelterExit;
      delete running.shelterBegunByDay;
      gain.stop();
      // Cleared only while they are still this step's: a newer step may have replaced them while this one unwound.
      this.host.endStep(work, controller);
      if (work.running?.controller === controller) work.running = null;
      releaseBody();
    }
    await death.settled();
    sealed = true;
    // The body was stopped during the step: it is no failed step and nothing is recorded; the work loop waits for the host.
    const stopped = options.runtime.bodyStopped();
    if (stopped !== null) { if (decision.step.skill === "recover_items") this.host.failedSteps.endPileTripSpan(); throw stopped; }
    // The end of a pile trip is kept now, where the death is joined: no wait for the step's record (`FailedSteps.endPileTrip`).
    if (decision.step.skill === "recover_items") this.host.failedSteps.endPileTrip(result, death.died() !== null);
    const caves = evidence.snapshot();
    const run = { label, result, started, actions, phases, after, stalled: gain.stalled(), died: death.died(),
      ...(caves !== undefined && { caves: Object.freeze(caves) }), ...(left !== null && { leftOpen: left }) };
    this.starts.set(run, start);
    return run;
  }

  /** Runs the step (with its trade hint, `runWithHint`), unless the help offer answers it instead (`village/help-notice.ts`): then nothing runs. */
  private async answerOrRun(work: Work, step: Step, context: SkillContext, snapshot: BotSnapshot): Promise<SkillResult> {
    // Asked here, with the step on the body, so that a stop or an order during its reads ends the step.
    const notice = await helpNotice(this.host, work, step, snapshot, context);
    if (notice !== null) return { status: "done", detail: notice, told: true };
    // A kind a trade owes all of is no scaffold block while the step runs (a route may place it); get_items does the same for what it fetches.
    const held = [...heldKinds(this.host.relations?.trades.owed() ?? [], snapshot.inventory)];
    return errandStep(this.host, work, step, () => this.runWithHint(work, step, context, held));
  }

  /** A step that threw failed. What it brought before that is in the bag: read now, so it is told apart from stock as after any step. */
  private async thrown(error: unknown, after: BotSnapshot | null): Promise<{ result: SkillResult; after: BotSnapshot | null }> {
    const detail = error instanceof Error ? error.message : String(error);
    const read = () => this.host.options.runtime.status().then((current) => this.recordReading(current), () => null);
    return { result: { status: "failed", detail }, after: after ?? await read() };
  }

  /**
   * Runs the step. A `fight_player` step claims the first strike on its target, taken back when it ends with no hit
   * landed (a refused start writes no `fight_ended`). A stopped step that may have fought says no count: its
   * `fight_ended` does.
   */
  private async runClaimingStrike(step: Step, context: SkillContext): Promise<SkillResult> {
    const { relations } = this.host;
    if (step.skill !== "fight_player" || relations === null) return runStep(step, context);
    await relations.struckFirst(step.player);
    let missed = true;
    try {
      const result = await runStep(step, context);
      missed = result.status === "stopped" ? result.hitsLanded === 0 : (result.hitsLanded ?? 0) === 0;
      return result;
    } finally {
      if (missed) await relations.strikeMissed(step.player);
    }
  }

  /**
   * The step run with the owed kinds `held`. A result that fell short is then named after with trading, when it may save
   * the fetch (the hint is kept for the record, the result itself is the step's own). The fetch ran, so its items are
   * tried after the hint: an item only the hint named is then one it could not get.
   */
  private async runWithHint(work: Work, step: Step, context: SkillContext, held: readonly string[]): Promise<SkillResult> {
    const { trade, facts, options } = this.host;
    const result = await withMaterialsKept(options.runtime, held, () => this.runClaimingStrike(step, context));
    if (trade === undefined || result.status === "stopped" || (result.status === "done" && result.told === true) || context.signal.aborted) return result;
    if (fellShort(step, result)) {
      const now = await options.runtime.status().then((current) => current, () => null);
      // An order that comes meanwhile leaves no hint (words() gives none once aborted): the result stays as the step's own.
      const hint = now === null ? null : await this.tradeHints.hintFor(trade, facts, work, step, now, context);
      if (hint !== null) this.tradeHintWords.set(result, hint);
    }
    this.tradeHints.tried(trade, step);
    return result;
  }

  /**
   * A step's end with no situation on the stack: an open gate of a pen the bot stands next to, or in, is shut (the watch's `shut`). A walk
   * to it moved the bot, so its place is read again and the step ends where the bot stands. Then the gate a step left open inside its pen
   * is named (the watch's `leftOpen`). Returns that place and the line.
   */
  private async endGates(context: SkillContext, work: Work, after: BotSnapshot | null): Promise<{ after: BotSnapshot | null; left: string | null }> {
    const { options } = this.host;
    if (work.situation !== null || after === null) return { after, left: null };
    let at: BotSnapshot | null = after;
    if (await this.gates.shut(context, this.host.memory.pens, after, options.log) === "walked") {
      at = await options.runtime.status().then((current) => this.recordReading(current), () => at);
    }
    return { after: at, left: at === null ? null : await this.gates.leftOpen(context, this.host.memory.pens, at, options.log) };
  }

  /** The step's pen, picked from the status at its start (spec D3), logged once: `step pen: <key> (<kind>)` or `step pen: none`. */
  private pickPen(step: Step, place: BotSnapshot): PenPick {
    const pen = penForStep(this.host.memory.pens, step, { position: place.position, dimension: place.dimension });
    this.host.options.log(pen === null ? "step pen: none" : `step pen: ${penKey(pen)} (${pen.animal ?? "any kind"})`);
    return { key: pen === null ? null : penKey(pen) };
  }

  /** The step's pen as the agent keeps it now: the note of the pen its key names, null with none. */
  private penOf(pick: PenPick): KnownPen | null {
    return pick.key === null ? null : this.host.memory.pens.find((kept) => penKey(kept) === pick.key) ?? null;
  }

  /** Saves the step's pen (a pen given becomes the step's from now on), or drops the step's pen by its key when none is given. */
  private async rememberPen(pick: PenPick, kept: KnownPen | null): Promise<boolean> {
    if (kept !== null) {
      pick.key = penKey(kept);
      return this.host.memory.savePen(kept);
    }
    const picked = this.penOf(pick);
    return picked === null ? true : this.host.memory.dropPen(picked);
  }

  /** Why the step must not run at all, else null: a give a trade's hand-off must make, or what its requester may not have it let go. */
  private refusalOf(work: Work, step: Step, snapshot: BotSnapshot): string | null {
    return stepGiveRefusal(this.host.relations, work.objective, step)
      ?? this.orderStock.refusalOf(work, step, snapshot.inventory, this.consentFacts(work));
  }

  /** Who asks this order's steps of the bot, and on what rating (`ConsentFacts`). */
  private consentFacts(work: Work): ConsentFacts {
    const { options, memory, relations } = this.host;
    const { requester } = work.objective;
    // The requester's rating: the relations' drifted score, or with relations off the first impression of a stranger.
    const rating = (requester === null ? undefined : relations?.rating(requester)) ?? options.persona.settings.relations.temperament.defaultOpinion;
    return {
      persona: options.persona, otherAgents: options.otherAgents.names(), areas: memory.areas,
      houseOwner: memory.building.unfinished?.owner, houseStructure: memory.building.unfinished?.structure,
      // An order is judged without its own cost and the stock it already gave.
      score: rating - (work.objective.cost ?? 0) - work.stockCost,
      ...(requester !== null && { owed: (item: string) => relations?.trades.owedTo(requester, item) ?? 0 }),
    };
  }

  /**
   * A step's give, as the order's answer and the trade see it: a give to the requester, or a store into the warehouse on
   * their order, that the consent check refused (`stockRefused`) or that went through (`handed`), and a give of an
   * objective but the trade's own hand-off and an errand's hand-over (`errand.ts`) counts for the trade with that player
   * (B1). Only what the partner took counts; a toss left at their feet is not a give (s1d, F6).
   */
  private noteGives(work: Work, step: Step, outcome: StepRecord["outcome"], detail: string, result: SkillResult): void {
    const { requester } = work.objective;
    const stored = step.skill === "store_items" && step.to === "warehouse";
    if (requester !== null && (stored || (step.skill === "give_item" && same(step.player, requester)))) {
      if (isStockRefusal(detail)) work.stockRefused = true;
      if (result.status === "done" && (stored || (result.taken ?? 0) > 0)) work.handed = true;
    }
    if (step.skill !== "give_item" || outcome !== "done" || work.objective.handoff !== undefined || isHandOver(work.objective, step)) return;
    const taken = result.status === "done" ? result.taken ?? step.count : 0;
    if (taken > 0) this.host.relations?.gaveOutside(step.player, step.item, taken);
  }

  /** Claim trouble belongs in the log, never in the result of the chosen step. */
  private async checkVisit(context: SkillContext, after: BotSnapshot): Promise<void> {
    try {
      const clause = await this.visits.check(context, visitHouses(context, this.host.memory.places), after);
      if (clause !== null) this.host.options.log(clause);
    } catch (error) {
      this.host.options.log(`could not check a claim on this visit: ${String(error)}`);
    }
  }

  /** What a skill gets to run `work`'s step: the runtime, the body, what the agent knows and keeps, and the signals it reports back through. */
  private stepContext(work: Work, controller: AbortController, gain: GainWatch, started: number, phases: ActivityPhase[], chosen: { caves: "avoid" | "accept" | undefined; pick: PenPick }, onCollectEvidence: (result: unknown) => void): SkillContext {
    const { caves, pick } = chosen;
    const { options, body, memory } = this.host;
    const { persona, runtime } = options;
    const { requester } = work.objective;
    return {
      combatStance: this.host.combatStance,
      pileTrips: this.host.failedSteps,
      ...this.orderStock.reports(),
      runtime,
      body,
      cavePolicy: resolveCavePolicy(persona.boldness, caves),
      accepted: caves === "accept",
      onCollectEvidence,
      signal: AbortSignal.any([controller.signal, this.host.runSignal()]),
      requester: requester ?? undefined,
      self: persona.username,
      ...chestContext(this.host), tellCard: (to) => this.host.village?.told([to]), ...helpContext(this.host, work), ...wallContext(this.host), ...moveContext(this.host),
      style: persona.style,
      lightBlock: persona.settings.light.block,
      ...memoryContext(memory),
      signLines: async (input, signal) => {
        try { return await options.mind.signLines({ ...input, persona }, signal); } catch { return []; }
      },
      pen: () => this.penOf(pick),
      rememberPen: (kept) => this.rememberPen(pick, kept),
      penCensus: () => censusNow(memory, runtime, options.log, this.penOf(pick)),
      soil: this.host.soil,
      landSurvey: this.landSurvey,
      levelSites: work.levelSites,
      toolsLost: work.toolsLost,
      toldPlaces: work.toldPlaces,
      // The same set, kept with the explore keys; absent once a step of this objective failed (a refused fetch walks), or
      // once a build answered done with a later stage short of its blocks (it names the fetch as a refusal does).
      // A trade not made is no failed step: it fetched nothing.
      toldItems: work.steps.some((step) => (step.outcome === "failed" && step.skill !== "trade") || (step.skill === "build" && step.goesOn !== undefined)) ? undefined : work.toldPlaces,
      ...this.host.relations?.ledgerFacts(),
      hostileInterruptions: this.hostileInterruptions,
      ...(getsAnimalUses(work) && {
        animalsOffered: work.animalsOffered,
        animalUses: (current: BotSnapshot) => this.host.facts.animalUses(work, current, persona.foodReserve, "stop"),
        animalPen: (current: BotSnapshot) => this.host.facts.penUses(work, current, "stop"),
        penBill: (current: BotSnapshot) => this.host.facts.penBillFor(current),
      }),
      ...(requester === null && { needed: (current: BotSnapshot) => this.neededFor(current, work), billed: this.host.neededWork(work).billed }),
      phase: (activity) => {
        gain.alive();
        phases.push({ activity, at: monotonicNow() });
      },
      heading: gain.heading,
      alive: gain.alive,
      ...(requester !== null && { heardFrom: () => this.host.lastHeard.get(requester.toLowerCase()) ?? started }),
      // Only an order is narrated (owner, 2026-10-02); its own goals show in the monitor.
      // `true`: a stop told at once; `{ now: true }`: a fact that asks something of a player (the narration words each).
      ...(requester !== null && { progress: (fact: string, how?: true | { readonly now?: boolean }) => {
        gain.alive();
        this.host.progress(work, fact, how === true ? true : how?.now === true ? "ask" : undefined);
      } }),
    };
  }

  /**
   * Keeps what a finished step did: its time and activity, its record on the objective, its failure for the other
   * objectives, the journal. Null when the body restarted under it (shown as failed, but no refusal, no repeat and no
   * streak: the step was not wrong); else the record, for the loop rules.
   */
  async recordStep(work: Work, decision: StepDecision, run: StepRun, snapshot: BotSnapshot): Promise<StepRecord | null> {
    const { options, memory } = this.host;
    const { label, result, started, stalled } = run;
    this.orderStock.noteStepEnd(this.host.relations, options.persona, work, decision.step, run, snapshot, this.starts.get(run)?.stockMark ?? this.orderStock.mark);
    if (decision.step.skill === "farm") this.host.village?.tellIfPlotsChanged();
    const ended = monotonicNow();
    const endedAt = new Date().toISOString();
    const ms = Math.round(ended - started);
    const { activity, spans, carried, position, room } = await this.host.facts.activityOf(decision.step, run.actions, snapshot, started, ended, run.phases, run.after);
    // A house or farm decides the purpose, except that a caring build stays caring (P4-10 D1).
    const endPurpose = ENDS.get(decision.step.skill);
    if (endPurpose !== undefined && !(work.purpose === "caring" && decision.step.skill === "build")) work.purpose = endPurpose;
    const { purpose } = work;
    // The chest fact is presence-only here (no craft read at the step's end): the need is named by its home box and the status's item.
    const homeRoom = this.host.memory.homeStoreRoom(snapshot);
    const chest = homeRoom !== null && snapshot.chestItem ? { item: snapshot.chestItem, homeChests: homeRoom.chests, craft: { status: "other" as const } } : null;
    const forCaring = room !== null && (decision.step.skill === "craft_item" || decision.step.skill === "get_items") && caringAnswer(snapshot, room, prefersRanged(snapshot), this.host.memory.hasOwnHome(), new Set(targetItems(decision.step).map(({ item }) => item)), this.host.options.persona.foodReserve, chest);
    const times = spans.map((span) => {
      const spanPurpose = OWN_PURPOSE.has(span.activity) ? span.activity : forCaring ? "caring" : purpose;
      return { ...span, ...(spanPurpose !== null && { purpose: spanPurpose }) };
    });
    for (const span of times) {
      memory.spent({ activity: span.activity, ...(span.purpose !== undefined && { purpose: span.purpose }), ended: endedAt, minutes: span.ms / 60_000 }, span.ms >= MIN_RECORDED_MS);
    }
    if (memory.activityNotesDue()) await memory.rotateActivityNotes();
    // A death ended the step: interrupted, not failed (it is not the step's fault, the same step may be sent again at once).
    // Else stopped for gaining nothing (not by an order or a "stop"): it failed, and the model is told how far it got.
    // The skill is the step's whatever its outcome: a label holds coordinates the model words anew at each resume (`workGoesOn`).
    let record: StepRecord = { ...recordOf(label, run), skill: decision.step.skill };
    // A refused build or improve keeps its bill on the work `neededWork` names (a situation's: the objective beneath it; an
    // order's: its own); a build or improve that is done releases it (plan 2026-12-22-house-climb-and-bill Task 1).
    const billed = this.host.neededWork(work).billed;
    if (result.status === "failed" && result.bill !== undefined) for (const { item } of result.bill) billed.add(item);
    if (result.status === "done" && (decision.step.skill === "build" || decision.step.skill === "improve_house")) billed.clear();
    if (result.status === "done" && !this.tradeHintWords.has(result)) releaseWanted(work, decision.step, result);
    if (result.status === "done" && result.built === true) work.built = true;
    record = this.withBagNotes(record, { work, step: decision.step, snapshot, room, position, billed });
    // What is remembered of a failure is the step's own detail: a remembered failure never names who was near.
    const remembered = record.detail;
    const hint = this.tradeHintWords.get(result);
    if (hint !== undefined) record = { ...record, hint };
    // A store_items that found no free cell at the home for the carried chest: kept for this home, read from the result's field (never its text).
    if (result.status === "failed" && result.noFreeCell === true) memory.keepNoFreeCell();
    // A step that only told (`told`: a place, or items already carried) is an answer: it is no step done, no step tried at this stay, no search and no miss.
    const told = record.outcome === "done" && result.status === "done" && result.told === true;
    if (told) record = { ...record, told: true };
    if (record.outcome === "done") learnFromStep(memory, result, endedAt, options.log);
    work.steps.push(record);
    if (!told) memory.stay.record({ ...record, objective: { text: work.objective.text, startedAt: work.start?.at ?? started },
      skill: decision.step.skill, inventoryUnchanged: carried !== null && carried === carriedOf(snapshot),
      life: this.starts.get(run)?.life ?? memory.stay.life });
    observe(work, run.after, monotonicNow());
    if (record.outcome === "done" && !told) noteDone(work, label);
    work.carried.push(carried);
    this.orderStock.noteBagAfterStep(work, run.after);
    const restarted = record.outcome === "failed" && record.detail.includes(BODY_RESTARTED);
    const explored = result.status === "stopped" ? undefined : result.explored;
    // A step a death or the no-gain watch ended is no search. The misses that end an objective are an own objective's only (orders and situations keep today's rules).
    const own = work.objective.requester === null && work.situation === null;
    if (explored !== undefined && own && !told && record.outcome !== "interrupted" && stalled === null) work.misses.note(explored, ms);
    // A player in a build's cell leaves on their own, which changes nothing the memory watches (owner 2026-12-11).
    const playerInCell = stalled === null && result.status === "failed" && result.reason === "player_in_cell";
    // A refusal of consent or of a give outside a trade is no failed step either: nothing about the world would change it.
    if (record.outcome === "failed" && !restarted && !playerInCell && !(result.status === "failed" && result.mend === true) && !record.detail.startsWith(GIVE_OUTSIDE_TRADE) && !record.detail.startsWith(NOT_TRUSTED)) {
      const nightRule = SKILL_TRAITS[decision.step.skill].answersNight === true;
      this.host.failedSteps.remember(work.objective, label, stepKey(decision.step), remembered, carried, position, { inWindow: failureWindowOf(run.after, nightRule), nightRule });
    }
    // A step done in full takes its remembered failure back; a part-done or a told answer keeps it.
    if (record.outcome === "done" && !told && record.partly !== true) this.host.failedSteps.succeeded(stepKey(decision.step));
    options.journal?.({ kind: "step", objective: work.objective.text, requester: work.objective.requester, step: label, input: decision.step, thought: decision.thought, outcome: record.outcome, detail: record.detail, ...(record.hint !== undefined && { hint: record.hint }), ...(record.partly === true && { partly: true }), ...(record.goesOn !== undefined && { goesOn: record.goesOn }), ms, activity, times, purpose, ...(record.told === true && { told: true as const }), ...(run.caves !== undefined && { caves: run.caves }), ...(result.light !== undefined && { light: result.light }), ...(explored !== undefined && { explored }) });
    this.host.journalState(null);
    this.noteGives(work, decision.step, record.outcome, record.detail, result);
    trimSteps(work);
    options.log(`  -> ${record.outcome}: ${stepDetailWithHint(record)}`);
    memory.unfinishedSaver.request();
    return restarted ? null : record;
  }

  /**
   * The record with what the bag after the step (`room`) asks of the next one: what to drop when it is full, sparing
   * what the work needs and `billed`, and an owed item used up.
   */
  private withBagNotes(record: StepRecord, at: Pick<Awaited<ReturnType<GameFacts["activityOf"]>>, "room" | "position"> & { readonly work: Work; readonly step: Step; readonly snapshot: BotSnapshot; readonly billed: ReadonlySet<string> }): StepRecord {
    const { work, step, snapshot, room, position, billed } = at;
    if (room === null) return record;
    const owed = this.host.relations?.trades.owed() ?? [];
    let { detail } = record;
    if (record.outcome === "failed" && FULL_INVENTORY.test(detail)) detail = `${detail}; ${this.fullInventoryHint(work, room, position, snapshot, new Set([...billed, ...heldKinds(owed, room.inventory)]))}`;
    // A step that left less of an owed item than is owed says so (a give to the trade's own partner is no such step).
    const used = owedUsed(owed, snapshot.inventory, room.inventory, step.skill === "give_item" ? step.player : undefined);
    return { ...record, detail: used === "" ? detail : `${detail}; ${used}` };
  }

  /**
   * A full inventory names what to drop, with whole counts, and spares what the work needs (live 2026-10-10/11); a drop
   * the consent check would refuse on this order is not named. `room`: the bag where the step ended.
   */
  private fullInventoryHint(work: Work, room: Pick<BotSnapshot, "inventory" | "foods">, position: BotSnapshot["position"] | null, start: BotSnapshot, spared: ReadonlySet<string>): string {
    const { memory } = this.host;
    // The home's distance is from where the step ended (the dimension is the step's start: a step ends in another one only through a portal).
    const home = memory.homeStoreRoom(position === null ? undefined : { position, dimension: start.dimension });
    const noFreeCell = home !== null && memory.noFreeCellKept() ? { chests: home.chests } : undefined;
    const store = storeHintFor({ inventory: room.inventory, chestItem: start.chestItem }, home === null ? null : { ...home, ...(noFreeCell !== undefined && { noFreeCell }) });
    // A drop that makes room keeps the score's share for a member too: its full share is for what it asks for.
    const facts = this.consentFacts(work);
    const mayDrop = (item: string) => this.orderStock.refusalOf(work, { skill: "drop_item", items: [{ item }] }, room.inventory, facts, { memberShare: false }) === null;
    const housemate = work.objective.requester !== null && isMemberBot(work.objective.requester, facts);
    return junkHint(room, new Set([...this.neededFor(room, work), ...spared]), store, mayDrop, housemate);
  }

  /** What mining `block` gives is wanted too (game data): the fresh loot is not buried to make room (run 15 N5). */
  private async wantMinedDrops(work: Work, block: string): Promise<void> {
    // A mined block names no count: its drops are wanted one each, unless the work already wants the item with a count (a get_items for 25 logs stays 25).
    const oneEach = (item: string): void => {
      if (!work.wanted.has(item)) work.wanted.set(item, 1);
    };
    oneEach(block);
    const drops: readonly string[] = (await this.host.options.runtime.blockDrops([block]).catch((): Readonly<Record<string, readonly string[]>> => ({})))[block] ?? [];
    work.mined.set(block, drops);
    for (const drop of drops) oneEach(drop);
  }

  /** The carried items its work needs ({@link reservedKinds}; the owed ones are added where they are spent). */
  private neededFor(snapshot: Pick<BotSnapshot, "inventory" | "foods">, work: Work): Set<string> {
    return reservedKinds(snapshot, { memory: this.host.memory, persona: this.host.options.persona, work: this.host.neededWork(work) });
  }
}
