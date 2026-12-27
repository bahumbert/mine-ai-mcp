// Two characters who trade while out of each other's sight: Finn owes Ayla 8 bread, Ayla 4 logs, and her chests take his side.
import { Body } from "../body.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { AgentRelations } from "./agent-relations.ts";
import { TradeBoard } from "./board.ts";
import type { Handoff } from "./handoff.ts";
import type { ItemCount } from "./types.ts";

export type Chest = FakeRuntime["containers"][number];
type Moved = { item_name: string; count: number }[];

export const bread: ItemCount[] = [{ item: "bread", count: 8 }];
export const logs: ItemCount[] = [{ item: "oak_log", count: 4 }];
export const chestAt = (x: number, more: Partial<Chest> = {}): Chest => ({ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [], ...more });

/** A character whose `use_container` moves items between its bag and nothing. */
export function character(name: string, partner: string, board: TradeBoard, bag: ItemCount[]) {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const clock = { now: 1_000_000 };
  const setPartner = (position: Position | null): void => { runtime.snapshot = { ...runtime.snapshot, players: [{ username: partner, position }] }; };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory: bag.map(({ item, count }) => ({ name: item, count })) };
  setPartner({ x: 2, y: 64, z: 0 });
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as Moved) runtime.addItem(item, input.operation === "deposit" ? -count : count);
  };
  const handoffs: Handoff[] = [];
  const lines: string[] = [];
  const relations = new AgentRelations({
    persona: { ...testPersona(), username: name }, mind: scriptedMind().mind, runtime, body: new Body(runtime, () => undefined), takeHandoff: (h) => void handoffs.push(h), isAgent: () => true, lacks: () => [], shortOfObjective: () => [],
    journal: () => undefined, log: (line) => lines.push(line), board, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, monotonic: () => clock.now,
  });
  const context = (signal = new AbortController().signal): SkillContext => ({ runtime, body: new Body(runtime, () => undefined), signal, self: name });
  const calls = (tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
  const trade = () => relations.book.trades().at(-1)!;
  const tick = () => relations.trades.tick(runtime.snapshot, new Set(), new AbortController().signal);
  return { relations, runtime, handoffs, lines, context, calls, trade, tick, setPartner, clock };
}

/** Finn agreed to give 8 bread first for Ayla's 4 logs, then she walked `aylaAt` away, out of sight; `chests` are hers. */
export async function walkedOff(chests: Chest[], o: { readonly aylaAt?: Position; readonly give?: ItemCount[] } = {}) {
  const board = new TradeBoard();
  const finn = character("Finn", "Ayla", board, bread);
  const ayla = character("Ayla", "Finn", board, logs);
  const side = o.give ?? bread;
  await finn.relations.trades.onDecision({ action: "propose", give: side, get: logs, first: "me" }, "Ayla", finn.runtime.snapshot);
  await ayla.relations.trades.onDecision({ action: "accept", give: logs, get: side, first: "them" }, "Finn", ayla.runtime.snapshot);
  await finn.relations.trades.settled();
  finn.setPartner(null);
  ayla.setPartner(null);
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, position: o.aylaAt ?? { x: 90, y: 64, z: 0 } };
  ayla.runtime.containers = chests;
  const give = finn.handoffs.find((h) => h.kind === "give")!;
  /** Finn's give; `more` adds to the step's context (the chest board). */
  const run = async (signal?: AbortSignal, more: Partial<SkillContext> = {}) => {
    const end = await finn.relations.runHandoff(give, { ...finn.context(signal), ...more });
    await ayla.relations.trades.settled();
    return end;
  };
  return { finn, ayla, run };
}
