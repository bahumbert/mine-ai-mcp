// The offer before a fetch of disliked work (collaboration S2b, spec D3): when a step is answered instead of run, what the
// answer says, what the bot's own and lent chests take off it, and the sequence through the step runner. The board is real,
// on a mocked fake clock.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { stepSchema, type Step } from "../actions.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { pushSituation } from "../agent/stack.ts";
import { newWork, type Work } from "../agent/work.ts";
import { agentFor, stepRunnerFor } from "../agent/agent-fixtures.test.ts";
import type { Objective } from "../mind.ts";
import type { Preferences } from "../persona.ts";
import { ChestBoard, type ChestPlace } from "../relations/chest-board.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { Band } from "../relations/types.ts";
import { loopVerdict } from "../step-loop-rules.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { VillageBoard } from "./board.ts";
import { helpNotice, type NoticeHost } from "./help-notice.ts";
import type { HelpHost } from "./help.ts";

const minute = 60_000;
const bounds = { answerMs: 2 * minute, startMs: 10 * minute, quietMs: 15 * minute };
const signal = new AbortController().signal;

const tastes = (loves: Preferences["loves"] = [], likes: Preferences["likes"] = []): Preferences => ({ loves, likes, dislikes: [], hates: [] });
/** Finn, who asks, hates woodcutting and dislikes mining. */
const FINN: Preferences = { loves: [], likes: [], dislikes: ["mining"], hates: ["woodcutting"] };
/** One row of the chest stock read: x, y, z, block name, item, count. */
type ChestRow = readonly [number, number, number, string, string, number];

interface Setup {
  /** The other members, with the tastes each told; all are on the board and in the game. */
  readonly members?: Readonly<Record<string, Preferences | undefined>>;
  readonly bands?: Readonly<Record<string, Band>>;
  readonly offline?: readonly string[];
  readonly preferences?: Preferences;
  /** What the bot's own chests hold. */
  readonly chests?: readonly ChestRow[];
  /** The places a yes of Ayla's lends Finn. */
  readonly lent?: readonly ChestPlace[];
}

/** Finn asks; by default Theo loves woodcutting. The board and the notice read the same (installed) fake clock. */
function world(setup: Setup = {}) {
  const members = setup.members ?? { Theo: tastes(["woodcutting"]) };
  const names = Object.keys(members);
  const runtime = new FakeRuntime();
  runtime.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
  runtime.blockTags = { oak_log: ["logs"], spruce_log: ["logs"], birch_log: ["logs"], cobblestone: ["mineable/pickaxe"], stone: ["mineable/pickaxe"] };
  runtime.snapshot = { ...runtime.snapshot, players: names.filter((name) => !setup.offline?.includes(name)).map((username) => ({ username, position: { x: 3, y: 64, z: 0 } })) };
  runtime.queryBotData = async (sql) => {
    runtime.queries.push(sql);
    if (sql.includes("FROM chest_grants")) return runtime.chestGrantRows;
    if (/FROM observed_claims|FROM placed_containers WHERE/u.test(sql)) return [];
    return (setup.chests ?? []).filter((row) => sql.includes(`'${row[4]}'`));
  };
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => {} });
  board.join("Finn", {});
  for (const name of names) board.join(name, {});
  const help: HelpHost = {
    board, self: "Finn", facts: new GameFacts(runtime, () => undefined), bounds,
    members: () => names,
    bandOf: (name) => setup.bands?.[name] ?? "neutral",
    tastesOf: (name) => members[name],
  };
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  if (setup.lent !== undefined) {
    chestBoard.join("Finn");
    chestBoard.post({ owner: "Ayla", asker: "Finn", items: [{ item: "oak_log", count: 8 }], say: "May I take logs?", postedAt: monotonicNow(), dimension: runtime.snapshot.dimension });
    chestBoard.answer("Ayla", "Finn", { lend: "yes", places: setup.lent }, monotonicNow());
  }
  const logs: string[] = [];
  const persona = testPersona({ username: "Finn", preferences: setup.preferences ?? FINN });
  const host: NoticeHost = { help, options: { runtime, persona, chestBoard, log: (line) => logs.push(line) } };
  return { runtime, board, help, host, persona, chestBoard, logs };
}

type World = ReturnType<typeof world>;

/** The clock every test runs on: installed, so the board and the notice read it. */
const fakeClock = () => createFakeClock({ mode: "mocked", startMs: 1_000_000 });

const goal = (objective: Partial<Objective> = {}): Work => newWork({ text: "get what the house needs", requester: null, purpose: null, ...objective });
const get = (...items: [string, number][]): Step => stepSchema.parse({ skill: "get_items", items: items.map(([item, count]) => ({ item, count })) });
const collect = (block: string, count: number): Step => stepSchema.parse({ skill: "collect_block", block, count });

const notice = async (w: World, step: Step, work: Work = goal(), stop: AbortSignal = signal): Promise<string | null> =>
  helpNotice(w.host, work, step, await w.runtime.status(), { signal: stop });

const offer = (items: string, extra = "", who = `"Theo" of your village loves it`, work = "woodcutting is work you hate") =>
  `not started: ${work}, and ${who}. To ask them, send {"skill":"ask_help","items":[${items}],"say":"<your words>"}${extra}. To do it yourself, send your step again.`;
const item = (name: string, count: number) => `{"item":"${name}","count":${count}}`;

/** Posts Finn's need of woodcutting on the board, whispered to Theo. */
function ask(w: World): string {
  w.board.postNeed({ id: "n1", poster: "Finn", items: [{ item: "spruce_log", count: 64 }], activity: "woodcutting", to: ["Theo"], bounds });
  w.board.whispered("n1", ["Theo"]);
  return "n1";
}

const STOP_ASKING = `Do something else, or stop asking with {"skill":"ask_help","cancel":true}.`;

test("a fetch of hated work with a member who loves it is answered with the ask_help form, its items the logs the craft lacks", async () => {
  using _clock = fakeClock().install();
  const w = world();
  assert.equal(await notice(w, get(["oak_planks", 8])), offer(item("oak_log", 2)));
});

test("the same step sent again runs, and new item names of the same work are not sent back again", async () => {
  using _clock = fakeClock().install();
  const w = world();
  const work = goal();
  assert.notEqual(await notice(w, get(["oak_planks", 8]), work), null);
  assert.equal(await notice(w, get(["oak_planks", 8]), work), null);
  assert.equal(await notice(w, get(["spruce_log", 8]), work), null);
  assert.notEqual(await notice(w, get(["oak_planks", 8]), goal()), null, "a new objective is told again");
});

test("the offer asks at most 64 an entry and two entries, the largest first, and says what a capped entry leaves", async () => {
  using _clock = fakeClock().install();
  const cases: readonly (readonly [[string, number][], string])[] = [
    [[["spruce_log", 64]], offer(item("spruce_log", 64))],
    [[["spruce_log", 65]], offer(item("spruce_log", 64), " (64 of the 65 you need)")],
    [[["spruce_log", 150]], offer(item("spruce_log", 64), " (64 of the 150 you need)")],
    [[["oak_log", 70], ["spruce_log", 90]], offer(`${item("spruce_log", 64)},${item("oak_log", 64)}`, " (64 of the 90 spruce_log you need, 64 of the 70 oak_log you need)")],
    [[["birch_log", 5], ["oak_log", 7], ["spruce_log", 9]], offer(`${item("spruce_log", 9)},${item("oak_log", 7)}`)],
  ];
  for (const [wanted, offered] of cases) assert.equal(await notice(world(), get(...wanted)), offered);
});

test("of two disliked works the one with the most items is offered", async () => {
  using _clock = fakeClock().install();
  const w = world({ members: { Theo: tastes(["woodcutting", "mining"]) } });
  assert.equal(await notice(w, get(["spruce_log", 10], ["cobblestone", 40])), offer(item("cobblestone", 40), "", `"Theo" of your village loves it`, "mining is work you dislike"));
});

test("several members are named, and the verb says what they feel", async () => {
  for (const [members, verb] of [
    [{ Theo: tastes(["woodcutting"]), Ayla: tastes(["woodcutting"]) }, "love it"],
    [{ Theo: tastes([], ["woodcutting"]), Ayla: tastes([], ["woodcutting"]) }, "like it"],
    [{ Theo: tastes(["woodcutting"]), Ayla: tastes([], ["woodcutting"]) }, "love or like it"],
  ] as const) {
    using _clock = fakeClock().install();
    const w = world({ members });
    assert.equal(await notice(w, get(["spruce_log", 8])), offer(item("spruce_log", 8), "", `"Theo" and "Ayla" of your village ${verb}`));
  }
  using _clock = fakeClock().install();
  const liker = world({ members: { Theo: tastes([], ["woodcutting"]) } });
  assert.equal(await notice(liker, get(["spruce_log", 8])), offer(item("spruce_log", 8), "", `"Theo" of your village likes it`));
});

test("collect_block is noticed by what the block drops", async () => {
  using _clock = fakeClock().install();
  const w = world();
  assert.equal(await notice(w, collect("oak_log", 12)), offer(item("oak_log", 12)));
});

test("no notice for an order, an errand, a hand-off or a situation", async () => {
  using _clock = fakeClock().install();
  const w = world();
  const step = get(["spruce_log", 8]);
  assert.equal(await notice(w, step, goal({ requester: "Steve" })), null, "order");
  assert.equal(await notice(w, step, goal({ needErrand: { needId: "n9", poster: "Theo", items: [{ item: "spruce_log", count: 8 }] } })), null, "errand");
  assert.equal(await notice(w, step, goal({ handoff: { tradeId: "t1", partner: "Theo", kind: "give" } as unknown as NonNullable<Objective["handoff"]> })), null, "hand-off");
  const stack = [goal()];
  const situation = pushSituation(stack, { info: { kind: "night" }, order: null, told: false } as unknown as Parameters<typeof pushSituation>[1], "night", { kind: "done", summary: "" } as unknown as Parameters<typeof pushSituation>[3]);
  assert.equal(await notice(w, step, situation), null, "situation");
  assert.notEqual(await notice(w, step), null, "the same step for an own goal is noticed");
});

test("no notice for liked or neutral work, no helper, food, another step, or with no village", async () => {
  using _clock = fakeClock().install();
  const step = get(["spruce_log", 8]);
  assert.notEqual(await notice(world(), step), null, "the control: this step on this world is noticed");
  assert.equal(await notice(world({ preferences: { ...FINN, hates: [], likes: ["woodcutting"] } }), step), null, "liked");
  assert.equal(await notice(world({ preferences: { ...FINN, hates: [] } }), step), null, "neutral");
  assert.equal(await notice(world({ members: { Theo: tastes(["mining"]) } }), step), null, "no one likes it");
  assert.equal(await notice(world({ offline: ["Theo"] }), step), null, "the helper is not in the game");
  assert.equal(await notice(world({ bands: { Theo: "enemy" } }), step), null, "an enemy is no helper");
  assert.equal(await notice(world(), get(["food", 8])), null, "food");
  assert.equal(await notice(world(), stepSchema.parse({ skill: "craft_item", item: "oak_planks", count: 8 })), null, "another step");
  const w = world();
  assert.equal(await helpNotice({ options: w.host.options }, goal(), step, await w.runtime.status(), { signal }), null, "no board");
});

test("with no member of the village, or no work the bot dislikes, a fetch reads nothing more than it did", async () => {
  using _clock = fakeClock().install();
  for (const [setup, why] of [[{ members: {} }, "no member"], [{ preferences: { ...FINN, dislikes: [], hates: [] } }, "nothing disliked"]] as const) {
    const w = world(setup);
    assert.equal(await notice(w, get(["oak_planks", 8])), null, why);
    assert.deepEqual([w.runtime.queries.length, w.runtime.preferences.length], [0, 0], why);
  }
});

test("an agent on a village board gives its step runner the village to ask; one with no board gives none", (t) => {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => {} });
  const host = (agent: unknown) => (agent as { runner: { host: { help?: HelpHost } } }).runner.host.help;
  assert.equal(host(agentFor(t, new FakeRuntime(), {}, { villageBoard: board }).agent)?.board, board);
  assert.equal(host(agentFor(t, new FakeRuntime()).agent), undefined);
});

test("within offersForgetMinutes of an ask that ended undelivered nothing is offered; after it, it is again", async () => {
  const clock = fakeClock();
  using _clock = clock.install();
  const w = world();
  w.board.endNeed(ask(w), "declined");
  assert.equal(await notice(w, get(["spruce_log", 8])), null);
  await clock.advance(w.persona.settings.relations.offersForgetMinutes * minute + 1_000, 60_000);
  assert.notEqual(await notice(w, get(["spruce_log", 8])), null);
});

test("an open need answers every such step, naming who was asked, or who said yes, and the age", async () => {
  const clock = fakeClock();
  using _clock = clock.install();
  const w = world();
  const id = ask(w);
  await clock.advance(minute, 1_000);
  const asked = `not started: you asked "Theo" for 64 spruce_log 1 min ago; no answer yet. ${STOP_ASKING}`;
  const work = goal();
  assert.equal(await notice(w, get(["oak_planks", 8]), work), asked);
  assert.equal(await notice(w, get(["oak_planks", 8]), work), asked, "sent again in the same objective");
  assert.equal(await notice(w, collect("spruce_log", 4), goal()), asked, "in a new objective");
  assert.equal(await notice(w, get(["cobblestone", 8]), goal()), null, "other work runs: nobody likes mining");
  w.board.takeNeed(id, "Theo");
  w.board.progressNeed(id, 0, false);
  await clock.advance(11 * minute, 1_000);
  assert.equal(await notice(w, get(["spruce_log", 8])), `not started: you asked "Theo" for 64 spruce_log 12 min ago; "Theo" said yes and is fetching it. ${STOP_ASKING}`);
  w.board.givenNeed(id, "taker", "spruce_log", 20);
  assert.equal(await notice(w, get(["spruce_log", 8])), `not started: you asked "Theo" for 64 spruce_log 12 min ago; 20 spruce_log came, 44 spruce_log still missing; "Theo" said yes and is fetching it. ${STOP_ASKING}`);
});

test("what the bot's own chests hold is not asked for: all of it, part of it, and none from a chest out of range", async () => {
  using _clock = fakeClock().install();
  const near = (name: string, count: number, x = 10): ChestRow => [x, 64, 0, "chest", name, count];
  assert.equal(await notice(world({ chests: [near("oak_log", 2)] }), get(["oak_planks", 8])), null, "the logs in the chest cover the planks");
  assert.equal(await notice(world({ chests: [near("oak_planks", 8)] }), get(["oak_planks", 8])), null, "the planks themselves lie in the chest");
  assert.equal(await notice(world({ chests: [near("spruce_log", 30)] }), get(["spruce_log", 40])), offer(item("spruce_log", 10)), "part: the rest is asked");
  assert.equal(await notice(world({ chests: [near("oak_planks", 4), near("oak_log", 1, 20)] }), get(["oak_planks", 12])), offer(item("oak_log", 1)), "planks and logs both come off");
  assert.equal(await notice(world({ chests: [near("spruce_log", 30), near("spruce_log", 30, 20)] }), get(["spruce_log", 70])), offer(item("spruce_log", 10)), "stop after stop");
  assert.equal(await notice(world({ chests: [near("spruce_log", 64, 10_000)] }), get(["spruce_log", 8])), offer(item("spruce_log", 8)), "out of get_items's range");
});

test("a granted chest takes off what its grant still allows", async () => {
  using _clock = fakeClock().install();
  const places: ChestPlace[] = [{ x: 8, y: 64, z: 0, blockName: "chest", items: [{ item: "oak_log", count: 64 }] }];
  const w = world({ lent: places });
  w.runtime.chestGrantRows = [["oak_log", 5, new Date(Date.now() + 10 * minute).toISOString()]];
  assert.equal(await notice(w, get(["oak_log", 8])), offer(item("oak_log", 3)));
  const used = world({ lent: places });
  assert.equal(await notice(used, get(["oak_log", 8])), offer(item("oak_log", 8)), "a grant used up lends nothing");
});

test("items the bot already carries are not offered: the step says it carries them, and sent again it is offered for more", async () => {
  using _clock = fakeClock().install();
  const w = world();
  w.runtime.snapshot = { ...w.runtime.snapshot, inventory: [{ name: "spruce_log", count: 40 }] };
  const { send } = runnerOn(w);
  const work = goal();
  const carried = await send(work, get(["spruce_log", 8]));
  assert.match(carried.record?.detail ?? "", /^not fetched, you already carry 40 spruce_log/u);
  const again = await send(work, get(["spruce_log", 8]));
  assert.equal(again.record?.detail, offer(item("spruce_log", 8)));
});

test("a stop during the offer's reads ends the step: stopped, nothing sent", async () => {
  using _clock = fakeClock().install();
  const w = world();
  const work = goal();
  const read = w.runtime.craftingNeeds.bind(w.runtime);
  w.runtime.craftingNeeds = async (items, prefer) => { const needs = await read(items, prefer); work.running?.controller.abort(); return needs; };
  const { send } = runnerOn(w);
  const { run } = await send(work, get(["oak_planks", 8]));
  assert.equal(run.result.status, "stopped");
  assert.equal(w.runtime.submitted.length, 0);
});

test("chests are taken off as a fetch would empty them: its most stops, and one grant over two chests", async () => {
  using _clock = fakeClock().install();
  const seven = Array.from({ length: 7 }, (_, index): ChestRow => [10 + index, 64, 0, "chest", "spruce_log", 10]);
  assert.equal(await notice(world({ chests: seven }), get(["spruce_log", 70])), offer(item("spruce_log", 10)), "the seventh chest is one stop too many");
  const two: ChestPlace[] = [8, 9].map((x) => ({ x, y: 64, z: 0, blockName: "chest", items: [{ item: "oak_log", count: 64 }] }));
  const lent = world({ lent: two });
  lent.runtime.chestGrantRows = [["oak_log", 5, new Date(Date.now() + 10 * minute).toISOString()]];
  assert.equal(await notice(lent, get(["oak_log", 12])), offer(item("oak_log", 7)));
});

test("a failed chest read counts as no stock in chests", async () => {
  using _clock = fakeClock().install();
  const w = world();
  w.runtime.queryBotData = async () => { throw new Error("bot data is down"); };
  assert.equal(await notice(w, get(["spruce_log", 8])), offer(item("spruce_log", 8)));
});

test("a failed game-data read runs the step and logs it", async () => {
  using _clock = fakeClock().install();
  const recipes = world();
  recipes.runtime.craftingNeeds = async () => { throw new Error("no recipes now"); };
  assert.equal(await notice(recipes, get(["oak_planks", 8])), null);
  assert.match(recipes.logs.join("\n"), /no recipes now/u);
  const drops = world();
  drops.runtime.blockDrops = async () => { throw new Error("no drops now"); };
  assert.equal(await notice(drops, collect("oak_log", 2)), null);
  assert.match(drops.logs.join("\n"), /no drops now/u);
});

test("a stop during the reads gives no answer and marks no offer", async () => {
  using _clock = fakeClock().install();
  const w = world();
  const work = goal();
  const stop = new AbortController();
  const read = w.runtime.craftingNeeds.bind(w.runtime);
  w.runtime.craftingNeeds = async (items, prefer) => { const needs = await read(items, prefer); stop.abort(); return needs; };
  assert.equal(await notice(w, get(["oak_planks", 8]), work, stop.signal), null);
  w.runtime.craftingNeeds = read;
  assert.notEqual(await notice(w, get(["oak_planks", 8]), work), null, "the offer was not used up by the stopped step");
});

/** The step runner of an agent of Finn's on this world, and what runs a step of `work` through it and records it. */
function runnerOn(w: World) {
  const { runner, events } = stepRunnerFor(w.runtime, w.persona, undefined, undefined, { help: w.help });
  const send = async (work: Work, step: Step) => {
    const snapshot = await w.runtime.status();
    const decision = { kind: "step", thought: "", step } as const;
    const run = await runner.runChosenStep(work, decision, snapshot);
    const record = await runner.recordStep(work, decision, run, snapshot);
    return { run, record };
  };
  return { send, events };
}

test("through the step runner: offer, ask_help, the same step twice (also in a new objective), and it runs once the ask ended", async () => {
  using _clock = fakeClock().install();
  const w = world();
  const { send } = runnerOn(w);
  const work = goal();
  const step = get(["spruce_log", 8]);
  const offered = await send(work, step);
  assert.deepEqual([offered.record?.outcome, offered.record?.told, offered.record?.detail], ["done", true, offer(item("spruce_log", 8))]);
  const asked = await send(work, stepSchema.parse({ skill: "ask_help", items: [{ item: "spruce_log", count: 8 }], say: "Logs, please?" }));
  assert.equal(asked.record?.outcome, "done", asked.record?.detail ?? "");
  const before = w.runtime.submitted.length;
  for (const on of [work, goal()]) {
    const again = await send(on, step);
    assert.match(again.record?.detail ?? "", /^not started: you asked "Theo" for 8 spruce_log 0 min ago; no answer yet\./u);
    assert.equal(again.record?.told, true);
  }
  assert.equal(w.runtime.submitted.length, before, "nothing runs");
  assert.equal(loopVerdict(work, work.steps.at(-1)!, "get_items", w.persona.settings), null, "a told answer is no repeat to a loop rule");
  assert.notEqual(w.board.openNeed("Finn", "woodcutting"), null, "the need stays");
  w.board.endNeed(w.board.openNeed("Finn", "woodcutting")!.id, "declined");
  const ran = await send(work, step);
  assert.ok(w.runtime.submitted.length > before, "the step runs");
  assert.notEqual(ran.record?.told, true);
});
