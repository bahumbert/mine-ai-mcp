// Helpers shared by the village controller tests: each bot is a controller of its own over its own fake runtime, on one
// shared board.
import assert from "node:assert/strict";
import type { AgentOptions } from "../agent.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { Memory } from "../memory.ts";
import type { ChatDecision, HomeRecord, KnownPlace } from "../mind.ts";
import type { Preferences } from "../persona.ts";
import type { BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import type { SignClaimFact } from "../runtime-signs.ts";
import type { UnfinishedHouse } from "../skills.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { plotBox, type PlotKind } from "../../../src/world/plots.ts";
import { VillageBoard } from "./board.ts";
import { VillageController } from "./controller.ts";
import type { NeedDraft } from "./need.ts";
import type { NeedJournalEvent, VoteJournalEvent } from "./notes.ts";
import type { EndedWarehouse, FreeHouseNote, FreeHouses, WarehouseNote } from "./places-note.ts";
import type { LandCard } from "./card.ts";

export const DIM = "minecraft:overworld";
export const AYLA_DOOR: Position = { x: 0, y: 64, z: 0 };
export const DIRK_DOOR: Position = { x: 100, y: 64, z: 0 };
export const MINUTE = 60_000;

/** A card of `owner` in the overworld with no home, no houses and no plots, with the fields given. */
export function cardOf(owner: string, fields: Partial<LandCard> = {}): LandCard {
  return { owner, dimension: DIM, door: null, temporary: false, houses: [], plots: [], ...fields };
}
type VillageEvent = Extract<BrainEvent, { kind: "village"; partner: string }>;

/** A need of `poster` for 4 spruce logs, asked of `to`, with the bounds of the relation settings' defaults. */
export const needOf = (poster: string, to: readonly string[]): NeedDraft => ({
  id: "need-1", poster, items: [{ item: "spruce_log", count: 4 }], activity: "woodcutting", to, bounds: { answerMs: 2 * MINUTE, startMs: 10 * MINUTE, quietMs: 15 * MINUTE },
});

/** A signed home of the small house at `door`; `materials` with a role makes it a temporary house. */
export function homeAt(door: Position, materials: HomeRecord["house"]["materials"] = {}): HomeRecord {
  const box = plotBox("home", door);
  return { name: "house", door, facing: "south", dimension: DIM, min: box.min, max: box.max, house: { size: "small", style: "medieval", door, facing: "south", materials, claim: { position: door, facing: "south", attach: "ground", placed: true } } };
}

/** The claim of `owner`'s house with its door at `door`: a box of the house as built, as its sign gives it. */
export function claimAt(owner: string, door: Position): SignClaimFact {
  return { owner, kind: "structure", pending: false, dimension: DIM, min: { x: door.x - 2, y: door.y, z: door.z - 1 }, max: { x: door.x + 2, y: door.y + 3, z: door.z + 3 }, sign: door, lines: [], door };
}

/** A stored row for a plot of `kind` at `centre` (box from the rule), owned by `owner`; `village` marks a row written for a member. */
export function plotRow(regionId: number, kind: PlotKind, centre: Position, owner: string, extra: { readonly village?: true } = {}): ProtectedArea {
  const box = plotBox(kind, centre);
  return { regionId, label: kind, owner, min: box.min, max: box.max, plot: { kind, centre }, landId: 1, dimension: "overworld", ...extra };
}

/** The world of a test: the bots' names in board order, the board on a manual clock, and the wall time. */
export class World {
  time = 1_000_000;
  wall = Date.parse("2026-12-24T12:00:00Z");
  readonly lines: string[] = [];
  readonly board: VillageBoard;
  /** The names the player took off the bots playing: off the board and out of every bot's list of the others. */
  readonly removed = new Set<string>();
  /** `clock`: a fake clock that moves the monotonic time of the board and the bots; without one, `time` is that time. */
  constructor(readonly names: readonly string[], private readonly clock?: { now(): number }) {
    this.board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => this.now(), wallNow: () => this.wall, log: (line) => this.lines.push(line) });
  }

  /** The monotonic time of the board and the bots. */
  now(): number {
    return this.clock?.now() ?? this.time;
  }

  /** A remove in the launcher, as the roster does it: the bot leaves the board and the others' lists. */
  remove(name: string): void {
    this.board.leave(name);
    this.removed.add(name);
  }
}

interface Spec {
  /** Its signed home's door; absent: it has no home. */
  readonly door?: Position;
  readonly home?: HomeRecord;
  /** How it rates the others (by name); 0 when not listed. */
  readonly rates?: Readonly<Record<string, number>>;
  /** Plot rows of its own besides the home: farm or pen at a centre. */
  readonly plots?: readonly { readonly kind: PlotKind; readonly centre: Position }[];
  /** Its persona's preference lists; absent: it has none. */
  readonly tastes?: Preferences;
}

/** One bot: a controller over its own fake runtime, the memory it keeps beside, and what it wrote. */
export function villager(world: World, name: string, spec: Spec = {}) {
  const runtime = new FakeRuntime();
  runtime.botName = name;
  runtime.snapshot = { ...runtime.snapshot, players: world.names.filter((other) => other !== name).map((username) => ({ username, position: { x: 3, y: 64, z: 3 } })) };
  const door = spec.door ?? spec.home?.door;
  if (door !== undefined) runtime.seedLand({ home: door, owner: name });
  runtime.areas.push(...(spec.plots ?? []).map((plot, index) => plotRow(100 + index, plot.kind, plot.centre, name)));
  const notes: Memory[] = [];
  const told: string[] = [];
  const events: VillageEvent[] = [];
  /** The need lines of the bot's journal (the poster's own, from the board's calls to its peer). */
  const needs: NeedJournalEvent[] = [];
  /** The warehouses and free houses the bot built, the free house it claimed, the stores it made in a warehouse and the warehouses it dropped, from its journal. */
  const built: Extract<BrainEvent, { kind: "village"; event: "warehouse_built" | "stored_warehouse" | "free_built" | "claimed" | "warehouse_dropped" }>[] = [];
  /** The vote lines of its journal (the asker's own, spec S4 D9). */
  const hauls: Extract<BrainEvent, { kind: "village"; event: "hauled" | "old_land_released" }>[] = [];
  const votes: VoteJournalEvent[] = [];
  const logs: string[] = [];
  /** The gifts it scored, each with its giver and why. */
  const gifted: [string, string][] = [];
  /** The goods it was told reached it from a member, each with that member: they pay its requests to them. */
  const paid: [string, readonly string[]][] = [];
  const memory = {
    areas: [...runtime.areas],
    claims: [] as Awaited<ReturnType<FakeRuntime["signClaims"]>>[number][],
    home: spec.home ?? (spec.door === undefined ? null : homeAt(spec.door)),
    places: [] as KnownPlace[],
    villagePlaces: null as WarehouseNote | null,
    villageWarehouseEnded: [] as readonly EndedWarehouse[],
    villageFree: { houses: [], ended: [] } as FreeHouses,
    villageClaim: null as FreeHouseNote | null,
    building: { unfinished: null as UnfinishedHouse | null },
    memorize: async (memory: Memory) => { notes.push(memory); return true; },
    rememberOwnOutcome: (line: string) => { told.push(line); },
  };
  const controller = new VillageController({
    self: name, settings: testPersona().settings.relations, board: world.board, runtime, memory, tastes: spec.tastes,
    rating: (other) => spec.rates?.[other] ?? 0, otherAgents: () => world.names.filter((other) => other !== name && !world.removed.has(other)),
    journal: (event) => { if (event.event === "hauled" || event.event === "old_land_released") hauls.push(event); else if ("partner" in event) events.push(event); else if (event.event === "warehouse_built" || event.event === "stored_warehouse" || event.event === "free_built" || event.event === "claimed" || event.event === "warehouse_dropped") built.push(event); else if ("activity" in event) needs.push(event); else if ("id" in event) votes.push(event); },
    log: (line) => logs.push(line), wallNow: () => world.wall, now: () => world.now(),
    gifted: (partner, why) => gifted.push([partner, why]), paid: (partner, items) => paid.push([partner, items]),
  });
  const snapshot = (): BotSnapshot => runtime.snapshot;
  const note = () => controller.note();
  const villageRows = (): ProtectedArea[] => memory.areas.filter((area) => area.village === true);
  return { name, controller, runtime, memory, notes, told, events, needs, built, votes, logs, gifted, paid, snapshot, note, villageRows };
}

export type Villager = ReturnType<typeof villager>;

export const talk = (village: ChatDecision["village"], say = "Let us do that."): ChatDecision => ({ say, route: "talk", request: "", ...(village !== undefined && { village }) });
export const journaled = (bot: Villager): string[] => bot.events.map((event) => event.event);

/** The vote `asker` has open; a test whose act opened none fails here. */
export function openVoteOf(world: World, asker: string) {
  const vote = world.board.votes.openVoteOf(asker);
  assert.ok(vote, `${asker} has an open vote`);
  return vote;
}

/** Each voter named says yes (true) or no to the vote `id`. */
export function answers(world: World, id: string, said: Readonly<Record<string, boolean>>): void {
  for (const [voter, yes] of Object.entries(said)) world.board.votes.answerVote(id, voter, yes, world.time);
}

/** The lines the bot sent, each with whom it was whispered to. */
export const whispers = (bot: Villager) => bot.runtime.submitted.flatMap((sent) => sent.tool === "send_message" ? [sent.input] : []);

/** `players` are in the game at `bot`'s next status, beside the other bots of `world`. */
export function lists(world: World, bot: ReturnType<typeof villager>, ...players: readonly string[]): void {
  const names = [...world.names.filter((name) => name !== bot.name), ...players];
  bot.runtime.snapshot = { ...bot.runtime.snapshot, players: names.map((username) => ({ username, position: { x: 3, y: 64, z: 3 } })) };
}

/** Ayla and Dirk, best friends at 70, each with a signed home. */
export function friends(o: { readonly ayla?: Spec; readonly dirk?: Spec } = {}) {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 }, ...o.ayla });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR, rates: { Ayla: 70 }, ...o.dirk });
  return { world, ayla, dirk };
}

/** Where {@link warehouseMember}'s warehouse has its door: south of Ayla's home. */
export const WAREHOUSE_DOOR: Position = { x: 0, y: 64, z: 17 };

/** Ayla, a member of Theo's village, who built the warehouse at {@link WAREHOUSE_DOOR} (a medieval small house), ready unless told not. */
export function warehouseMember(options: { readonly ready?: boolean; readonly dimension?: string } = {}) {
  const world = new World(["Ayla", "Theo"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  const row = plotRow(50, "home", { x: 21, y: 64, z: 0 }, "Theo", { village: true });
  ayla.memory.areas.push(row);
  ayla.runtime.areas.push(row);
  ayla.runtime.itemFamilies = { storage: ["chest", "barrel"] };
  ayla.controller.warehouse.reserved({ builder: "Ayla", door: WAREHOUSE_DOOR, facing: "south", ...plotBox("warehouse", WAREHOUSE_DOOR), template: "medieval-small", ready: false, stock: [] }, options.dimension ?? DIM);
  if (options.ready !== false) ayla.controller.warehouse.built(WAREHOUSE_DOOR);
  return { world, ayla };
}

/** {@link warehouseMember}'s Ayla with her persona and memory, carrying `inventory`, `chest` the chest her game crafts. */
export function carryingMember(inventory: BotSnapshot["inventory"], mind: AgentOptions["mind"]) {
  const { ayla } = warehouseMember();
  const persona = { ...testPersona(), username: "Ayla" };
  const { runtime } = ayla;
  runtime.snapshot = { ...runtime.snapshot, dimension: DIM, inventory, chestItem: "chest" };
  const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {} };
  const memory = new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING));
  memory.areas.push(...ayla.memory.areas);
  memory.home = ayla.memory.home;
  return { ayla, persona, runtime, options, memory };
}

/** Ayla proposes to Dirk (her line is told with its card, as the agent does), Dirk sees the offer. */
export function proposed(world: World, ayla: Villager, dirk: Villager, mover: "me" | "them" = "them") {
  const said = ayla.controller.talk.speaking(talk({ action: "propose", mover }), "Dirk", undefined, ayla.snapshot());
  ayla.controller.told(["Dirk"]);
  const offer = world.board.offerBetween("Ayla", "Dirk");
  const seen = dirk.controller.talk.chatInput("Ayla", dirk.snapshot());
  return { said, offer, seen };
}

/** Ayla proposes, Dirk accepts: with `mover: "them"` Dirk moves beside Ayla. */
export async function agreed(world: World, ayla: Villager, dirk: Villager, mover: "me" | "them" = "them") {
  const { seen } = proposed(world, ayla, dirk, mover);
  await dirk.controller.talk.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, dirk.snapshot());
}
