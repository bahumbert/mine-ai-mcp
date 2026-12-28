// Tests of the refusal a drop_item gets, once a work for storing, before it buries what a store_items keeps.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Activity } from "../activities.ts";
import { stepSchema } from "../actions.ts";
import { others, stepRunnerFor } from "../agent/agent-fixtures.test.ts";
import { newWork } from "../agent/work.ts";
import { Agent } from "../agent.ts";
import type { BrainEvent } from "../brain-log.ts";
import { neededItems } from "../inventory-room.ts";
import type { HomeRecord } from "../mind.ts";
import type { CarriedStack, KnownContainer } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime, scriptedMind, testPersona, vanillaItemFamilies } from "../testing.ts";
import { warehouseMember } from "../village/village-fixtures.test.ts";
import type { StorePlace } from "../village/warehouse.ts";
import { makeRoom } from "./drop-items.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const DOOR = { x: 0, y: 64, z: 0 };
const HOME: HomeRecord = { name: "your home", door: DOOR, facing: "south", dimension: "overworld", min: { x: -2, y: 63, z: -4 }, max: { x: 2, y: 68, z: 0 }, house: { size: "small", style: "classic", door: DOOR, facing: "south", materials: {}, dimension: "overworld" } };
const SAND: CarriedStack = { name: "sand", count: 64 };
const GRAVEL: CarriedStack = { name: "gravel", count: 32 };
const PICKAXE: CarriedStack = { name: "stone_pickaxe", count: 1, families: vanillaItemFamilies("stone_pickaxe") };

const WAREHOUSE_WORDS = 'nothing dropped: this drop would bury them for good, and you are to put them away: {"skill":"store_items","items":[{"item":"sand"},{"item":"gravel"}],"to":"warehouse"} keeps them in the shared warehouse; the same drop sent again buries them';
const HOME_WORDS = 'nothing dropped: this drop would bury them for good, and you are to put them away: {"skill":"store_items","items":[{"item":"sand"},{"item":"gravel"}],"to":"home"} keeps them in a chest at your home; the same drop sent again buries them';

/** A chest inside the home's box: empty, or with one full stack of each of `full`, or with no free slot. */
const homeChest = ({ full = [] as readonly string[], noSlot = false } = {}): KnownContainer =>
  ({ x: -1, y: 64, z: -1, blockName: "chest", slotCount: 27, usedSlots: noSlot ? 27 : full.length, items: full.map((item) => ({ item, count: 64 })) });

interface Setup {
  readonly inventory?: CarriedStack[];
  readonly containers?: KnownContainer[];
  /** The character's default store place. */
  readonly first?: StorePlace;
  readonly home?: HomeRecord | null;
  readonly ready?: boolean;
  readonly member?: boolean;
  /** Whether a chest stands in the warehouse. */
  readonly chest?: boolean;
  readonly extra?: Partial<SkillContext>;
}

/** Ayla, a member of a village with a warehouse, at work for storing. */
function storing({ inventory = [SAND, GRAVEL], containers = [], first = "warehouse", home = HOME, ready = true, member = true, chest = true, extra = {} }: Setup = {}) {
  const { ayla } = warehouseMember({ ready });
  const runtime = ayla.runtime;
  if (chest) runtime.world.set("1,64,14", "chest");
  runtime.snapshot = { ...runtime.snapshot, inventory };
  runtime.containers = containers;
  if (!member) ayla.memory.areas.length = 0;
  const work: { burialRefused?: boolean } = {};
  const context = contextFor(runtime, { self: "Ayla", areas: ayla.memory.areas, villageMove: ayla.controller, home: () => home, burialRefusal: { work, first }, ...extra });
  const drop = (items: readonly string[] = ["sand", "gravel"], signal?: AbortSignal): Promise<SkillResult> =>
    runStep(stepSchema.parse({ skill: "drop_item", items: items.map((item) => ({ item })) }), signal === undefined ? context : { ...context, signal });
  /** What the body was told to do, the items of each drop and deposit. */
  const sent = () => runtime.submitted.map((call) => [call.tool, (call.input.items as { item_name: string }[] | undefined)?.map((entry) => entry.item_name)]);
  return { runtime, context, work, drop, sent };
}

const detail = (result: SkillResult): string => (result.status === "stopped" ? "stopped" : result.detail);

test("a drop in storing work is refused once with the warehouse step, and sent again it buries", async () => {
  const bot = storing();
  const refused = await bot.drop();
  assert.equal(refused.status, "failed");
  assert.equal(detail(refused), WAREHOUSE_WORDS);
  assert.equal(refused.status === "failed" && refused.mend, true, "no failed step: the same drop sent again is what buries");
  assert.deepEqual(bot.sent(), [], "nothing moved");
  const buried = await bot.drop();
  assert.equal(buried.status, "done", detail(buried));
  assert.deepEqual(bot.sent(), [["drop_item", ["sand", "gravel"]]]);
});

test("one kind is refused as it, not them", async () => {
  const bot = storing({ inventory: [SAND] });
  assert.equal(detail(await bot.drop(["sand"])), 'nothing dropped: this drop would bury it for good, and you are to put it away: {"skill":"store_items","items":[{"item":"sand"}],"to":"warehouse"} keeps it in the shared warehouse; the same drop sent again buries it');
});

test("the step names the character's default place while it can take the things", async () => {
  // Far from use: the home's chest already holds a full stack of each, so the drop's own deposit leaves them to be buried.
  const chest = [homeChest({ full: ["sand", "gravel"] })];
  assert.equal(detail(await storing({ first: "home", containers: chest }).drop()), HOME_WORDS);
  assert.equal(detail(await storing({ first: "warehouse", containers: chest }).drop()), WAREHOUSE_WORDS);
});

test("a default place that cannot take the things gives way to the other one", async () => {
  const chest = [homeChest({ full: ["sand", "gravel"] })];
  const cases: readonly (readonly [string, Setup, string])[] = [
    ["no home", { first: "home", home: null }, WAREHOUSE_WORDS],
    ["a home in another dimension", { first: "home", home: { ...HOME, dimension: "the_nether" } }, WAREHOUSE_WORDS],
    ["a home with no free slot", { first: "home", containers: [homeChest({ full: ["sand", "gravel"], noSlot: true })] }, WAREHOUSE_WORDS],
    ["a warehouse not ready", { first: "warehouse", ready: false, containers: chest }, HOME_WORDS],
    ["no member", { first: "warehouse", member: false, containers: chest }, HOME_WORDS],
  ];
  for (const [name, setup, words] of cases) assert.equal(detail(await storing(setup).drop()), words, name);
});

test("a warehouse with no chest is named only while a free one is carried to place there", async () => {
  const full = [homeChest({ full: ["sand", "gravel"] })];
  const carrying = [SAND, GRAVEL, { name: "chest", count: 1, families: vanillaItemFamilies("chest") }];
  assert.equal(detail(await storing({ chest: false, containers: full }).drop()), HOME_WORDS, "none there, none carried");
  assert.equal(detail(await storing({ chest: false, containers: full, inventory: carrying }).drop()), WAREHOUSE_WORDS, "one carried");
  const owed = () => [{ partner: "Theo", tradeId: "t1", item: "chest", count: 1 }];
  assert.equal(detail(await storing({ chest: false, containers: full, inventory: carrying, extra: { owed } }).drop()), HOME_WORDS, "the carried one is owed");
  const nowhere = storing({ chest: false, home: null });
  assert.equal((await nowhere.drop()).status, "done");
  assert.deepEqual(nowhere.sent(), [["drop_item", ["sand", "gravel"]]], "no other place: buried as ever");
});

test("a drop of a part names its count, so the store takes no more than the drop gave up", async () => {
  const bot = storing();
  const result = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "sand", count: 10 }, { item: "gravel", count: 32 }] }), bot.context);
  assert.match(detail(result), /"items":\[\{"item":"sand","count":10\},\{"item":"gravel"\}\],"to"/u);
});

test("with no place to store, the drop buries as ever", async () => {
  const cases: readonly (readonly [string, Setup])[] = [
    ["no member and no home", { member: false, home: null }],
    ["a warehouse not ready and no home", { ready: false, home: null }],
    ["a warehouse not ready and a home with no free slot", { ready: false, containers: [homeChest({ full: ["sand", "gravel"], noSlot: true })] }],
  ];
  for (const [name, setup] of cases) {
    const bot = storing(setup);
    const result = await bot.drop();
    assert.equal(result.status, "done", `${name}: ${detail(result)}`);
    assert.deepEqual(bot.sent(), [["drop_item", ["sand", "gravel"]]], name);
    assert.equal(bot.work.burialRefused, undefined, name);
  }
});

test("a drop a near own chest takes whole is deposited, not refused", async () => {
  const bot = storing({ containers: [homeChest()] });
  const result = await bot.drop();
  assert.equal(result.status, "done", detail(result));
  assert.deepEqual(bot.sent(), [["use_container", ["sand", "gravel"]]]);
  assert.equal(bot.work.burialRefused, undefined);
});

test("a drop a near own chest takes in part is refused for the rest only, and nothing moves", async () => {
  const bot = storing({ containers: [homeChest({ full: ["sand"] })] });
  assert.match(detail(await bot.drop()), /would bury it for good.*"items":\[\{"item":"sand"\}\],"to":"warehouse"\}/u);
  assert.deepEqual(bot.sent(), []);
  assert.equal((await bot.drop()).status, "done");
  assert.deepEqual(bot.sent(), [["use_container", ["gravel"]], ["drop_item", ["sand"]]]);
});

test("a kind the store keeps back is not named", async () => {
  const lastTool = storing({ inventory: [SAND, PICKAXE] });
  assert.match(detail(await lastTool.drop(["sand", "stone_pickaxe"])), /"items":\[\{"item":"sand"\}\],"to"/u);
  const sandOwed = () => [{ partner: "Theo", tradeId: "t1", item: "sand", count: 64 }];
  const owed = storing({ extra: { owed: sandOwed } });
  assert.match(detail(await owed.drop()), /"items":\[\{"item":"gravel"\}\],"to"/u);
  const allOwed = storing({ inventory: [SAND], extra: { owed: sandOwed } });
  assert.match(detail(await allOwed.drop(["sand"])), /^nothing dropped; kept 64 sand/u);
  assert.equal(allOwed.work.burialRefused, undefined, "a drop that would bury nothing uses no refusal");
});

test("an item not carried is not named, and a drop of nothing carried is not refused", async () => {
  const some = storing({ inventory: [SAND] });
  assert.match(detail(await some.drop(["sand", "dirt"])), /"items":\[\{"item":"sand"\}\],"to"/u);
  const none = storing({ inventory: [GRAVEL] });
  await none.drop(["dirt"]);
  assert.equal(none.work.burialRefused, undefined);
});

test("the room made for a craft is never refused", async () => {
  const bot = storing({ inventory: [SAND, GRAVEL], extra: { needed: (snapshot) => neededItems(snapshot, {}) } });
  await makeRoom(bot.context, new Set(["gravel"]));
  assert.deepEqual(bot.sent(), [["drop_item", ["sand"]]]);
  assert.equal(bot.work.burialRefused, undefined);
});

test("a stop before the refusal is told does not use it up: the next drop is refused", async () => {
  const bot = storing({ first: "home", containers: [homeChest({ full: ["sand", "gravel"] })] });
  const abort = new AbortController();
  const known = bot.runtime.knownContainers.bind(bot.runtime);
  let reads = 0;
  // The second read is the home's, for the step's place: the stop lands while it is out.
  bot.runtime.knownContainers = async (...args) => {
    if (++reads === 2) abort.abort();
    return known(...args);
  };
  assert.equal((await bot.drop(undefined, abort.signal)).status, "stopped");
  assert.equal(bot.work.burialRefused, undefined);
  assert.equal(detail(await bot.drop()), HOME_WORDS);
  assert.deepEqual(bot.sent(), []);
});

test("the refused drop of a step names the character's own default place, and the step it names stores there", async () => {
  const cases = [["loves", "warehouse", "the shared warehouse"], ["hates", "home", "your home"]] as const;
  for (const [caring, place, whose] of cases) {
    const { ayla } = warehouseMember();
    const runtime = ayla.runtime;
    runtime.snapshot = { ...runtime.snapshot, inventory: [SAND, GRAVEL] };
    runtime.containers = [homeChest({ full: ["sand", "gravel"] })];
    runtime.world.set("1,64,14", "chest");
    runtime.succeedEffects.use_container = (input) => {
      for (const { item_name, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item_name, -count);
    };
    const { runner, memory } = stepRunnerFor(runtime, { preferences: { loves: [], likes: [], dislikes: [], hates: [], [caring]: ["caring"] } }, undefined, undefined, { villageMove: ayla.controller });
    memory.home = HOME;
    memory.areas.push(...ayla.memory.areas);
    const work = newWork({ text: "put your spare sand and gravel away", requester: null, purpose: "storing" });
    const run = async (step: unknown): Promise<SkillResult> =>
      (await runner.runChosenStep(work, { kind: "step", step: stepSchema.parse(step), thought: "" }, await runtime.status())).result;
    const refused = detail(await run({ skill: "drop_item", items: [{ item: "sand" }, { item: "gravel" }] }));
    const named = /\{"skill":"store_items".*"to":"\w+"\}/u.exec(refused)?.[0] ?? "null";
    assert.match(named, new RegExp(`"to":"${place}"`, "u"), refused);
    // The next action from a refusal: the step as quoted.
    const stored = await run(JSON.parse(named));
    assert.equal(stored.status, "done", detail(stored));
    assert.match(detail(stored), new RegExp(`^stored 64 sand, 32 gravel in ${whose} chest`, "u"));
  }
});

test("through the work loop the drop sent twice is refused then buries, each storing objective is told, another purpose is not", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [SAND, GRAVEL] };
  runtime.containers = [homeChest({ full: ["sand", "gravel"] })];
  const tiers = scriptedMind();
  const events: BrainEvent[] = [];
  const persona = testPersona({ settings: { ...testPersona().settings, goalCallsPerMinute: Number.MAX_SAFE_INTEGER } });
  const agent = new Agent({ persona, runtime, mind: tiers.mind, otherAgents: others(), log: () => {}, journal: (event) => events.push(event) });
  agent["memory"].home = HOME;
  const answer = { thought: "", step: { skill: "drop_item", items: [{ item: "sand" }, { item: "gravel" }] } };
  /** The outcomes and details of the `sent` identical drops of one new objective. */
  const drops = async (purpose: Activity, sent: number): Promise<(readonly [string, string])[]> => {
    const work = newWork({ text: "put your spare sand and gravel away", requester: null, purpose });
    agent["stack"].push(work);
    events.length = 0;
    for (let i = 0; i < sent; i++) {
      tiers.action.reply(answer);
      await clock.settle(agent["advance"](work), 60_000);
    }
    agent["stack"].length = 0;
    return events.flatMap((event) => (event.kind === "step" ? [[event.outcome, event.detail] as const] : []));
  };
  // The first objective takes the refusal and drops no more. Kept as a failed step, it and the next objective's would make
  // the drop "failed twice lately", and the resend that buries would be sent back unrun.
  assert.deepEqual(await drops("storing", 1), [["failed", HOME_WORDS]]);
  const [first, second] = await drops("storing", 2);
  assert.deepEqual(first, ["failed", HOME_WORDS], "a new objective is told again");
  assert.equal(second?.[0], "done", second?.[1]);
  assert.match(second?.[1] ?? "", /^buried /u);
  const [mining] = await drops("mining", 1);
  assert.equal(mining?.[0], "done", mining?.[1]);
});
