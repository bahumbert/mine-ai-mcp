// Theo's errand for Ayla's need on a real village board (collaboration S2b, spec D4 and D5), for the tests of what its
// steps report and of what it hands over.
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Step } from "../actions.ts";
import { stepRunnerFor } from "../agent/agent-fixtures.test.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { newWork, type StepDecision, type Work } from "../agent/work.ts";
import type { AgentOptions } from "../agent.ts";
import type { Body } from "../body.ts";
import { AgentRelations } from "../relations/agent-relations.ts";
import type { TradeBoard } from "../relations/board.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { VillageBoard, type VillagePeer } from "./board.ts";
import type { HelpHost } from "./help.ts";
import { helpedText, type Need } from "./need.ts";
import type { NeedJournalEvent } from "./notes.ts";

export const MIN = 60_000;
export const LOG = "spruce_log";

export const give = (count: number, player = "Ayla", item = LOG): Step => ({ skill: "give_item", player, item, count });
const decision = (step: Step): StepDecision => ({ kind: "step", thought: "", step });

/** What a test adds to the errand's world: the trade board, what Ayla's peer answers beside her position, and Theo's options. */
export interface ErrandSetup {
  readonly trades?: TradeBoard;
  readonly peer?: VillagePeer;
  readonly options?: Partial<AgentOptions>;
}

/** Theo's errand for Ayla's need of `count` spruce_log, taken, on a real board on a manual clock; Theo carries `carried` of them. */
export function errandOf(count: number, carried: number, { trades, peer, options }: ErrandSetup = {}) {
  const clock = createFakeClock({ mode: "manual", startMs: 1_000_000 });
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Ayla", position: { x: 3, y: 64, z: 0 } }], inventory: carried > 0 ? [{ name: LOG, count: carried }] : [] };
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => clock.now(), log: () => {} });
  const ayla = { position: { x: 3, y: 64, z: 0, dimension: runtime.snapshot.dimension } };
  let ended: Need | null = null;
  /** Ayla's own journal lines about her needs. */
  const rows: NeedJournalEvent[] = [];
  board.join("Ayla", { position: () => ayla.position, needEnded: (need) => { ended = need; }, needJournal: (row) => { rows.push(row); }, ...peer });
  /** What Ayla's journal says happened to the goods: left at her feet or put in her chest. */
  const goodsRows = () => rows.filter((row) => row.event === "need_left" || row.event === "need_stored");
  /** What the taker's help scored as, once the need has ended. */
  const helped = (): string | null => (ended === null ? null : helpedText(ended));
  board.join("Theo", {});
  const items = [{ item: LOG, count }];
  const bounds = { answerMs: 2 * MIN, startMs: 10 * MIN, quietMs: 15 * MIN };
  board.postNeed({ id: "n1", poster: "Ayla", items, activity: "woodcutting", to: ["Theo"], bounds });
  board.whispered("n1", ["Theo"]);
  board.takeNeed("n1", "Theo");
  const help: HelpHost = {
    board, self: "Theo", facts: new GameFacts(runtime, () => undefined), bounds,
    members: () => ["Ayla"], bandOf: () => "neutral", tastesOf: () => undefined,
  };
  const relations = new AgentRelations({
    persona: testPersona({ username: "Theo" }), mind: scriptedMind().mind, runtime, body: {} as Body, takeHandoff: () => {}, isAgent: () => true, lacks: () => [], shortOfObjective: () => [],
    journal: () => {}, log: () => {}, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, ...(trades !== undefined && { board: trades }),
  });
  const tradeGives: [string, string, number][] = [];
  // Without a trade board the gives are only heard; with one they count in the book, as in the game.
  const counted = relations.gaveOutside.bind(relations);
  relations.gaveOutside = (...gift) => { if (gift[2] > 0) tradeGives.push([gift[0], gift[1], gift[2]]); if (trades !== undefined) counted(...gift); };
  const stop = new AbortController();
  const { runner } = stepRunnerFor(runtime, testPersona({ username: "Theo" }), undefined, undefined, { help, relations, runSignal: () => stop.signal }, options);
  // With a trade board the step is one of its own goal, not of the errand.
  const work = newWork({ text: "fetch for Ayla", requester: null, purpose: "woodcutting", ...(trades === undefined && { needErrand: { needId: "n1", poster: "Ayla", items } }) });
  const send = async (step: Step, of: Work = work) => {
    const snapshot = await runtime.status();
    const run = await runner.runChosenStep(of, decision(step), snapshot);
    await runner.recordStep(of, decision(step), run, snapshot);
    return run.result;
  };
  /** An errand's work for Ayla's need, beside `work` where that one is of its own goal. */
  const errand = () => newWork({ text: "fetch for Ayla", requester: null, purpose: "woodcutting", needErrand: { needId: "n1", poster: "Ayla", items } });
  /** The next drop_item tosses `dropped` of the carried logs, of which the recipient picks up `took`; `others` picked up the rest. */
  const toss = (dropped: number, took: number, others?: readonly string[]) => {
    runtime.dropOutcomes.push({
      status: "succeeded", error: null, dropped: [{ item: LOG, dropped }], recipient: { collected: took >= dropped, collectedCount: took, position: ayla.position, ...(others !== undefined && { takenByOthers: others }) },
      effect: () => { runtime.snapshot = { ...runtime.snapshot, inventory: runtime.snapshot.inventory.map((stack) => stack.name === LOG ? { ...stack, count: stack.count - dropped } : stack).filter((stack) => stack.count > 0) }; },
    });
  };
  /** Runs `before` as each drop_item is submitted. */
  const onGive = (before: () => Promise<void> | void) => {
    const submit = runtime.submit.bind(runtime);
    runtime.submit = async (tool, input) => { if (tool === "drop_item") await before(); return submit(tool, input); };
  };
  const need = () => board.needOf("n1");
  return { clock, runtime, board, help, ayla, work, send, errand, toss, onGive, need, helped, stop, tradeGives, runner, relations, goodsRows };
}
