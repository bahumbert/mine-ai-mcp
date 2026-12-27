import { randomUUID } from "node:crypto";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { VIEW_PROTECTED_REGIONS } from "#src/actions/view-protected-regions/contract.ts";
import { readBlockBox } from "./building/read-block-box.ts";
import { bodyDownIfSupervisor, supervisorFailureOf } from "./body-down.ts";
import { chunksAlong, exploredChunksSql, firstUnseen, type KnownContainer, nearestLandSql, ownContainersSql, seenAtSql, seenMaterialsSql, waterShareSql } from "./bot-data-sql.ts";
import type { CarriedStack } from "./carried-stack.ts";
import { combatCallError, parseCombatEdit, type CombatEditOutcome } from "./combat-policy.ts";
import { FightHistory, type FightRecord } from "./fight-record.ts";
import { untilHostStarts, type FirstContact } from "./first-contact.ts";
import { type MobSource } from "./gathering/mob-source.ts";
import { type BlockCell, type BlockKind } from "./runtime-blocks.ts";
import { isLostSession, isStartingRefusal, restartedError } from "./runtime-errors.ts";
import { readEventPages, type RuntimeEvents } from "./runtime-events.ts";
import { foregroundState } from "./runtime-foreground.ts";
import { readProtectedRegions, readQueryBotData, readSeenPlaces, type KnowledgeRead, type SeenBlock } from "./runtime-query.ts";
import { peerAreasOfReply, peerRegionsInput, regionOutcome, type ProtectedArea } from "./runtime-regions.ts";
import { craftingRequirementsSchema as carriedCraftingSchema } from "./runtime-reply-schemas.ts";
import { craftingRequirementsSchema, itemFamilySchema, jsonReplySchema, policyEditSchema, readSignsSchema, regionResultSchema, sayResultSchema, smeltingRecipesSchema, toolSchemaSchema, viewAnimalsSchema, viewBoxSchema, type AnimalsRead, type SignReading } from "./runtime-schemas.ts";
import { readKnownChests } from "./chest-facts.ts";
import { callOffFight, writeChestAccess, type ChestAccess, type SideCallsRuntime } from "./runtime-side-calls.ts";
import { signClaimOfRow, signClaimsQuery, type SignClaimFact } from "./runtime-signs.ts";
import { parseStatus, type BotSnapshot } from "./runtime-status.ts";
import { BodyStopped, STOPPED_MARK, stoppedBody } from "./runtime-stopped.ts";
import { readSurface, type ColumnCorner, type SurfaceReadsRuntime } from "./runtime-surface.ts";
import { newToolClient } from "./runtime-tool-client.ts";
import type { ActionStatus, AreaOutcome, AreaRequest, BlockArea, CraftingNeeds as CoreCraftingNeeds, DropSource, FoundBlock, ForegroundState, ForegroundTool as CoreForegroundTool, ItemCount, PlayerMessage as CorePlayerMessage, PlotRequest, Position, SmeltingKnowledge, SurfaceArea, WaterShare } from "./runtime-types.ts";
import { areaKey } from "./runtime-types.ts";
import { answeredDrops, createFoodsReader, readBiomesSeen, readMobWhereabouts, readNameFacts, readNearestBiome, type WorldReadsRuntime } from "./world-reads.ts";

export { BodyDown, type BodyRestart } from "./body-down.ts";
export type { KnownContainer } from "./bot-data-sql.ts";
export { readStartupFights } from "./event-page.ts";
export type { MobSource } from "./gathering/mob-source.ts";
export { errorCode } from "./runtime-errors.ts";
export type { HurtBy, RuntimeEvents } from "./runtime-events.ts";
export type { KnowledgeRead, SeenBlock } from "./runtime-query.ts";
export type { ProtectedArea } from "./runtime-regions.ts";
export { newToolClient };
export { parsePlaceSign, viewBoxSchema, type AnimalGroup, type AnimalsRead, type PlaceSignOutcome, type SignReading } from "./runtime-schemas.ts";
export { signClaimsQuery, type SignClaimFact } from "./runtime-signs.ts";
export type { CarriedFood, NearbyMob, RawFoodRule } from "./status-snapshot.ts";
export type { ActionStatus, AreaOutcome, AreaRequest, BlockArea, DropSource, FoundBlock, ForegroundState, ItemCount, NearbyPlayer, PlotRequest, Position, SmeltingKnowledge, SmeltingRecipe, WaterShare } from "./runtime-types.ts";
export { areaKey } from "./runtime-types.ts";
export type { CarriedStack };
export type { BotSnapshot } from "./runtime-status.ts";

export type { BlockCell, BlockKind, ToolClass } from "./runtime-blocks.ts";

export interface PlayerMessage extends CorePlayerMessage {
  /** Blocks between the speaker and the bot, when the server's Localized Chat mod says so. */
  readonly distance?: number;
}

/** Foreground tools the brain drives (all are body-locking tasks in the runtime). */
export type ForegroundTool = CoreForegroundTool | "fight_player";

export interface CraftingNeeds extends CoreCraftingNeeds {
  /**
   * What the plan takes from the inventory, intermediates included (`carriedMaterials` of the runtime's plan, which uses
   * what is carried first: packed_mud for mud_bricks). Absent: the plan names none.
   */
  readonly carried?: readonly ItemCount[];
}

/** The name `view_blocks` gives a cell in a chunk that is not loaded (`src/actions/view-blocks/view-blocks.ts`). */
const UNLOADED_CELL = "unloaded";

/** What a brain needs from one bot. Implemented over MCP ({@link McpBotRuntime}) and by fakes in tests. */
export interface BotRuntime extends WorldReadsRuntime, SurfaceReadsRuntime, SideCallsRuntime {
  setCombatPolicy(changes: Readonly<Record<string, unknown>>, revision: string, reason: string): Promise<CombatEditOutcome>;
  status(): Promise<BotSnapshot>;
  /** The stop the body met (a call threw it), until a call is answered; null while the body runs. */
  bodyStopped(): BodyStopped | null;
  /** Called once when a call is answered after the body was stopped (the agent says the body is back). */
  onBodyBack?: () => void;
  /** Registry members of an item family, in registry order. */
  itemFamily(family: string): Promise<readonly string[]>;
  /** Read a sign at one loaded cell, or, given a distance, the loaded signs that close to the bot (at most 32). */
  readSigns(at: Position | number): Promise<readonly SignReading[]>;
  /**
   * What crafting these items would take from the current inventory; crafts nothing. `prefer`: materials to plan with,
   * in order, where recipes accept several and none is carried (the woods growing nearby).
   */
  craftingNeeds(items: readonly ItemCount[], prefer?: readonly string[], avoid?: readonly string[]): Promise<CraftingNeeds>;
  /** The furnace recipes making these items, from the game data the runtime ships (`view_smelting_recipes`). */
  smeltingRecipes(items: readonly string[]): Promise<SmeltingKnowledge>;
  /**
   * The blocks each item drops from by an ordinary break, wild blocks before planted crops, the likeliest first
   * (`view_block_drops`, the game's loot tables); none for an item no block drops.
   */
  blockSources(items: readonly string[]): Promise<Readonly<Record<string, readonly DropSource[]>>>;
  /** The mobs each item drops from when killed, likeliest first, hostile ones marked (`view_block_drops`). */
  mobSources(items: readonly string[]): Promise<Readonly<Record<string, readonly MobSource[]>>>;
  /** What each block drops when broken without silk touch or shears (`view_block_drops`, the game's loot tables). */
  blockDrops(blocks: readonly string[]): Promise<Readonly<Record<string, readonly string[]>>>;
  /** Every block of the box between two corners (inclusive), read in slices through `view_blocks`. */
  blocksIn(min: Position, max: Position): Promise<BlockArea>;
  /** The nearest loaded blocks of that name (or the runtime's `logs` selector: any wood), nearest first (`view_blocks` find). */
  findBlocks(name: string, limit: number): Promise<readonly FoundBlock[]>;
  /**
   * The explored chunk nearest to `from`, in the dimension she is in and farther than `beyond` blocks, where this block
   * was seen (the bot data's frontier map records the materials of every chunk it loaded), else one in another
   * dimension; with its dimension; null when none. Closer chunks
   * are left out: the caller has just searched them, so a record there is stale (live 2026-10-03: logs cut long ago
   * sent Vex to "7 blocks south-west" again and again).
   */
  seenAt(block: string, from: Position, beyond: number): Promise<SeenBlock | null>;
  /** The places (chunk middles) in the dimension she is in where it saw `block`, farther than `beyond`, nearest first, at most `limit`. */
  seenPlaces(block: string, from: Position, beyond: number, limit: number): Promise<readonly SeenBlock[]>;
  /** Source places with transport and SQL-limit evidence; an explicit dimension reuses the caller's snapshot. */
  readSeenPlaces(block: string, from: Position, beyond: number, limit: number, dimension?: string): Promise<KnowledgeRead<SeenBlock>>;
  /**
   * Which of these blocks the frontier map saw in the explored chunks of `dimension` (default: the one she is in) within
   * `within` blocks of `from`, by name; null when the read failed or an id is no Minecraft id, never "none seen" (a failed
   * read must not read as an absence).
   */
  seenMaterials(blocks: readonly string[], from: Position, within: number, dimension?: string): Promise<readonly string[] | null>;
  /**
   * The explored chunks (in the dimension she is in) a straight line from `from` to `to` crosses, and their mean surface water share
   * (0..1, the bot data's frontier map); null when it crosses none it has explored.
   */
  waterAlong(from: Position, to: Position, dimension?: string): Promise<WaterShare | null>;
  /** Surface water share of this position's explored chunk, null when unknown. */
  chunkWater(position: Position): Promise<number | null>;
  /** The middle of the nearest explored chunk (in the dimension she is in) whose surface is mostly land; null when it knows none. */
  nearestLand(from: Position): Promise<{ readonly x: number; readonly z: number } | null>;
  /**
   * How far along the straight line from `from` toward `to` the first chunk it has never seen is (blocks, to that
   * chunk's middle); null when every chunk on the line is explored.
   */
  unseenAlong(from: Position, to: Position): Promise<number | null>;
  /** Exact cells (`view_blocks` cells, at most 32), in the order asked: a waterlogged block is a per-cell fact the per-name kinds cannot see. */
  cellsAt(positions: readonly Position[]): Promise<readonly BlockCell[]>;
  /** Game data of these block names (`view_blocks` kinds); a name Minecraft has no block for is left out. */
  blockKinds(names: readonly string[]): Promise<Readonly<Record<string, BlockKind>>>;
  /** One public chat line; runs beside the foreground action (chat does not take the body). */
  /** Public chat, or with `to` a whisper to that player online (`send_message`); `shout` reaches everyone (localized chat only). */
  say(message: string, to?: string, shout?: boolean): Promise<{ readonly status: ActionStatus; readonly error: string | null }>;
  /**
   * Whether routes may dig the block under the bot (a survival-policy setting, merged with the others). The runtime
   * resets every override on death and dimension change, so the brain checks it again from each snapshot.
   */
  setDigStraightDown(allowed: boolean, revision: string): Promise<boolean>;
  /**
   * Whether `view_status` reports where a foreground route first goes under the open sky (`navigation.report_open_sky`);
   * the route is never changed by it. Read back as `BotSnapshot.coverExit`.
   */
  setReportOpenSky(on: boolean, revision: string): Promise<boolean>;
  /** The blocks routes may place as scaffolding (runtime survival policy `navigation.scaffold_blocks`). */
  setScaffoldBlocks(blocks: readonly string[], revision: string): Promise<boolean>;
  /**
   * The values the runtime's contract lets input `property` of `tool` take (its schema's enum: the liquids `use_bucket`
   * fills); none when the tool or property is unknown or has no enum.
   */
  toolEnum(tool: string, property: string): Promise<readonly string[]>;
  /** Incoming player messages since the last call (the runtime keeps the read cursor). */
  readEvents(): Promise<RuntimeEvents>;
  /** The fights seen so far (from the events read and the startup load). */
  recentFights(): readonly FightRecord[];
  loadFights(username: string): Promise<void>;
/**
   * The containers `owner` placed itself (`placed_containers`), plus the ones it opened inside a protected region it
   * owns, in `dimension` (`BotSnapshot.dimension`, either spelling), within `within` blocks of `near` (horizontally),
   * nearest first. A chest it only opened elsewhere (a village's, another bot's) is not listed; unreadable areas count as no village. `areas`: the caller's one read of the protected areas, shared with its filter.
   */
  knownContainers(owner: string, near: Position, within: number, dimension: string, areas?: BotRuntime["readProtectedRegions"]): Promise<readonly KnownContainer[]>;
  readKnownContainers(owner: string, near: Position, within: number, dimension: string): Promise<KnowledgeRead<KnownContainer>>;
  /** One read-only SQL statement over the bot's data (`query_bot_data`), as rows of cells in column order. */
  queryBotData(sql: string): Promise<readonly (readonly (string | number | null)[])[]>;
  submit(tool: ForegroundTool, input: Readonly<Record<string, unknown>>, rationale: string, waitMs: number): Promise<ForegroundState>;
  wait(actionId: string, timeoutMs: number): Promise<ForegroundState>;
  cancel(actionId: string, reason: string): Promise<void>;
  /** Protects a box (`protect_region`, ADR-012); runs beside the foreground action. */
  protectRegion(request: AreaRequest): Promise<AreaOutcome>;
  /** Reserves a plot on a centre (`protect_region` with `plot`, ADR-035): the runtime runs the plot rule. */
  protectPlot(request: PlotRequest): Promise<AreaOutcome>;
  /** Removes one protected box (`unprotect_region`). */
  unprotectRegion(regionId: number): Promise<{ readonly status: "succeeded" } | { readonly status: "failed"; readonly error: string }>;
  /** Every protected box in this bot's data, oldest first. */
  protectedRegions(): Promise<readonly ProtectedArea[]>;
  /** This bot's protected boxes with evidence that none were hidden by a truncated response. */
  readProtectedRegions(): Promise<KnowledgeRead<ProtectedArea>>;
  /** The other bots' protected boxes the runtime's guards read, in this bot's dimension within `radius` horizontal blocks of `center` (`view_protected_regions`, at most 200, nearest first). */
  peerRegions(center: Position, radius: number): Promise<readonly ProtectedArea[]>;
  /** Others' claims in `at.dimension` (never `self`'s own), nearest first, at most 200 (`signClaimsQuery`). */
  signClaims(self: string, at: { readonly position: Position; readonly dimension: string }): Promise<readonly SignClaimFact[]>;
  close(): Promise<void>;
}

/** `view_blocks` box limits (src/actions/view-blocks/contract.ts): 9 wide, 7 high per read. */
export const BOX_HALF_WIDTH = 4;
export const BOX_HALF_HEIGHT = 3;

/** The runtime contract's longest rationale (`rationaleSchema` in src/server/mcp.ts); a longer one fails the whole call. */
const MAX_RATIONALE = 200;

/** {@link BotRuntime} over one mine-ai-mcp host's Streamable HTTP endpoint (ADR-002: one MCP connection per bot). */
/** The part of the MCP client the runtime client uses; tests give a fake. */
export interface ToolClient {
  callTool(call: { name: string; arguments: Record<string, unknown> }): Promise<Record<string, unknown>>;
  /** The runtime's tools with their input schemas (JSON Schema); a client that cannot list them leaves this out. */
  listTools?(): Promise<{ readonly tools: readonly { readonly name: string; readonly inputSchema: unknown }[] }>;
  close(): Promise<void>;
}

export class McpBotRuntime implements BotRuntime {
  private readonly fights = new FightHistory();
  /** The failure that made the client stale, until a new session is open. */
  private lost: Error | null = null;
  /** Set by `close()`: the brain is done with this runtime, so no session is reopened or kept after it. */
  private closed = false;
  /** The stop the body met, until a call is answered: `bodyStopped()` reads it, `onBodyBack` follows the answer. */
  private stopped: BodyStopped | null = null;
  /** Called once, when a call is answered after the body was stopped. */
  onBodyBack?: () => void;

  private constructor(private client: ToolClient, private readonly reopen: () => Promise<ToolClient>, private readonly username: string) {}

  /** The tools' input schemas, listed once per session (empty when the listing cannot be read). */
  private toolSchemas: Map<string, unknown> | null = null;

  static async connect(url: string, clientName: string, username: string, contact: FirstContact = {}): Promise<McpBotRuntime> {
    const open = async (): Promise<ToolClient> => {
      const client = newToolClient(clientName);
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { fetch: contact.fetch }));
      return client;
    };
    return new McpBotRuntime(await untilHostStarts("the connection", open, contact), open, username);
  }

  /** A runtime client over a given tool client, `reopen` giving the next one after a lost session (tests). */
  static over(client: ToolClient, username: string, reopen: () => Promise<ToolClient> = async () => client): McpBotRuntime {
    return new McpBotRuntime(client, reopen, username);
  }

  async status(): Promise<BotSnapshot> {
    return parseStatus(await this.call("view_status", {}, "Look around before deciding."));
  }

  async itemFamily(family: string): Promise<readonly string[]> {
    const { result } = itemFamilySchema.parse(await this.call("view_item_family", { family }, "Find the items in this family."));
    return result.members;
  }

  async readSigns(at: Position | number): Promise<readonly SignReading[]> {
    const { result } = readSignsSchema.parse(await this.call("read_signs", typeof at === "number" ? { max_distance: at, limit: 32 } : { ...at }, "Read the sign at this cell."));
    if (result.status !== "succeeded") throw new Error(result.error ?? "The sign read did not finish; move closer and read again.");
    return result.signs;
  }

  /** The farm animals in a box of cells (and their margin), grouped by name and age; a read that did not finish throws. */
  async viewAnimals(min: Position, max: Position, margin: number): Promise<AnimalsRead> {
    const { result } = viewAnimalsSchema.parse(await this.call("view_animals", { min: { ...min }, max: { ...max }, margin }, "Count the farm animals in this box."));
    if (result.status !== "succeeded") throw new Error(result.error ?? "The animal read did not finish; read a smaller box and try again.");
    return { loaded: result.loaded, groups: result.groups };
  }

  async setScaffoldBlocks(blocks: readonly string[], revision: string): Promise<boolean> {
    const reason = "What I am fetching is for my work, not for scaffolding on the way.";
    const input = { operation: "set", expected_revision: revision, changes: { navigation: { scaffold_blocks: [...blocks] } }, lifetime: { kind: "session" }, reason };
    const { result } = policyEditSchema.parse(await this.call("set_survival_policy", input, reason));
    return result.status === "succeeded";
  }

  async setCombatPolicy(changes: Readonly<Record<string, unknown>>, revision: string, reason: string): Promise<CombatEditOutcome> {
    const input = { operation: "set", expected_revision: revision, changes: { combat: changes }, lifetime: { kind: "standing" }, reason };
    try {
      return parseCombatEdit(await this.call("set_survival_policy", input, reason));
    } catch (error) {
      return { ok: false, revision: null, error: combatCallError(error) };
    }
  }

  async setDigStraightDown(allowed: boolean, revision: string): Promise<boolean> {
    const reason = allowed ? "I may dig straight down." : "I never dig straight down: I go down by staircase.";
    const input = { operation: "set", expected_revision: revision, changes: { navigation: { dig_straight_down: allowed } }, lifetime: { kind: "session" }, reason };
    const { result } = policyEditSchema.parse(await this.call("set_survival_policy", input, reason));
    return result.status === "succeeded";
  }

  async setReportOpenSky(on: boolean, revision: string): Promise<boolean> {
    const reason = on ? "Report in view_status where my foreground route first leaves cover; routes are not changed." : "Stop reporting where routes leave cover; routes are not changed.";
    const input = { operation: "set", expected_revision: revision, changes: { navigation: { report_open_sky: on } }, lifetime: { kind: "session" }, reason };
    const { result } = policyEditSchema.parse(await this.call("set_survival_policy", input, reason));
    return result.status === "succeeded";
  }

  async craftingNeeds(items: readonly ItemCount[], prefer: readonly string[] = [], avoid: readonly string[] = []): Promise<CraftingNeeds> {
    const input = { items: items.map(({ item, count }) => ({ item_name: item, count })), ...(prefer.length > 0 && { prefer: [...prefer] }), ...(avoid.length > 0 && { avoid: [...avoid] }) };
    const reply = await this.call("view_crafting_requirements", input, "Work out what crafting these would take.");
    const { result } = craftingRequirementsSchema.parse(reply);
    // `ingredients` is read by the schema of runtime-schemas.ts, `carriedMaterials` by the one of runtime-reply-schemas.ts.
    const carried = carriedCraftingSchema.parse(reply).result.requirements?.plan?.carriedMaterials ?? [];
    // Only an item Minecraft does not have fails without a plan.
    const plan = result.requirements?.plan;
    if (plan === undefined) return { status: "unknown", missing: [], ...(result.error !== undefined && { error: result.error }) };
    const steps = plan.steps ?? [];
    const inputs = new Set([...plan.requiredMaterials, ...steps.flatMap(({ ingredients }) => ingredients ?? [])].map(({ item }) => item));
    const recipes = steps.flatMap(({ item, ingredients }) => item !== undefined && ingredients !== undefined && ingredients.every((entry) => entry.count !== undefined) ? [{ result: item, ingredients: ingredients.map(({ item: name, count }) => ({ item: name, count: count! })) }] : []);
    const complete = plan.steps !== undefined && recipes.length === steps.length && (plan.status === "ready" || plan.status === "missing_materials");
    return {
      status: plan.status,
      missing: plan.missingMaterials.map(({ item, count }) => ({ item, count })),
      inputs: [...inputs],
      carried: carried.map(({ item, count }) => ({ item, count })),
      ...(complete && { recipes }),
      ...(plan.ingredients !== undefined && { ingredients: plan.ingredients }),
    };
  }

  async smeltingRecipes(items: readonly string[]): Promise<SmeltingKnowledge> {
    const { result } = smeltingRecipesSchema.parse(await this.call("view_smelting_recipes", { items: [...items] }, "Work out what a furnace can make."));
    const smelting = result.smelting;
    const known = smelting !== undefined && (result.status === "succeeded" || smelting.items.length < items.length); // an item the server does not know is left out of a "failed" answer: no failed read
    return {
      status: known ? "known" : "unknown",
      recipes: Object.fromEntries((smelting?.items ?? []).map(({ item, recipes }) => [item, recipes])),
      fuels: Object.fromEntries((smelting?.fuels ?? []).map(({ item, itemsSmelted }) => [item, itemsSmelted])),
    };
  }

  async blockSources(items: readonly string[]): Promise<Readonly<Record<string, readonly DropSource[]>>> {
    const { items: read } = answeredDrops(await this.call("view_block_drops", { items: [...items] }, "Work out which blocks drop what I need."));
    return Object.fromEntries(read.map(({ item, sources }) => [item, sources]));
  }

  async mobSources(items: readonly string[]): Promise<Readonly<Record<string, readonly MobSource[]>>> {
    const { items: read } = answeredDrops(await this.call("view_block_drops", { items: [...items] }, "Work out which animals drop what I need."));
    return Object.fromEntries(read.map(({ item, mobs }) => [item, mobs]));
  }

  async blockDrops(blocks: readonly string[]): Promise<Readonly<Record<string, readonly string[]>>> {
    const { blocks: read } = answeredDrops(await this.call("view_block_drops", { blocks: [...blocks] }, "Work out what breaking a block gives."));
    // A drop that needs a tool (silk touch, shears) is not what an ordinary break gives.
    return Object.fromEntries(read.map(({ block, drops }) => [block, [...new Set(drops.filter((drop) => drop.tool === undefined).map((drop) => drop.item))]]));
  }

  async blocksIn(min: Position, max: Position): Promise<BlockArea> {
    return readBlockBox((input) => this.call("view_blocks", input, "Look at the ground I am to work."), min, max);
  }

  surfaceIn(min: ColumnCorner, max: ColumnCorner): Promise<SurfaceArea> { return readSurface(min, max, (tile) => this.call("view_blocks", { surface: tile }, "Look at the ground of the area I am to work.")); }

  async cellsAt(positions: readonly Position[]): Promise<readonly BlockCell[]> {
    const read = viewBoxSchema.parse(await this.call("view_blocks", { cells: positions.map(({ x, y, z }) => ({ x, y, z })) }, "Look at these exact cells.")).result.blocks;
    const answered = new Map((read?.cells ?? []).map((cell) => [areaKey(cell.x, cell.y, cell.z), cell]));
    return positions.map(({ x, y, z }) => {
      const cell = answered.get(areaKey(x, y, z));
      return { name: cell?.name ?? UNLOADED_CELL, holdsWater: cell?.holds_water === true, loaded: cell !== undefined && cell.name !== UNLOADED_CELL, ...(cell?.open !== undefined && { open: cell.open }) };
    });
  }

  async findBlocks(name: string, limit: number): Promise<readonly FoundBlock[]> {
    const read = viewBoxSchema.parse(await this.call("view_blocks", { find: { block_names: [name], limit } }, `Find ${name}.`)).result.blocks;
    return (read?.find?.[0]?.listed ?? []).map(({ x, y, z, name: found, situation }) => ({ x, y, z, name: found, ...(situation !== undefined && { situation }) }));
  }

  /** The status read in flight, shared by the frontier reads started meanwhile; cleared when it settles. */
  #dimensionRead: Promise<string> | null = null;

  /**
   * The dimension she is in now (read fresh: a portal changes it between two steps), as the frontier map's queries need it.
   * Reads started while one status read is in flight share it; once it settles the next read asks again.
   */
  private dimensionNow(): Promise<string> {
    if (this.#dimensionRead !== null) return this.#dimensionRead;
    const read = this.status().then((snapshot) => snapshot.dimension);
    this.#dimensionRead = read;
    void read.finally(() => {
      this.#dimensionRead = null;
    }).catch(() => {});
    return read;
  }

  async seenAt(block: string, from: Position, beyond: number): Promise<SeenBlock | null> {
    const sql = seenAtSql(block, from, beyond, await this.dimensionNow());
    const row = sql === null ? undefined : (await this.queryBotData(sql))[0];
    return row === undefined ? null : { dimension: String(row[0]), x: Number(row[1]), z: Number(row[2]) };
  }

  async seenPlaces(block: string, from: Position, beyond: number, limit: number): Promise<readonly SeenBlock[]> {
    return (await this.readSeenPlaces(block, from, beyond, limit)).values;
  }

  async readSeenPlaces(block: string, from: Position, beyond: number, limit: number, dimension?: string): Promise<KnowledgeRead<SeenBlock>> {
    return readSeenPlaces((sql) => this.readQueryBotData(sql), block, from, beyond, limit, dimension ?? await this.dimensionNow());
  }

  async seenMaterials(blocks: readonly string[], from: Position, within: number, dimension?: string): Promise<readonly string[] | null> {
    try {
      const sql = seenMaterialsSql(blocks, from, within, dimension ?? await this.dimensionNow());
      if (sql === null) return null;
      const read = await this.readQueryBotData(sql);
      return read.complete ? read.values.map((row) => String(row[0])) : null;
    } catch {
      return null;
    }
  }

  async waterAlong(from: Position, to: Position, dimension?: string): Promise<WaterShare | null> {
    const chunks = chunksAlong(from, to);
    const sql = chunks.length === 0 ? null : waterShareSql(chunks, dimension ?? await this.dimensionNow());
    const [count, share] = (sql === null ? undefined : (await this.queryBotData(sql))[0]) ?? [0, null];
    return Number(count) === 0 || share === null ? null : { chunks: Number(count), share: Number(share) };
  }

  async chunkWater(position: Position): Promise<number | null> {
    const sql = waterShareSql([[Math.floor(position.x / 16), Math.floor(position.z / 16)]], await this.dimensionNow());
    const [count, share] = (sql === null ? undefined : (await this.queryBotData(sql))[0]) ?? [0, null];
    return Number(count) === 0 || share === null ? null : Number(share);
  }

  async unseenAlong(from: Position, to: Position): Promise<number | null> {
    const chunks = chunksAlong(from, to);
    if (chunks.length === 0) return null;
    const sql = exploredChunksSql(chunks, await this.dimensionNow());
    const rows = sql === null ? [] : await this.queryBotData(sql);
    return firstUnseen(from, chunks, new Set(rows.map((row) => `${Number(row[0])},${Number(row[1])}`)));
  }

  async nearestLand(from: Position): Promise<{ readonly x: number; readonly z: number } | null> {
    const sql = nearestLandSql(from, await this.dimensionNow());
    const row = sql === null ? undefined : (await this.queryBotData(sql))[0];
    return row === undefined ? null : { x: Number(row[0]), z: Number(row[1]) };
  }
  readonly callOffFight = (player: string) => callOffFight((name, args, why) => this.call(name, args, why), player);
  readonly chestAccess = (access: ChestAccess) => writeChestAccess((name, args, why) => this.call(name, args, why), access);
  readonly foods = createFoodsReader((name, args, why) => this.call(name, args, why));
  readonly mobWhereabouts = (mobs: readonly string[]) => readMobWhereabouts((name, args, why) => this.call(name, args, why), mobs);
  readonly nameFacts = (names: readonly string[]) => readNameFacts((name, args, why) => this.call(name, args, why), names);
  readonly nearestBiome = async (biome: string, from: Position) => readNearestBiome((sql) => this.queryBotData(sql), biome, from, await this.dimensionNow());
  readonly biomesSeen = async () => readBiomesSeen((sql) => this.readQueryBotData(sql), await this.dimensionNow());

  async toolEnum(tool: string, property: string): Promise<readonly string[]> {
    if (this.toolSchemas === null) {
      // An unreadable listing is remembered as an empty one: gathering asks every round, and says why only once.
      const listed = await this.client.listTools?.().catch((error: unknown) => {
        console.warn(`[runtime] the tool listing cannot be read, so no tool's allowed values are known: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      });
      this.toolSchemas = new Map(listed?.tools.map((entry) => [entry.name, entry.inputSchema]));
    }
    const read = toolSchemaSchema.safeParse(this.toolSchemas.get(tool));
    return read.data?.properties?.[property]?.enum ?? [];
  }

  async blockKinds(names: readonly string[]): Promise<Readonly<Record<string, BlockKind>>> {
    const kinds: Record<string, BlockKind> = {};
    // One read per name: an unknown name fails the whole read, and it should only leave itself out.
    for (const name of new Set(names)) {
      const read = viewBoxSchema.parse(await this.call("view_blocks", { kinds: [name] }, `Recall what ${name} is.`)).result.blocks;
      const kind = read?.kinds?.[name];
      if (kind !== undefined) kinds[name] = kind;
    }
    return kinds;
  }

  async say(message: string, to?: string, shout?: boolean): Promise<{ readonly status: ActionStatus; readonly error: string | null }> {
    const { result } = sayResultSchema.parse(await this.call("send_message", { message, ...(to !== undefined && { to }), ...(shout === true && to === undefined && { shout: true }) }, "Speak in character."));
    return { status: result.status, error: result.error ?? null };
  }

  async knownContainers(owner: string, near: Position, within: number, dimension: string, areas?: BotRuntime["readProtectedRegions"]): Promise<readonly KnownContainer[]> { return (await this.readKnownContainers(owner, near, within, dimension, areas)).values; }

  async readKnownContainers(owner: string, near: Position, within: number, dimension: string, areas: BotRuntime["readProtectedRegions"] = () => this.readProtectedRegions()): Promise<KnowledgeRead<KnownContainer>> { return readKnownChests(ownContainersSql(owner, near, within, dimension), (sql) => this.readQueryBotData(sql), (text) => this.queryBotData(text), this.username, dimension, () => areas().then((read) => read.values, () => [])); }

  async queryBotData(sql: string): Promise<readonly (readonly (string | number | null)[])[]> {
    return (await this.readQueryBotData(sql)).values;
  }

  /** Retain legacy rows while granting completeness only to a validated successful action page. */
  private async readQueryBotData(sql: string): Promise<KnowledgeRead<readonly (string | number | null)[]>> {
    return readQueryBotData((query) => this.call("query_bot_data", { sql: query }, "Remember what I knew."), sql);
  }

  async protectRegion(request: AreaRequest): Promise<AreaOutcome> {
    const input = { corner_a: request.min, corner_b: request.max, label: request.label, reason: request.reason, ...(request.owner !== undefined && { owner: request.owner }), ...(request.land !== undefined && { land: request.land }), ...(request.village === true && { village: true }) };
    return regionOutcome(this.call("protect_region", input, request.reason));
  }

  async protectPlot(request: PlotRequest): Promise<AreaOutcome> {
    const input = { plot: { kind: request.kind, center: request.centre, ...(request.small === true && { small: true }) }, label: request.label, reason: request.reason, ...(request.owner !== undefined && { owner: request.owner }), ...(request.village === true && { village: true }) };
    return regionOutcome(this.call("protect_region", input, request.reason));
  }

  async unprotectRegion(regionId: number): Promise<{ readonly status: "succeeded" } | { readonly status: "failed"; readonly error: string }> {
    const { result } = regionResultSchema.parse(await this.call("unprotect_region", { region_id: regionId }, "Release a protected area."));
    return result.status === "succeeded" ? { status: "succeeded" } : { status: "failed", error: result.error ?? result.status };
  }

  async protectedRegions(): Promise<readonly ProtectedArea[]> {
    return (await this.readProtectedRegions()).values;
  }

  async readProtectedRegions(): Promise<KnowledgeRead<ProtectedArea>> {
    return readProtectedRegions((sql) => this.readQueryBotData(sql), this.username);
  }

  async peerRegions(center: Position, radius: number): Promise<readonly ProtectedArea[]> {
    return peerAreasOfReply(await this.call(VIEW_PROTECTED_REGIONS, peerRegionsInput(center, radius), "Read the other bots' protected areas near a site."));
  }

  async signClaims(self: string, at: { readonly position: Position; readonly dimension: string }): Promise<readonly SignClaimFact[]> {
    return (await this.queryBotData(signClaimsQuery(self, at))).map(signClaimOfRow);
  }

  async readEvents(): Promise<RuntimeEvents> {
    return readEventPages((limit) => this.call("read_recent_events", { limit }, "Check for players talking to me or hitting me."), (fight) => this.fights.recordFights([fight]));
  }

  recentFights(): readonly FightRecord[] { return this.fights.recentFights(); }
  async loadFights(username: string): Promise<void> { await this.fights.loadFights(username, (sql) => this.queryBotData(sql)); }
  async submit(tool: ForegroundTool, input: Readonly<Record<string, unknown>>, rationale: string, waitMs: number): Promise<ForegroundState> {
    return foregroundState(await this.call(tool, { ...input, submission_id: randomUUID(), wait_timeout_ms: waitMs }, rationale));
  }

  async wait(actionId: string, timeoutMs: number): Promise<ForegroundState> {
    return foregroundState(await this.call("wait_for_action", { action_id: actionId, timeout_ms: timeoutMs }, "Wait for my current action."));
  }

  async cancel(actionId: string, reason: string): Promise<void> {
    await this.call("cancel_foreground_action", { action_id: actionId, reason }, "Stop my current action.");
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.client.close();
  }

  /** The stop the body met, or null while it has not met one (or a call has been answered since). */
  bodyStopped(): BodyStopped | null {
    return this.stopped;
  }

  /** Calls a tool in JSON mode and returns `response.data`; refused and failed results are data, not exceptions. */
  private async call(name: string, args: Readonly<Record<string, unknown>>, rationale: string): Promise<unknown> {
    if (this.closed) throw brainClosedError(name);
    if (this.lost !== null && !(await this.reconnect())) throw this.closed ? brainClosedError(name) : this.noSession(this.lost, name);
    try {
      const data = await this.callOnce(name, args, rationale);
      if (this.stopped !== null) {
        this.stopped = null;
        this.onBodyBack?.();
      }
      return data;
    } catch (error) {
      // A call cut by `close()` fails with whatever the closed connection says: that is not a lost session to reopen.
      if (this.closed) throw brainClosedError(name);
      if (error instanceof BodyStopped) {
        this.lost = error;
        throw this.noSession(error, name);
      }
      if (!(error instanceof LostSession)) throw error instanceof Error ? bodyDownIfSupervisor(error) : error;
      this.lost = error.cause;
      if (await this.reconnect()) throw restartedError(name);
      if (this.closed) throw brainClosedError(name);
      // A final answer met while reopening is thrown by the next call; this one throws what cut it, or the supervisor's latest failure.
      throw this.noSession(this.lost instanceof BodyStopped ? error.cause : this.lost, name);
    }
  }

  /** The error a call throws while the session is lost; a stopped body is also what `bodyStopped()` reports. */
  private noSession(error: Error, name: string): Error {
    if (error instanceof BodyStopped) this.stopped = error;
    return isStartingRefusal(error) ? restartedError(name) : bodyDownIfSupervisor(error);
  }

  /**
   * Opens a new session after a lost one (the runtime was restarted); false while it is not reachable. A refusal that
   * is the supervisor's own failure replaces the error the brain keeps (it names the latest restart time); any other
   * error leaves it as it was.
   */
  private async reconnect(): Promise<boolean> {
    try {
      const fresh = await this.reopen();
      await this.client.close().catch(() => undefined);
      if (this.closed) {
        // `close()` came while the session was opening or the old one closing: the new session is closed here and never kept.
        await fresh.close().catch(() => undefined);
        return false;
      }
      this.client = fresh;
      this.toolSchemas = null;
      this.lost = null;
      return true;
    } catch (error) {
      // The supervisor's final answer: the body is stopped for good; the next call reopens again and throws it while it stays so.
      const stopped = stoppedBody(error);
      if (stopped !== null) this.lost = stopped;
      else if (error instanceof Error && supervisorFailureOf(error) !== null) this.lost = error;
      return false;
    }
  }

  private async callOnce(name: string, args: Readonly<Record<string, unknown>>, rationale: string): Promise<unknown> {
    let reply: Awaited<ReturnType<ToolClient["callTool"]>>;
    try {
      reply = await this.client.callTool({ name, arguments: { ...args, rationale: rationale.slice(0, MAX_RATIONALE), response_format: "json" } });
    } catch (error) {
      // Checked before a lost session: the final answer also names the unresponsive runtime that it gave up on.
      const stopped = stoppedBody(error);
      if (stopped !== null) throw stopped;
      if (error instanceof Error && isLostSession(error)) throw new LostSession(error);
      throw error;
    }
    const parsed = jsonReplySchema.safeParse(reply.structuredContent);
    if (parsed.success) return parsed.data.response.data;
    // Input validation and transport errors come back without structured content, only as text.
    const text = Array.isArray(reply.content) ? reply.content.map((part) => ("text" in part ? String(part.text) : "")).join(" ") : "";
    if (text.includes(STOPPED_MARK)) throw new BodyStopped(text);
    const failure = new Error(`[MCP_CALL_FAILED] ${name}: ${text || "no structured response"}`);
    if (/\[RUNTIME_(?:UNRESPONSIVE|EXITED)\]/u.test(text)) throw new LostSession(failure);
    throw failure;
  }
}

/** The error of a call the brain closed its session under: the call may or may not have been done, and no session is reopened. */
function brainClosedError(name: string): Error {
  return new Error(`[BRAIN_CLOSED] the brain closed its session: ${name} may or may not have been done`);
}

/** The session with the runtime is gone (a thrown call, or a reply naming a killed runtime): it may have been restarted. */
class LostSession extends Error {
  constructor(override readonly cause: Error) {
    super(cause.message);
  }
}
