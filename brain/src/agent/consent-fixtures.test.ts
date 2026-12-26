// Helpers shared by the consent and stock tests of this folder: an untrusting Ayla, her requesters, their orders, gives, chests and crafts.
import { pickUpItemsResultSchema } from "#src/actions/pick-up-items/contract.js";
import type { AgentOptions } from "../agent.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { Persona } from "../persona.ts";
import { FakeRuntime, testPersona, untrustingPersona, until } from "../testing.ts";
import { journaledAgent, say } from "./agent-fixtures.test.ts";

/** Server is trusted; Mia, Tom and Kev are not (no trusted list: only the names of the authority are trusted). */
export const UNTRUSTING: Persona = untrustingPersona({ authority: ["Server"] });
/** The same untrusting persona, with the default opinion of a stranger (the rating before any record) set to `defaultOpinion`. */
export function strangerRated(defaultOpinion: number, relations = true): Persona {
  const base = testPersona({ authority: ["Server"] });
  return untrustingPersona({ authority: ["Server"], settings: { ...base.settings, relations: { ...base.settings.relations, enabled: relations, temperament: { ...base.settings.relations.temperament, defaultOpinion } } } });
}
export const NOT_TRUSTED = /^\[NOT_TRUSTED\] /u;
export const DROP_ALL = { step: { skill: "drop_item", items: [{ item: "oak_log" }] } };
export const give = (count: number, player = "Mia") => ({ step: { skill: "give_item", player, item: "oak_log", count } });
export const PLAYERS = [["Mia", 2, 0], ["Tom", -2, 0], ["Kev", 0, 2], ["Server", 0, -2]].map(([username, x, z]) => ({ username: String(username), position: { x: Number(x), y: 64, z: Number(z) } }));

export const stepEvents = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "step" ? [event] : []));
export const finished = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "objective" && event.event === "finished" ? [event] : []));
/** The tosses at `player` (a give's `drop_item`), or the plain drops when no player is named. */
export const tosses = (runtime: FakeRuntime, player?: string) => runtime.submitted.filter((call) => call.tool === "drop_item" && call.input.to_player === player);
export const stockRows = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "relation" && event.scoreKind === "stock_given" ? [event] : []));

export function carrying(count: number, extra: FakeRuntime["snapshot"]["inventory"] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...(count > 0 ? [{ name: "oak_log", count }] : []), ...extra], players: PLAYERS };
  return runtime;
}

export function setLogs(runtime: FakeRuntime, count: number): void {
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory.filter((stack) => stack.name !== "oak_log"), ...(count > 0 ? [{ name: "oak_log", count }] : [])] };
}

export const logsHeld = (runtime: FakeRuntime): number => runtime.snapshot.inventory.filter((stack) => stack.name === "oak_log").reduce((sum, stack) => sum + stack.count, 0);

/** The next give's toss: `count` oak_log leave the bag, `taken` of them picked up; `then` runs after (a death). */
export function handsOver(runtime: FakeRuntime, count: number, taken = count, then: () => void = () => undefined): void {
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "oak_log", dropped: count }], recipient: { collected: taken > 0, collectedCount: taken }, effect: () => {
    setLogs(runtime, logsHeld(runtime) - count);
    then();
  } });
}

export type Fixture = ReturnType<typeof journaledAgent> & { readonly runtime: FakeRuntime };

export function ayla(t: Parameters<typeof journaledAgent>[0], runtime: FakeRuntime, persona: Partial<Persona> = UNTRUSTING, options: Partial<AgentOptions> = {}): Fixture {
  return { runtime, ...journaledAgent(t, runtime, persona, options) };
}

/** `requester` orders `request`, the model answers `steps`; resolves once the order ended and its end was narrated. */
export async function ordered(f: Fixture, requester: string, request: string, ...steps: object[]): Promise<void> {
  const ended = finished(f.events).length;
  const asked = f.chat.requests.length;
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request }, { say: "There." });
  f.action.reply(...steps);
  await f.agent.handle(say(requester, `Ayla, ${request}`));
  await until(() => finished(f.events).length > ended && f.chat.requests.length >= asked + 2);
}

export const GET20 = { step: { skill: "get_items", items: [{ item: "oak_log", count: 20 }] } };
/** A chest of her own with `count` of `item` in reach: the any-chest read answers one row, and a withdraw puts what it asks in the bag (as get-items-chests.test.ts). */
export function chestOf(runtime: FakeRuntime, count: number, item = "oak_log"): void {
  runtime.containers = [{ x: 10, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item, count }] }];
  runtime.queryBotData = async (sql) => {
    runtime.queries.push(sql);
    return sql.includes("observed_container_items") ? [[10, 64, 0, "chest", item, count]] : [];
  };
  runtime.succeedEffects.use_container = (input) => {
    if (input.operation !== "withdraw") return;
    for (const { item_name: item, count: asked } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, asked);
  };
}
/** A pickup receipt of `count` of one item (contract.ts; the fields recover_items reads); `observedAt` is the death id of the pile it visited (FakeRuntime's `death-N`). */
export const pickupOf = (item: string, count: number, observedAt = "death-1") => pickUpItemsResultSchema.parse({ status: "succeeded", pickup: { item: null, center: { x: 10, y: 64, z: 20 }, radius: 16, observed: 1, collected: 1, gainedByItem: { [item]: count }, emptySlots: 34,
  sightings: [{ id: 1, item, observedCount: count, position: { x: 10, y: 64, z: 20 }, outcome: "collected", takenBy: null }],
  recovery: { dimension: "overworld", position: { x: 10, y: 64, z: 20 }, observedAt, cause: null, wallAgeMs: 1_000 } } });

export const TABLE = [{ name: "crafting_table", count: 1 }];
/** Planks take one log for four: 12 planks need 3 logs. */
export function plankRecipe(runtime: FakeRuntime): void {
  runtime.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
}
export const planksGive = (count: number, player = "Mia") => ({ step: { skill: "give_item", player, item: "oak_planks", count } });
/** The next give of planks: `count` leave the bag, all of them picked up (the planks' twin of `handsOver`). */
export function plankHandsOver(runtime: FakeRuntime, count: number): void {
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "oak_planks", dropped: count }], recipient: { collected: true, collectedCount: count }, effect: () => runtime.addItem("oak_planks", -count) });
}
