// Two bots of one brain on one trade board, each with its own fake runtime: the rig of the hand-off and pay-back clock tests (no test here).
import { Body } from "../body.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import type { Position } from "../runtime-client.ts";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { AgentRelations } from "./agent-relations.ts";
import { TradeBoard } from "./board.ts";
import type { Handoff } from "./handoff.ts";
import type { ItemCount, RelationEvent, Trade, TradeEvent } from "./types.ts";
import type { VillageBoard } from "../village/board.ts";

export interface Walker {
  readonly name: string;
  readonly runtime: FakeRuntime;
  readonly relations: AgentRelations;
  readonly handoffs: Handoff[];
  readonly journal: (TradeEvent | RelationEvent)[];
  readonly log: string[];
}

export const spotAt = (x: number): Position => ({ x, y: 64, z: 0 });
export const tradeOf = (w: Walker): Trade => w.relations.book.records().flatMap((r) => r.trades).at(-1)!;
export const look = (w: Walker) => w.relations.trades.tick(w.runtime.snapshot, new Set(), new AbortController().signal);
export const contextOf = (w: Walker, signal = new AbortController().signal): SkillContext => ({ runtime: w.runtime, body: new Body(w.runtime, () => undefined), signal });
export const handoffOf = (w: Walker, kind: Handoff["kind"]): Handoff => w.handoffs.findLast((h) => h.kind === kind)!;
export const BREAD = [{ item: "bread", count: 5 }];
export const IRON = [{ item: "iron_ingot", count: 5 }];

/** Ayla (bread) and Theo (iron) on one board, in view of each other within `view` blocks; `localized`: neither walks to the other. */
export function pair(o: { readonly view?: number; readonly localized?: boolean; readonly village?: VillageBoard; readonly persona?: (named: { username: string }) => ReturnType<typeof testPersona> } = {}) {
  const board = new TradeBoard();
  const make = (name: string, inventory: ItemCount[], x: number, other: () => Position): Walker => {
    const runtime = new FakeRuntime();
    runtime.walkOnNavigate = true;
    runtime.snapshot = { ...runtime.snapshot, position: spotAt(x), inventory: inventory.map((s) => ({ name: s.item, count: s.count })) };
    const handoffs: Handoff[] = [];
    const journal: (TradeEvent | RelationEvent)[] = [];
    const log: string[] = [];
    const relations = new AgentRelations({
      persona: (o.persona ?? testPersona)({ username: name }), mind: scriptedMind().mind, runtime, body: new Body(runtime, () => undefined), takeHandoff: (h) => handoffs.push(h),
      isAgent: () => true, lacks: () => [], shortOfObjective: () => [], journal: (e) => journal.push(e), log: (line) => log.push(line), board, hearingRange: 32,
      localized: o.localized === true, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, told: other,
      ...(o.village !== undefined && { villageBoard: o.village }),
    });
    return { name, runtime, relations, handoffs, journal, log };
  };
  const ayla: Walker = make("Ayla", BREAD, 0, () => theo.runtime.snapshot.position);
  const theo: Walker = make("Theo", IRON, 2, () => ayla.runtime.snapshot.position);
  const see = (w: Walker, other: Walker): void => {
    const at = other.runtime.snapshot.position;
    w.runtime.snapshot = { ...w.runtime.snapshot, players: [{ username: other.name, position: Math.abs(w.runtime.snapshot.position.x - at.x) <= (o.view ?? 64) ? at : null }] };
  };
  const sync = (): void => { see(ayla, theo); see(theo, ayla); };
  const move = (w: Walker, x: number): void => { w.runtime.snapshot = { ...w.runtime.snapshot, position: spotAt(x) }; sync(); };
  sync();
  /** Ayla's bot started again: her records, on the same board. */
  const restart = (): Walker => {
    const back = make("Ayla", [], 0, () => theo.runtime.snapshot.position);
    back.runtime.snapshot = ayla.runtime.snapshot;
    back.relations.load({ relations: ayla.relations.book.records(), skipped: 0 });
    return back;
  };
  return { board, ayla, theo, move, sync, restart };
}

/** Theo proposed iron for bread, Ayla (who gives first) accepted, both baselines read. */
export async function agreed(o: Parameters<typeof pair>[0] = {}) {
  const t = pair(o);
  await t.theo.relations.trades.onDecision({ action: "propose", give: IRON, get: BREAD, first: "them" }, "Ayla", t.theo.runtime.snapshot);
  await t.ayla.relations.trades.onDecision({ action: "accept", give: BREAD, get: IRON, first: "me" }, "Theo", t.ayla.runtime.snapshot);
  await t.theo.relations.trades.settled();
  await look(t.theo);
  await look(t.ayla);
  return t;
}

/** `count` of Ayla's bread reaches Theo: her give credits it, his tick counts the gain. */
export async function aylaPays(t: Awaited<ReturnType<typeof agreed>>, count = 5): Promise<void> {
  const id = tradeOf(t.ayla).id;
  t.ayla.runtime.addItem("bread", -count);
  t.theo.runtime.addItem("bread", count);
  await t.ayla.relations.trades.tookInHandoff(id, [{ item: "bread", count }]);
  if (count === 5) await t.ayla.relations.trades.handoffEnded(id, "done", "gave 5 bread to Theo");
  await look(t.theo);
  await look(t.ayla);
}

/** `minutes` pass on the clock, both controllers ticking every 30 s. */
export async function pass(clock: FakeClock, t: { readonly ayla: Walker; readonly theo: Walker }, minutes: number): Promise<void> {
  for (let i = 0; i < minutes * 2; i += 1) {
    await clock.advance(30_000);
    await look(t.theo);
    await look(t.ayla);
    await t.ayla.relations.trades.settled();
    await t.theo.relations.trades.settled();
  }
}

export const onMockedClock = (body: (clock: FakeClock) => Promise<void>) => async (): Promise<void> => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  await body(clock);
};
