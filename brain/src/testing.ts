import { sleepMs } from "./wall-timers.ts";
import { placeBuilt } from "./testing-build.ts";
import { countsOf, settleDefaultTransfer } from "./testing-containers.ts";
import { standingSign } from "./testing-signs.ts";
import { namesSeenWithin, placesOf } from "./testing-seen.ts";
import { TEMPLATES, templateFor, type Template } from "./building/templates.ts";
import { type KnowledgeRead } from "./runtime-client.ts";
import type { SurfaceArea } from "./runtime-types.ts";
import { fakeSurface } from "./test-support/fake-surface.ts";
import { BodyStopped } from "./runtime-stopped.ts";
import type { ChestAccess } from "./runtime-side-calls.ts";
import type { ExitThreat } from "./runtime-exit-threats.ts";
import type { AreaOutcome, AreaRequest, BotRuntime, BotSnapshot, CraftingNeeds, ForegroundState, ForegroundTool, HurtBy, ItemCount, PlayerMessage, PlotRequest, Position, RuntimeEvents, ProtectedArea, SmeltingKnowledge, BlockArea, BlockCell, DropSource, KnownContainer, MobSource, BlockKind, ToolClass, FoundBlock, SeenBlock, WaterShare, SignReading, SignClaimFact } from "./runtime-client.ts";
import { hurtsOf, type CombatEvent } from "./runtime-events.ts";
import { bareDimension } from "./land/plots.ts";
import { afterRemoval, boxAnswer, plotAnswer, refusalText,seededLand, villageOwnNameRefusal, type PlotRefusal, type SeededPlot } from "./testing-land.ts";
import type { MobWhereabouts, NameFacts } from "./gathering/mob-source.ts";
import { chunksAlong, firstUnseen } from "./bot-data-sql.ts";
import { nearestLandOf, seenBeyond, seenPlacesBeyond, waterShareAlong } from "./testing-places.ts";
import { UNKNOWN_BOX_KIND } from "./testing-block-facts.ts";
import { vanillaItemFamilies } from "./testing-item-families.ts";
import type { FightRecord } from "./fight-record.ts";
import { parseViewItemFamilyRequest } from "#src/actions/view-item-family/contract.ts";
import { parseViewProtectedRegionsRequest } from "#src/actions/view-protected-regions/contract.ts";
import { MAX_CELLS } from "#src/actions/view-blocks/contract.ts";
import { peerRegionsInput } from "./runtime-regions.ts";
import { NeighbourMarking } from "./village/neighbour-mark.ts";

export { vanillaItemFamilies, type PlotRefusal, type SeededPlot };
export { testPersona, untrustingPersona, ScriptedModel, scriptedMind, until, steppedClocks, movedClocks, tick, controlledModel, listenerCounted, testScoring, type ReplyCounts } from "./testing-model.ts";

/** A one-level recipe for the fake crafting planner: `makes` items per application. */
export interface FakeRecipe {
  readonly makes: number;
  readonly needs: readonly ItemCount[];
}

/** Blocks the fake world reports as not solid ground. torch, wall_torch, brown_mushroom: boundingBox `empty` in minecraft-data 1.21.4 `blocks.json` (checked by hand); the others as before. */
// wheat: boundingBox "empty" in minecraft-data 1.21.4 blocks.json (a crop has no collision, so a roof is never wheat).
const FAKE_NOT_SOLID = new Set(["air", "water", "lava", "short_grass", "dandelion", "torch", "wall_torch", "redstone_torch", "brown_mushroom", "wheat"]);

/** The light the fake's blocks give, from game data (minecraft-data 1.21.4 `blocks.json`, `emitLight`; redstone_torch 7 and its boundingBox `empty` read there too); others give none. */
const FAKE_EMIT_LIGHT: Readonly<Record<string, number>> = { torch: 14, wall_torch: 14, redstone_torch: 7, glowstone: 15, brown_mushroom: 1, lava: 15, fire: 15 };

/** Blocks the fake reports as falling when unsupported: sand and gravel fall, dirt and stone do not (`src/actions/view-blocks/view-blocks.test.ts` "kinds say whether a block is a full cube and whether it falls", on the runtime's own traits; contract check `tests/minecraft/contract/checks/block-classes-falling.ts`). */
const FAKE_FALLING = new Set(["sand", "gravel"]);

/** Drops of blocks that do not drop themselves, for the fake `collect_block`. */
const FAKE_DROPS: Readonly<Record<string, string>> = { stone: "cobblestone", short_grass: "wheat_seeds", fern: "wheat_seeds", iron_ore: "raw_iron" };

/** The runtime's default scaffold blocks (`DEFAULT_SCAFFOLD_BLOCKS`, `src/survival/policy/contract.ts:3-10`; the brain's tests keep their own copy of the list, so a change there is made in both). */
export const DEFAULT_SCAFFOLD_BLOCKS: readonly string[] = ["dirt", "cobblestone", "cobbled_deepslate", "netherrack", "basalt", "end_stone"];

/** The survival policy the runtime reports with its default scaffold blocks, for a test of the stages' scaffold check. */
export const DEFAULT_POLICY: NonNullable<BotSnapshot["policy"]> = { revision: "r1", digStraightDown: false, scaffoldBlocks: DEFAULT_SCAFFOLD_BLOCKS };

/** Exactly the blocks of a small medieval house: carrying them, the build skill gathers nothing. */
export const SMALL_MEDIEVAL_HOUSE: BotSnapshot["inventory"] = [
  { name: "spruce_stairs", count: 42 },
  { name: "oak_planks", count: 36 },
  { name: "oak_log", count: 24 },
  { name: "cobblestone", count: 16 },
  { name: "spruce_slab", count: 7 },
  { name: "glass_pane", count: 3 },
  { name: "oak_door", count: 1 },
];

/** The supervisor's final answer as the runtime gives it once the host must be restarted (`stopBody`'s default text). */
const STOPPED_TEXT = "[RUNTIME_STOPPED] the runtime will not be started again: 3 restarts in the last 600 s. Restart the host.";

/**
 * The small medieval house with its roof layers 3 higher, the gap left empty (a fixture: nothing is built from it, so the roof
 * may float): the same stages and bill as {@link SMALL_MEDIEVAL_HOUSE}, but its roof is out of the eye's reach from the door's
 * level, so the stand columns ask 5 blocks (8 above the ground) where the real roof, 5 above, asks none (plan
 * 2026-11-14-house-build-fixes-2 Task 2c). Under the id and the classic tag of the real one: a registry holding it in place of
 * the real house builds it for `build` by template and by size.
 */
export const MEDIEVAL_SMALL_HIGH_ROOF: Template = (() => {
  const real = templateFor("medieval-small")!;
  const roofFloor = Math.min(...real.blueprint.cells.filter((cell) => cell.role === "roof").map((cell) => cell.y));
  const raise = 3;
  const cells = real.blueprint.cells.map((cell) => (cell.y >= roofFloor ? { ...cell, y: cell.y + raise } : cell));
  return { ...real, blueprint: { ...real.blueprint, size: { ...real.blueprint.size, y: real.blueprint.size.y + raise }, cells } };
})();

/** The shipped templates with the small medieval house replaced by {@link MEDIEVAL_SMALL_HIGH_ROOF}: a `templates` registry for a test whose roof needs blocks to stand on. */
export const TEMPLATES_WITH_HIGH_ROOF: ReadonlyMap<string, Template> = new Map([...TEMPLATES, [MEDIEVAL_SMALL_HIGH_ROOF.id, MEDIEVAL_SMALL_HIGH_ROOF]]);

/** Test double for one bot: scripted durations, recorded calls, no Minecraft. */
export class FakeRuntime extends NeighbourMarking implements BotRuntime {
  fights: FightRecord[] = [];
  recentFights(): readonly FightRecord[] { return [...this.fights]; }
  async loadFights(_username: string): Promise<void> { this.answer(); }
  readonly combatEdits: { changes: Readonly<Record<string, unknown>>; revision: string; reason: string }[] = [];
  combatAnswer?: { error: string } | { throws: string };
  private heldCombat: { started: () => void; released: Promise<void> } | undefined;

  holdNextCombat(): { started: Promise<void>; release: () => void } {
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.heldCombat = { started: start, released };
    return { started, release };
  }

  async setCombatPolicy(changes: Readonly<Record<string, unknown>>, revision: string, reason: string): Promise<import("./combat-policy.ts").CombatEditOutcome> {
    this.combatEdits.push({ changes, revision, reason });
    const held = this.heldCombat;
    this.heldCombat = undefined;
    held?.started();
    if (held) await held.released;
    const answer = this.combatAnswer;
    this.combatAnswer = undefined;
    if (answer && "throws" in answer) throw new Error(answer.throws);
    if (answer) return { ok: false, revision: null, error: answer.error };
    if (this.snapshot.policy === null || this.snapshot.policy.revision !== revision) return { ok: false, revision: null, error: "Error: [POLICY_REVISION_STALE] Read the current survival policy before editing." };
    const leaves = Object.fromEntries(Object.entries(changes).flatMap(([key, value]) => key === "terrain" && value !== null && typeof value === "object" ? Object.entries(value).map(([field, entry]) => [`terrain.${field}`, entry]) : [[key, value]]));
    if (Object.keys(leaves).length === 0) return { ok: false, revision: null, error: "Error: [POLICY_EMPTY_CHANGE] The set names no fields." };
    const combatSet = { ...this.snapshot.policy.combatSet, ...leaves };
    const criticalHealth = combatSet.critical_health ?? this.snapshot.policy?.combatDefaults?.critical_health;
    this.editPolicy(revision, { combatSet, ...(typeof criticalHealth === "number" ? { criticalHealth } : {}) });
    return { ok: true, revision: `${revision}+`, error: null };
  }
  /** Registry members returned by item-family queries. */
  itemFamilies: Readonly<Record<string, readonly string[]>> = {};

  async itemFamily(family: string): Promise<readonly string[]> {
    parseViewItemFamilyRequest({ family }); // a name the tool does not take is refused, as by the runtime
    return this.itemFamilies[family] ?? [];
  }

  /** Scripted sign readings, keyed by cell; reads are recorded for callers' tests. */
  signs: readonly SignReading[] = [];
  readonly signReads: Position[] = [];
  async readSigns(at: Position | number): Promise<readonly SignReading[]> {
    // `read_signs` with no cell (`src/actions/read-signs/read-signs.ts`): the signs within that distance of the bot.
    if (typeof at === "number") {
      const here = this.snapshot.position;
      return this.signs.filter(({ position }) => Math.hypot(position.x - here.x, position.y - here.y, position.z - here.z) <= at);
    }
    this.signReads.push(at);
    return this.signs.filter(({ position }) => position.x === at.x && position.y === at.y && position.z === at.z);
  }
  /** Whether a succeeding `place_sign` reports the sign it stood (`placesSigns()`); the default reports no block. */
  private standsSigns = false;
  /**
   * A succeeding `place_sign` with a `sign_item` stands that sign at its cell: the reading holds its block (the sign item's
   * block, reported as the runtime reports the block at the cell, `src/actions/place-sign/place-sign.ts:57`), and one carried
   * sign of the item is taken. The game does not take it first: the client sees the sign's block, then the item gone (scene
   * `small-home-at-hand`, 9 runs at 20 and 9 at 10 ticks a second).
   */
  placesSigns(): void {
    this.standsSigns = true;
    this.succeedEffects.place_sign = (input) => {
      const stood = standingSign(this.signs, input);
      if (stood === null) return;
      this.signs = stood.signs;
      this.addItem(stood.item, -1);
    };
  }

  /** The cover report a foreground route leaves cover at, as the runtime sends it while `report_open_sky` is on (the shape the scenario `navigation/report-open-sky` reported: `.agent/knowledge/facts/navigation-and-boats.md`). */
  planCoverExit(at: Position): void {
    if (this.snapshot.policy?.reportOpenSky !== true) return;
    this.snapshot = { ...this.snapshot, coverExit: { at, plannedAt: "2026-11-09T00:00:00.000Z", reached: true } };
  }

  snapshot: BotSnapshot = {
    position: { x: 0, y: 64, z: 0 },
    dimension: "minecraft:overworld",
    health: 20,
    food: 20,
    inventory: [],
    foods: [],
    mobs: [],
    players: [],
    policy: null,
  };
  inbox: PlayerMessage[] = [];
  /** `hurt_by` events the next `readEvents` hands over. */
  hurtEvents: HurtBy[] = [];
  /** Deaths and fight ends the next `readEvents` hands over after those hits; a hit that comes later than one goes here too. */
  combatEvents: CombatEvent[] = [];
  /** Wait slices each tool stays pending before it succeeds. */
  durations: Partial<Record<ForegroundTool, number>> = {};
  /** Tools that settle as failed with this error. */
  failures: Partial<Record<ForegroundTool, string>> = {};
  /** Tools whose next call throws this error, as the client does when the runtime restarted under it. */
  throwNext: Partial<Record<ForegroundTool, string>> = {};
  /** The action result a failing tool settles with (e.g. a `build_structure` audit). */
  failureResults: Partial<Record<ForegroundTool, Readonly<Record<string, unknown>>>> = {};
  /** What each next `drop_item` settles with (the runtime's `drop.dropped` counts); none queued: a bare success. */
  dropOutcomes: { readonly status: "succeeded" | "partial" | "failed"; readonly error: string | null; readonly dropped: readonly { readonly item: string; readonly dropped: number }[]; readonly recipient?: { readonly collected: boolean; readonly collectedCount: number; readonly settled?: boolean; readonly takenByOthers?: readonly string[]; readonly position?: { readonly x: number; readonly y: number; readonly z: number } }; readonly droppedAt?: { readonly x: number; readonly y: number; readonly z: number } | null; readonly effect?: () => void }[] = [];
  /** Returned by the next submit instead of accepting it; `lasting`: by every submit until set to null (a reflex holds the body). */
  refuseNext: (Extract<ForegroundState, { state: "refused" }> & { readonly lasting?: true }) | null = null;
  /** The next call settles once with this error/status after `effect` (what it got done before stopping); `cancelled` with no cancel of the caller's (the body was taken) is a reflex's cut, whose result holds only `kind`, `status` and `error` (`action-runner.ts`; rvg1 Lena 22.53). */
  failNext: Partial<Record<ForegroundTool, { readonly error: string; readonly status?: "failed" | "partial" | "cancelled"; readonly effect?: () => void; readonly result?: Readonly<Record<string, unknown>> }>> = {};
  /** A one-call success with structured runtime evidence; its effect supplies any world or inventory changes. */
  succeedNext: Partial<Record<ForegroundTool, { readonly result: Readonly<Record<string, unknown>>; readonly effect?: () => void }>> = {};
  /**
   * What a call of a tool settles as when the caller cancels it: none queued, `cancelled` (the game's answer to a bare cancel).
   * A tool whose cancelled call keeps its goal settles `succeeded` with this result. A kept answer of a met hunt carries
   * the runtime's `afterGoal` / `handoff` shape (`src/actions/hunt-mob/hunt-mob.ts:695-702`).
   */
  answerOnCancel: Partial<Record<ForegroundTool, { readonly result: Readonly<Record<string, unknown>> }>> = {};
  /** What a tool does to the fake world when a call of it settles as succeeded (a shelter test moves the bot down on each dig). */
  succeedEffects: Partial<Record<ForegroundTool, (input: Readonly<Record<string, unknown>>) => void>> = {};

  /**
   * A `build_structure` puts each carried block of its request in the world and takes it from the inventory, and answers the
   * action's failure when a cell stays wrong (`testing-build.ts`); a scripted failure is `failNext` with its own effect.
   */
  placesBuiltBlocks(): void {
    this.succeedEffects.build_structure = (input) => {
      const site = { world: this.world, holds: (key: string, y: number) => this.held(key, y), dimension: this.snapshot.dimension, carried: (item: string) => this.carried(item), addItem: (item: string, delta: number) => this.addItem(item, delta) };
      this.shortBuild = placeBuilt(site, input.blocks as Parameters<typeof placeBuilt>[1]);
    };
  }
  /** What the call being settled left wrong ({@link placesBuiltBlocks}): a test's own effect around it keeps that answer. */
  private shortBuild: ReturnType<typeof placeBuilt> = null;
  /** Recipes known to the fake crafting planner; items without one are uncraftable. */
  recipes: Readonly<Record<string, FakeRecipe>> = {};
  /** Items whose recipes the fake planner cannot plan (Minecraft: coal, iron ingots, made back from their blocks). */
  unplannable: readonly string[] = [];
  /** Furnace recipes known to the fake: output → inputs (any one of them); others are not smeltable. */
  smelting: Readonly<Record<string, readonly string[]>> = {};
  /**
   * Blocks each item drops from (the runtime's loot tables, in its order); an item not listed drops from the block of
   * its own name, unless it is in `notDropped`.
   */
  dropSources: Readonly<Record<string, readonly DropSource[]>> = {
    cobblestone: [{ block: "stone", chance: 1, planted: false }],
    wheat_seeds: [{ block: "short_grass", chance: 0.125, planted: false }, { block: "fern", chance: 0.125, planted: false }, { block: "wheat", chance: 1, planted: true }],
    raw_iron: [{ block: "iron_ore", chance: 1, planted: false }],
  };
  /** Items no block drops (`dropSources` answers none). */
  notDropped: ReadonlySet<string> = new Set(["water_bucket", "bucket", "iron_ingot", "glass", "glass_pane"]);
  /** Items one of each fuel smelts, as the runtime reports them. */
  fuels: Readonly<Record<string, number>> = { coal: 8, charcoal: 8, oak_planks: 1.5, spruce_planks: 1.5, oak_log: 1.5, spruce_log: 1.5, stick: 0.5 };
  /** Successful `collect_block`, `craft_item` and `smelt_item` calls change the snapshot's inventory. */
  simulateInventory = false;
  /**
   * Dropped items on the ground: the status lists them as `view_status` does (nearest first, sixteen at most; `distance` 1
   * unless said), and a successful `pick_up_items` takes those within its radius (with `simulateInventory`), by item.
   */
  groundItems: { item: string; count: number; distance?: number }[] = [];
  /** False: a runtime too old to list `droppedItems` in its status. */
  listsDroppedItems = true;
  /** Every foreground call, plus chat lines as `send_message` (they do not take the body). */
  readonly submitted: { readonly tool: ForegroundTool | "send_message" | "protect_region" | "unprotect_region"; readonly input: Readonly<Record<string, unknown>> }[] = [];
  readonly cancelled: string[] = [];
  private readonly actions = new Map<string, { tool: ForegroundTool; input: Readonly<Record<string, unknown>>; remaining: number; cancelled: boolean }>();
  private nextId = 1;
  private readonly heldStatusReads: { readonly started: () => void; readonly released: Promise<void> }[] = [];

  /** The text of a body the supervisor gave up on (`[RUNTIME_STOPPED]`) while `stopBody` holds; null while the body runs. */
  private stoppedText: string | null = null;
  /** The stop the body met (a call threw it), until a call is answered. */
  private stopMet: BodyStopped | null = null;
  /** The tools whose next submit stops the body first (`stopBodyOn`). */
  private readonly stopOnSubmit = new Set<ForegroundTool>();
  /** Called once when a call is answered after a stop the body met (the agent says the body is back). */
  onBodyBack?: () => void;

  bodyStopped(): BodyStopped | null {
    return this.stopMet;
  }

  /** Every call throws `BodyStopped` with this text, until `restoreBody`. */
  stopBody(text = STOPPED_TEXT): void {
    this.stoppedText = text;
  }

  restoreBody(): void {
    this.stoppedText = null;
  }

  /** The next `submit` of `tool` stops the body first: that call throws and the body stays stopped. */
  stopBodyOn(tool: ForegroundTool): void {
    this.stopOnSubmit.add(tool);
  }

  /** A call of the body: a stopped body throws; the first answer after a stop the body met says the body is back. */
  private answer(): void {
    if (this.stoppedText !== null) {
      this.stopMet = new BodyStopped(this.stoppedText);
      throw this.stopMet;
    }
    if (this.stopMet !== null) {
      this.stopMet = null;
      this.onBodyBack?.();
    }
  }

  get said(): string[] {
    return this.submitted.filter((call) => call.tool === "send_message").map((call) => String(call.input.message));
  }

  /** Like the real runtime, every stack comes with its families; a stack the test labelled itself (even with `[]`) keeps its own. */
  async status(): Promise<BotSnapshot> {
    this.answer();
    const inventory = this.snapshot.inventory.map((stack) => stack.families === undefined ? { ...stack, families: vanillaItemFamilies(stack.name) } : stack);
    const snapshot = { ...this.snapshot, inventory, ...(this.listsDroppedItems && { droppedItems: this.droppedItems() }) };
    const held = this.heldStatusReads.shift();
    held?.started();
    if (held !== undefined) await held.released;
    return snapshot;
  }

  private droppedItems(): NonNullable<BotSnapshot["droppedItems"]> {
    return this.groundItems.map(({ item, count, distance = 1 }) => ({ name: item, count, distance })).sort((a, b) => a.distance - b.distance).slice(0, 16);
  }

  /** Holds the next captured status answer until released, modelling transport latency without changing its facts. */
  holdNextStatus(): { readonly started: Promise<void>; readonly release: () => void } {
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.heldStatusReads.push({ started: start, released });
    return { started, release };
  }

  private deaths = 0;

  /**
   * The bot dies where it stands: `view_status` reports a new `lastDeath` from then on, and the runtime cancels the
   * running action (`src/runtime/minecraft-runtime.ts:398`, `cancelActive(reason, { kind: "death" })`; the action
   * then ends `cancelled`, measured for the body and item actions in `src/runtime/death-mid-action-body.test.ts:271`;
   * the brain's own cancel list stays as it was). `cancelRunning: false` is a death with no action running. Until a
   * test sets `snapshot.lastDeath` (null: never died), the fake sends none, as an older runtime. The fake hands the
   * brain's `LastDeath` shape directly: `parseLastDeath` is tested on its own (`last-death.test.ts`), not through here.
   */
  die(cause: string | null, { cancelRunning = true }: { readonly cancelRunning?: boolean } = {}): void {
    this.deaths += 1;
    this.snapshot = { ...this.snapshot, lastDeath: { dimension: "overworld", position: this.snapshot.position, observedAt: `death-${this.deaths}`, minutesAgo: 0, cause, worldTicksAgo: null, carried: null } };
    if (cancelRunning) for (const action of this.actions.values()) action.cancelled = true;
  }

  async say(message: string, to?: string, shout?: boolean): Promise<{ readonly status: "succeeded"; readonly error: null }> {
    this.submitted.push({ tool: "send_message", input: { message, ...(to !== undefined && { to }), ...(shout === true && to === undefined && { shout: true }) } });
    return { status: "succeeded", error: null };
  }

  /** Every `setDigStraightDown` call, in order. */
  readonly digSettings: boolean[] = [];

  async setDigStraightDown(allowed: boolean, revision: string): Promise<boolean> {
    this.digSettings.push(allowed);
    return this.editPolicy(revision, { digStraightDown: allowed });
  }

  /** `navigation.report_open_sky`, shown as `snapshot.policy.reportOpenSky`. */
  async setReportOpenSky(on: boolean, revision: string): Promise<boolean> {
    return this.editPolicy(revision, { reportOpenSky: on });
  }

  /** Every `setScaffoldBlocks` call, in order. */
  readonly scaffoldSettings: (readonly string[])[] = [];

  async setScaffoldBlocks(blocks: readonly string[], revision: string): Promise<boolean> {
    this.scaffoldSettings.push(blocks);
    return this.editPolicy(revision, { scaffoldBlocks: blocks });
  }

  /** Every `setFoodKept` list sent, in order. */
  readonly foodKeptSettings: (readonly ItemCount[])[] = [];

  async setFoodKept(items: readonly ItemCount[], revision: string): Promise<boolean> {
    this.foodKeptSettings.push(items);
    return this.editPolicy(revision, { foodKept: items });
  }

  /** Every `callOffFight` call (the player), in order. */
  readonly callOffs: string[] = [];
  /** What the next `callOffFight` calls answer, in order; none queued: nothing was marked and no fight ended. */
  readonly callOffAnswers: { readonly wasMarked: boolean; readonly fightEnded: boolean }[] = [];
  /** Every `callOffFight` throws this, as the client does when the runtime is down. */
  callOffFails: string | null = null;
  /** Every `callOffFight` never answers (until the test ends). */
  callOffHangs = false;

  async callOffFight(player: string): Promise<{ readonly wasMarked: boolean; readonly fightEnded: boolean }> {
    this.callOffs.push(player);
    if (this.callOffHangs) await new Promise<never>(() => undefined);
    if (this.callOffFails !== null) throw new Error(this.callOffFails);
    return this.callOffAnswers.shift() ?? { wasMarked: false, fightEnded: false };
  }

  /** Every `chestAccess` call, in order (the ones that throw too). */
  readonly chestAccesses: ChestAccess[] = [];
  /** `chestAccess` throws these, one a call, as the client does when the runtime is down; none left: it answers. */
  readonly chestAccessFails: string[] = [];
  /** `chestAccess` answers `failed` with this error while set (a refusal the runtime returns). */
  chestAccessRefusal: string | null = null;

  async chestAccess(access: ChestAccess): Promise<{ readonly status: "succeeded" | "failed"; readonly error: string | null }> {
    this.chestAccesses.push(access);
    const thrown = this.chestAccessFails.shift();
    if (thrown !== undefined) throw new Error(thrown);
    return this.chestAccessRefusal === null ? { status: "succeeded", error: null } : { status: "failed", error: this.chestAccessRefusal };
  }

  /** The `fight` evidence a successful `fight_player` settles with (`src/actions/fight-player/contract.ts` `fightEvidenceSchema`); none: a bare success. */
  fightEvidence: Readonly<Record<string, unknown>> | null = null;

  /** A stale revision changes nothing; the other policy fields stay, as the runtime's merge keeps them. */
  private editPolicy(revision: string, change: Partial<NonNullable<BotSnapshot["policy"]>>): boolean {
    if (this.snapshot.policy === null || this.snapshot.policy.revision !== revision) return false;
    this.snapshot = { ...this.snapshot, policy: { ...this.snapshot.policy, ...change, revision: `${revision}+` } };
    return true;
  }

  /** The values the fake's contract lets a tool's input property take, by "tool.property" (`toolEnum`); the runtime's own schema in real life. */
  toolEnums: Readonly<Record<string, readonly string[]>> = { "use_bucket.liquid": ["water", "lava"] };

  async toolEnum(tool: string, property: string): Promise<readonly string[]> {
    return this.toolEnums[`${tool}.${property}`] ?? [];
  }

  /** The `prefer` lists `craftingNeeds` was given, in order (the fake planner does not use them). */
  readonly preferences: (readonly string[])[] = [];
  /** Names that are no item id at all (`craftingNeeds` answers unknown). */
  notItems: ReadonlySet<string> = new Set();

  async craftingNeeds(items: readonly ItemCount[], prefer: readonly string[] = []): Promise<CraftingNeeds> {
    this.preferences.push(prefer);
    const unknown = items.filter(({ item }) => this.notItems.has(item)).map(({ item }) => item);
    if (unknown.length > 0) return { status: "unknown", missing: [], error: `[UNKNOWN_CRAFT_ITEMS] Minecraft has no registry items named: ${unknown.join(", ")}.` };
    const blocked = this.blockingIngredients(items);
    if (items.some(({ item }) => this.unplannable.includes(item))) return { status: "planner_failed", missing: [], ...(blocked.length > 0 && { ingredients: blocked }) };
    if (items.some(({ item }) => this.recipes[item] === undefined)) return { status: "uncraftable", missing: [] };
    const { missing, carried } = this.plan(items);
    const recipes: NonNullable<CraftingNeeds["recipes"]>[number][] = [];
    for (const { item, count } of items) this.leaves(item, count, new Map(), recipes);
    const inputs = new Set<string>();
    for (const { item } of items) this.inputsOf(item, inputs);
    return { status: missing.length === 0 ? "ready" : "missing_materials", missing, inputs: [...inputs], carried, recipes };
  }

  /**
   * What crafting `items` takes from the bag and lacks, as the runtime's planner does (`src/utils/craft-plan.ts`
   * `planNeededItem`, `:182-197`): what is carried comes first for every ingredient, intermediates included, target
   * after target; a requested target is always crafted from its recipe, never taken from the bag (`:367`,
   * `useInventory` false); only what is short is crafted from its recipe, down to leaves.
   */
  private plan(items: readonly ItemCount[]): { readonly missing: ItemCount[]; readonly carried: ItemCount[] } {
    const available = new Map(this.snapshot.inventory.map((stack) => [stack.name, stack.count]));
    const carried = new Map<string, number>();
    const missing = new Map<string, number>();
    const take = (item: string, count: number, target = false): void => {
      const used = target ? 0 : Math.min(available.get(item) ?? 0, count);
      if (used > 0) {
        available.set(item, (available.get(item) ?? 0) - used);
        carried.set(item, (carried.get(item) ?? 0) + used);
      }
      const short = count - used;
      if (short === 0) return;
      const recipe = this.recipes[item];
      if (recipe === undefined) {
        missing.set(item, (missing.get(item) ?? 0) + short);
        return;
      }
      const applications = Math.ceil(short / recipe.makes);
      for (const need of recipe.needs) take(need.item, need.count * applications);
    };
    for (const { item, count } of items) take(item, count, true);
    return { missing: [...missing].map(([item, count]) => ({ item, count })), carried: [...carried].map(([item, count]) => ({ item, count })) };
  }

  async smeltingRecipes(items: readonly string[]): Promise<SmeltingKnowledge> {
    const recipes = Object.fromEntries(items.map((item) => [item, this.smelting[item] === undefined ? [] : [{ output: item, count: 1, inputs: this.smelting[item]! }]]));
    return { status: "known", recipes, fuels: this.fuels };
  }

  async blockSources(items: readonly string[]): Promise<Readonly<Record<string, readonly DropSource[]>>> {
    this.answer();
    return Object.fromEntries(items.map((item) => [item, this.dropSources[item] ?? (this.notDropped.has(item) ? [] : [{ block: item, chance: 1, planted: false }])]));
  }

  /** Mobs each item drops from when killed (the runtime's entity loot tables); none unless listed. */
  mobDrops: Readonly<Record<string, readonly MobSource[]>> = {};

  async mobSources(items: readonly string[]): Promise<Readonly<Record<string, readonly MobSource[]>>> {
    return Object.fromEntries(items.map((item) => [item, this.mobDrops[item] ?? []]));
  }

  /** What each block drops: the items whose `dropSources` list it, else the block itself unless listed in `notDropped`. */
  async blockDrops(blocks: readonly string[]): Promise<Readonly<Record<string, readonly string[]>>> {
    return Object.fromEntries(blocks.map((block) => {
      const items = Object.entries(this.dropSources).filter(([, sources]) => sources.some((source) => source.block === block)).map(([item]) => item);
      return [block, items.length > 0 ? items : this.notDropped.has(block) ? [] : [block]];
    }));
  }

  /** The world's blocks for `blocksIn`/`findBlocks`, by `x,y,z`; unlisted cells are dirt up to `groundTop`, air above. */
  world = new Map<string, string>();
  /** The top of the fake world's flat ground: under the bot's feet by default, so a house site there is level. */
  groundTop = 63;
  /** The block at cell `key`, `y` high: what `world` lists, else the flat ground or air. */
  private held(key: string, y: number): string {
    return this.world.get(key) ?? (y <= this.groundTop ? "dirt" : "air");
  }
  /** Tool classes the fake reports per block name (others: none). */
  toolClasses: Readonly<Record<string, ToolClass>> = { dirt: "shovel", grass_block: "shovel", sand: "shovel", gravel: "shovel", stone: "pickaxe", cobblestone: "pickaxe", oak_log: "axe" };

  /** The view_blocks reads the fake has answered: `box` (one per `blocksIn` call), `surface` (one per 64 x 64 tile of `surfaceIn`, as the runtime's calls). */
  readonly viewReads = { box: 0, surface: 0 };

  async blocksIn(min: Position, max: Position): Promise<BlockArea> {
    this.viewReads.box += 1;
    const blocks = new Map<string, string>();
    for (let x = min.x; x <= max.x; x += 1) for (let y = min.y; y <= max.y; y += 1) for (let z = min.z; z <= max.z; z += 1) {
      blocks.set(`${x},${y},${z}`, this.held(`${x},${y},${z}`, y));
    }
    // As the runtime's box read: every known kind with its game tags and `known: true` (`src/actions/view-blocks/view-blocks.ts:159`), a cell the world names "unloaded" the unknown kind (`:136`; `unloadedCells` still answers `cellsAt` only).
    const kinds = Object.fromEntries([...new Set(blocks.values())].map((name): [string, BlockKind] => [name, name === "unloaded" ? UNKNOWN_BOX_KIND : { ...this.kindOf(name), tags: this.blockTags[name] ?? [], known: true }]));
    return { blocks, kinds };
  }

  /** `view_blocks` surface of every column between two corners (`testing-surface.ts`), one counted read per 64 x 64 tile. */
  async surfaceIn(min: { readonly x: number; readonly z: number }, max: { readonly x: number; readonly z: number }): Promise<SurfaceArea> {
    this.viewReads.surface += Math.ceil((max.x - min.x + 1) / 64) * Math.ceil((max.z - min.z + 1) / 64);
    return fakeSurface(min, max, { world: this.world, unloadedCells: this.unloadedCells, waterCells: this.waterCells, groundTop: this.groundTop, blockTags: this.blockTags, passable: FAKE_NOT_SOLID });
  }

  /** Cells ("x,y,z") that hold water (a waterlogged block, a water plant) on a `cellsAt` read, whatever block `world` names there. */
  waterCells = new Set<string>();
  /** Gate states ("x,y,z" -> open) a `cellsAt` read reports as the runtime does; a cell not listed has no `open` (unknown), and an unloaded cell never has one. */
  openCells = new Map<string, boolean>();
  /** Cells ("x,y,z") in a chunk that is not loaded: a `cellsAt` read answers the name "unloaded", as the runtime does. */
  unloadedCells = new Set<string>();
  /** Every `cellsAt` read, in order (a read is not a foreground call: `submitted` does not list it). */
  readonly cellsRead: (readonly Position[])[] = [];

  async cellsAt(positions: readonly Position[]): Promise<readonly BlockCell[]> {
    if (positions.length > MAX_CELLS) throw new Error(`view_blocks takes at most ${MAX_CELLS} cells in one read, not ${positions.length}`);
    this.cellsRead.push(positions);
    return positions.map(({ x, y, z }) => {
      const key = `${x},${y},${z}`;
      if (this.unloadedCells.has(key)) return { name: "unloaded", holdsWater: false, loaded: false };
      const open = this.openCells.get(key);
      return { name: this.held(key, y), holdsWater: this.waterCells.has(key), loaded: true, ...(open !== undefined && { open }) };
    });
  }

  /** Tools without which a block drops nothing, cheapest first, per block name (others: drops by hand). */
  harvestTools: Readonly<Record<string, readonly string[]>> = {
    stone: ["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"],
    cobblestone: ["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"],
    coal_ore: ["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"],
    iron_ore: ["stone_pickaxe", "iron_pickaxe"],
  };

  /** The game's block tags the fake reports per block name, on a `blockKinds` lookup only, like the runtime (others: none). */
  blockTags: Readonly<Record<string, readonly string[]>> = {
    dirt: ["dirt", "mineable/shovel"], grass_block: ["dirt", "mineable/shovel"], sand: ["mineable/shovel"], gravel: ["mineable/shovel"],
    stone: ["mineable/pickaxe"], cobblestone: ["mineable/pickaxe"], iron_ore: ["mineable/pickaxe"], coal_ore: ["mineable/pickaxe"],
    oak_log: ["logs", "mineable/axe"], spruce_log: ["logs", "mineable/axe"], oak_door: ["doors", "mob_interactable_doors"], spruce_door: ["doors", "mob_interactable_doors"],
    oak_planks: ["planks"], birch_planks: ["planks"], spruce_planks: ["planks"], birch_log: ["logs", "mineable/axe"],
    // short_grass in `replaceable`, oak_leaves in `leaves`: src/world/data/block-tags/1.21.4.json (checked by hand).
    // air in `air` and `replaceable` (same file): a torch is placed into air.
    air: ["air", "replaceable"], short_grass: ["replaceable"], oak_leaves: ["leaves"],
  };

  /** Where blocks were seen, by name, as the bot data's frontier map would answer (others: never seen). */
  seen: Readonly<Record<string, SeenBlock>> = {};
  /** Further places for a block, after the one in {@link seen} (farther away, as the frontier map lists nearest first). */
  alsoSeen: Readonly<Record<string, readonly SeenBlock[]>> = {};

  /** How many blocks each successful `collect_block` reports broken, whatever it was asked for (default: the count asked). */
  collectBroken: ((input: Readonly<Record<string, unknown>>) => number) | null = null;

  /** A successful `navigate` moves the bot to its target (off by default: most tests keep the bot where it is). */
  walkOnNavigate = false;

  /** Surface water share of explored chunks, by "chunkX,chunkZ" (others: never explored). */
  water: Readonly<Record<string, number>> = {};

  async chunkWater(position: Position): Promise<number | null> {
    return this.water[`${Math.floor(position.x / 16)},${Math.floor(position.z / 16)}`] ?? null;
  }

  async waterAlong(from: Position, to: Position, _dimension?: string): Promise<WaterShare | null> {
    return waterShareAlong(this.water, from, to);
  }

  /** Chunks it has explored, by "chunkX,chunkZ", beside those in `water` (others: never seen). */
  explored: ReadonlySet<string> = new Set();

  async unseenAlong(from: Position, to: Position): Promise<number | null> {
    return firstUnseen(from, chunksAlong(from, to), new Set([...this.explored, ...Object.keys(this.water)]));
  }

  async nearestLand(from: Position): Promise<{ readonly x: number; readonly z: number } | null> {
    return nearestLandOf(this.water, from);
  }

  /** Name facts by word; `nameFacts` rejects when any asked word is unlisted, so every test keeps the fallback path. */
  names: Readonly<Record<string, NameFacts>> = {};
  /** Where each mob is, by mob; `mobWhereabouts` returns the listed ones. */
  whereabouts: Readonly<Record<string, MobWhereabouts>> = {};
  /** The chunk middles where each biome was seen, by biome; `nearestBiome` answers the nearest to `from`. */
  biomes: Readonly<Record<string, readonly { readonly x: number; readonly z: number }[]>> = {};
  /** When true, `nameFacts`, `mobWhereabouts` and `nearestBiome` reject. */
  failReads = false;
  /** Called with the position of each `nearestBiome` read, before it answers (a test adds a biome between reads). */
  onBiomeRead?: (from: Position) => void;

  async mobWhereabouts(mobs: readonly string[]): Promise<Readonly<Record<string, MobWhereabouts>>> {
    if (this.failReads) throw new Error("no whereabouts");
    return Object.fromEntries(mobs.flatMap((mob) => { const read = this.whereabouts[mob]; return read === undefined ? [] : [[mob, read] as const]; }));
  }

  async nameFacts(names: readonly string[]): Promise<Readonly<Record<string, NameFacts>>> {
    if (this.failReads || names.some((name) => this.names[name] === undefined)) throw new Error("no name facts");
    return Object.fromEntries(names.map((name) => [name, this.names[name]!]));
  }

  async nearestBiome(biome: string, from: Position): Promise<{ readonly x: number; readonly z: number; readonly distance: number } | null> {
    this.onBiomeRead?.(from);
    if (this.failReads) throw new Error("no biome read");
    const places = (this.biomes[biome] ?? []).map((place) => ({ ...place, distance: Math.round(Math.hypot(place.x - from.x, place.z - from.z)) }));
    return places.sort((a, b) => a.distance - b.distance)[0] ?? null;
  }

  /** The biomes seen, by name: the keys of `biomes`, in name order; rejects with `failReads`. */
  async biomesSeen(): Promise<readonly string[]> { if (this.failReads) throw new Error("no biomes seen"); return Object.keys(this.biomes).sort(); }

  /** The foods `foods` answers, best first (a test fills it from the shipped registry: `testing-foods.ts`). */
  food: Awaited<ReturnType<BotRuntime["foods"]>> = [];

  /** `foods` rejects with `failReads`. */
  foods = async () => {
    if (this.failReads) throw new Error("no foods");
    return this.food;
  };

  async readSeenPlaces(block: string, from: Position, beyond: number, limit: number, _dimension?: string): Promise<KnowledgeRead<SeenBlock>> {
    const values = await this.seenPlaces(block, from, beyond, limit);
    return { values, complete: values.length < limit };
  }

  async seenPlaces(block: string, from: Position, beyond: number, limit: number): Promise<readonly SeenBlock[]> {
    return seenPlacesBeyond(placesOf(this.seen[block], this.alsoSeen[block] ?? []), this.water, this.snapshot.dimension, from, beyond, limit);
  }

  /** Mirrors `seenMaterialsSql`: the names with a place in the dimension (default: hers) within `within` of `from`. */
  async seenMaterials(blocks: readonly string[], from: Position, within: number, dimension?: string): Promise<readonly string[] | null> {
    if (this.failReads) return null;
    return namesSeenWithin(blocks, (block) => placesOf(this.seen[block], this.alsoSeen[block] ?? []), dimension ?? this.snapshot.dimension, from, within);
  }

  async seenAt(block: string, from: Position, beyond: number): Promise<SeenBlock | null> {
    return seenBeyond(this.seen[block], this.snapshot.dimension, from, beyond);
  }

  /** Names that are no block (`blockKinds` leaves them out). */
  notBlocks: ReadonlySet<string> = new Set();

  async blockKinds(names: readonly string[]): Promise<Readonly<Record<string, BlockKind>>> {
    return Object.fromEntries(names.filter((name) => !this.notBlocks.has(name)).map((name) => [name, { ...this.kindOf(name), tags: this.blockTags[name] ?? [] }]));
  }

  /** Fields a test sets on the kind of a block name, for both `blockKinds` and the box read (a block the fake has no data for: an invented light block). */
  blockKindOverrides: Readonly<Record<string, Partial<BlockKind>>> = {};

  private kindOf(name: string): BlockKind {
    const solid = !FAKE_NOT_SOLID.has(name);
    return {
      tool: this.toolClasses[name] ?? null,
      solid,
      fullCube: solid && !/_(stairs|slab|door|pane)$/u.test(name),
      ...(FAKE_FALLING.has(name) && { falls: true }),
      // water is a fluid (**unverified**: the runtime's `fluid` field for water is not yet a contract check).
      ...(name === "water" && { fluid: true }),
      emitLight: FAKE_EMIT_LIGHT[name] ?? 0,
      harvest: this.harvestTools[name] ?? null,
      ...this.blockKindOverrides[name],
    };
  }

  /** Non-open situations reported by view_blocks find (water-targets T2); absent means open. */
  situations: Readonly<Record<string, "under_water" | "roofed">> = {};

  async findBlocks(name: string, limit: number): Promise<readonly FoundBlock[]> {
    const at = this.snapshot.position;
    // The runtime's `logs` selector matches every wood's log.
    const matches = (block: string) => block === name || (name === "logs" && block.endsWith("_log"));
    return [...this.world].filter(([, block]) => matches(block))
      .map(([key, block]) => {
        const [x, y, z] = key.split(",").map(Number) as [number, number, number];
        const situation = this.situations[key];
        return { x, y, z, name: block, ...(situation !== undefined && { situation }) };
      })
      .sort((a, b) => Math.hypot(a.x - at.x, a.y - at.y, a.z - at.z) - Math.hypot(b.x - at.x, b.y - at.y, b.z - at.z))
      .slice(0, limit);
  }

  /** Protected areas, oldest first; a test may seed them to stand for an earlier run. Own areas are owned by "self". */
  areas: ProtectedArea[] = [];
  /** The storing bot's name, as the real store passes it to the plot rule (`setup.ts`): its own boxes block no told plot. */
  botName = "self";
  /** Every `protectPlot` call, refused or not, oldest first: what the brain asked for. */
  plotRequests: PlotRequest[] = [];
  private nextRegionId = 1;
  private refusePlot: PlotRefusal | null = null;

  /** The next `protectPlot` answers this refusal's text once and stores nothing. */
  refuseNextPlot(code: PlotRefusal): void {
    this.refusePlot = code;
  }

  /** One land as an earlier run left it: the home's plot first (no land id), then its farms and pens on that land. The
   * rows are stored as they are; the plot rule does not run on them. Returns the plots stored, in that order. */
  seedLand(land: { readonly home: Position; readonly farms?: readonly Position[]; readonly pens?: readonly Position[]; readonly owner?: string; readonly dimension?: string; readonly seen?: boolean }): SeededPlot[] {
    const seeded = seededLand(land, land.owner ?? "self", bareDimension(land.dimension ?? this.snapshot.dimension), this.nextRegionId);
    this.areas.push(...seeded.rows);
    this.nextRegionId += seeded.rows.length;
    return seeded.plots;
  }

  /**
   * The store's `protect_region` for a box ({@link boxAnswer}): the same box again is the row already stored (`created:
   * false`), `land` joins a plot's land, and a told box wins over seen rows. Not modelled (no test relies on them):
   * `[REGION_TOO_LARGE]`, `[LAND_LIMIT_REACHED]` for a plain box, and a plain box's `landId: null`.
   */
  async protectRegion(request: AreaRequest): Promise<AreaOutcome> {
    this.submitted.push({ tool: "protect_region", input: { ...request } });
    const owner = request.owner ?? this.botName;
    const refused = villageOwnNameRefusal(request, owner);
    if (refused !== undefined) return refused;
    const dimension = bareDimension(this.snapshot.dimension);
    const { answer, areas } = boxAnswer(this.areas, request, owner, dimension, this.nextRegionId, this.botName);
    this.areas = [...areas];
    if (answer.status === "succeeded" && answer.created !== false) this.nextRegionId += 1;
    return this.markedOutcome(Promise.resolve(answer));
  }

  async protectPlot(request: PlotRequest): Promise<AreaOutcome> {
    this.submitted.push({ tool: "protect_region", input: { ...request } });
    this.plotRequests.push(request);
    const refused = villageOwnNameRefusal(request, request.owner ?? "self");
    if (refused !== undefined) return refused;
    if (this.refusePlot !== null) {
      const code = this.refusePlot;
      this.refusePlot = null;
      return { status: "failed", error: refusalText(code, request.kind) };
    }
    const { answer, areas } = plotAnswer(this.areas, request, request.owner ?? this.botName, bareDimension(this.snapshot.dimension), this.nextRegionId, this.botName);
    this.areas = [...areas];
    if (answer.status === "succeeded" && answer.created === true) this.nextRegionId += 1;
    return this.markedOutcome(Promise.resolve(answer));
  }

  async unprotectRegion(regionId: number): Promise<{ readonly status: "succeeded" } | { readonly status: "failed"; readonly error: string }> {
    this.submitted.push({ tool: "unprotect_region", input: { region_id: regionId } });
    const index = this.areas.findIndex((area) => area.regionId === regionId);
    if (index === -1) return { status: "failed", error: `[REGION_NOT_FOUND] There is no protected region #${regionId}.` };
    const [removed] = this.areas.splice(index, 1);
    if (removed !== undefined) this.areas = [...afterRemoval(this.areas, removed)];
    return { status: "succeeded" };
  }

  async protectedRegions(): Promise<readonly ProtectedArea[]> { this.answer(); return this.marked(this.areas); }

  /** Other bots' protected areas `peerRegions` answers (each with a `holder`, `regionId` -1), as set by a test: the tool's distance and dimension filters are not simulated (proved in `src/actions/view-protected-regions`). The request is parsed with the tool's own schema, so a radius the tool refuses rejects here too (plan 2026-11-28-sign-claims-a5 T20). */
  peers: ProtectedArea[] = [];
  /** Where each `peerRegions` read was asked around: the site, never the bot (plan sign-claims-a3 review focus). */
  readonly peerReads: { readonly center: Position; readonly radius: number }[] = [];

  async peerRegions(center: Position, radius: number): Promise<readonly ProtectedArea[]> {
    this.peerReads.push({ center, radius });
    parseViewProtectedRegionsRequest(peerRegionsInput(center, radius));
    return [...this.peers];
  }

  /** What `exitThreats` answers for an exit cell, as a test sets it (none by default). The reply's shape: `view-status/contract.ts` (`nearby.exitThreats`); which mobs it names: `view-status/exit-threats.ts`. */
  exitAnswer: (exit: Position) => readonly ExitThreat[] = () => [];
  /** Where each `exitThreats` read was asked: the exit cell. */
  readonly exitReads: Position[] = [];

  async exitThreats(exit: Position): Promise<readonly ExitThreat[]> {
    this.exitReads.push({ x: exit.x, y: exit.y, z: exit.z });
    return this.exitAnswer(exit).map((threat) => ({ ...threat }));
  }

  /** Others' sign claims `signClaims` answers, as set by a test: the SQL's own and dimension filters and order are not simulated (proved in `runtime-client.test.ts`). */
  claims: SignClaimFact[] = [];

  async signClaims(_self: string, _at: { readonly position: Position; readonly dimension: string }): Promise<readonly SignClaimFact[]> {
    return [...this.claims];
  }

  async readProtectedRegions(): Promise<KnowledgeRead<ProtectedArea>> {
    return { values: await this.protectedRegions(), complete: true };
  }

  async readEvents(): Promise<RuntimeEvents> {
    this.answer();
    const messages = this.inbox;
    const combat: CombatEvent[] = [...this.hurtEvents.map((hurt) => ({ kind: "hurt" as const, hurt })), ...this.combatEvents];
    this.inbox = [];
    this.hurtEvents = [];
    this.combatEvents = [];
    return { messages, hurts: hurtsOf(combat), combat };
  }

  /** Notes saved with `note_save`, oldest first; a test may seed them to stand for an earlier run. */
  notes: { readonly note: string; readonly context: string }[] = [];
  /**
   * The containers its character placed (`placed_containers`) or keeps in its own protected regions, as `knownContainers`
   * answers them: `dimension` (default overworld) and `placedBy` (default: the owner asked) are what the runtime's SQL
   * filters on (proved in `runtime-client.test.ts`), the nearest first is not simulated.
   */
  containers: (KnownContainer & { readonly dimension?: string; readonly placedBy?: string })[] = [];
  /** What `bedBlockers` answers: the hostiles by the bed; null is a read not answered. */
  blockingBed: readonly { readonly name: string; readonly distance: number }[] | null = [];

  async bedBlockers(_bed: Position): Promise<FakeRuntime["blockingBed"]> {
    this.answer();
    return this.blockingBed;
  }

  /** Every `knownContainers` question, in order. */
  readonly containerQueries: { readonly owner: string; readonly dimension: string }[] = [];

  async knownContainers(owner: string, _near: Position, _within: number, dimension: string): Promise<readonly KnownContainer[]> {
    this.containerQueries.push({ owner, dimension });
    const bare = (name: string) => name.replace(/^minecraft:/u, "");
    return this.containers.filter((known) => bare(known.dimension ?? "overworld") === bare(dimension) && (known.placedBy ?? owner) === owner);
  }

  /** `knownContainers` answered complete; a test that cuts the read replaces this method. */
  async readKnownContainers(owner: string, near: Position, within: number, dimension: string): Promise<KnowledgeRead<KnownContainer>> {
    return { values: await this.knownContainers(owner, near, within, dimension), complete: true };
  }

  /**
   * The chests this bot has opened, whoever owns them, as its last look showed them (`observed_containers`): what a read of the
   * contents of one answers (`seenContentsSql`), matched by its block position only (the dimension is not simulated).
   */
  observedChests: KnownContainer[] = [];

  /** Every SQL statement asked of `queryBotData`. */
  readonly queries: string[] = [];

  /** The chest grant rows `queryBotData` answers, as `[item_name, remaining, expires_at]` (the SQL is proved in `chest-grant-rows.test.ts`). */
  chestGrantRows: (readonly [string, number, string])[] = [];

  /** The free-sign rows `queryBotData` answers, as `[x, y, z, front_json]` (the SQL is proved in `free-signs.test.ts`). */
  freeSignRows: (readonly [number, number, number, string])[] = [];

  /**
   * Answers a contents read of `observed_containers` from `observedChests`; any other query with every saved note as
   * `[note_id, context]`, newest first (the SQL is not run); the claims and this bot's placed containers are none (a test that
   * judges chests gives its own answer), the chest grants are `chestGrantRows` and the signs with an empty first line `freeSignRows`.
   */
  async queryBotData(sql: string): Promise<readonly (readonly (string | number | null)[])[]> {
    this.answer();
    this.queries.push(sql);
    if (sql.includes("FROM chest_grants")) return this.chestGrantRows;
    if (sql.includes("FROM observed_signs WHERE") && sql.includes("json_extract(front_json")) return this.freeSignRows;
    if (/FROM observed_claims|FROM placed_containers WHERE/u.test(sql)) return [];
    const opened = /^SELECT contents_json FROM observed_containers WHERE block_x = (-?\d+) AND block_y = (-?\d+) AND block_z = (-?\d+) /u.exec(sql);
    if (opened !== null) {
      const [x, y, z] = opened.slice(1).map(Number);
      const chest = this.observedChests.find((known) => known.x === x && known.y === y && known.z === z);
      return chest?.items === undefined ? [] : [[JSON.stringify(chest.items.map(({ item, count }, slot) => ({ slot, item, count })))]];
    }
    return this.notes.map((note, index) => [index + 1, note.context]).reverse();
  }

  async submit(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): Promise<ForegroundState> {
    if (this.stopOnSubmit.delete(tool)) this.stopBody();
    this.answer();
    if (this.refuseNext !== null) {
      const refusal = this.refuseNext;
      this.refuseNext = refusal.lasting ? refusal : null;
      return refusal;
    }
    this.submitted.push({ tool, input });
    const thrown = this.throwNext[tool];
    if (thrown !== undefined) {
      delete this.throwNext[tool];
      throw new Error(thrown);
    }
    if (tool === "note_save") this.notes.push({ note: String(input.note), context: String(input.context) });
    const actionId = `action-${this.nextId++}`;
    this.actions.set(actionId, { tool, input, remaining: this.durations[tool] ?? 0, cancelled: false });
    return this.step(actionId);
  }

  async wait(actionId: string): Promise<ForegroundState> {
    // Yield to timers like a real network round trip, so pending loops never starve the test.
    await sleepMs(1);
    return this.step(actionId);
  }

  async cancel(actionId: string): Promise<void> {
    this.cancelled.push(actionId);
    const action = this.actions.get(actionId);
    if (action !== undefined) action.cancelled = true;
  }

  async close(): Promise<void> {}

  /** Whether the bot stands inside its home's plot (a seeded land's home row, or a plot row of kind home). */
  private onHomePlot(): boolean {
    const { x, y, z } = this.snapshot.position;
    return this.areas.some((area) => area.plot?.kind === "home"
      && x >= area.min.x && x <= area.max.x && y >= area.min.y && y <= area.max.y && z >= area.min.z && z <= area.max.z);
  }

  private carried(item: string): number {
    return this.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
  }

  /** The direct ingredients of the unplannable items' recipes, in order, each once (what the real planner names; `unplannable` items have recipes). */
  private blockingIngredients(items: readonly ItemCount[]): string[] {
    const names = new Set<string>();
    for (const { item } of items) {
      if (this.unplannable.includes(item)) for (const need of this.recipes[item]?.needs ?? []) names.add(need.item);
    }
    return [...names];
  }

  /** Every item the recipe tree of `item` takes, the intermediate ones included. */
  private inputsOf(item: string, into: Set<string>): void {
    for (const need of this.recipes[item]?.needs ?? []) {
      into.add(need.item);
      this.inputsOf(need.item, into);
    }
  }

  private leaves(item: string, count: number, into: Map<string, number>, recipes?: NonNullable<CraftingNeeds["recipes"]>[number][]): void {
    const recipe = this.recipes[item];
    if (recipe === undefined) {
      into.set(item, (into.get(item) ?? 0) + count);
      return;
    }
    const applications = Math.ceil(count / recipe.makes);
    const ingredients = recipe.needs.map((need) => ({ item: need.item, count: need.count * applications }));
    for (const need of ingredients) this.leaves(need.item, need.count, into, recipes);
    recipes?.push({ result: item, ingredients });
  }

  /** Adds (or with a negative delta removes) carried items. */
  addItem(item: string, delta: number): void {
    const total = this.carried(item) + delta;
    const others = this.snapshot.inventory.filter((stack) => stack.name !== item);
    this.snapshot = { ...this.snapshot, inventory: total > 0 ? [...others, { name: item, count: total }] : others };
  }

  /** A `tend_crops` result for the plot: every cell but the middle planted (src/actions/tend-crops/contract.ts). */
  /** Replaces the `tend_crops` result the fake settles with, when a test needs a particular plot. */
  tendAfter: Readonly<Record<string, unknown>> | null = null;
  /** `before.crops` from T3's runtime contract; a harvest can replant the after-reading at stage zero. */
  tendBefore: Readonly<Record<string, number>> | null = null;
  /** `before.untilled` of such a tend: the soil a hoe has yet to turn (farmland lost since the last tend); null leaves it out. */
  tendBeforeUntilled: number | null = null;
  /** Cells `tend_crops` leaves as they were, by reason: the fake then settles it as partial ([TEND_INCOMPLETE]). */
  tendSkipped: Readonly<Record<string, readonly { x: number; z: number }[]>> | null = null;
  /** The soils `tend_crops` reports tilled, by block name and cells. */
  tendTilledSoil: Readonly<Record<string, number>> = {};
  /** The blocks a hoe was used on without changing them, by block name and cells (`untillable`). */
  tendUntillable: Readonly<Record<string, readonly { x: number; z: number }[]>> = {};
  /** How such a tend settles: partial, or failed when no cell changed. */
  tendSkippedStatus: "partial" | "failed" = "partial";
  /** The harvest fields of a tend's report (`harvested`, `gained`, `dropsLeft`; src/actions/tend-crops/contract.ts), merged into `tended`. */
  tendHarvest: Readonly<Record<string, unknown>> = {};

  private collectResult(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
    const requested = Number(input.count ?? 1);
    return { status: "succeeded", collected: { requested, gained: requested, gainedByItem: this.simulateInventory ? { [FAKE_DROPS[String(input.block_name)] ?? String(input.block_name)]: requested } : {}, blocksBroken: this.collectBroken?.(input) ?? requested, brokenAt: [] } };
  }

  private tendResult(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
    const skipped = this.tendSkipped ?? {};
    if (this.tendAfter !== null) return { tended: { after: this.tendAfter, ...((this.tendBefore !== null || this.tendBeforeUntilled !== null) && { before: { crops: this.tendBefore ?? {}, ...(this.tendBeforeUntilled !== null && { untilled: this.tendBeforeUntilled }) } }), skipped, tilledSoil: this.tendTilledSoil, untillable: this.tendUntillable, ...this.tendHarvest } };
    const cells = (Math.abs(Number(input.x2) - Number(input.x1)) + 1) * (Math.abs(Number(input.z2) - Number(input.z1)) + 1) - 1;
    return { tended: { after: { crops: { "wheat age 0": cells }, emptyFarmland: 0, dryFarmland: 0, water: 1 }, skipped, tilledSoil: this.tendTilledSoil, untillable: this.tendUntillable, ...this.tendHarvest } };
  }

  /** What a successful action does to the inventory (leaves only: the fake crafts in one go). */
  private applyEffects(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): void {
    if (!this.simulateInventory) return;
    if (tool === "collect_block") {
      const block = String(input.block_name);
      // An exact cell is one block, dug out of the world.
      if (input.x !== undefined) this.world.set(`${String(input.x)},${String(input.y)},${String(input.z)}`, "air");
      this.addItem(FAKE_DROPS[block] ?? block, Number(input.count ?? 1));
    }
    if (tool === "pick_up_items") {
      const taken = new Set(this.groundItems.filter((g) => (input.item === undefined || g.item === input.item) && (g.distance ?? 1) <= Number(input.radius ?? Infinity)));
      for (const dropped of taken) this.addItem(dropped.item, dropped.count);
      this.groundItems = this.groundItems.filter((g) => !taken.has(g));
    }
    if (tool === "collect_mob_drop") this.addItem(String(input.drop_name), Number(input.count ?? 1));
    if (tool === "use_bucket") {
      const full = `${String(input.liquid ?? "water")}_bucket`;
      const [from, to] = input.action === "fill" ? ["bucket", full] : [full, "bucket"];
      this.addItem(from, -1);
      this.addItem(to, 1);
      if (input.action === "pour") this.world.set(`${String(input.x)},${String(input.y)},${String(input.z)}`, "water");
    }
    if (tool === "tend_crops" && input.plant !== undefined) {
      const cells = (Math.abs(Number(input.x2) - Number(input.x1)) + 1) * (Math.abs(Number(input.z2) - Number(input.z1)) + 1) - 1;
      this.addItem(String(input.plant), -Math.min(cells, this.carried(String(input.plant))));
    }
    if (tool === "smelt_item") {
      const count = Number(input.count);
      const fuel = String(input.fuel_item_name);
      const input_ = String(input.item_name);
      const output = Object.entries(this.smelting).find(([, inputs]) => inputs.includes(input_))?.[0];
      if (output === undefined) throw new Error(`the fake cannot smelt ${input_}`);
      this.addItem(input_, -count);
      this.addItem(fuel, -Math.ceil(count / (this.fuels[fuel] ?? 1)));
      this.addItem(output, count);
      // A carried furnace set down for a temporary smelt on the home plot is kept there, not picked up again
      // (src/actions/temporary-workstation.ts; spec l6d-s8 F5).
      if (input.temporary_workstation === true && this.carried("furnace") > 0 && this.onHomePlot()) {
        this.addItem("furnace", -1);
        const at = this.snapshot.position;
        this.world.set(`${at.x + 1},${at.y},${at.z}`, "furnace");
      }
    }
    if (tool === "craft_item") {
      for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) {
        // What the plan takes from the bag, carried intermediates first (as the planner does): packed_mud before mud.
        for (const used of this.plan([{ item, count }]).carried) this.addItem(used.item, -used.count);
        this.addItem(item, count);
      }
    }
  }

  /** A deposit or a withdrawal no `failNext` or `succeedNext` answers: {@link settleDefaultTransfer}. */
  private settleTransfer(actionId: string, input: Readonly<Record<string, unknown>>): ForegroundState {
    const replace = (known: KnownContainer, next: KnownContainer) => { this.containers = this.containers.map((one) => (one === known ? next : one)); };
    const bag = { containers: this.containers, carriedCounts: () => countsOf(this.snapshot.inventory), addItem: (item: string, delta: number) => this.addItem(item, delta), replace };
    const { status, error, transfers } = settleDefaultTransfer(bag, input, this.succeedEffects.use_container);
    return { state: "settled", actionId, status, error, result: { status, ...(error !== null && { error }), container: { operation: String(input.operation), transfers } } };
  }

  private step(actionId: string): ForegroundState {
    const action = this.actions.get(actionId);
    if (action === undefined) return { state: "settled", actionId, status: "succeeded", error: null };
    if (action.cancelled) {
      const kept = this.answerOnCancel[action.tool];
      if (kept !== undefined) return { state: "settled", actionId, status: "succeeded", error: null, result: kept.result };
      return { state: "settled", actionId, status: "cancelled", error: "cancelled by caller" };
    }
    if (action.remaining > 0) {
      action.remaining -= 1;
      return { state: "pending", actionId };
    }
    if (action.tool === "drop_item" && this.dropOutcomes.length > 0) {
      const outcome = this.dropOutcomes.shift()!;
      outcome.effect?.();
      return { state: "settled", actionId, status: outcome.status, error: outcome.error, result: { status: outcome.status, drop: { dropped: outcome.dropped, recipient: outcome.recipient ?? null, ...(outcome.droppedAt !== null && { droppedAt: outcome.droppedAt ?? { x: 0, y: 64, z: 0 } }) } } };
    }
    const once = this.failNext[action.tool];
    if (once !== undefined) {
      delete this.failNext[action.tool];
      if (once.status === "partial") this.opened(action);
      once.effect?.();
      return { state: "settled", actionId, status: once.status ?? "failed", error: once.error, ...(once.result !== undefined && { result: once.result }), ...(once.status === "cancelled" && { result: { kind: "runtime_failure", status: once.status, error: once.error } }) };
    }
    const failure = this.failures[action.tool];
    if (failure !== undefined) {
      const result = this.failureResults[action.tool];
      return { state: "settled", actionId, status: "failed", error: failure, ...(result !== undefined && { result }) };
    }
    const success = this.succeedNext[action.tool];
    this.opened(action);
    if (success !== undefined) {
      delete this.succeedNext[action.tool];
      success.effect?.();
      return { state: "settled", actionId, status: "succeeded", error: null, result: success.result };
    }
    if (action.tool === "use_container" && action.input.operation !== "inspect") return this.settleTransfer(actionId, action.input);
    this.applyEffects(action.tool, action.input);
    // Here `use_container` is a look (`inspect`): it moves nothing.
    if (action.tool !== "use_container") this.succeedEffects[action.tool]?.(action.input);
    const short = this.shortBuild;
    this.shortBuild = null;
    if (short !== null && short.status !== "succeeded") return { state: "settled", actionId, status: short.status, error: short.error, result: short };
    if (action.tool === "navigate" && this.walkOnNavigate) {
      // It reaches the ground asked for, at the height it stands.
      this.snapshot = { ...this.snapshot, position: { x: Number(action.input.x), y: this.snapshot.position.y, z: Number(action.input.z) } };
    }
    const result = action.tool === "fight_player" && this.fightEvidence !== null ? { status: "succeeded", fight: this.fightEvidence, handoff: null } : action.tool === "tend_crops" ? this.tendResult(action.input) : action.tool === "collect_block" ? this.collectResult(action.input) : action.tool === "place_sign" ? { status: "succeeded", sign: { target: { x: action.input.x, y: action.input.y, z: action.input.z }, block: this.standsSigns && typeof action.input.sign_item === "string" ? action.input.sign_item : null, facing: action.input.facing, attach: action.input.attach ?? "ground", lines: [...(action.input.lines as string[]), "", "", ""].slice(0, 4), confirmed: true, placed: action.input.fill_blank !== true } } : action.tool === "use_container" ? { container: { operation: "inspect" } } : undefined;
    if (action.tool === "tend_crops" && this.tendSkipped !== null) {
      const cells = Object.values(this.tendSkipped).reduce((sum, list) => sum + list.length, 0);
      return { state: "settled", actionId, status: this.tendSkippedStatus, error: `[TEND_INCOMPLETE] ${cells} cells could not be farmed; see skipped.`, result };
    }
    return { state: "settled", actionId, status: "succeeded", error: null, ...(result !== undefined && { result }) };
  }

  /**
   * A container call that opened its chest leaves this bot's record of it, as the runtime writes it before it answers
   * (`observeAgain`, src/actions/use-container/use-container.ts, at the opening and after a transfer): my chest at that
   * position, else what was already seen there (the fake moves nothing inside a chest), else an empty chest. A cut test
   * sets its own.
   */
  private opened({ tool, input }: { readonly tool: ForegroundTool; readonly input: Readonly<Record<string, unknown>> }): void {
    if (tool !== "use_container") return;
    const here = (chest: KnownContainer): boolean => chest.x === input.x && chest.y === input.y && chest.z === input.z;
    const record = this.containers.find(here) ?? this.observedChests.find(here) ?? { x: Number(input.x), y: Number(input.y), z: Number(input.z), blockName: "chest", slotCount: 27, usedSlots: 0, items: [] };
    this.observedChests = [...this.observedChests.filter((chest) => !here(chest)), record];
  }
}
