import assert from "node:assert/strict";
import test, { mock, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { CHEST_GRANTS_CAPABILITY, parseChestAccessRequest } from "#src/actions/chest-access/contract.ts";
import { viewProtectedRegionsResultSchema } from "#src/actions/view-protected-regions/contract.ts";
import { SurvivalPolicyState } from "#src/survival/state/survival-policy.ts";
import { createFakeBot } from "#src/test-support/fake-bot/index.ts";
import { sameDimensionSql, seenPlacesSql } from "./bot-data-sql.ts";
import { privateContainers } from "./chest-facts.ts";
import { readOwnStock } from "./relations/own-chests.ts";
import { conditionLine } from "./condition.ts";
import { everyArea } from "./protected-areas.ts";
import { BodyDown, McpBotRuntime, newToolClient, parsePlaceSign, type Position, type ToolClient } from "./runtime-client.js";
import { BodyStopped } from "./runtime-stopped.ts";
import { FakeRuntime } from "./testing.ts";
import { viewCraftingRequirementsResultSchema } from "../../src/actions/view-crafting-requirements/contract.js";
import { botDataQueryResultSchema } from "../../src/actions/query-bot-data/contract.js";
import { regionResult } from "../../src/actions/protect-region/contract.ts";

test("knowledge reads retain query completeness before mapping for both kinds", async () => {
  for (const kind of ["seen", "protected"] as const) {
    const columns = kind === "seen" ? ["x", "z", "water"] : ["id", "label", "owner", "min_x", "min_y", "min_z", "max_x", "max_y", "max_z"];
    const row = kind === "seen" ? [300, 8, 0.1] : [1, "home", "Alex", 292, 0, 0, 308, 80, 16];
    let answer: unknown;
    const requests: Parameters<ToolClient["callTool"]>[0][] = [];
    const runtime = runtimeOver({ close: async () => {}, callTool: async (input) => {
      requests.push(input);
      return { structuredContent: { response: { format: "json", data: { result: answer } } } };
    } });
    for (const count of [0, 1, 100]) for (const truncated of [true, false]) {
      const query = botDataQueryResultSchema.parse({ columns, rows: Array.from({ length: count }, () => row), returnedRows: count, truncated });
      answer = { status: "succeeded", query };
      requests.length = 0;
      const read = kind === "seen"
        ? await runtime.readSeenPlaces("oak_log", { x: 0, y: 64, z: 0 }, 64, 256, "minecraft:overworld")
        : await runtime.readProtectedRegions();
      assert.equal(read.complete, !truncated, `${count} rows, truncated=${truncated}`);
      assert.equal(read.values.length, count);
      // A cut-short page of the own rows asks for the next one; this store repeats the page, which ends the read.
      assert.deepEqual(requests.map(({ name }) => name), kind === "protected" && truncated && count > 0 ? ["query_bot_data", "query_bot_data"] : ["query_bot_data"]);
      if (count > 0) assert.deepEqual(read.values[0], kind === "seen"
        ? { dimension: "overworld", x: 300, z: 8, waterShare: 0.1 }
        : { regionId: 1, label: "home", owner: "Alex", min: { x: 292, y: 0, z: 0 }, max: { x: 308, y: 80, z: 16 } });
    }
    for (const query of [{ rows: [row] }, { columns, rows: [row], returnedRows: 0, truncated: false }, { columns: [], rows: [row], returnedRows: 1, truncated: false }, { columns, rows: [row], returnedRows: 1, truncated: "false" }, { columns, rows: [row], returnedRows: 1, truncated: false, extra: true }]) {
      answer = { status: "succeeded", query };
      const read = kind === "seen" ? await runtime.readSeenPlaces("oak_log", { x: 0, y: 64, z: 0 }, 64, 256, "overworld") : await runtime.readProtectedRegions();
      assert.equal(read.complete, false, "legacy or invalid metadata never proves completeness");
      assert.equal(read.values.length, 1, "rows-only callers keep their legacy mapping");
      assert.deepEqual(await runtime.queryBotData("SELECT 1"), [row]);
    }
    answer = { status: "failed", query: { columns, rows: [], returnedRows: 0, truncated: false } };
    assert.equal((kind === "seen" ? await runtime.readSeenPlaces("oak_log", { x: 0, y: 64, z: 0 }, 64, 256, "overworld") : await runtime.readProtectedRegions()).complete, false);
    answer = { status: "failed", error: "query unavailable" };
    await assert.rejects(kind === "seen" ? runtime.readSeenPlaces("oak_log", { x: 0, y: 64, z: 0 }, 64, 256, "overworld") : runtime.readProtectedRegions(), /QUERY_FAILED/u);
  }
});

test("seen knowledge is incomplete at its SQL limit and for invalid SQL", async () => {
  let queries = 0;
  const runtime = runtimeOver({ close: async () => {}, callTool: async () => {
    queries += 1;
    return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: botDataQueryResultSchema.parse({ columns: ["x", "z"], rows: [[300, 8]], returnedRows: 1, truncated: false }) } } } } };
  } });
  for (const limit of [0, 1, 1.5]) assert.equal((await runtime.readSeenPlaces("oak_log", { x: 0, y: 64, z: 0 }, 64, limit, "overworld")).complete, false, `SQL cap at ${limit}`);
  assert.equal((await runtime.readSeenPlaces("oak_log", { x: 0, y: 64, z: 0 }, 64, 2, "overworld")).complete, true);
  assert.equal((await runtime.readSeenPlaces("oak_log", { x: 0, y: 64, z: 0 }, 64, 2.5, "overworld")).complete, true);
  for (const limit of [NaN, Infinity, -Infinity]) assert.equal((await runtime.readSeenPlaces("oak_log", { x: 0, y: 64, z: 0 }, 64, limit, "overworld")).complete, false);
  const before = queries;
  assert.deepEqual(await runtime.readSeenPlaces("bad'block", { x: 0, y: 64, z: 0 }, 64, 256, "overworld"), { values: [], complete: false });
  assert.equal(queries, before);
});

test("seen places carry the sky mark of their material, when it is one of the three", async () => {
  for (const [sky, expected] of [["open", { sky: "open" }], ["under_water", { sky: "under_water" }], ["roofed", { sky: "roofed" }], [null, {}], ["x", {}]] as const) {
    let answer: unknown;
    const runtime = runtimeOver({ close: async () => {}, callTool: async () => ({ structuredContent: { response: { format: "json", data: { result: answer } } } }) });
    answer = { status: "succeeded", query: botDataQueryResultSchema.parse({ columns: ["x", "z", "water", "sky"], rows: [[8, 8, 0.1, sky]], returnedRows: 1, truncated: false }) };
    const read = await runtime.readSeenPlaces("oak_log", { x: 0, y: 64, z: 0 }, 64, 256, "overworld");
    assert.deepEqual(read.values, [{ dimension: "overworld", x: 8, z: 8, waterShare: 0.1, ...expected }], String(sky));
  }
});

test("the seen-places query reads each material's sky from the real schema", (t) => {
  // The scans are in the world file and the sighting in the bot's own: the same three SQL files the runtime installs.
  const schema = (name: string) => readFileSync(new URL(`../../src/bot-data/${name}`, import.meta.url), "utf8");
  const worldDirectory = mkdtempSync(path.join(tmpdir(), "brain-world-"));
  const worldFile = path.join(worldDirectory, "world-data.sqlite");
  const world = new DatabaseSync(worldFile);
  world.exec(schema("world-data.sql"));
  const database = new DatabaseSync(":memory:");
  t.after(() => { database.close(); world.close(); rmSync(worldDirectory, { recursive: true, force: true }); });
  database.exec(schema("bot-data.sql"));
  world.prepare("INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction) VALUES ('overworld|0|0', 'overworld', 0, 0, '2026-08-20T00:00:00.000Z', '2026-08-20T00:00:01.000Z', 0.1)").run();
  world.prepare("INSERT INTO frontier_chunk_materials (chunk_key, material, sky) VALUES ('overworld|0|0', 'oak_log', 'roofed')").run();
  database.prepare("INSERT INTO frontier_seen VALUES ('Ayla', 'overworld|0|0', 'overworld', 0, 0, 'now')").run();
  database.prepare("ATTACH DATABASE ? AS world").run(worldFile);
  database.exec(schema("frontier-views.sql"));
  const sql = seenPlacesSql("oak_log", { x: 0, y: 64, z: 0 }, 0, 256, "overworld");
  assert.notEqual(sql, null);
  const rows = database.prepare(sql!).all().map((row) => Object.values(row));
  assert.deepEqual(rows, [[8, 8, 0.1, "roofed"]]);
});

test("seen materials lists the names the query returns, null for a failed query or a bad id, with no query for a bad id", async () => {
  let answer: unknown;
  const requests: Parameters<ToolClient["callTool"]>[0][] = [];
  const runtime = runtimeOver({ close: async () => {}, callTool: async (input) => {
    requests.push(input);
    return { structuredContent: { response: { format: "json", data: { result: answer } } } };
  } });
  const from = { x: 0, y: 64, z: 0 };
  answer = { status: "succeeded", query: botDataQueryResultSchema.parse({ columns: ["material"], rows: [["oak_log"], ["sand"]], returnedRows: 2, truncated: false }) };
  assert.deepEqual(await runtime.seenMaterials(["oak_log", "sand", "stone"], from, 256, "minecraft:overworld"), ["oak_log", "sand"]);
  assert.match(String(requests.at(-1)?.arguments?.sql), /WHERE m\.material IN \('oak_log', 'sand', 'stone'\) AND replace\(c\.dimension, 'minecraft:', ''\) = 'overworld'/u);
  answer = { status: "failed", error: "query unavailable" };
  assert.equal(await runtime.seenMaterials(["oak_log"], from, 256, "overworld"), null);
  requests.length = 0;
  assert.equal(await runtime.seenMaterials(["bad'block"], from, 256, "overworld"), null);
  assert.equal(requests.length, 0, "a bad id is never sent");
});

test("crafting needs forwards optional avoided materials", async () => {
  let request: Parameters<ToolClient["callTool"]>[0] | undefined;
  const ingredients = [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }];
  const result = viewCraftingRequirementsResultSchema.parse({ status: "succeeded", requirements: {
    items: [{ item: "stone_pickaxe", count: 1 }], plan: {
      status: "missing_materials", missingMaterials: [ingredients[0]], requiredMaterials: ingredients,
      carriedMaterials: [ingredients[1]], requiresCraftingTable: true, tree: "stone_pickaxe x1",
      steps: [{ item: "stone_pickaxe", count: 1, applications: 1, ingredients, requiresCraftingTable: true }],
    },
  } });
  const client: ToolClient = { close: async () => {}, callTool: async (input) => {
    request = input;
    return { structuredContent: { response: { format: "json", data: { result } } } };
  } };
  const runtime = runtimeOver(client);
  const items = [{ item: "stone_pickaxe", count: 1 }];
  const needs = await runtime.craftingNeeds(items, ["cobbled_deepslate"], ["cobbled_deepslate"]);
  assert.equal(request?.name, "view_crafting_requirements");
  assert.deepEqual(request?.arguments, { items: [{ item_name: "stone_pickaxe", count: 1 }], prefer: ["cobbled_deepslate"], avoid: ["cobbled_deepslate"], rationale: "Work out what crafting these would take.", response_format: "json" });
  assert.deepEqual(needs.missing, [{ item: "cobblestone", count: 3 }]);
  assert.deepEqual(needs.recipes, [{ result: "stone_pickaxe", ingredients }]);
  for (const avoid of [undefined, []]) {
    await runtime.craftingNeeds(items, [], avoid);
    assert.deepEqual(request?.arguments, { items: [{ item_name: "stone_pickaxe", count: 1 }], rationale: "Work out what crafting these would take.", response_format: "json" });
  }
});

test("crafting needs carries the ingredients a planner failure names, and none when the answer names none", async () => {
  const plan = { status: "planner_failed", missingMaterials: [], requiredMaterials: [], carriedMaterials: [], steps: [], requiresCraftingTable: false, tree: "hay_block x1" };
  const answers = [
    viewCraftingRequirementsResultSchema.parse({ status: "failed", error: "[CRAFT_PLAN_UNAVAILABLE]", requirements: { items: [{ item: "hay_block", count: 1 }], plan: { ...plan, ingredients: ["wheat"] } } }),
    viewCraftingRequirementsResultSchema.parse({ status: "succeeded", requirements: { items: [{ item: "hay_block", count: 1 }], plan: { ...plan, status: "uncraftable", tree: "hay_block x1" } } }),
  ];
  const replies = [...answers];
  const client: ToolClient = { close: async () => {}, callTool: async () => ({ structuredContent: { response: { format: "json", data: { result: replies.shift() } } } }) };
  const runtime = runtimeOver(client);
  const named = await runtime.craftingNeeds([{ item: "hay_block", count: 1 }]);
  assert.equal(named.status, "planner_failed");
  assert.deepEqual(named.ingredients, ["wheat"]);
  assert.equal("ingredients" in (await runtime.craftingNeeds([{ item: "hay_block", count: 1 }])), false);
  const fake = new FakeRuntime();
  fake.recipes = { hay_block: { makes: 1, needs: [{ item: "wheat", count: 9 }] }, wheat: { makes: 9, needs: [{ item: "hay_block", count: 1 }] } };
  fake.unplannable = ["hay_block"];
  assert.deepEqual((await fake.craftingNeeds([{ item: "hay_block", count: 1 }])).ingredients, ["wheat"]);
});
import { stanceErrorKind } from "./combat-policy.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** A runtime over a stub client, as the bot Ayla: every test here names her, the rows and areas it reads are hers. */
const runtimeOver = (client: ToolClient, reopen?: () => Promise<ToolClient>): McpBotRuntime => McpBotRuntime.over(client, "Ayla", reopen);

/** The danger read that `status()` runs beside `view_status` (danger-places.ts, once per 10 s): not a frontier read, so these counts leave it out. */
const isDangerRead = (sql: string): boolean => sql.includes("'player_death'") && sql.includes("'survival_outcome'");
/** The SQL of a `query_bot_data` request, or "" for any other call. */
const sqlOf = (input: { readonly name: string; readonly arguments?: unknown }): string =>
  input.name === "query_bot_data" ? String((input.arguments as { sql?: unknown } | undefined)?.sql ?? "") : "";

test("fight history merges paged events with startup rows without losing chat", async () => {
  const encounter = { response: "fight", outcome: "target_died", threats: [], healthBefore: 20, healthAfter: 18 };
  const event = (n: number) => ({ type: n === 9 ? "survival_outcome" : "hostile_encounter", observedAt: `2026-01-01T00:00:0${n}Z`, payload: n === 9 ? { kind: "outcome", source: "hostile_reflex", evidence: { outcome: encounter } } : encounter });
  const message = (text: string, direction: "incoming" | "outgoing" = "incoming") => ({ type: "player_message", payload: { username: "Alex", channel: "chat", direction, message: text, addressed: true } });
  let page = 0;
  let failQuery = false;
  const client: ToolClient = { close: async () => {}, callTool: async (input) => {
    if (input.name === "query_bot_data" && failQuery) throw new Error("query unavailable");
    const data = input.name === "read_recent_events"
      ? { result: page++ === 0 ? { events: [event(1), event(2), event(3), event(4), event(5), message("hi"), message("sent", "outgoing")], remainingEventCount: 1 } : { events: [event(6), event(7), event(8), event(9), message("later"), { type: "hostile_encounter", payload: encounter }, { type: "other", observedAt: "bad", payload: encounter }], remainingEventCount: 0 } }
      : { result: { status: "succeeded", query: { rows: [...[event(8), event(7), event(6), event(5), event(4), event(3), event(2), event(1)].map((e) => [e.type, e.observedAt, JSON.stringify(e.payload)]), ["hostile_encounter", null, "{}"], ["hostile_encounter", "2026-01-10", "bad json"], ["other", "2026-01-11", "{}"]] } } };
    return { structuredContent: { response: { format: "json", data } } };
  } };
  const runtime = runtimeOver(client);
  assert.deepEqual((await runtime.readEvents()).messages.map((entry) => entry.message), ["hi", "later"]);
  assert.deepEqual(runtime.recentFights().map((fight) => fight.at), [2, 3, 4, 5, 6, 7, 8, 9].map((n) => event(n).observedAt));
  await runtime.loadFights("Alex");
  await runtime.loadFights("Alex");
  assert.deepEqual(runtime.recentFights().map((fight) => fight.at), [2, 3, 4, 5, 6, 7, 8, 9].map((n) => event(n).observedAt));
  failQuery = true;
  await assert.rejects(runtime.loadFights("Alex"), /query unavailable/u);
  assert.deepEqual(runtime.recentFights().map((fight) => fight.at), [2, 3, 4, 5, 6, 7, 8, 9].map((n) => event(n).observedAt));
});

test("combat policy writes standing changes and reads both revision locations", async () => {
  let request: Parameters<ToolClient["callTool"]>[0] | undefined;
  let data: unknown = { result: { status: "succeeded", policy: { revision: "r2" } } };
  const client: ToolClient = { callTool: async (input) => { request = input; return { structuredContent: { response: { format: "json", data } } }; }, close: async () => {} };
  const runtime = runtimeOver(client);
  assert.deepEqual(await runtime.setCombatPolicy({ critical_health: 12 }, "r1", "stance"), { ok: true, revision: "r2", error: null });
  assert.deepEqual(request?.arguments, { operation: "set", expected_revision: "r1", changes: { combat: { critical_health: 12 } }, lifetime: { kind: "standing" }, reason: "stance", rationale: "stance", response_format: "json" });
  data = { result: { status: "failed", error: "Error: [POLICY_SETTLING] wait", policy: { revision: "r3" } }, survivalPolicy: { revision: "old" } };
  assert.deepEqual(await runtime.setCombatPolicy({}, "r2", "stance"), { ok: false, revision: "r3", error: "Error: [POLICY_SETTLING] wait" });
  data = { result: { status: "failed", error: "refused" }, survivalPolicy: { revision: "r4" } };
  assert.equal((await runtime.setCombatPolicy({}, "r2", "stance")).revision, "r4");
});

test("combat policy classifies transport failures before validation failures", async () => {
  for (const text of ["[POLICY_REVISION_STALE] read", "[POLICY_SETTLING] wait", "[BODY_RESTARTED]", "[MCP_CALL_FAILED] [RUNTIME_EXITED]", "session not found", "HTTP 404", "fetch failed", "ECONNRESET", "ConnectionClosed", "RequestTimeout", "timed out"]) assert.equal(stanceErrorKind(text), "transient", text);
  for (const text of ["[MINECRAFT_DISCONNECTED] Connection lost.", "AggregateError: Policy applied, but physical reconciliation failed.", "Error: unexpected failure"]) assert.equal(stanceErrorKind(text), "transient", text);
  for (const text of ["[MCP_CALL_FAILED] invalid", "[POLICY_UNKNOWN_PATH] invalid", "[POLICY_EMPTY_CHANGE] The set names no fields."]) assert.equal(stanceErrorKind(text), "refused", text);
  const failed = sessionClient([() => Promise.reject(Object.assign(new Error("opaque"), { code: ErrorCode.RequestTimeout }))]);
  const outcome = await runtimeOver(failed).setCombatPolicy({}, "r1", "stance");
  assert.equal(stanceErrorKind(outcome.error!), "transient");
  assert.match(outcome.error!, /opaque/u);
  const validation = runtimeOver(sessionClient([async () => ({ isError: true, content: [{ type: "text", text: "invalid input" }] })]));
  assert.equal(stanceErrorKind((await validation.setCombatPolicy({}, "r1", "stance")).error!), "refused");
  const restarted = runtimeOver(sessionClient([lost]), async () => sessionClient([]));
  assert.match((await restarted.setCombatPolicy({}, "r1", "stance")).error!, /\[BODY_RESTARTED\]/u);
  const unavailable = runtimeOver(sessionClient([lost]), async () => { throw new Error("unavailable"); });
  assert.match((await unavailable.setCombatPolicy({}, "r1", "stance")).error!, /404 session not found/u);
});

test("readSigns parses four lines a side and preserves unknown text", async () => {
  const position = { x: 3, y: 64, z: -2 };
  for (const known of [true, false]) {
    const reading = { position, block: "oak_sign", known, front: ["owner", "home", "", ""], back: ["back", "", "", ""] };
    const client: ToolClient = {
      callTool: async (input) => {
        assert.equal(input.name, "read_signs");
        assert.deepEqual({ x: input.arguments?.x, y: input.arguments?.y, z: input.arguments?.z }, position);
        return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", signs: [reading] } } } } };
      }, close: async () => {},
    };
    assert.deepEqual(await runtimeOver(client).readSigns(position), [reading]);
  }
  for (const length of [3, 5]) for (const side of ["front", "back"]) {
    const reading = { position, block: "oak_sign", known: true, front: ["", "", "", ""], back: ["", "", "", ""], [side]: Array(length).fill("") };
    const client: ToolClient = { callTool: async () => ({ structuredContent: { response: { format: "json", data: { result: { status: "succeeded", signs: [reading] } } } } }), close: async () => {} };
    await assert.rejects(runtimeOver(client).readSigns(position));
  }
});

test("readSigns with a distance reads the signs round the bot with no cell, at most 32; a read that did not finish throws", async () => {
  const reading = { position: { x: 3, y: 64, z: -2 }, block: "oak_sign", known: true, front: ["", "free", "", ""], back: ["", "", "", ""] };
  const sent: unknown[] = [];
  const answer = (result: object): ToolClient => ({
    callTool: async (input) => {
      sent.push([input.name, input.arguments?.x, input.arguments?.max_distance, input.arguments?.limit]);
      return { structuredContent: { response: { format: "json", data: { result } } } };
    }, close: async () => {},
  });
  assert.deepEqual(await runtimeOver(answer({ status: "succeeded", signs: [reading] })).readSigns(8), [reading]);
  assert.deepEqual(sent, [["read_signs", undefined, 8, 32]]);
  await assert.rejects(runtimeOver(answer({ status: "failed", error: "[READ_SIGNS_UNLOADED] no", signs: [] })).readSigns(8), /READ_SIGNS_UNLOADED/u);
});

test("callOffFight calls call_off_fight with the player and reads wasMarked and fightEnded; a failed result throws its error (plan pvp-by-relationship-w2 T1)", async () => {
  const answers: unknown[] = [
    { result: { status: "succeeded", player: "Tom", wasMarked: true, fightEnded: false } },
    { result: { status: "failed", error: "[ACTION_FAILED] the fight registry is gone" } },
    { result: { status: "cancelled" } },
  ];
  const sent: { name: string; arguments?: Record<string, unknown> }[] = [];
  const client: ToolClient = {
    callTool: async (input) => {
      sent.push(input);
      return { structuredContent: { response: { format: "json", data: answers.shift() } } };
    }, close: async () => {},
  };
  const runtime = runtimeOver(client);
  assert.deepEqual(await runtime.callOffFight("Tom"), { wasMarked: true, fightEnded: false });
  assert.equal(sent[0]?.name, "call_off_fight");
  assert.equal(sent[0]?.arguments?.player, "Tom");
  await assert.rejects(runtime.callOffFight("Tom"), /\[ACTION_FAILED\] the fight registry is gone/u);
  await assert.rejects(runtime.callOffFight("Tom"), /call_off_fight cancelled/u);
});

test("chestAccess sends a grant or a revoke in the tool's own shape and reads its status and error", async () => {
  const answers: unknown[] = [
    { result: { status: "succeeded" } },
    { result: { status: "failed", error: "[ACTION_FAILED] nothing to revoke" } },
    { result: { status: "succeeded" } },
    { result: { status: "succeeded" } },
  ];
  const sent: { name: string; arguments?: Record<string, unknown> }[] = [];
  const client: ToolClient = {
    callTool: async (input) => {
      sent.push(input);
      return { structuredContent: { response: { format: "json", data: answers.shift() } } };
    }, close: async () => {},
  };
  const runtime = runtimeOver(client);
  assert.deepEqual(await runtime.chestAccess({ operation: "grant", owner: "Theo", items: [{ item: "bread", count: 3 }], minutes: 10 }), { status: "succeeded", error: null });
  assert.deepEqual(await runtime.chestAccess({ operation: "revoke", kind: "take", owner: "Theo" }), { status: "failed", error: "[ACTION_FAILED] nothing to revoke" });
  await runtime.chestAccess({ operation: "grant", kind: "put", owner: "Theo", items: [{ item: "bread", count: 3 }], minutes: 10 });
  await runtime.chestAccess({ operation: "revoke", kind: "put", owner: "Theo" });
  const [grant, revoke, put, putEnd] = sent.map(({ name, arguments: args }) => {
    const { rationale: _rationale, response_format: _format, ...input } = args!;
    return { name, input };
  });
  assert.deepEqual(grant, { name: "chest_access", input: { operation: "grant", owner: "Theo", kind: "take", items: [{ item_name: "bread", count: 3 }], minutes: 10 } });
  assert.deepEqual(revoke, { name: "chest_access", input: { operation: "revoke", kind: "take", owner: "Theo" } });
  assert.deepEqual([put!.input.kind, putEnd!.input.kind], ["put", "put"], "a put is never sent as a take");
  for (const { input } of [grant!, revoke!, put!, putEnd!]) assert.doesNotThrow(() => parseChestAccessRequest(input), "the tool accepts what is sent");
});

test("chestAccess sends the owner's report of a chest in the tool's own shape, which the tool's parser accepts", async () => {
  const sent: Record<string, unknown>[] = [];
  const client: ToolClient = {
    callTool: async (input) => {
      sent.push(input.arguments!);
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded" } } } } };
    }, close: async () => {},
  };
  const report = {
    by: "Ayla", dimension: "overworld", position: { x: 10, y: 64, z: -3 }, blockName: "chest", slotCount: 27,
    contents: [{ slot: 0, item: "bread", count: 71 }], observedAt: "2026-12-25T10:00:00.000Z",
  };
  assert.deepEqual(await runtimeOver(client).chestAccess({ operation: "report", ...report }), { status: "succeeded", error: null });
  const { rationale: _rationale, response_format: _format, ...input } = sent[0]!;
  assert.deepEqual(input, {
    operation: "report", dimension: "overworld", x: 10, y: 64, z: -3, block_name: "chest", slot_count: 27,
    contents: report.contents, by: "Ayla", observed_at: report.observedAt,
  });
  assert.deepEqual(parseChestAccessRequest(input), {
    operation: "report", dimension: "overworld", x: 10, y: 64, z: -3, blockName: "chest", slotCount: 27,
    contents: report.contents, by: "Ayla", observedAt: report.observedAt,
  });
});

test("the brain's MCP client declares the chest-grants capability, so chest_access is served to it", async (t) => {
  const server = new Server({ name: "capability-server", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = newToolClient("capability-test");
  t.after(() => client.close());
  await client.connect(clientTransport);
  assert.ok(server.getClientCapabilities()?.experimental?.[CHEST_GRANTS_CAPABILITY] !== undefined);
});

test("peerRegions calls view_protected_regions with a floored center, the radius and peers_only, and maps its rows", async () => {
  const row = { regionId: null, dimension: "minecraft:overworld", min: { x: -26, y: 70, z: 1 }, max: { x: -20, y: 82, z: 8 }, owner: "Tester", label: "small rustic house", heldBy: "Bruno", peer: true };
  const answer = { status: "succeeded", regions: [row], truncated: false };
  assert.doesNotThrow(() => viewProtectedRegionsResultSchema.parse(answer), "the fake answer is the tool's own contract");
  const sent: Record<string, unknown>[] = [];
  const client: ToolClient = {
    callTool: async (input) => {
      assert.equal(input.name, "view_protected_regions");
      sent.push({ ...input.arguments });
      return { structuredContent: { response: { format: "json", data: { result: answer } } } };
    }, close: async () => {},
  };
  const areas = await runtimeOver(client).peerRegions({ x: 0.5, y: 64, z: -3.7 }, 96);
  assert.deepEqual(sent.map(({ x, y, z, radius, peers_only }) => ({ x, y, z, radius, peers_only })), [{ x: 0, y: 64, z: -4, radius: 96, peers_only: true }]);
  assert.deepEqual(areas, [{ regionId: -1, holder: "Bruno", label: "small rustic house", owner: "Tester", min: row.min, max: row.max }]);
});

test("exitThreats: view_status with the exit cell, the hostile mobs it names; none named or a refused read gives []", async () => {
  const sent: Record<string, unknown>[] = [];
  const threats = [{ name: "creeper", distance: 3 }, { name: "zombie", distance: 6.5 }];
  const client: ToolClient = {
    callTool: async (input) => {
      assert.equal(input.name, "view_status");
      sent.push({ ...input.arguments });
      const situation = sent.length === 1 ? { nearby: { exitThreats: threats } } : { nearby: {} };
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", situation } } } } };
    }, close: async () => {},
  };
  const bot = runtimeOver(client);
  assert.deepEqual(await bot.exitThreats({ x: 0, y: 64, z: -4 }), [{ name: "creeper", distance: 3 }, { name: "zombie", distance: 6.5 }]);
  assert.deepEqual(await bot.exitThreats({ x: 0, y: 64, z: 0 }), [], "the next answer names none");
  assert.deepEqual(sent.map((argument) => argument.exit), [{ x: 0, y: 64, z: -4 }, { x: 0, y: 64, z: 0 }]);
  const refused: ToolClient = { callTool: async () => { throw new Error("view_status refused"); }, close: async () => {} };
  assert.deepEqual(await runtimeOver(refused).exitThreats({ x: 0, y: 64, z: 0 }), [], "a failed read is no threat: the flow opens the hole as before");
});

test("exitThreats: a body stop during the read rejects, it is not read as no threat", async () => {
  const stopped: ToolClient = { callTool: async () => { throw new Error("[RUNTIME_STOPPED] the body stopped"); }, close: async () => {} };
  await assert.rejects(runtimeOver(stopped).exitThreats({ x: 0, y: 64, z: 0 }), /\[RUNTIME_STOPPED\]/u);
});

test("parsePlaceSign preserves confirmation, fill evidence and every refusal", () => {
  const sign = { target: { x: 3, y: 64, z: -2 }, block: "oak_sign", facing: "north", attach: "ground", lines: ["owner", "", "", ""], confirmed: true, placed: true };
  assert.deepEqual(parsePlaceSign({ status: "succeeded", sign }), { status: "succeeded", error: null, code: null, sign });
  const fill = { ...sign, confirmed: false, placed: false };
  assert.deepEqual(parsePlaceSign({ status: "succeeded", sign: { ...sign, placed: false } }).sign, { ...sign, placed: false });
  assert.deepEqual(parsePlaceSign({ status: "partial", error: "[PLACE_SIGN_TEXT_UNCONFIRMED] Read it.", sign: fill }),
    { status: "partial", error: "[PLACE_SIGN_TEXT_UNCONFIRMED] Read it.", code: "PLACE_SIGN_TEXT_UNCONFIRMED", sign: fill });
  for (const code of ["NO_SIGN_ITEM", "CELL_TAKEN", "NO_SUPPORT", "LINES", "UNLOADED", "TEXT_UNKNOWN", "NO_EDITOR", "FAILED"]) {
    const error = `[PLACE_SIGN_${code}] Refused.`;
    const existing = { block: "oak_sign", front: ["other", "", "", ""], back: ["", "", "", ""] };
    const outcome = parsePlaceSign({ status: "failed", error, sign: fill, existing, members: ["oak_sign"] });
    assert.equal(outcome.code, `PLACE_SIGN_${code}`);
    assert.deepEqual(outcome.existing, existing);
    assert.deepEqual(outcome.members, ["oak_sign"]);
  }
  for (const length of [3, 5]) {
    const invalid = Array(length).fill("");
    assert.throws(() => parsePlaceSign({ status: "succeeded", sign: { ...sign, lines: invalid } }));
    for (const side of ["front", "back"]) {
      assert.throws(() => parsePlaceSign({ status: "failed", error: "[PLACE_SIGN_CELL_TAKEN] Refused.", sign, existing: { block: "oak_sign", [side]: invalid } }));
    }
  }
});

test("itemFamily parses members", async () => {
  let request: unknown;
  const client: ToolClient = {
    callTool: async (input) => {
      request = input;
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", family: "sign", members: ["oak_sign", "spruce_sign"] } } } } };
    },
    close: async () => {},
  };
  assert.deepEqual(await runtimeOver(client).itemFamily("sign"), ["oak_sign", "spruce_sign"]);
  assert.equal((request as { name: string }).name, "view_item_family");
  assert.equal((request as { arguments: { family: string } }).arguments.family, "sign");
});

function dropsClient(sources: readonly Record<string, unknown>[]): ToolClient {
  const data = { result: { drops: { items: [{ item: "wheat", sources, mobs: [] }], blocks: [] } } };
  return { callTool: async () => ({ structuredContent: { response: { format: "json", data } } }), close: async () => {} };
}

test("mobSources preserves every source assessment and accepts older runtime replies", async () => {
  const sources = [
    { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, spawnsInDimension: true, spawnData: true, biomes: ["mushroom_fields"], elsewhere: [], explored: { biome: "mushroom_fields", x: 24, z: 8, distance: 9 }, sightings: [{ x: 210, y: 64, z: -40, distance: 130, minutesAgo: 4, count: 3 }], fight: { margin: 1.33, fightMargin: 1.5, estimate: "species" } },
    { mob: "hoglin", chance: 1, hostile: true, spawnData: true, biomes: [], elsewhere: ["the_nether"], explored: null, fight: { margin: null, fightMargin: 1.5, estimate: "species" } },
    { mob: "cow", chance: 1, hostile: false, loaded: 0, lastSeen: { x: 210, y: 64, z: -40, distance: 130, minutesAgo: 4, count: 3 } },
  ];
  const data = { result: { drops: { items: [{ item: "beef", sources: [], mobs: sources }], blocks: [] } } };
  const client: ToolClient = { callTool: async () => ({ structuredContent: { response: { format: "json", data } } }), close: async () => {} };
  assert.deepEqual(await runtimeOver(client).mobSources(["beef"]), { beef: sources });
});

test("mobWhereabouts, nameFacts and nearestBiome send their own lists and read the replies (plan 2026-12-07-l4b-explore-search Task A)", async () => {
  const sheep = { mob: "sheep", hostile: false, spawnsInDimension: true, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null };
  const plains = { name: "plains", block: false, item: false, mob: false, creature: false, biome: true, biomeDimension: "overworld", biomeCategory: "plains", closest: [] };
  const requests: Parameters<ToolClient["callTool"]>[0][] = [];
  const rows: (readonly (string | number | null)[])[] = [[24, 8]];
  const status = statusClient({ dimension: "overworld" });
  const client: ToolClient = { close: async () => {}, callTool: async (input) => {
    requests.push(input);
    if (input.name === "view_status") return status.callTool(input);
    if (input.name === "query_bot_data") return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { columns: ["x", "z"], rows, returnedRows: rows.length, truncated: false } } } } } };
    return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", drops: { items: [], blocks: [], mobs: [sheep], names: [plains] } } } } } };
  } };
  const runtime = runtimeOver(client);
  assert.deepEqual(await runtime.mobWhereabouts(["sheep"]), { sheep });
  const sentMobs = requests.at(-1)!.arguments as Record<string, unknown>;
  assert.deepEqual(sentMobs.mobs, ["sheep"]);
  assert.equal("items" in sentMobs, false, "a mobs read sends no items");
  assert.deepEqual(await runtime.nameFacts(["plains"]), { plains });
  assert.deepEqual((requests.at(-1)!.arguments as Record<string, unknown>).names, ["plains"]);
  requests.length = 0;
  assert.deepEqual(await runtime.nearestBiome("mushroom_fields", { x: 15, y: 64, z: 8 }), { x: 24, z: 8, distance: 9 });
  const frontier = requests.filter((input) => !isDangerRead(sqlOf(input)));
  assert.deepEqual(frontier.map(({ name }) => name), ["view_status", "query_bot_data"]);
  assert.match(String((frontier[1]!.arguments as Record<string, unknown>).sql), /frontier_chunk_biomes[\s\S]*mushroom_fields/u);
});

test("drop sources preserve planted seeds, wild sources and replies from an older runtime", async () => {
  for (const { sources, expected } of [
    { sources: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }, { block: "grass", chance: 0.1, planted: false }],
      expected: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }, { block: "grass", chance: 0.1, planted: false }] },
    { sources: [{ block: "wheat", chance: 1, planted: true }], expected: [{ block: "wheat", chance: 1, planted: true }] },
  ]) {
    assert.deepEqual((await runtimeOver(dropsClient(sources)).blockSources(["wheat"]))["wheat"], expected);
  }
});

// An action that ends as a runtime failure still answers, with no data: that is no "nothing drops it" (review 2026-12-26).
test("a drop read that ended as a runtime failure throws in all three reads", async () => {
  const data = { result: { kind: "runtime_failure", status: "failed", error: "Bot disconnected." } };
  const runtime = runtimeOver({ callTool: async () => ({ structuredContent: { response: { format: "json", data } } }), close: async () => {} });
  for (const read of [() => runtime.blockSources(["sand"]), () => runtime.mobSources(["bone"]), () => runtime.blockDrops(["sand"])]) {
    await assert.rejects(read(), /^Error: could not read what drops \(Bot disconnected\.\): try again$/u);
  }
});

function boxClient(kinds: Record<string, unknown>): ToolClient {
  const data = { result: { blocks: { box: { layers: [{ y: 64, rows: [{ z: 0, blocks: ["dirt", "water"] }] }], kinds }, find: null } } };
  return { callTool: async () => ({ structuredContent: { response: { format: "json", data } } }), close: async () => {} };
}

test("box kinds preserve new runtime facts and the exact shape of older replies", async () => {
  for (const { kinds, expected } of [
    { kinds: {
      dirt: { tool: "shovel", solid: true, full_cube: true, harvest: null, hardness: 0.5, fluid: false, falls: false, tags: ["mineable/shovel"], known: true },
      sand: { tool: "shovel", solid: true, full_cube: true, harvest: null, hardness: 0.5, fluid: false, falls: true, known: true },
      water: { tool: null, solid: false, full_cube: false, harvest: null, hardness: null, fluid: true, tags: [], known: true },
      torch: { tool: null, solid: false, full_cube: false, harvest: null, hardness: 0, fluid: false, falls: false, emit_light: 14, tags: [], known: true },
    }, expected: {
      dirt: { tool: "shovel", solid: true, fullCube: true, harvest: null, hardness: 0.5, fluid: false, falls: false, tags: ["mineable/shovel"], known: true },
      sand: { tool: "shovel", solid: true, fullCube: true, harvest: null, hardness: 0.5, fluid: false, falls: true, known: true },
      water: { tool: null, solid: false, fullCube: false, harvest: null, hardness: null, fluid: true, tags: [], known: true },
      torch: { tool: null, solid: false, fullCube: false, harvest: null, hardness: 0, fluid: false, falls: false, emitLight: 14, tags: [], known: true },
    } },
    { kinds: { dirt: { tool: "shovel", solid: true, full_cube: true, harvest: null } },
      expected: { dirt: { tool: "shovel", solid: true, fullCube: true, harvest: null } } },
    { kinds: { stone: { tool: "pickaxe", solid: true, full_cube: true, harvest: null, emit_light: 0 } },
      expected: { stone: { tool: "pickaxe", solid: true, fullCube: true, harvest: null, emitLight: 0 } } },
  ]) {
    const area = await runtimeOver(boxClient(kinds)).blocksIn({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 });
    assert.deepEqual(area.kinds, expected);
  }
});

test("surfaceIn reads an area in tiles of at most 64 columns a side and keeps each column's answer, null when unloaded (plan 2026-12-21-land-plots-w2 Task 4b-2)", async () => {
  const requests: { min: { x: number; z: number }; max: { x: number; z: number } }[] = [];
  const client: ToolClient = {
    callTool: async (request) => {
      const surface = (request.arguments as { surface: { min: { x: number; z: number }; max: { x: number; z: number } } }).surface;
      requests.push(surface);
      const rows: unknown[] = [];
      for (let z = surface.min.z; z <= surface.max.z; z += 1) {
        const columns: unknown[] = [];
        for (let x = surface.min.x; x <= surface.max.x; x += 1) columns.push(x === 70 && z === 0 ? null : [63, 64, 80, ["wet"]]);
        rows.push({ z, columns });
      }
      // The server answers every view_blocks read with find and box present (null when not asked for).
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", blocks: { find: null, box: null, surface: { min: surface.min, max: surface.max, rows } } } } } } };
    },
    close: async () => {},
  };
  const area = await runtimeOver(client).surfaceIn({ x: 0, z: 0 }, { x: 99, z: 9 });
  assert.deepEqual(requests, [{ min: { x: 0, z: 0 }, max: { x: 63, z: 9 } }, { min: { x: 64, z: 0 }, max: { x: 99, z: 9 } }]);
  assert.equal(area.size, 100 * 10);
  assert.equal(area.get("70,0"), null);
  assert.deepEqual(area.get("71,0"), { groundY: 63, surfaceY: 64, topY: 80, wet: true, lava: false, tree: false });
});

/** A client that records the `view_blocks` input and answers with `cells` (the order the runtime reads them in). */
function cellsClient(cells: readonly Record<string, unknown>[]): ToolClient & { inputs: unknown[] } {
  const client = {
    inputs: [] as unknown[],
    callTool: async (request: { arguments?: Record<string, unknown> }) => {
      client.inputs.push(request.arguments);
      return { structuredContent: { response: { format: "json", data: { result: { blocks: { box: null, find: null, cells } } } } } };
    },
    close: async () => {},
  };
  return client;
}

test("cellsAt reads the exact cells and says per cell whether it holds water and whether it is loaded", async () => {
  const client = cellsClient([
    { x: 1, y: 61, z: 0, name: "oak_stairs", shape: "solid", waterlogged: true, holds_water: true },
    { x: 0, y: 61, z: 0, name: "dirt", shape: "solid" },
    { x: 2, y: 61, z: 0, name: "unloaded", shape: "open" },
  ]);
  const cells = await runtimeOver(client).cellsAt([{ x: 0, y: 61, z: 0 }, { x: 1, y: 61, z: 0 }, { x: 2, y: 61, z: 0 }]);
  assert.deepEqual(cells, [
    { name: "dirt", holdsWater: false, loaded: true },
    { name: "oak_stairs", holdsWater: true, loaded: true },
    { name: "unloaded", holdsWater: false, loaded: false },
  ], "in the order asked, whatever order the runtime answers in");
  assert.match(JSON.stringify(client.inputs), /"cells":\[\{"x":0,"y":61,"z":0\},\{"x":1,"y":61,"z":0\},\{"x":2,"y":61,"z":0\}\]/u);
});

test("cellsAt keeps open: a gate says open or shut; a block with no open state, a gate from an older runtime (no key) and an unloaded cell say nothing", async () => {
  // The game's shape for a gate is `solid` open or shut (minecraft-data 1.21.4 `boundingBox`), so the fixture does not tie `shape` to `open`.
  const cells = await runtimeOver(cellsClient([
    { x: 0, y: 61, z: 0, name: "oak_fence_gate", shape: "solid", open: true },
    { x: 1, y: 61, z: 0, name: "oak_fence_gate", shape: "solid", open: false },
    { x: 2, y: 61, z: 0, name: "dirt", shape: "solid" },
    { x: 3, y: 61, z: 0, name: "oak_fence_gate", shape: "solid" },
    { x: 4, y: 61, z: 0, name: "unloaded", shape: "open" },
  ])).cellsAt([0, 1, 2, 3, 4].map((x) => ({ x, y: 61, z: 0 })));
  assert.deepEqual(cells, [
    { name: "oak_fence_gate", holdsWater: false, loaded: true, open: true },
    { name: "oak_fence_gate", holdsWater: false, loaded: true, open: false },
    { name: "dirt", holdsWater: false, loaded: true },
    { name: "oak_fence_gate", holdsWater: false, loaded: true },
    { name: "unloaded", holdsWater: false, loaded: false },
  ], "a shut gate keeps open: false; the others have no open key: absent is unknown, never shut");
});

test("cellsAt: a cell the runtime does not answer is not loaded", async () => {
  const cells = await runtimeOver(cellsClient([])).cellsAt([{ x: 0, y: 61, z: 0 }]);
  assert.deepEqual(cells, [{ name: "unloaded", holdsWater: false, loaded: false }]);
});

function craftingClient(plan: Record<string, unknown>): ToolClient {
  const data = { result: { status: "succeeded", requirements: { plan } } };
  return { callTool: async () => ({ structuredContent: { response: { format: "json", data } } }), close: async () => {} };
}

test("craftingNeeds reads the carried materials the plan takes, intermediates included (plan 2026-11-12-house-build-fixes Task 4)", async () => {
  const runtime = runtimeOver(craftingClient({ status: "ready", missingMaterials: [], carriedMaterials: [{ item: "packed_mud", count: 16 }] }));
  assert.deepEqual((await runtime.craftingNeeds([{ item: "mud_bricks", count: 16 }])).carried, [{ item: "packed_mud", count: 16 }]);
});

test("craftingNeeds from a runtime that lists no carried materials answers none", async () => {
  const runtime = runtimeOver(craftingClient({ status: "missing_materials", missingMaterials: [{ item: "mud", count: 16 }] }));
  const needs = await runtime.craftingNeeds([{ item: "mud_bricks", count: 16 }]);
  assert.deepEqual(needs.carried, []);
  assert.deepEqual(needs.missing, [{ item: "mud", count: 16 }]);
});

function sessionClient(replies: readonly (() => Promise<Record<string, unknown>>)[]): ToolClient & { calls: number; closed: boolean } {
  const client = {
    calls: 0,
    closed: false,
    callTool: async () => replies[client.calls++]!(),
    close: async () => {
      client.closed = true;
    },
  };
  return client;
}

test("findBlocks carries under-water and roofed situations and leaves an open entry unchanged", async () => {
  const listed = [
    { x: 1, y: 60, z: 0, name: "oak_log", situation: "under_water" },
    { x: 2, y: 60, z: 0, name: "oak_log", situation: "roofed" },
    { x: 3, y: 64, z: 0, name: "oak_log" },
  ];
  const client: ToolClient = {
    callTool: async () => ({ structuredContent: { response: { format: "json", data: { result: { blocks: { box: null, find: [{ listed }] } } } } } }),
    close: async () => {},
  };
  assert.deepEqual(await runtimeOver(client).findBlocks("oak_log", 8), listed);
});

// check-reads: src/bot-data/bot-data.sql
const dropsReply = () => ({ structuredContent: { response: { format: "json", data: { result: { drops: { items: [{ item: "wheat", sources: [], mobs: [] }], blocks: [] } } } } } });
const lost = () => Promise.reject(new Error("Streamable HTTP error: 404 session not found"));

test("a call that met a lost session reconnects and fails as a restarted body; the next call goes through the new client", async () => {
  const old = sessionClient([lost]);
  const fresh = sessionClient([async () => dropsReply()]);
  const runtime = runtimeOver(old, async () => fresh);
  await assert.rejects(runtime.blockSources(["wheat"]), /^Error: \[BODY_RESTARTED\] the body restarted: view_block_drops was not done/u);
  assert.equal(old.closed, true);
  assert.deepEqual(await runtime.blockSources(["wheat"]), { wheat: [] });
  assert.equal(fresh.calls, 1);
});

test("a failed reconnect preserves the original session or connection error, then retries on the next call", async () => {
  for (const { error, expected } of [
    { error: new Error("Streamable HTTP error: 404 session not found"), expected: /404 session not found/u },
    { error: new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }), expected: /fetch failed/u },
  ]) {
    let attempts = 0;
    const runtime = runtimeOver(sessionClient([() => Promise.reject(error)]), async () => {
      if (++attempts === 1) throw new Error("connection refused");
      return sessionClient([async () => dropsReply()]);
    });
    await assert.rejects(runtime.blockSources(["wheat"]), expected);
    assert.deepEqual(await runtime.blockSources(["wheat"]), { wheat: [] });
    assert.equal(attempts, 2);
  }
});

test("a reply that names an unresponsive or exited runtime is a lost body too", async () => {
  const text = "[RUNTIME_UNRESPONSIVE] Runtime event-loop heartbeat absent";
  const runtime = runtimeOver(sessionClient([async () => ({ isError: true, content: [{ type: "text", text }] })]), async () => sessionClient([]));
  await assert.rejects(runtime.blockSources(["wheat"]), /\[BODY_RESTARTED\]/u);
});

// The supervisor's final answer (src/server/runtime-supervisor.ts): a JSON-RPC error, or a reply text naming the stop.
const STOPPED_TEXT = "[RUNTIME_UNRESPONSIVE] Runtime event-loop heartbeat absent for 5233 ms. Failure observed at 2026-12-21T05:28:30.699Z; [RUNTIME_STOPPED] the runtime will not be started again: 3 restarts in the last 600 s. Restart the host.";
const RESTART_FAILED_TEXT = "[RUNTIME_RESTART_FAILED] Starting the runtime again after exit 1 failed: spawn EACCES. Failure observed at 2026-12-21T05:28:30.699Z; [RUNTIME_STOPPED] the runtime will not be started again. Restart the host.";

test("an McpError marked [RUNTIME_STOPPED] rejects with BodyStopped and keeps the body stopped", async () => {
  for (const text of [STOPPED_TEXT, RESTART_FAILED_TEXT]) {
    const runtime = runtimeOver(sessionClient([() => Promise.reject(new McpError(ErrorCode.InternalError, text))]), async () => sessionClient([]));
    await assert.rejects(runtime.blockSources(["wheat"]), (thrown: unknown) => thrown instanceof BodyStopped && thrown.message.startsWith("[RUNTIME_"));
    assert.ok(runtime.bodyStopped() instanceof BodyStopped);
  }
});

test("a 503 whose text is marked [RUNTIME_STOPPED] is a stopped body, not a body away", async () => {
  const runtime = runtimeOver(sessionClient([() => Promise.reject(new StreamableHTTPError(503, STOPPED_TEXT))]), async () => sessionClient([]));
  await assert.rejects(runtime.blockSources(["wheat"]), (thrown: unknown) => thrown instanceof BodyStopped && thrown.message.startsWith("[RUNTIME_"));
  assert.ok(runtime.bodyStopped() instanceof BodyStopped);
});

test("a reply text marked [RUNTIME_STOPPED] rejects with BodyStopped", async () => {
  const runtime = runtimeOver(sessionClient([async () => ({ isError: true, content: [{ type: "text", text: STOPPED_TEXT }] })]), async () => sessionClient([]));
  await assert.rejects(runtime.blockSources(["wheat"]), BodyStopped);
  assert.ok(runtime.bodyStopped() instanceof BodyStopped);
});

test("a client already reconnecting meets a stopped host and throws BodyStopped; the first answer after it says the body is back", async () => {
  const old = sessionClient([() => Promise.reject(new McpError(ErrorCode.InternalError, "[RUNTIME_EXITED] Runtime exited with code 1. The runtime is being started again."))]);
  const fresh = sessionClient([async () => dropsReply(), async () => dropsReply()]);
  let reopenAnswer: "stopped" | "back" = "stopped";
  const runtime = runtimeOver(old,async () => {
    if (reopenAnswer === "stopped") throw new McpError(ErrorCode.InternalError, STOPPED_TEXT);
    return fresh;
  });
  let backs = 0;
  runtime.onBodyBack = () => { backs += 1; };
  await assert.rejects(runtime.blockSources(["wheat"]), /\[RUNTIME_EXITED\]/u);
  assert.equal(runtime.bodyStopped(), null, "the first failure is not the stop: the reconnect has not met it yet");
  await assert.rejects(runtime.blockSources(["wheat"]), BodyStopped);
  assert.ok(runtime.bodyStopped() instanceof BodyStopped);
  reopenAnswer = "back";
  assert.deepEqual(await runtime.blockSources(["wheat"]), { wheat: [] });
  assert.equal(runtime.bodyStopped(), null);
  assert.equal(backs, 1, "the body is back once");
  assert.deepEqual(await runtime.blockSources(["wheat"]), { wheat: [] });
  assert.equal(backs, 1, "a call answered while the body was never stopped says nothing");
});

test("a tool failure the runtime answered never reconnects", async () => {
  let reconnects = 0;
  const runtime = runtimeOver(sessionClient([async () => ({ isError: true, content: [{ type: "text", text: "invalid input" }] })]), async () => {
    reconnects++;
    return sessionClient([]);
  });
  await assert.rejects(runtime.blockSources(["wheat"]), /\[MCP_CALL_FAILED\]/u);
  assert.equal(reconnects, 0);
});

test("only a gone session, a lost connection or a killed runtime reconnects; other thrown errors are rethrown", async () => {
  const lostWith = async (error: Error): Promise<{ message: string; reopened: number }> => {
    let reopened = 0;
    const runtime = runtimeOver(sessionClient([() => Promise.reject(error)]), async () => {
      reopened++;
      return sessionClient([]);
    });
    const message = await runtime.blockSources(["wheat"]).then(() => "", (thrown: Error) => thrown.message);
    return { message, reopened };
  };
  assert.match((await lostWith(new StreamableHTTPError(404, "session not found"))).message, /^\[BODY_RESTARTED\]/u);
  assert.match((await lostWith(new StreamableHTTPError(503, "Minecraft runtime is starting or saving its failure."))).message, /^\[BODY_RESTARTED\]/u);
  assert.match((await lostWith(new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }))).message, /^\[BODY_RESTARTED\]/u);
  assert.match((await lostWith(new McpError(ErrorCode.ConnectionClosed, "Connection closed"))).message, /^\[BODY_RESTARTED\]/u);
  assert.match((await lostWith(new McpError(ErrorCode.InternalError, "[RUNTIME_EXITED] Runtime exited"))).message, /^\[BODY_RESTARTED\]/u);
  for (const error of [new McpError(ErrorCode.RequestTimeout, "Request timed out"), new McpError(ErrorCode.InvalidParams, "bad input"), new Error("boom"), new StreamableHTTPError(500, "internal failure")]) {
    const { message, reopened } = await lostWith(error);
    assert.equal(message, error.message);
    assert.equal(reopened, 0, `${error.message} must not reopen a live session`);
  }
});

test("a call the starting host refuses with 503 is a restarted body, reopen refused or not; the call after ready goes through", async () => {
  // The host answers 503 to the call and to the reopen while it starts; the step must not see the raw 503 as a failure.
  const starting = () => Promise.reject(new StreamableHTTPError(503, "Minecraft runtime is starting or saving its failure."));
  const restarted = (thrown: unknown) => thrown instanceof Error && thrown.message.startsWith("[BODY_RESTARTED]");
  let reopens = 0;
  const runtime = runtimeOver(sessionClient([starting]), async () => {
    reopens += 1;
    if (reopens < 3) throw new StreamableHTTPError(503, "Minecraft runtime is starting or saving its failure.");
    return sessionClient([async () => dropsReply()]);
  });
  await assert.rejects(runtime.blockSources(["wheat"]), restarted); // met in flight, reopen refused
  await assert.rejects(runtime.blockSources(["wheat"]), restarted); // still starting: the next call reopens again
  assert.deepEqual(await runtime.blockSources(["wheat"]), { wheat: [] });
  assert.equal(reopens, 3);
});

// A closed brain's call (`close()`): it never reopens its session, and it says the call may or may not have been done.
const brainClosed = (name: string) => `[BRAIN_CLOSED] the brain closed its session: ${name} may or may not have been done`;

/** A session whose call waits until the session is closed, then fails as the SDK does when its connection closes. */
function closingSession(): ToolClient {
  let cut!: () => void;
  const gone = new Promise<never>((_, reject) => {
    cut = () => reject(new McpError(ErrorCode.ConnectionClosed, "Connection closed"));
  });
  return {
    callTool: () => gone,
    close: async () => {
      cut();
    },
  };
}

/** Counts how many times a session's close is called. */
function countCloses(client: ToolClient): { readonly closes: () => number } {
  let closes = 0;
  const close = client.close;
  client.close = async () => {
    closes += 1;
    await close();
  };
  return { closes: () => closes };
}

test("a call cut by close() rejects as a closed brain and reopens nothing", async () => {
  const old = closingSession();
  let reopens = 0;
  const runtime = runtimeOver(old,async () => {
    reopens += 1;
    return sessionClient([]);
  });
  const pending = runtime.blockSources(["wheat"]).then(() => "", (thrown: Error) => thrown.message);
  await runtime.close();
  assert.equal(await pending, brainClosed("view_block_drops"));
  assert.equal(reopens, 0);
});

test("a call made after close() rejects as a closed brain and sends nothing", async () => {
  const client = sessionClient([async () => dropsReply()]);
  let reopens = 0;
  const runtime = runtimeOver(client, async () => {
    reopens += 1;
    return sessionClient([]);
  });
  await runtime.close();
  await assert.rejects(runtime.blockSources(["wheat"]), (thrown: Error) => thrown.message === brainClosed("view_block_drops"));
  assert.equal(client.calls, 0);
  assert.equal(reopens, 0);
});

// `close()` while a reopen is pending: the call rejects as a closed brain; a session the reopen then opens is closed once and never kept.
const closedWhileReopening = [
  { name: "a call that finds its session lost, reopen succeeds", primed: false, reopenFails: false },
  { name: "a call that finds its session lost, reopen fails", primed: false, reopenFails: true },
  { name: "a call that starts on a lost session, reopen fails", primed: true, reopenFails: true },
] as const;

for (const row of closedWhileReopening) {
  test(`close() while a reopen is pending rejects as a closed brain: ${row.name}`, async () => {
    let attempts = 0;
    let reopening!: () => void;
    const reopenStarted = new Promise<void>((resolve) => {
      reopening = resolve;
    });
    let finishReopen!: (client: ToolClient) => void;
    let failReopen!: (error: Error) => void;
    const fresh = sessionClient([async () => dropsReply()]);
    const freshCloses = countCloses(fresh);
    const runtime = runtimeOver(sessionClient([lost]), () => {
      attempts += 1;
      if (row.primed && attempts === 1) return Promise.reject(new Error("connection refused"));
      reopening();
      return new Promise<ToolClient>((resolve, reject) => {
        finishReopen = resolve;
        failReopen = reject;
      });
    });
    if (row.primed) await assert.rejects(runtime.blockSources(["wheat"]), /404 session not found/u);
    const pending = runtime.blockSources(["wheat"]).then(() => "", (thrown: Error) => thrown.message);
    await reopenStarted;
    await runtime.close();
    if (row.reopenFails) failReopen(new Error("connection refused"));
    else finishReopen(fresh);
    assert.equal(await pending, brainClosed("view_block_drops"));
    assert.equal(freshCloses.closes(), row.reopenFails ? 0 : 1, "the session opened after close() is closed, once, and not kept");
    assert.equal(fresh.calls, 0, "the closed brain sends no call on it");
  });
}

test("close() while the old session is closing keeps no new session", async () => {
  let release!: () => void;
  const oldClosing = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const closingStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const old = sessionClient([lost]);
  old.close = () => {
    started();
    return oldClosing;
  };
  const fresh = sessionClient([]);
  const freshCloses = countCloses(fresh);
  const runtime = runtimeOver(old,async () => fresh);
  const pending = runtime.blockSources(["wheat"]).then(() => "", (thrown: Error) => thrown.message);
  await closingStarted;
  const closing = runtime.close();
  release();
  await closing;
  assert.equal(await pending, brainClosed("view_block_drops"));
  assert.equal(freshCloses.closes(), 1, "the session opened while the old one closed is closed, once, and not kept");
});

// Plan 2026-11-08-runtime-restart-recovery Task 3: the supervisor's saved failure rides in the JSON-RPC error's `data`.
const supervisorFailure = (restart: unknown) =>
  new McpError(ErrorCode.InternalError, "[RUNTIME_UNRESPONSIVE] Runtime event-loop heartbeat absent; this runtime has been stopped", { code: "RUNTIME_UNRESPONSIVE", observedAt: "2026-11-08T10:00:00.000Z", ...(restart === undefined ? {} : { restart }) });
const restartAt = (attempt: number) => ({ at: "2026-11-08T10:00:30.000Z", attempt, of: 6 });
const thrownBy = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => null, (thrown: unknown) => thrown);

test("a reconnect refused by the supervisor throws BodyDown with the latest restart time", async () => {
  const runtime = runtimeOver(sessionClient([() => Promise.reject(supervisorFailure(restartAt(1)))]), async () => {
    throw supervisorFailure(restartAt(2));
  });
  const error = await thrownBy(runtime.blockSources(["wheat"]));
  assert.ok(error instanceof BodyDown, "the call says the body is down");
  assert.deepEqual(error.restart, restartAt(2));
  assert.match(error.message, /\[RUNTIME_UNRESPONSIVE\]/u);
});

for (const [name, restart] of [["a supervisor that gave up", null], ["an older host without restart data", undefined]] as const) {
  test(`${name} gives BodyDown with no restart`, async () => {
    const runtime = runtimeOver(sessionClient([() => Promise.reject(supervisorFailure(restart))]), async () => {
      throw supervisorFailure(restart);
    });
    const error = await thrownBy(runtime.blockSources(["wheat"]));
    assert.ok(error instanceof BodyDown);
    assert.equal(error.restart, null);
  });
}

test("a reconnect refused by the network keeps the supervisor's earlier failure", async () => {
  const runtime = runtimeOver(sessionClient([() => Promise.reject(supervisorFailure(restartAt(1)))]), async () => {
    throw new Error("connection refused");
  });
  const error = await thrownBy(runtime.blockSources(["wheat"]));
  assert.ok(error instanceof BodyDown, "the first error was the supervisor's");
  assert.deepEqual(error.restart, restartAt(1));
});

test("a restart the supervisor could not spawn answers BodyDown with no restart, without reopening the session", async () => {
  let reopened = 0;
  const failed = new McpError(ErrorCode.InternalError, "[RUNTIME_RESTART_FAILED] spawn failed", { code: "RUNTIME_RESTART_FAILED" });
  const runtime = runtimeOver(sessionClient([() => Promise.reject(failed)]), async () => {
    reopened++;
    return sessionClient([]);
  });
  const error = await thrownBy(runtime.blockSources(["wheat"]));
  assert.ok(error instanceof BodyDown);
  assert.equal(error.restart, null);
  assert.equal(reopened, 0, "not a lost session");
});

test("a 503 while the supervisor starts the body stays a plain error", async () => {
  const runtime = runtimeOver(sessionClient([() => Promise.reject(new StreamableHTTPError(503, "starting"))]), async () => sessionClient([]));
  const error = await thrownBy(runtime.blockSources(["wheat"]));
  assert.ok(error instanceof Error && !(error instanceof BodyDown));
});

test("a rationale longer than the contract's 200 characters is cut before it is sent", async () => {
  // Run 12: `[MCP_CALL_FAILED] craft_item: ... Too big: expected string to have <=200 characters at rationale`.
  const sent: Record<string, unknown>[] = [];
  const client: ToolClient = {
    callTool: async (call) => {
      sent.push(call.arguments as Record<string, unknown>);
      return { structuredContent: { response: { format: "json", data: { result: {} } } } };
    },
    close: async () => {},
  };
  const runtime = runtimeOver(client);
  await runtime.submit("craft_item", {}, "x".repeat(300), 1000).catch(() => undefined); // the empty reply is not a state; only what was sent counts
  assert.equal((sent[0]?.["rationale"] as string).length, 200);
  await runtime.submit("craft_item", {}, "short", 1000).catch(() => undefined); // the empty reply is not a state; only what was sent counts
  assert.equal(sent[1]?.["rationale"], "short");
});

test("the values a tool's input property accepts are read from the tool's schema, once", async () => {
  let listed = 0;
  const client: ToolClient = {
    callTool: async () => ({}),
    listTools: async () => {
      listed += 1;
      return { tools: [{ name: "use_bucket", inputSchema: { type: "object", properties: { liquid: { type: "string", enum: ["water", "lava"], default: "water" }, action: { type: "string" } } } }] };
    },
    close: async () => {},
  };
  const runtime = runtimeOver(client);
  assert.deepEqual(await runtime.toolEnum("use_bucket", "liquid"), ["water", "lava"]);
  assert.deepEqual(await runtime.toolEnum("use_bucket", "action"), [], "a property with no enum");
  assert.deepEqual(await runtime.toolEnum("use_bucket", "nothing"), [], "an unknown property");
  assert.deepEqual(await runtime.toolEnum("nothing", "liquid"), [], "an unknown tool");
  assert.equal(listed, 1);
});

test("a client that cannot list its tools gives no values", async () => {
  const runtime = runtimeOver({ callTool: async () => ({}), close: async () => {} });
  assert.deepEqual(await runtime.toolEnum("use_bucket", "liquid"), []);
});

test("an unreadable tool listing is asked for once and logged once, not on every call", async () => {
  // Run 14 review N12: gathering asks toolEnum every round; a failing listTools was retried each time, silently.
  let listed = 0;
  const client: ToolClient = {
    callTool: async () => ({}),
    listTools: async () => {
      listed += 1;
      throw new Error("tools/list is not supported");
    },
    close: async () => {},
  };
  const warnings: string[] = [];
  const warn = mock.method(console, "warn", (line: string) => { warnings.push(line); });
  try {
    const runtime = runtimeOver(client);
    assert.deepEqual(await runtime.toolEnum("use_bucket", "liquid"), []);
    assert.deepEqual(await runtime.toolEnum("use_bucket", "liquid"), []);
    assert.equal(listed, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /tools\/list is not supported/u);
  } finally {
    warn.mock.restore();
  }
});

function queryClient(rows: readonly (readonly (string | number | null)[])[]): ToolClient & { readonly queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    callTool: async (call) => {
      queries.push(String((call.arguments as { sql: string }).sql));
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { rows } } } } } };
    },
    close: async () => {},
  };
}

const AT = { x: 8, y: 64, z: 0 };

test("knownContainers reads the rows of a real Minecraft username (letters, digits, underscore, 1-16)", async () => {
  // Review 2026-10-18 #4: the check was /^w{1,16}$/ (the letter w), so every real name got [] and the chest deposit never ran live.
  const client = queryClient([[10, 64, -3, "chest", 27, 4]]);
  const runtime = runtimeOver(client);
  for (const owner of ["Tester", "Dirk_77", "a", "x".repeat(16)]) {
    assert.deepEqual(await runtime.knownContainers(owner, AT, 32, "overworld"), [{ x: 10, y: 64, z: -3, blockName: "chest", slotCount: 27, usedSlots: 4 }], owner);
  }
});

test("knownContainers refuses a name or a dimension that could break the SQL literal, without querying", async () => {
  const client = queryClient([[10, 64, -3, "chest", 27, 4]]);
  const runtime = runtimeOver(client);
  for (const owner of ["O'Neil", "x'; DROP TABLE observed_containers; --", "", "x".repeat(17), "two words", "a\"b", "a\b"]) {
    assert.deepEqual(await runtime.knownContainers(owner, AT, 32, "overworld"), [], JSON.stringify(owner));
  }
  for (const dimension of ["", "over'world", "x".repeat(65), "a b"]) {
    assert.deepEqual(await runtime.knownContainers("Tester", AT, 32, dimension), [], JSON.stringify(dimension));
  }
  assert.deepEqual(client.queries, []);
});

test("sameDimensionSql strips minecraft: on both sides and refuses a value that could break the literal", () => {
  assert.equal(sameDimensionSql("p.dimension", "minecraft:the_nether"), "replace(p.dimension, 'minecraft:', '') = 'the_nether'");
  assert.equal(sameDimensionSql("dimension", "overworld"), "replace(dimension, 'minecraft:', '') = 'overworld'");
  for (const value of ["", "o'x", "a;b", "x".repeat(65), "a b", "\"x\""]) assert.equal(sameDimensionSql("dimension", value), null, JSON.stringify(value));
  assert.equal(sameDimensionSql("dimension", "custom:the_deep-1.5/x"), "replace(dimension, 'minecraft:', '') = 'custom:the_deep-1.5/x'");
});

/** A client whose `view_status` answers wait in `held` until a test settles them; `query_bot_data` answers no rows. */
function heldStatusClient(): ToolClient & { readonly names: string[]; readonly held: { resolve(): void; reject(error: Error): void }[] } {
  const names: string[] = [];
  const held: { resolve(): void; reject(error: Error): void }[] = [];
  // `names` lists the frontier calls only: the danger read is left out (isDangerRead).
  const situation = { position: { x: 0, y: 64, z: 0 }, dimension: "the_nether", vitals: { health: 20, food: 20 }, inventory: { stacks: [] }, nearby: { players: [] } };
  const status = { structuredContent: { response: { format: "json", data: { result: { situation } } } } };
  const rows = { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { rows: [] } } } } } };
  return {
    names,
    held,
    callTool: async (call) => {
      if (!isDangerRead(sqlOf(call))) names.push(call.name);
      if (call.name !== "view_status") return rows;
      return await new Promise<typeof status>((resolve, reject) => held.push({ resolve: () => resolve(status), reject }));
    },
    close: async () => {},
  };
}

/** One macrotask turn: every call started so far reaches the client (the fake answers on no timer). */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** How many `view_status` calls the client has received. */
const statusCount = (client: { readonly names: readonly string[] }) => client.names.filter((name) => name === "view_status").length;

test("eight concurrent frontier reads send one view_status", async () => {
  const client = heldStatusClient();
  const runtime = runtimeOver(client);
  const reads = Array.from({ length: 8 }, () => runtime.unseenAlong(ORIGIN, FAR));
  await turn();
  assert.equal(client.held.length, 1, "the eight reads wait on one status");
  for (const answer of client.held) answer.resolve();
  await Promise.all(reads);
  assert.deepEqual(client.names, ["view_status", ...Array.from({ length: 8 }, () => "query_bot_data")]);
});

test("a frontier read after the shared one settled reads the dimension again", async () => {
  const client = heldStatusClient();
  const runtime = runtimeOver(client);
  const first = [runtime.unseenAlong(ORIGIN, FAR), runtime.unseenAlong(ORIGIN, FAR)];
  await turn();
  for (const answer of client.held) answer.resolve();
  await Promise.all(first);
  const before = statusCount(client);
  const second = runtime.unseenAlong(ORIGIN, FAR);
  await turn();
  assert.equal(statusCount(client), before + 1, "a portal may have changed the dimension: the next read asks again");
  for (const answer of client.held) answer.resolve();
  await second;
});

test("a failed shared status read fails each waiting read, and the next read tries again", async () => {
  const client = heldStatusClient();
  const runtime = runtimeOver(client);
  const reads = Array.from({ length: 8 }, () => runtime.unseenAlong(ORIGIN, FAR));
  await turn();
  assert.equal(statusCount(client), 1, "the eight reads wait on one status");
  for (const answer of client.held) answer.reject(new Error("status unavailable"));
  const settled = await Promise.allSettled(reads);
  assert.equal(settled.filter((outcome) => outcome.status === "rejected").length, 8, "every waiting read fails");
  const next = runtime.unseenAlong(ORIGIN, FAR);
  await turn();
  assert.equal(statusCount(client), 2, "the next read sends a new view_status");
  for (const answer of client.held) answer.resolve();
  await next;
});

function statusClient(situation: Record<string, unknown>, survivalPolicy?: Record<string, unknown>): ToolClient {
  const data = { result: { situation: { position: { x: 0, y: 64, z: 0 }, vitals: { health: 20, food: 20 }, inventory: { stacks: [] }, nearby: { players: [] }, ...situation } }, ...(survivalPolicy === undefined ? {} : { survivalPolicy }) };
  return { callTool: async () => ({ structuredContent: { response: { format: "json", data } } }), close: async () => {} };
}

// Plan 2026-12-23-relation-score-range-a6 Task 25 step 2: the names and the detail go end to end; an older runtime leaves the detail unset.
test("status carries gearOutclassed names and gearOutclassedHeld detail, and an older runtime leaves them unset", async () => {
  const gearOutclassed = ["wooden_sword"];
  const gearOutclassedHeld = [{ item: "wooden_sword", betterHeld: true, asGood: 1 }];
  const now = await runtimeOver(statusClient({ gearOutclassed, gearOutclassedHeld })).status();
  assert.deepEqual([now.gearOutclassed, now.gearOutclassedHeld], [gearOutclassed, gearOutclassedHeld]);
  const older = await runtimeOver(statusClient({ gearOutclassed })).status();
  assert.equal("gearOutclassedHeld" in older, false);
  const oldest = await runtimeOver(statusClient({})).status();
  assert.deepEqual(["gearOutclassed" in oldest, "gearOutclassedHeld" in oldest], [false, false]);
});

test("status keeps cooksInto and rawFood, and an older runtime leaves both unset", async () => {
  const beef = { name: "beef", count: 3, points: 3, saturation: 1.8, cooksInto: { name: "cooked_beef", points: 8 } };
  const rawFood = { allow: "emergency_only", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 };
  const current = await runtimeOver(statusClient({ inventory: { stacks: [], foods: [beef], rawFood } })).status();
  assert.deepEqual(current.foods, [beef]);
  assert.deepEqual(current.rawFood, rawFood);
  const old = await runtimeOver(statusClient({ inventory: { stacks: [], foods: [{ name: "beef", count: 3, points: 3, saturation: 1.8 }] } })).status();
  assert.equal(old.foods[0]?.cooksInto, undefined);
  assert.equal(old.rawFood, undefined);
});

test("status names the off-hand stack on its own, and null with an empty off-hand", async () => {
  const stacks = [{ name: "torch", count: 4, location: "hotbar", held: true }, { name: "shield", count: 1, location: "off-hand" }];
  const current = await runtimeOver(statusClient({ inventory: { stacks, foods: [] } })).status();
  assert.deepEqual(current.offHand, { name: "shield", count: 1 });
  assert.equal((await runtimeOver(statusClient({ inventory: { stacks: [stacks[0]], foods: [] } })).status()).offHand, null);
});

test("status rejects malformed optional cover reports from a newer runtime", async () => {
  const at = { x: 4, y: 64, z: 0 };
  await assert.rejects(runtimeOver(statusClient({ navigation: { coverExit: { at, plannedAt: "now", reached: "yes" } } })).status());
});

function policyClient(): ToolClient & { readonly calls: { readonly name: string; readonly arguments: Record<string, unknown> }[] } {
  const client = {
    calls: [] as { readonly name: string; readonly arguments: Record<string, unknown> }[],
    callTool: async (request: { name: string; arguments?: Record<string, unknown> }) => {
      client.calls.push({ name: request.name, arguments: request.arguments ?? {} });
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded" } } } } };
    },
    close: async () => {},
  };
  return client;
}

test("setReportOpenSky sends navigation.report_open_sky with the revision it read (plan 2026-11-07-p4-05a-shelter T9a)", async () => {
  for (const [on, revision] of [[true, "r7"], [false, "r8"]] as const) {
    const client = policyClient();
    assert.equal(await runtimeOver(client).setReportOpenSky(on, revision), true);
    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0]!.name, "set_survival_policy");
    assert.equal(client.calls[0]!.arguments.expected_revision, revision);
    assert.deepEqual(client.calls[0]!.arguments.changes, { navigation: { report_open_sky: on } });
  }
});

test("status reads the kept food of the runtime's own policy snapshot", async () => {
  const state = new SurvivalPolicyState(createFakeBot().bot);
  const keep = [{ item: "bread", count: 5 }];
  await state.edit({ operation: "set", expected_revision: state.snapshot().revision, changes: { food: { keep } }, lifetime: { kind: "session" }, reason: "owed" });
  const status = await runtimeOver(statusClient({}, state.snapshot())).status();
  assert.deepEqual(status.policy?.foodKept, keep);
});

test("status reads coverExit and the policy's reportOpenSky (plan 2026-11-07-p4-05a-shelter T9a)", async () => {
  const exit = { at: { x: 6, y: -60, z: 512 }, plannedAt: "2026-11-09T00:00:00.000Z", reached: true };
  for (const [reportOpenSky, navExit] of [[true, exit], [false, null]] as const) {
    const policy = { revision: "r3", effective: { navigation: { dig_straight_down: false, scaffold_blocks: ["cobblestone"], report_open_sky: reportOpenSky } } };
    const status = await runtimeOver(statusClient({ navigation: { coverExit: navExit } }, policy)).status();
    assert.deepEqual(status.coverExit, navExit);
    assert.deepEqual(status.policy, { revision: "r3", digStraightDown: false, scaffoldBlocks: ["cobblestone"], reportOpenSky });
  }
});

test("status reads the condition facts", async () => {
  const worn = [{ slot: "head", item: "iron_helmet" }, { slot: "torso", item: null }];
  const carried = [{ item: "iron_chestplate", count: 2, slot: "torso" }, { item: "iron_helmet", count: 1 }];
  const light = { sky: 0, block: null, openSkyAbove: 85 };
  const combat = { melee: "iron_sword", bow: "bow", arrows: 12, shield: "shield" };
  const respawn = { kind: "bed", position: { x: 100, y: 64, z: 0 }, distance: null };
  const burn = { ticks: 70, hp: 3 };
  const result = await runtimeOver(statusClient({ vitals: { health: 6.5, food: 8, saturation: 0.5, armour: 7, armourToughness: 8, burn }, armourWorn: worn, armourCarried: carried, light, combat, respawn })).status();
  assert.deepEqual({ saturation: result.saturation, armourPoints: result.armourPoints, armourToughness: result.armourToughness, burn: result.burn, armour: result.armour, light: result.light, combat: result.combat, respawn: result.respawn }, { saturation: 0.5, armourPoints: 7, armourToughness: 8, burn, armour: { worn, carried }, light, combat, respawn });
});

test("status reads the players marked to fight; a status without the list has none", async () => {
  const marked = await runtimeOver(statusClient({ foes: ["Kevin", "Steve"] })).status();
  assert.deepEqual(marked.foes, ["Kevin", "Steve"]);
  const older = await runtimeOver(statusClient({})).status();
  assert.equal(older.foes, undefined);
});

test("status retains gear exposure and accepts older combat readouts without it", async () => {
  const combat = { melee: "iron_sword", bow: null, arrows: 0, shield: "shield" };
  const current = await runtimeOver(statusClient({ combat: { ...combat, exposure: 0.53 } })).status();
  assert.equal(current.combat?.exposure, 0.53);
  const older = await runtimeOver(statusClient({ combat })).status();
  assert.equal(older.combat?.exposure, undefined);
});

test("status rejects a non-string carried armour slot", async () => {
  const client = statusClient({ armourWorn: [], armourCarried: [{ item: "iron_helmet", count: 1, slot: 42 }] });
  await assert.rejects(runtimeOver(client).status());
});

test("status keeps the upgrade's ready, table and missing and the mob kind; an older runtime leaves them unset", async () => {
  const upgrade = { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot", "stick"], tier: "unknown", harvestGain: 12, ready: false, table: true, missing: [{ item: "iron_ingot", count: 3 }] };
  const sheep = (count: number, distance: number) => ({ name: "sheep", kind: "animal", hostile: false, count, nearest: { distance, position: { x: 1, y: 64, z: 1 } } });
  const kept = await runtimeOver(statusClient({ toolUpgrade: upgrade, nearby: { players: [], mobs: [sheep(2, 4), sheep(1, 3)] } })).status();
  assert.deepEqual(kept.toolUpgrade, upgrade);
  assert.deepEqual(kept.mobs.map((mob) => mob.kind), ["animal"]);
  const old = await runtimeOver(statusClient({ toolUpgrade: { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot"], tier: "unknown", harvestGain: 12 }, nearby: { players: [], mobs: [{ name: "zombie", hostile: true, count: 1, nearest: { distance: 9 } }] } })).status();
  assert.equal(old.toolUpgrade?.ready, undefined);
  assert.equal(old.mobs[0]?.kind, undefined);
});

test("status keeps the first armour piece and its smelt list, and an older runtime leaves it unset", async () => {
  const armourNext = [{ slot: "feet", item: "leather_boots", table: true, missing: [{ item: "leather", count: 4 }] }];
  assert.deepEqual((await runtimeOver(statusClient({ armourNext })).status()).armourNext, armourNext);
  // The smelt list of a ready piece (raw iron to smelt first) parses as sent.
  const smelting = [{ slot: "feet", item: "iron_boots", table: true, missing: [], smelt: [{ item: "raw_iron", count: 4 }] }];
  assert.deepEqual((await runtimeOver(statusClient({ armourNext: smelting })).status()).armourNext, smelting);
  assert.equal("armourNext" in await runtimeOver(statusClient({})).status(), false);
  await assert.rejects(runtimeOver(statusClient({ armourNext: [{ slot: "hand", item: "leather_boots", table: true, missing: [] }] })).status());
});

test("status carries gear readouts and rejects malformed entries", async () => {
  const toolUpgrade = { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot", "stick"], tier: "unknown", harvestGain: 12 };
  assert.deepEqual((await runtimeOver(statusClient({ toolUpgrade })).status()).toolUpgrade, toolUpgrade);
  assert.equal("toolUpgrade" in await runtimeOver(statusClient({})).status(), false);
  const gearBetter = [{ slot: "torso", item: "iron_chestplate", sourceSlot: 12 }];
  const gearCraftable = [{ slot: "hand", item: "iron_sword", table: false }];
  const current = await runtimeOver(statusClient({ gearBetter, gearCraftable })).status();
  assert.deepEqual(current.gearBetter, gearBetter);
  assert.deepEqual(current.gearCraftable, gearCraftable);
  const old = await runtimeOver(statusClient({})).status();
  assert.equal("gearBetter" in old, false);
  assert.equal("gearCraftable" in old, false);
  const unknownSlot = [{ ...gearBetter[0], sourceSlot: null }];
  assert.deepEqual((await runtimeOver(statusClient({ gearBetter: unknownSlot })).status()).gearBetter, unknownSlot);
  await assert.rejects(runtimeOver(statusClient({ gearBetter: [{ ...gearBetter[0], sourceSlot: 12.5 }] })).status());
  await assert.rejects(runtimeOver(statusClient({ gearBetter: [{ ...gearBetter[0], sourceSlot: "12" }] })).status());
  await assert.rejects(runtimeOver(statusClient({ gearCraftable: [{ ...gearCraftable[0], table: "no" }] })).status());
});

test("status preserves ranged item names and nullable members alongside exposure", async () => {
  for (const rangedItems of [{ bow: "bow", arrow: null }, { bow: null, arrow: "arrow" }, { bow: null, arrow: null }, { bow: "bow", arrow: "arrow" }]) {
    const combat = { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.53, rangedItems };
    const current = await runtimeOver(statusClient({ combat })).status();
    assert.deepEqual(current.combat, combat);
  }
  const old = await runtimeOver(statusClient({ combat: { melee: null, bow: null, arrows: 0, shield: null } })).status();
  assert.equal(old.combat?.rangedItems, undefined);
  assert.equal(old.combat?.exposure, undefined);
});

test("status copies bedItem", async () => {
  assert.equal((await runtimeOver(statusClient({ bedItem: "white_bed" })).status()).bedItem, "white_bed");
  assert.equal("bedItem" in await runtimeOver(statusClient({})).status(), false, "absent from an older runtime: the key is absent");
  assert.equal((await runtimeOver(statusClient({ bedItem: null })).status()).bedItem, null, "no recipe: null is kept, not dropped");
});

test("status accepts last wake and world spawn respawn records", async () => {
  for (const kind of ["last_wake", "world_spawn"] as const) {
    const respawn = { kind, position: { x: 1, y: 64, z: 2 }, distance: 12.4 };
    assert.deepEqual((await runtimeOver(statusClient({ respawn })).status()).respawn, respawn);
  }
});

test("an older view_status parses; nullable condition facts stay unknown", async () => {
  const older = await runtimeOver(statusClient({})).status();
  assert.equal(older.position.y, 64);
  for (const field of ["saturation", "armourPoints", "armourToughness", "burn", "armour", "light", "combat", "respawn"]) assert.equal(field in older, false, field);
  const unknown = await runtimeOver(statusClient({ vitals: { health: 20, food: 20, armour: null, armourToughness: null, burn: null }, armourWorn: null, armourCarried: null, light: null, combat: null, respawn: null })).status();
  assert.equal(unknown.armourPoints, null);
  assert.equal(unknown.armourToughness, null);
  assert.equal(unknown.burn, null);
  assert.equal(unknown.respawn, null);
  assert.equal(unknown.armour, undefined);
  assert.equal(unknown.light, undefined);
  assert.equal(unknown.combat, undefined);
  // An older view_status without coverExit or report_open_sky: both stay unset (plan 2026-11-07-p4-05a-shelter T9a).
  const olderPolicy = await runtimeOver(statusClient({}, { revision: "r1", effective: { navigation: { dig_straight_down: true, scaffold_blocks: [] } } })).status();
  assert.equal("coverExit" in olderPolicy, false);
  assert.equal(olderPolicy.policy?.revision, "r1");
  assert.equal("reportOpenSky" in (olderPolicy.policy ?? {}), false);
});

test("status reads time of day, sleeping, vehicle and footing; an older status without them parses and leaves them unset (plan 2026-11-15-p4-18-night-reflex-l2 T1)", async () => {
  // 12100 is day; the night (12542) is 442 ticks, 0.4 minutes, on (`src/world/daylight.ts:11-12,37-38`).
  const clock = { phase: "day", minutesUntilChange: 0.4, timeOfDay: 12100, sleeping: false, takingBackBed: true };
  const position = { x: 0, y: 64, z: 0, onGround: false, inWater: true, inLava: null };
  const status = await runtimeOver(statusClient({ clock, vehicle: { name: "oak_boat", id: 7 }, position })).status();
  assert.deepEqual(status.clock, clock);
  assert.deepEqual(status.vehicle, { name: "oak_boat" });
  assert.deepEqual(status.footing, { onGround: false, inWater: true, inLava: null });
  assert.deepEqual(status.position, { x: 0, y: 64, z: 0 }, "position keeps x, y and z only");
  const onLand = await runtimeOver(statusClient({ vehicle: null, position: { x: 0, y: 64, z: 0, onGround: true, inWater: false } })).status();
  assert.equal(onLand.vehicle, null, "no vehicle is null, not unset");
  assert.deepEqual(onLand.footing, { onGround: true, inWater: false, inLava: null }, "inLava defaults to null");
  const older = await runtimeOver(statusClient({ clock: { phase: "day", minutesUntilChange: 9 } }, { revision: "r1", effective: { navigation: { dig_straight_down: true, scaffold_blocks: [] } } })).status();
  assert.deepEqual(older.clock, { phase: "day", minutesUntilChange: 9 });
  for (const field of ["vehicle", "footing"]) assert.equal(field in older, false, field);
  assert.equal("criticalHealth" in (older.policy ?? {}), false);
  for (const field of ["timeOfDay", "sleeping", "takingBackBed"]) assert.equal(field in (older.clock ?? {}), false, field);
});

test("status reads the effective critical health (plan 2026-11-15-p4-18-night-reflex-l2 T1)", async () => {
  const policy = { revision: "r4", effective: { navigation: { dig_straight_down: true, scaffold_blocks: [] }, combat: { critical_health: 12 } } };
  assert.equal((await runtimeOver(statusClient({}, policy)).status()).policy?.criticalHealth, 12);
});

test("status projects the combat defaults, the standing combat overrides and whether the bot responds (plan 2026-11-08-p4-06d-combat-stance-a1 T1c)", async () => {
  // Copied from DEFAULT_COMBAT_POLICY (src/survival/policy/combat/contract.ts:85), DEFAULT_NAVIGATION_POLICY (contract.ts:82) and DEFAULT_FOOD_POLICY (contract.ts:47).
  // scaffold_blocks is [] here: this test does not read it.
  const combatDefaults = {
    engagement: "respond_to_threats", hide: "when_recovery_possible", recover: "when_possible", retreat: true, melee: true, bow: true,
    prefer_ranged: false, shield: true, fight_margin: 1.5, terrain: { dig: true, place: true }, engage_min_health: 12, critical_health: 8,
    recover_to_health: 18, protected_wait_ticks: 300, quarry_wait_ticks: 600, enderman_wait_ticks: 300, volley_wait_ticks: 100,
    recovery_timeout_ms: 90_000, evade_timeout_ms: 15_000, evade_safe_range: 36, evade_clear_range: 16, evade_cover_range: 8,
  };
  const navigationDefaults = { scaffold_blocks: [], hostile_avoidance_multiplier: 1, bucket_fall_save: true, bucket_drops: true, dig_straight_down: true, report_open_sky: false };
  const foodDefaults = { raw: { allow: "emergency_only", hunger_at_most: 6, health_below: 18 } };
  const overrides = [
    { path: "combat.hide", value: "when_exposed", lifetime: { kind: "standing" }, reason: "stance", since: 1, expiresAt: null },
    { path: "combat.terrain.dig", value: false, lifetime: { kind: "standing" }, reason: "stance", since: 1, expiresAt: null },
    { path: "combat.bow", value: false, lifetime: { kind: "encounter", encounter_id: "e1" }, reason: "hunt", since: 2, expiresAt: null },
    { path: "navigation.dig_straight_down", value: false, lifetime: { kind: "standing" }, reason: "nav", since: 1, expiresAt: null },
    { path: "combat.engagement", value: "defend_only", lifetime: { kind: "for", duration_ms: 1000 }, reason: "timed", since: 1, expiresAt: 5 },
    { path: "combat.retreat", value: false, lifetime: { kind: "session" }, reason: "session", since: 1, expiresAt: null },
    { path: "combat.melee", value: false, lifetime: { kind: "until", condition: { kind: "health_at_least", value: 6 } }, reason: "until", since: 1, expiresAt: null },
  ];
  // The hunt's encounter override suppresses the bow in effective; the projection reads the defaults, not effective.
  const defaults = { navigation: navigationDefaults, combat: combatDefaults, food: foodDefaults };
  const effective = { navigation: { ...navigationDefaults, dig_straight_down: false }, combat: { ...combatDefaults, bow: false, hide: "when_exposed" }, food: foodDefaults };
  const policy = { revision: "r5", defaults, effective, overrides, encounter: "e1", response: null, settling: false, lastChange: "x", constraint: null };
  const status = await runtimeOver(statusClient({}, policy)).status();
  assert.deepEqual(status.policy?.combatDefaults, combatDefaults, "defaults, not effective: the hunt's bow false is not read");
  assert.deepEqual(status.policy?.combatSet, { hide: "when_exposed", "terrain.dig": false }, "standing combat overrides only; terrain.dig stays dotted");
  assert.equal(status.policy?.responding, false);
  const responding = await runtimeOver(statusClient({}, { ...policy, response: { kind: "fight", reason: "zombie", revision: "r5" } })).status();
  assert.equal(responding.policy?.responding, true);
  const older = await runtimeOver(statusClient({}, { revision: "r1", effective: { navigation: { dig_straight_down: true, scaffold_blocks: [] } } })).status();
  for (const field of ["combatDefaults", "combatSet", "responding"]) assert.equal(field in (older.policy ?? {}), false, field);
});

test("families parse from the runtime's stacks; a runtime that sends none means empty", async () => {
  const stacks = [{ name: "diamond_sword", count: 1, families: ["sword"] }, { name: "cobblestone", count: 3 }];
  const status = await runtimeOver(statusClient({ inventory: { stacks } })).status();
  assert.deepEqual(status.inventory.map(({ name, families }) => [name, families]), [["diamond_sword", ["sword"]], ["cobblestone", []]]);
});

test("status carries the dimension view_status names; a runtime that names none is the overworld", async () => {
  assert.equal((await runtimeOver(statusClient({ dimension: "the_nether" })).status()).dimension, "the_nether");
  assert.equal((await runtimeOver(statusClient({})).status()).dimension, "minecraft:overworld");
});

test("status carries view_status's lastDeath with its age; null stays null; a runtime that sends none leaves it unset (plan 2026-11-07-p4-02c T2)", async () => {
  const lastDeath = { dimension: "overworld", position: { x: 1, y: 70, z: -2 }, observedAt: "2026-11-07T10:00:00.000Z", cause: "Zombie" };
  const died = await runtimeOver(statusClient({ observedAt: "2026-11-07T10:07:30.000Z", lastDeath })).status();
  assert.deepEqual(died.lastDeath, { ...lastDeath, minutesAgo: 7, worldTicksAgo: null, carried: null, pileChecked: false });
  assert.equal((await runtimeOver(statusClient({ lastDeath: null })).status()).lastDeath, null);
  const older = await runtimeOver(statusClient({})).status();
  assert.equal("lastDeath" in older, false, "no key: the death watch stays off");
});

test("view_status death history reaches the condition line with tick ages and carried items", async () => {
  const death = { dimension: "minecraft:overworld", position: { x: 977, y: 87, z: -8 }, observedAt: "2026-11-07T10:00:00.000Z", cause: "fell", worldTicksAgo: 200, carried: [{ item: "stone", count: 3 }] };
  const snapshot = await runtimeOver(statusClient({ position: death.position, observedAt: "2026-11-07T10:03:00.000Z", lastDeath: death, recentDeaths: [death, { bad: true }] })).status();
  assert.deepEqual(snapshot.recentDeaths?.[0]?.carried, death.carried);
  assert.equal(snapshot.recentDeaths?.length, 1);
  assert.ok(conditionLine(snapshot, []).includes("places you died lately:"));
});

test("knownContainers' SQL runs on the real bot-data schema: placed, never opened, another bot's, opened only, in an own region, other dimension", async () => {
  // A stub `call` cannot see a typo in the SQL (review 2026-10-18 #4: a regex typo passed every test and killed the deposit live).
  const { database, runtime } = botDataClient("Tester");
  const placed =(dimension: string, x: number, bot: string, block = "chest") => database.prepare("INSERT INTO placed_containers VALUES (?, ?, ?, 64, 0, ?, ?, 'now')").run(`${dimension}|${x}|64|0`, dimension, x, block, bot);
  const opened = (dimension: string, x: number, used: number) => database.prepare("INSERT INTO observed_containers VALUES (?, ?, ?, 64, 0, 'chest', 27, ?, 'Tester', 'now')").run(`${dimension}|${x}|64|0`, dimension, x, JSON.stringify(Array.from({ length: used }, (_, slot) => ({ slot, item: "dirt", count: 1 }))));
  placed("minecraft:overworld", 10, "Tester");
  opened("minecraft:overworld", 10, 4);
  placed("overworld", 12, "Tester", "barrel");
  placed("overworld", 14, "Mira");
  opened("overworld", 16, 2);
  opened("overworld", 20, 5);
  placed("the_nether", 11, "Tester");
  database.exec("INSERT INTO protected_regions (dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at) VALUES ('overworld', 18, 60, -3, 24, 70, 3, 'tester', 'house', 'x', 'Tester', 'now')");
  for (const [x, y, z] of [[25, 64, 0], [20, 71, 0], [20, 64, 4]]) {
    database.prepare("INSERT INTO observed_containers VALUES (?, 'overworld', ?, ?, ?, 'chest', 27, '[]', 'Tester', 'now')").run(`overworld|${x}|${y}|${z}`, x, y, z);
  }
  const near = { x: 8, y: 64, z: 0 };
  const overworld = await runtime.knownContainers("Tester", near, 32, "overworld");
  assert.deepEqual(overworld, [
    // `observedAt`: the opening's time, `'now'` in these rows; a chest never opened has none.
    { x: 10, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 4, items: [{ item: "dirt", count: 4 }], observedAt: "now" },
    { x: 12, y: 64, z: 0, blockName: "barrel", slotCount: null, usedSlots: 0 },
    { x: 20, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 5, items: [{ item: "dirt", count: 5 }], observedAt: "now" },
  ]);
  assert.deepEqual((await runtime.knownContainers("Tester", near, 32, "minecraft:overworld")).map(({ x }) => x), [10, 12, 20], "either spelling of the overworld asks the same rows");
  assert.deepEqual((await runtime.knownContainers("Tester", near, 32, "the_nether")).map(({ x }) => x), [11]);
  assert.deepEqual((await runtime.knownContainers("Tester", near, 5, "overworld")).map(({ x }) => x), [10, 12], "the reach bounds it, nearest first");
  assert.deepEqual(await runtime.knownContainers("Mira", near, 32, "overworld"), [{ x: 14, y: 64, z: 0, blockName: "chest", slotCount: null, usedSlots: 0 }]);
});

/** A bot-data file in memory on the real schema, and a client whose `query_bot_data` runs each statement on it. */
function botDataClient(username: string): { readonly database: DatabaseSync; readonly runtime: McpBotRuntime } {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../../src/bot-data/bot-data.sql", import.meta.url), "utf8"));
  const client: ToolClient = {
    callTool: async (call) => {
      const rows = database.prepare(String((call.arguments as { sql: string }).sql)).all().map((row) => Object.values(row));
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { rows } } } } } };
    },
    close: async () => {},
  };
  return { database, runtime: McpBotRuntime.over(client, username) };
}

test("protectedRegions: a client connected as Ayla reads only the boxes she created", async () => {
  const { database, runtime } = botDataClient("Ayla");
  database.prepare("INSERT INTO protected_regions (region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at) VALUES (1, 'overworld', 0, 64, 0, 4, 70, 4, 'Kev', 'Ayla patch', 'test', 'Ayla', 'now')").run();
  database.prepare("INSERT INTO protected_regions (region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at) VALUES (2, 'overworld', 0, 64, 0, 4, 70, 4, 'Kev', 'Tom patch', 'test', 'Tom', 'now')").run();
  const areas = await runtime.protectedRegions();
  assert.deepEqual(areas.map(({ regionId, label }) => ({ regionId, label })), [{ regionId: 1, label: "Ayla patch" }]);
});

test("one read of my chest stock, and one of my private containers, read my protected areas once for both filters", async () => {
  const { database, runtime } = botDataClient("Ayla");
  database.prepare("INSERT INTO placed_containers VALUES ('overworld|3|64|0', 'overworld', 3, 64, 0, 'chest', 'Ayla', 'now')").run();
  const read = runtime.readProtectedRegions.bind(runtime);
  let reads = 0;
  // This store's answer is no validated page, so it reads as cut: the filters need a whole one.
  runtime.readProtectedRegions = async () => { reads += 1; return { ...await read(), complete: true }; };
  const at = { x: 0, y: 64, z: 0 };
  await readOwnStock(runtime, "Ayla", { ...new FakeRuntime().snapshot, position: at, dimension: "overworld" });
  assert.equal(reads, 1, "the stock");
  assert.equal((await privateContainers(runtime, "Ayla", at, 64, "overworld")).length, 1);
  assert.equal(reads, 2, "the private containers");
});

test("a build, level or farm step's area read uses the bot's name: everyArea keeps Ayla's rows only", async () => {
  const { database, runtime } = botDataClient("Ayla");
  database.prepare("INSERT INTO protected_regions (region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at) VALUES (1, 'overworld', 0, 64, 0, 4, 70, 4, 'Kev', 'Ayla patch', 'test', 'Ayla', 'now')").run();
  database.prepare("INSERT INTO protected_regions (region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at) VALUES (2, 'overworld', 0, 64, 0, 4, 70, 4, 'Kev', 'Tom patch', 'test', 'Tom', 'now')").run();
  const areas = await everyArea(runtime, { x: 0, y: 64, z: 0 });
  assert.deepEqual(areas.map(({ regionId, label }) => ({ regionId, label })), [{ regionId: 1, label: "Ayla patch" }]);
});

/** A sign at `x 65 0` with its claim, a 5-wide box centred `x 0` (as `recordSignAndClaim` writes them). */
function storeClaim(database: DatabaseSync, claim: { readonly owner: string; readonly x: number; readonly dimension?: string; readonly placedBy?: string; readonly lines?: readonly string[]; readonly kind?: string; readonly pending?: number; readonly door?: Position }): void {
  const dimension = claim.dimension ?? "overworld";
  const key = `${dimension}|${claim.x}|65|0`;
  database.prepare("INSERT INTO observed_signs VALUES (?, ?, ?, 65, 0, 'oak_sign', ?, '[\"\",\"\",\"\",\"\"]', ?, 'now')")
    .run(key, dimension, claim.x, JSON.stringify(claim.lines ?? [claim.owner, "keep out", "", ""]), claim.placedBy ?? null);
  database.prepare("INSERT INTO observed_claims VALUES (?, ?, ?, ?, ?, ?, 64, -2, ?, 70, 2, ?, ?, ?, 'now', 'now')")
    .run(key, dimension, claim.owner, claim.kind ?? "structure", claim.pending ?? 0, claim.x - 2, claim.x + 2, claim.door?.x ?? null, claim.door?.y ?? null, claim.door?.z ?? null);
}

const OVERWORLD_ORIGIN = { position: { x: 0.5, y: 64, z: 0.5 }, dimension: "overworld" };

test("signClaims: own computed in SQL: the reader's name on line 1 in any case, or a sign it placed, is left out", async () => {
  const { database, runtime } = botDataClient("Tester");
  storeClaim(database, { owner: "Tom", x: 30 });
  storeClaim(database, { owner: "tester", x: 10 });
  storeClaim(database, { owner: "Mira", x: 12, placedBy: "Tester" });
  storeClaim(database, { owner: "Mira", x: 14, placedBy: "Other", kind: "area", pending: 1 });
  assert.deepEqual(await runtime.signClaims("Tester", OVERWORLD_ORIGIN), [
    { owner: "Mira", kind: "area", pending: true, dimension: "overworld", min: { x: 12, y: 64, z: -2 }, max: { x: 16, y: 70, z: 2 }, sign: { x: 14, y: 65, z: 0 }, lines: ["Mira", "keep out", "", ""] },
    { owner: "Tom", kind: "structure", pending: false, dimension: "overworld", min: { x: 28, y: 64, z: -2 }, max: { x: 32, y: 70, z: 2 }, sign: { x: 30, y: 65, z: 0 }, lines: ["Tom", "keep out", "", ""] },
  ]);
  assert.deepEqual((await runtime.signClaims("Tom", OVERWORLD_ORIGIN)).map(({ sign }) => sign.x), [10, 12, 14], "a shared file: each reader sees the other's claims");
});

test("signClaims: other dimensions left out, either spelling of this one read", async () => {
  const { database, runtime } = botDataClient("Tester");
  storeClaim(database, { owner: "Tom", x: 30 });
  storeClaim(database, { owner: "Tom", x: 40, dimension: "minecraft:overworld" });
  storeClaim(database, { owner: "Tom", x: 20, dimension: "the_nether" });
  assert.deepEqual((await runtime.signClaims("Tester", OVERWORLD_ORIGIN)).map(({ sign }) => sign.x), [30, 40]);
  assert.deepEqual((await runtime.signClaims("Tester", { ...OVERWORLD_ORIGIN, dimension: "minecraft:the_nether" })).map(({ sign }) => sign.x), [20]);
});

test("signClaims: a claim's door is read; a claim with no door has no door key", async () => {
  const { database, runtime } = botDataClient("Tester");
  storeClaim(database, { owner: "Tom", x: 30, door: { x: 31, y: 64, z: 0 } });
  storeClaim(database, { owner: "Tom", x: 10 });
  const claims = await runtime.signClaims("Tester", OVERWORLD_ORIGIN);
  assert.deepEqual(claims.map((claim) => ("door" in claim ? claim.door : "no door key")), ["no door key", { x: 31, y: 64, z: 0 }]);
});

test("signClaims: the 200 read are the nearest box centres, nearest first", async () => {
  const { database, runtime } = botDataClient("Tester");
  // 250 claims 4 apart, stored far first: x 1000, 996, ... 4; the reader stands at x 300.
  for (let index = 0; index < 250; index += 1) storeClaim(database, { owner: "Tom", x: 1000 - 4 * index });
  const at = { position: { x: 300, y: 64, z: 0 }, dimension: "overworld" };
  const read = (await runtime.signClaims("Tester", at)).map(({ sign }) => sign.x);
  assert.equal(read.length, 200);
  const distances = read.map((x) => Math.abs(x - 300));
  assert.deepEqual(distances, [...distances].sort((a, b) => a - b), "nearest first");
  const all = Array.from({ length: 250 }, (_, index) => Math.abs(1000 - 4 * index - 300)).sort((a, b) => a - b);
  assert.equal(Math.max(...distances), all[199], "the 200th nearest is the farthest read");
});

test("signClaims: a name or a dimension with a quote is escaped, never breaks or widens the SQL", async () => {
  const { database, runtime } = botDataClient("Tester");
  storeClaim(database, { owner: "O'Neil", x: 30 });
  storeClaim(database, { owner: "Tom", x: 40 });
  assert.deepEqual((await runtime.signClaims("O'Neil", OVERWORLD_ORIGIN)).map(({ owner }) => owner), ["Tom"]);
  assert.deepEqual((await runtime.signClaims("x' OR owner = 'Tom", OVERWORLD_ORIGIN)).map(({ owner }) => owner), ["O'Neil", "Tom"]);
  assert.deepEqual(await runtime.signClaims("Tester", { ...OVERWORLD_ORIGIN, dimension: "over' OR '1'='1" }), []);
});

/** A client answering `view_status` with a bot in `dimension` and `query_bot_data` with `answer(sql)`, recording the SQL. */
function worldClient(dimension: string, answer: (sql: string) => readonly (readonly (string | number | null)[])[]): ToolClient & { readonly queries: string[] } {
  const queries: string[] = [];
  const situation = { position: { x: 0, y: 64, z: 0 }, dimension, vitals: { health: 20, food: 20 }, inventory: { stacks: [] }, nearby: { players: [] } };
  return {
    queries,
    callTool: async (call) => {
      if (call.name === "view_status") return { structuredContent: { response: { format: "json", data: { result: { situation } } } } };
      const sql = String((call.arguments as { sql: string }).sql);
      queries.push(sql);
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { rows: answer(sql) } } } } } };
    },
    close: async () => {},
  };
}

const ORIGIN = { x: 0, y: 64, z: 0 };
const FAR = { x: 200, y: 64, z: 0 };

test("waterAlong reuses a supplied dimension and reads status once when omitted", async () => {
  for (const [dimension, reads, bare] of [["minecraft:overworld", 0, "overworld"], [undefined, 1, "the_nether"]] as const) {
    const calls: string[] = [];
    const world = worldClient("the_nether", () => [[3, 0.75]]);
    const runtime = runtimeOver({
      callTool: async (call) => { calls.push(call.name); return world.callTool(call); },
      close: async () => {},
    });
    assert.deepEqual(await runtime.waterAlong(ORIGIN, FAR, dimension), { chunks: 3, share: 0.75 });
    assert.equal(calls.filter((name) => name === "view_status").length, reads, `status reads with dimension ${dimension}`);
    const frontier = world.queries.filter((sql) => !isDangerRead(sql));
    assert.equal(frontier.length, 1);
    assert.ok(frontier[0]?.includes(`= '${bare}'`), frontier[0]);
  }
});

test("the six frontier-map queries ask the dimension the bot is in, never a literal overworld (T6 of the review #8 pattern)", async () => {
  for (const [dimension, bare] of [["the_nether", "the_nether"], ["minecraft:overworld", "overworld"], ["overworld", "overworld"]] as const) {
    const client = worldClient(dimension, () => []);
    const runtime = runtimeOver(client);
    await runtime.seenAt("oak_log", ORIGIN, 64);
    await runtime.seenPlaces("oak_log", ORIGIN, 64, 3);
    await runtime.waterAlong(ORIGIN, FAR);
    await runtime.unseenAlong(ORIGIN, FAR);
    await runtime.nearestLand(ORIGIN);
    await runtime.chunkWater(ORIGIN);
    const frontier = client.queries.filter((sql) => !isDangerRead(sql));
    assert.equal(frontier.length, 6, dimension);
    for (const sql of frontier) {
      const asksIt = sql.includes(`replace(c.dimension, 'minecraft:', '') = '${bare}'`) || sql.includes(`replace(dimension, 'minecraft:', '') = '${bare}'`);
      assert.ok(asksIt, `${dimension}: ${sql}`);
      if (bare !== "overworld") assert.doesNotMatch(sql, /overworld/u, sql);
    }
  }
});

test("seenPlaces names the dimension the places are in", async () => {
  const runtime = runtimeOver(worldClient("the_nether", () => [[24, 8]]));
  assert.deepEqual(await runtime.seenPlaces("nether_quartz_ore", ORIGIN, 0, 3), [{ dimension: "the_nether", x: 24, z: 8 }]);
});

test("the frontier-map queries run on the real bot-data schema, each in the dimension the bot is in", async () => {
  // The chunk scans are in the world file (attached read-only as `world`), this bot's sightings in its own file, and the
  // frontier names the brain reads are the TEMP views over both: the same three SQL files the runtime installs.
  const sql = (name: string) => readFileSync(new URL(`../../src/bot-data/${name}`, import.meta.url), "utf8");
  const worldDirectory = mkdtempSync(path.join(tmpdir(), "brain-world-"));
  const worldFile = path.join(worldDirectory, "world-data.sqlite");
  const world = new DatabaseSync(worldFile);
  world.exec(sql("world-data.sql"));
  const database = new DatabaseSync(":memory:");
  database.exec(sql("bot-data.sql"));
  const chunk = (dimension: string, x: number, z: number, water: number, materials: readonly string[]) => {
    const key = `${dimension}|${x}|${z}`;
    world.prepare("INSERT INTO frontier_chunks VALUES (?, ?, ?, ?, 'now', 'now', ?)").run(key, dimension, x, z, water);
    for (const material of materials) world.prepare("INSERT INTO frontier_chunk_materials (chunk_key, material) VALUES (?, ?)").run(key, material);
    database.prepare("INSERT INTO frontier_seen VALUES ('Ayla', ?, ?, ?, ?, 'now')").run(key, dimension, x, z);
  };
  chunk("overworld", 5, 0, 0.9, ["oak_log"]);          // 88 blocks east: water, logs
  chunk("overworld", 6, 0, 0.9, []);
  chunk("minecraft:overworld", 12, 0, 0.1, ["oak_log"]); // stored with the prefix: land, logs
  chunk("the_nether", 3, 0, 0.0, ["nether_quartz_ore"]);
  chunk("the_nether", 4, 0, 0.0, []);
  world.close();
  database.prepare("ATTACH DATABASE ? AS world").run(`file:${worldFile}?mode=ro`);
  database.exec(sql("frontier-views.sql"));
  const asked = (dimension: string) => runtimeOver(worldClient(dimension, (sql) => database.prepare(sql).all().map((row) => Object.values(row).map((cell) => (typeof cell === "bigint" ? Number(cell) : (cell as string | number | null))))));
  const overworld = asked("minecraft:overworld");
  assert.equal(await overworld.chunkWater({ x: 88, y: -20, z: 8 }), 0.9);
  assert.equal(await overworld.chunkWater(ORIGIN), null, "no explored chunk is unknown, not dry");
  assert.deepEqual(await overworld.seenPlaces("oak_log", ORIGIN, 0, 5), [
    { dimension: "overworld", x: 88, z: 8, waterShare: 0.9 },
    { dimension: "overworld", x: 200, z: 8, waterShare: 0.1 },
  ], "seenPlaces carries the chunk's surface water share, both dimension spellings, nearest first");
  assert.deepEqual(await overworld.seenPlaces("nether_quartz_ore", ORIGIN, 0, 5), [], "a nether record is not an overworld place");
  assert.equal((await overworld.waterAlong(ORIGIN, { x: 120, y: 64, z: 8 }))?.share, 0.9);
  assert.equal(await overworld.waterAlong(ORIGIN, { x: 50, y: 64, z: 8 }), null, "chunks 0-3 of the overworld were never explored; the nether's are not counted");
  assert.deepEqual(await overworld.nearestLand(ORIGIN), { x: 200, z: 8 });
  assert.equal(await overworld.unseenAlong({ x: 90, y: 64, z: 8 }, { x: 150, y: 64, z: 8 }), 30, "chunk 7 of the overworld (30 blocks on) is the first one never seen");
  const nether = asked("the_nether");
  assert.equal(await nether.chunkWater({ x: 56, y: 64, z: 8 }), 0, "zero is known dry ground");
  assert.deepEqual((await nether.seenPlaces("nether_quartz_ore", ORIGIN, 0, 5)).map(({ x }) => x), [56]);
  assert.deepEqual(await nether.seenPlaces("oak_log", ORIGIN, 0, 5), [], "an overworld record is not a nether place");
  assert.deepEqual(await nether.seenAt("oak_log", ORIGIN, 0), { dimension: "overworld", x: 88, z: 8 }, "seen only in another dimension: that one, named");
  assert.deepEqual(await nether.seenAt("nether_quartz_ore", ORIGIN, 0), { dimension: "the_nether", x: 56, z: 8 });
  assert.equal(await nether.seenAt("nether_quartz_ore", ORIGIN, 100), null, "inside the range already searched");
  assert.equal(await nether.waterAlong(ORIGIN, { x: 56, y: 64, z: 8 }).then((water) => water?.share), 0);
  assert.deepEqual(await nether.nearestLand(ORIGIN), { x: 56, z: 8 });
  database.close();
  rmSync(worldDirectory, { recursive: true, force: true });
});

function eventsPages(pages: readonly { events: readonly { type: string; payload: unknown }[]; remainingEventCount: number }[]): ToolClient & { calls: number } {
  const client = {
    calls: 0,
    callTool: async () => ({ structuredContent: { response: { format: "json", data: { result: pages[client.calls++]! } } } }),
    close: async () => {},
  };
  return client;
}

test("readEvents returns messages and hurts in one pass, reading on while events remain", async () => {
  const said = { username: "Theo", channel: "chat", direction: "incoming", message: "hi", addressed: false };
  const client = eventsPages([
    { events: [{ type: "player_message", payload: said }, { type: "hurt_by", payload: { attacker: "Theo", direct: null, at: 5 } }], remainingEventCount: 1 },
    { events: [{ type: "hurt_by", payload: { attacker: "Ayla", direct: "arrow", at: 9 } }, { type: "player_message", payload: { ...said, direction: "outgoing" } }], remainingEventCount: 0 },
  ]);
  const { messages, hurts } = await runtimeOver(client).readEvents();
  assert.deepEqual(messages.map((m) => m.message), ["hi"]);
  assert.deepEqual(hurts, [{ attacker: "Theo", direct: null, at: 5 }, { attacker: "Ayla", direct: "arrow", at: 9 }]);
});

// Spec 2026-10-25-memory-per-bot C1: the SDK's default output-schema validator cost ~1.2 GB and 13 s per Client at listTools.
const NUMBER_OUTPUT = { type: "object", properties: { n: { type: "number" } }, required: ["n"] } as const;

/** A low-level MCP server listing one tool with `outputSchema`, answering every `tools/call` with `reply`; returns the transport for the client. */
async function serverListing(outputSchema: Record<string, unknown>, reply: Record<string, unknown>): Promise<InMemoryTransport> {
  const server = new Server({ name: "schema-server", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: "probe", description: "probe", inputSchema: { type: "object" as const }, outputSchema: outputSchema as { type: "object" } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => reply as { content: [] });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  return clientTransport;
}

const mismatchedReply = { content: [], structuredContent: { response: { data: { n: "not a number" } } } };

/** `client` connected to a server listing the tool; closed when the test ends, passed or failed. */
async function connectedTo(t: TestContext, client: Client, outputSchema: Record<string, unknown>, reply: Record<string, unknown>): Promise<Client> {
  t.after(() => client.close());
  await client.connect(await serverListing(outputSchema, reply));
  return client;
}

const defaultClient = () => new Client({ name: "default-validator", version: "0.1.0" });

test("a reply that breaks the listed output schema still reaches the brain's parser", async (t) => {
  // Run twice on a fresh client: a reconnect opens a new one through the same `newToolClient`.
  for (const attempt of ["first client", "reconnected client"]) {
    const client = await connectedTo(t, newToolClient("schema-test"), NUMBER_OUTPUT, mismatchedReply);
    await client.listTools();
    const reply = await client.callTool({ name: "probe", arguments: {} });
    assert.deepEqual(reply.structuredContent, mismatchedReply.structuredContent, attempt);
  }
  const withDefault = await connectedTo(t, defaultClient(), NUMBER_OUTPUT, mismatchedReply);
  await withDefault.listTools();
  await assert.rejects(
    withDefault.callTool({ name: "probe", arguments: {} }),
    (error: unknown) => error instanceof McpError && error.code === ErrorCode.InvalidParams,
    "the SDK default validator refuses the same reply, so the first half proves the switch",
  );
});

test("a tool with an output schema that answers without structured content still throws", async (t) => {
  const client = await connectedTo(t, newToolClient("schema-test"), NUMBER_OUTPUT, { content: [{ type: "text", text: "x" }] });
  await client.listTools();
  await assert.rejects(client.callTool({ name: "probe", arguments: {} }), /has an output schema but did not return structured content/u);
});

test("listing the tools compiles nothing", async (t) => {
  const uncompilable = { type: "object", properties: { a: { $ref: "#/nowhere" } } };
  const client = await connectedTo(t, newToolClient("schema-test"), uncompilable, { content: [] });
  assert.deepEqual((await client.listTools()).tools.map((tool: { name: string }) => tool.name), ["probe"]);
  const withDefault = await connectedTo(t, defaultClient(), uncompilable, { content: [] });
  await assert.rejects(withDefault.listTools(), /can't resolve reference #\/nowhere/u, "AJV refuses the schema at listing, so the first half proves the switch");
});

test("protectPlot sends the plot form and reads the plot, land and created flag back (plan 2026-12-21-land-plots Task 4)", async () => {
  const requests: Parameters<ToolClient["callTool"]>[0][] = [];
  const region = { regionId: 5, label: "farm", owner: "Ayla", min: { x: 11, y: 60, z: -6 }, max: { x: 23, y: 74, z: 6 }, dimension: "overworld", plot: { kind: "farm", centre: { x: 17, y: 64, z: 0 } }, landId: 1 };
  const client: ToolClient = { close: async () => {}, callTool: async (input) => {
    requests.push(input);
    return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", created: true, region } } } } };
  } };
  const outcome = await runtimeOver(client).protectPlot({ kind: "farm", centre: { x: 17, y: 64, z: 0 }, label: "farm", reason: "Plant wheat." });
  const sent = requests[0]!.arguments as Record<string, unknown>;
  assert.deepEqual(sent.plot, { kind: "farm", center: { x: 17, y: 64, z: 0 } });
  assert.equal("land" in sent, false);
  assert.deepEqual(outcome, {
    status: "succeeded",
    area: { regionId: 5, label: "farm", owner: "Ayla", min: region.min, max: region.max, dimension: "overworld", plot: { kind: "farm", centre: { x: 17, y: 64, z: 0 } }, landId: 1 },
    created: true,
  });
});

test("protectPlot sends small with a home plot, and sends no small key for a normal home (owner 2026-12-24, plan 2026-12-24-small-homes Task 8a)", async () => {
  const requests: Parameters<ToolClient["callTool"]>[0][] = [];
  const client: ToolClient = { close: async () => {}, callTool: async (input) => {
    requests.push(input);
    return { structuredContent: { response: { format: "json", data: { result: { status: "failed", error: "[PLOT_OVERLAP] test" } } } } };
  } };
  const runtime = runtimeOver(client);
  await runtime.protectPlot({ kind: "home", centre: { x: 0, y: 64, z: 0 }, label: "home", reason: "Keep my home.", small: true });
  await runtime.protectPlot({ kind: "home", centre: { x: 0, y: 64, z: 0 }, label: "home", reason: "Keep my home." });
  const [small, normal] = requests.map((request) => request.arguments as Record<string, unknown>);
  assert.deepEqual(small?.plot, { kind: "home", center: { x: 0, y: 64, z: 0 }, small: true });
  assert.deepEqual(normal?.plot, { kind: "home", center: { x: 0, y: 64, z: 0 } });
});

test("protectRegion sends the land of a built box, and a region without plot keys parses to its five fields", async () => {
  const requests: Parameters<ToolClient["callTool"]>[0][] = [];
  const client: ToolClient = { close: async () => {}, callTool: async (input) => {
    requests.push(input);
    return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", region: { regionId: 6, label: "house", owner: "Ayla", min: { x: 0, y: 64, z: 0 }, max: { x: 3, y: 67, z: 3 } } } } } } };
  } };
  const min = { x: 0, y: 64, z: 0 };
  const max = { x: 3, y: 67, z: 3 };
  const outcome = await runtimeOver(client).protectRegion({ min, max, label: "house", reason: "Build my house.", land: 1 });
  assert.equal((requests[0]!.arguments as Record<string, unknown>).land, 1);
  assert.deepEqual(outcome, { status: "succeeded", area: { regionId: 6, label: "house", owner: "Ayla", min, max } });
});

test("protected rows read their dimension, plot and land; a row without them keeps its five fields", async () => {
  const rows: (readonly (string | number | null)[])[] = [
    [1, "farm", "Ayla", 11, 60, -6, 23, 74, 6, "overworld", "farm", 17, 64, 0, 1],
    [2, "chest", "Ayla", 0, 64, 0, 1, 65, 1, "overworld", null, null, null, null, null],
  ];
  const client: ToolClient = { close: async () => {}, callTool: async () => ({ structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { columns: [], rows, returnedRows: rows.length, truncated: false } } } } } }) };
  const read = await runtimeOver(client).readProtectedRegions();
  assert.deepEqual(read.values, [
    { regionId: 1, label: "farm", owner: "Ayla", min: { x: 11, y: 60, z: -6 }, max: { x: 23, y: 74, z: 6 }, dimension: "overworld", plot: { kind: "farm", centre: { x: 17, y: 64, z: 0 } }, landId: 1 },
    { regionId: 2, label: "chest", owner: "Ayla", min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 65, z: 1 }, dimension: "overworld", landId: null },
  ]);
});

test("protectPlot and protectRegion send village for another member's farm and box, and read the flag back", async () => {
  const requests: Parameters<ToolClient["callTool"]>[0][] = [];
  // The reply is the store's own answer (regionResult), so the brain can never read a field the tool does not send.
  const stored = { regionId: 7, label: "Dirk's farm", owner: "Dirk", min: { x: 11, y: 60, z: -6 }, max: { x: 23, y: 74, z: 6 }, dimension: "overworld", plot: { kind: "farm" as const, centre: { x: 17, y: 64, z: 0 } }, landId: 1, village: true };
  const client: ToolClient = { close: async () => {}, callTool: async (input) => {
    requests.push(input);
    return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", created: true, region: regionResult(stored) } } } } };
  } };
  const plot = await runtimeOver(client).protectPlot({ kind: "farm", centre: { x: 17, y: 64, z: 0 }, owner: "Dirk", village: true, label: "Dirk's farm", reason: "Plant wheat." });
  const box = await runtimeOver(client).protectRegion({ min: { x: 11, y: 60, z: -6 }, max: { x: 23, y: 74, z: 6 }, owner: "Dirk", village: true, label: "Dirk's farm", reason: "Plant wheat." });
  assert.deepEqual(requests.map((request) => (request.arguments as Record<string, unknown>).village), [true, true]);
  assert.equal(plot.status === "succeeded" && plot.area.village, true);
  assert.equal(box.status === "succeeded" && box.area.village, true);
});

test("FakeRuntime.seedLand builds one land: the home first with no land id, its farm on the home's land", async () => {
  const runtime = new FakeRuntime();
  const plots = runtime.seedLand({ home: { x: 0, y: 64, z: 0 }, farms: [{ x: 17, y: 64, z: 0 }] });
  assert.deepEqual(runtime.areas.map((area) => [area.regionId, area.plot?.kind, area.landId ?? null]), [[1, "home", null], [2, "farm", 1]]);
  assert.deepEqual(plots.map((plot) => plot.landId), [1, 1]);
  const withPen = new FakeRuntime();
  withPen.seedLand({ home: { x: 0, y: 64, z: 0 }, pens: [{ x: 0, y: 64, z: 18 }] });
  assert.deepEqual(withPen.areas.map((area) => [area.regionId, area.plot?.kind, area.landId ?? null]), [[1, "home", null], [2, "pen", 1]]);
});

test("FakeRuntime.protectPlot gives each stored plot its own id and the land of the plot it touches; a built box on a farm plot takes that land", async () => {
  const runtime = new FakeRuntime();
  const home = await runtime.protectPlot({ kind: "home", centre: { x: 0, y: 64, z: 0 }, label: "home", reason: "Keep my home." });
  const farm = await runtime.protectPlot({ kind: "farm", centre: { x: 17, y: 64, z: 0 }, label: "farm", reason: "Plant wheat." });
  if (home.status !== "succeeded" || farm.status !== "succeeded") assert.fail("both plots are stored");
  assert.deepEqual([home.area.regionId, farm.area.regionId], [1, 2]);
  assert.deepEqual([home.area.landId, farm.area.landId], [null, 1]);
  const shed = await runtime.protectRegion({ min: { x: 15, y: 64, z: -2 }, max: { x: 19, y: 67, z: 2 }, label: "shed", reason: "Keep my shed.", land: 2 });
  if (shed.status !== "succeeded") assert.fail(shed.error);
  assert.equal(shed.area.landId, 1, "a built box of the farm is on the home's land, not on a land of its own");
});

test("FakeRuntime.protectPlot stores another member's village farm on the land of the home it touches; unflagged, the same ask is refused", async () => {
  const runtime = new FakeRuntime();
  const home = await runtime.protectPlot({ kind: "home", centre: { x: 0, y: 64, z: 0 }, label: "home", reason: "Keep my home." });
  if (home.status !== "succeeded") assert.fail("the home is stored");
  const plain = await runtime.protectPlot({ kind: "farm", centre: { x: 17, y: 64, z: 0 }, owner: "Dirk", label: "Dirk's farm", reason: "Plant wheat." });
  assert.equal(plain.status, "failed", "an unflagged third party's plot is not touchable");
  const farm = await runtime.protectPlot({ kind: "farm", centre: { x: 17, y: 64, z: 0 }, owner: "Dirk", village: true, label: "Dirk's farm", reason: "Plant wheat." });
  if (farm.status !== "succeeded") assert.fail(farm.error);
  assert.deepEqual([farm.area.owner, farm.area.village, farm.area.landId], ["Dirk", true, 1]);
  const box = await runtime.protectRegion({ min: { x: 15, y: 64, z: -2 }, max: { x: 19, y: 67, z: 2 }, owner: "Dirk", village: true, label: "Dirk's shed", reason: "Keep my shed.", land: 2 });
  if (box.status !== "succeeded") assert.fail(box.error);
  assert.deepEqual([box.area.village, box.area.landId], [true, 1]);
});

test("FakeRuntime.protectPlot: a village ask on a stored unflagged plot of the same centre sets the flag, as the store does", async () => {
  const runtime = new FakeRuntime();
  const ask = { kind: "home" as const, centre: { x: 100, y: 64, z: 0 }, owner: "Dirk", label: "Dirk's home", reason: "His home." };
  await runtime.protectPlot(ask);
  const again = await runtime.protectPlot({ ...ask, village: true });
  assert.equal(again.status === "succeeded" && again.area.village, true);
  assert.equal(runtime.areas[0]?.village, true);
});

test("FakeRuntime refuses a village plot and box under the bot's own name, as the store does, and stores nothing", async () => {
  const runtime = new FakeRuntime();
  const plot = await runtime.protectPlot({ kind: "home", centre: { x: 0, y: 64, z: 0 }, village: true, label: "x", reason: "y" });
  const box = await runtime.protectRegion({ min: { x: 40, y: 60, z: 40 }, max: { x: 44, y: 66, z: 44 }, owner: "SELF", village: true, label: "x", reason: "y" });
  assert.deepEqual([plot.status, box.status, runtime.areas.length], ["failed", "failed", 0]);
});

test("FakeRuntime: a small home plot is stored 9 x 9, and a built box on it is checked against that stored box, not a 21 x 21 one", async () => {
  const runtime = new FakeRuntime();
  const home = await runtime.protectPlot({ kind: "home", centre: { x: 0, y: 64, z: 0 }, label: "home", reason: "Keep my home.", small: true });
  if (home.status !== "succeeded") assert.fail("the small home is stored");
  assert.deepEqual([home.area.min, home.area.max], [{ x: -4, y: 60, z: -4 }, { x: 4, y: 74, z: 4 }]);
  const outside = await runtime.protectRegion({ min: { x: -5, y: 62, z: -4 }, max: { x: 4, y: 70, z: 4 }, label: "shed", reason: "Keep my shed.", land: 1 });
  assert.equal(outside.status, "failed", "one column west of the small home is outside its plot");
  const inside = await runtime.protectRegion({ min: { x: -4, y: 62, z: -4 }, max: { x: 4, y: 70, z: 4 }, label: "shed", reason: "Keep my shed.", land: 1 });
  assert.equal(inside.status, "succeeded", "the whole 9 x 9 plot takes a built box");
});

test("FakeRuntime.refuseNextPlot answers its text once, then the plot is stored", async () => {
  const runtime = new FakeRuntime();
  runtime.refuseNextPlot("LAND_LIMIT_REACHED");
  const refused = await runtime.protectPlot({ kind: "home", centre: { x: 0, y: 64, z: 0 }, label: "home", reason: "Keep my home." });
  assert.deepEqual(refused, { status: "failed", error: "[LAND_LIMIT_REACHED] 64 lands are already protected; first release an area that is no part of your own land (another player's, or a box on its own)." });
  assert.equal(runtime.areas.length, 0);
  const stored = await runtime.protectPlot({ kind: "home", centre: { x: 0, y: 64, z: 0 }, label: "home", reason: "Keep my home." });
  assert.equal(stored.status, "succeeded");
  assert.equal(runtime.areas.length, 1);
});

test("FakeRuntime.unprotectRegion re-points the land to its smallest id left when its first plot goes", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: { x: 0, y: 64, z: 0 }, farms: [{ x: 17, y: 64, z: 0 }, { x: 0, y: 64, z: 17 }] });
  await runtime.unprotectRegion(1);
  assert.deepEqual(runtime.areas.map((area) => [area.regionId, area.landId ?? null]), [[2, null], [3, 2]]);
});

test("FakeRuntime.unprotectRegion gives the land to a plot before a built box, as the store does", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: { x: 0, y: 64, z: 0 } });
  const box = await runtime.protectRegion({ min: { x: -3, y: 64, z: -3 }, max: { x: 3, y: 67, z: 3 }, label: "house", reason: "Build my house.", land: 1 });
  assert.equal(box.status, "succeeded");
  await runtime.protectPlot({ kind: "farm", centre: { x: 17, y: 64, z: 0 }, label: "farm", reason: "Plant wheat." });
  await runtime.unprotectRegion(1);
  assert.deepEqual(runtime.areas.map((area) => [area.regionId, area.plot?.kind ?? null, area.landId ?? null]), [[2, null, 3], [3, "farm", null]]);
});
