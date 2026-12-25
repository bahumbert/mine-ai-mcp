// Helpers shared by the trade tests of this folder: a trading runtime, Theo's offer, an agent whose order rolls are scripted.
import type { Agent, AgentOptions } from "../agent.ts";
import type { BrainEvent } from "../brain-log.ts";
import { memoryNote, recall } from "../memory.ts";
import type { Persona, Preferences } from "../persona.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { TradeBoard } from "../relations/board.ts";
import { newRelation } from "../relations/record.ts";
import { standsAsTemporary } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime, testPersona, until } from "../testing.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { agentFor, clockUntil, noChanceTalkSettings, others, say, talkOptions } from "./agent-fixtures.test.ts";

export const MIN = 60_000;

type ShareInside = { startedAt: number; memory: { times: { activity: string; purpose: string; ended: string; minutes: number }[] } };
/** The agent has been up `sinceStart` minutes and spent `minutes` of them on trading steps that ended `endedAgo` minutes ago. */
export function tradedFor(agent: Agent, sinceStart: number, minutes: number, endedAgo = 0): void {
  const inside = agent as unknown as ShareInside;
  inside.startedAt = Date.now() - sinceStart * MIN;
  inside.memory.times.push({ activity: "trading", purpose: "trading", ended: new Date(Date.now() - endedAgo * MIN).toISOString(), minutes });
}
export const ACCEPT = { spoken_to: ["Ayla"], asks: "", language: "English", say: "Deal.", route: "talk", request: "", trade: { action: "accept", give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: 5 }], first: "me" } };

/**
 * A runtime with Theo two blocks away and 10 bread carried, for the trade tests. It is armed: with no weapon no trade is
 * put beside the need for one.
 */
export function tradingRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 10 }], players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }], combat: ARMED };
  return runtime;
}

export const ARMED = { melee: "stone_sword", bow: null, arrows: 0, shield: null };

/** Where the small home of {@link smallHomeNote} has its door. */
export const HOME_DOOR = { x: 0, y: 64, z: 2 };

/**
 * The memory note of a small home of the bot's own at {@link HOME_DOOR}, recalled at start: with no door hung, or
 * (`signed`) with its door hung and its sign claimed.
 */
export function smallHomeNote({ signed = false } = {}) {
  const claim = { position: { x: 0, y: 64, z: 1 }, facing: "north" as const, attach: "ground" as const, placed: true };
  const house = { ...UNHUNG_HOME, ...(signed && { materials: {}, hung: true, claim }) };
  return memoryNote({ kind: "home", home: { name: "home", door: HOME_DOOR, facing: "north", dimension: "overworld", min: { x: -2, y: 64, z: 2 }, max: { x: 2, y: 67, z: 6 }, house } });
}

const UNHUNG_HOME = { template: "small-home-europe", family: "europe", door: HOME_DOOR, facing: "north" as const, materials: { wall: "dirt", roof: "dirt" }, starter: true };

/** The home of {@link smallHomeNote} as it stands with no door: walls and roof full, the doorway open. */
export function standingSmallHome(runtime: FakeRuntime): void {
  standsAsTemporary(runtime, UNHUNG_HOME);
  for (const y of [HOME_DOOR.y, HOME_DOOR.y + 1]) runtime.world.set(`${HOME_DOOR.x},${y},${HOME_DOOR.z}`, "air");
}

/**
 * Shuts the bot in the small home of {@link smallHomeNote}: it stands inside, both doorway cells filled, and a dig
 * clears its cell. The answer fills the doorway again.
 */
export function shutInSmallHome(runtime: FakeRuntime): () => void {
  const close = () => { for (const y of [64, 65]) runtime.world.set(`0,${y},${HOME_DOOR.z}`, "dirt"); };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: HOME_DOOR.z + 1.5 } };
  runtime.succeedEffects.raw_action = (input) => { if (input.operation === "dig") runtime.world.set(`${Number(input.x)},${Number(input.y)},${Number(input.z)}`, "air"); };
  close();
  return close;
}

/** A relation note of each `name` as a bot it has talked with, for `runtime.notes`: recalled at start. */
export const acquaintanceNotes = (...names: string[]) => names.map((name) => memoryNote({ kind: "relation", relation: { ...newRelation(name, Date.now(), 0), talkedAt: Date.now() } }));

/** The `call`th goal input, once it is asked. */
export async function goalCall(clock: FakeClock, planner: { readonly requests: readonly unknown[] }, call = 1): Promise<string> {
  await clockUntil(clock, () => planner.requests.length >= call, 90_000);
  return JSON.stringify(planner.requests[call - 1]);
}

/** The relation notes of the runtime, newest first, read back the way a restart does. */
export function savedRelations(runtime: FakeRuntime) {
  return recall(runtime.notes.map((note) => note.context).reverse(), { places: 8, lately: 5, farms: 4, times: 3 }).relations;
}

/** The objectives the agent took on, as `<requester or own>: <text>`, from its journal. */
export const takenObjectives = (events: BrainEvent[]): string[] => events.flatMap((event) => (event.kind === "objective" && event.event === "taken" ? [`${event.requester ?? "own"}: ${event.text}`] : []));

/** How each objective whose text starts "ask " ended, as `<outcome>: <detail>`, from the agent's journal. */
export const tradeFinished = (events: BrainEvent[]): string[] => events.flatMap((event) => (event.kind === "objective" && event.event === "finished" && event.text.startsWith("ask ") ? [`${event.outcome}: ${event.detail}`] : []));

/** An agent whose first impression of everyone is `rated` and whose rolls on an order come out as `rolls` in turn (the last one repeats); `rolled.count` is how often it was asked. */
export function moodyAgent(t: Parameters<typeof agentFor>[0], runtime: FakeRuntime, rated: number, rolls: number | number[], persona: Partial<Persona> = {}, options: Partial<AgentOptions> = {}) {
  const logs: string[] = [];
  const events: BrainEvent[] = [];
  const rolled = { count: 0 };
  const scripted = [rolls].flat();
  const { settings } = testPersona();
  const settingsRated = { ...settings, relations: { ...settings.relations, temperament: { ...settings.relations.temperament, firstImpression: rated } } };
  const built = agentFor(t, runtime, { settings: settingsRated, ...persona }, { obeyRandom: () => scripted[Math.min(rolled.count++, scripted.length - 1)]!, log: (line) => logs.push(line), journal: (event) => events.push(event), ...options });
  return { ...built, logs, events, rolled };
}

export const GIVE_STEPS = [{ step: { skill: "give_item", player: "Theo", item: "bread", count: 5 } }, { done: "Theo has the bread" }] as const;
/** Preferences make the chat tier answer `work` (`LlmMind` keeps it only then): the reading an order is let through a trade on. */
export const PREFS: Preferences = { loves: ["farming"], likes: ["building"], dislikes: ["mob_combat"], hates: ["mining"] };
export const THEO_OFFER = { id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 5 }], get: [{ item: "bread", count: 5 }], first: "me" as const, postedAt: 1 };

// Spec 2026-11-08-trading-p2-fixes D1-D2 (plan Task 1.2): an order the model read as an activity is taken during a trade; a give inside it is guarded at its step.
export const BUILD_ORDER = { say: "On it.", route: "act", request: "build a small shelter right here first", work: "building" };

/** Ayla with preferences (so the chat tier's `work` is kept) over a runtime with Theo near; Theo's offer is on the board unless `offer` is false. */
export function duringTrade(t: Parameters<typeof agentFor>[0], o: { readonly rated?: number; readonly roll?: number; readonly offer?: boolean; readonly goal?: string } = {}) {
  const runtime = tradingRuntime();
  const board = new TradeBoard();
  if (o.offer !== false) board.post(THEO_OFFER);
  return { runtime, board, ...moodyAgent(t, runtime, o.rated ?? 0, o.roll ?? 0, { preferences: PREFS, ...(o.goal !== undefined && { goal: o.goal }) }, { tradeBoard: board }) };
}

export const ACCEPT_THEO = { ...ACCEPT, spoken_to: ["Ayla"], say: "Deal!", trade: { ...ACCEPT.trade, first: "them" } };

/** Ayla with the trade of `ACCEPT_THEO` agreed (Theo pays first, so only a wait stands on the stack); the id of that trade. */
export async function withAgreedTrade(t: Parameters<typeof agentFor>[0]) {
  const runtime = tradingRuntime();
  const built = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  built.chat.reply(ACCEPT_THEO);
  await built.agent.handle(say("Theo", "Ayla, take the deal"));
  await until(() => savedRelations(runtime)[0]?.trades[0]?.state === "agreed");
  const relations = (built.agent as unknown as { relations: AgentRelations }).relations;
  return { runtime, ...built, relations, id: relations.book.trades()[0]!.id };
}

/** Ayla (bread, Theo 2 blocks away) whose own `get_items` for 3 iron_ingot ends failed: the goal tier is asked again with trading in reach. */
export async function failedIronObjective(t: Parameters<typeof agentFor>[0], extra: Partial<AgentOptions> = {}, theoX = 30, nearby: FakeRuntime["snapshot"]["players"] = []) {
  // No chance opening takes the talk before the routine does.
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: theoX, y: 64, z: 0 } }, ...nearby] };
  runtime.durations.navigate = 5;
  const events: BrainEvent[] = [];
  const built = agentFor(t, runtime, { goal: "Forge an iron kit.", settings: noChanceTalkSettings() }, talkOptions({ journal: (event) => events.push(event), otherAgents: others("Theo"), random: () => 0, ...extra }));
  built.planner.reply({ objective: "get 3 iron_ingot" });
  built.action.reply({ step: { skill: "get_items", items: [{ item: "iron_ingot", count: 3 }] } }, { give_up: "no iron anywhere near" });
  return { runtime, events, ...built };
}

/** A runtime with Vex (another agent) `x` blocks away and Theo (a player) 200 away; the log lines of the agent. */
export function chatFromFarAgent(t: Parameters<typeof agentFor>[0], vexX: number) {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: { x: vexX, y: 64, z: 0 } }, { username: "Theo", position: { x: 200, y: 64, z: 0 } }] };
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  return { runtime, events, logs, ...agentFor(t, runtime, { preferences: PREFS, settings: noChanceTalkSettings() }, talkOptions({ journal: (event) => events.push(event), log: (line) => logs.push(line) })) };
}
export const ORDER = { spoken_to: ["Ayla"], asks: "", language: "English", say: "On my way.", route: "act", request: "bring 5 iron_ingot to Vex", work: "trading" };

/** The trade as the agent holds it now (the note save waits behind a running foreground action, the book does not). */
export const heldTrade = (agent: Agent) => (agent as unknown as { relations: AgentRelations }).relations.book.trades().at(-1);
