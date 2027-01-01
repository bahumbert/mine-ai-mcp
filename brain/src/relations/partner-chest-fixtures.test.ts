// Two characters who trade while out of each other's sight: Finn owes Ayla 8 bread, Ayla 4 logs, and her chests take his side.
import { Body } from "../body.ts";
import type { Position } from "../runtime-client.ts";
import { type Chest as PlayedChest, granted, playChests } from "../skills/chest-fixtures.test.ts";
import type { SkillContext } from "../skills.ts";
import { chestBehind } from "../testing-containers.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { AgentRelations } from "./agent-relations.ts";
import { TradeBoard } from "./board.ts";
import type { Handoff } from "./handoff.ts";
import type { ItemCount } from "./types.ts";

export type Chest = FakeRuntime["containers"][number];

export const bread: ItemCount[] = [{ item: "bread", count: 8 }];
export const logs: ItemCount[] = [{ item: "oak_log", count: 4 }];
export const chestAt = (x: number, more: Partial<Chest> = {}): Chest => ({ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [], ...more });

/** The chests the characters of one test stand among: each as one of them knows it, holding that, then what was moved. */
interface ChestsBetween {
  readonly bots: { readonly name: string; readonly runtime: FakeRuntime }[];
  /** By the record a bot knows the chest by: a test that gives a bot a new record gives the chest new contents. */
  readonly stood: WeakMap<Chest, Pick<PlayedChest, "holds" | "slots">>;
}

const chestsBetween = (): ChestsBetween => ({ bots: [], stood: new WeakMap() });

/** The chest at `at` as `self` finds it: the other's where only the other knows it, so a put needs its grant; none where neither does. */
function chestFor({ bots, stood }: ChestsBetween, self: string, at: Position): PlayedChest | undefined {
  const known = bots.flatMap(({ name, runtime }) => runtime.containers.filter((one) => one.x === at.x && one.y === at.y && one.z === at.z).map((record) => ({ name, record })));
  const found = known.find(({ name }) => name === self) ?? known[0];
  if (found === undefined) return undefined;
  const chest = stood.get(found.record) ?? chestBehind(found.record);
  stood.set(found.record, chest);
  return { at, ...chest, ...(found.name !== self && { owner: found.name }) };
}

/** The grant rows follow the grants and revokes the runtime took, as its `chest_access` writes them. */
function writesGrants(runtime: FakeRuntime): void {
  const access = runtime.chestAccess.bind(runtime);
  runtime.chestAccess = async (request) => {
    const answer = await access(request);
    if (answer.status !== "succeeded" || request.operation === "report") return answer;
    const items = request.operation === "grant" ? request.items : [];
    granted(runtime, Object.fromEntries(items.map(({ item, count }) => [item, count])), request.kind ?? "take", request.owner);
    return answer;
  };
}

/** A character whose `use_container` plays the chests between the characters (the one rig, `skills/chest-fixtures.test.ts`). */
export function character(name: string, partner: string, board: TradeBoard, bag: ItemCount[], chests = chestsBetween()) {
  const runtime = new FakeRuntime();
  chests.bots.push({ name, runtime });
  playChests(runtime, (at) => chestFor(chests, name, at));
  writesGrants(runtime);
  runtime.simulateInventory = true;
  const clock = { now: 1_000_000 };
  const setPartner = (position: Position | null): void => { runtime.snapshot = { ...runtime.snapshot, players: [{ username: partner, position }] }; };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory: bag.map(({ item, count }) => ({ name: item, count })) };
  setPartner({ x: 2, y: 64, z: 0 });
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
  const between = chestsBetween();
  const finn = character("Finn", "Ayla", board, bread, between);
  const ayla = character("Ayla", "Finn", board, logs, between);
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
