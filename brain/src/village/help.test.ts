// ask_help (collaboration S2b, spec D4): the refusals before any need, the need posted before the first whisper, what the
// whispers that fail or are answered leave behind, and the cancel. The board is real, on a manual fake clock.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { GameFacts } from "../agent/game-facts.ts";
import type { Preferences } from "../persona.ts";
import type { Band } from "../relations/types.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { VillageBoard } from "./board.ts";
import { NeedPart } from "./errand.ts";
import { answerNeed, asksMe, coveredWork, helpers, helpOnly, shownNeed, type HelpHost } from "./help.ts";
import type { NeedEnd } from "./need.ts";
import type { NeedJournalEvent } from "./notes.ts";

const minute = 60_000;
const bounds = { answerMs: 2 * minute, startMs: 10 * minute, quietMs: 15 * minute };

const tastes = (loves: Preferences["loves"] = [], likes: Preferences["likes"] = [], dislikes: Preferences["dislikes"] = [], hates: Preferences["hates"] = []): Preferences =>
  ({ loves, likes, dislikes, hates });

interface World {
  readonly runtime: FakeRuntime;
  readonly board: VillageBoard;
  readonly host: HelpHost;
  readonly journal: NeedJournalEvent[];
  readonly ended: { readonly why: NeedEnd }[];
  readonly ownWhispers: { readonly text: string; readonly to: string }[];
  readonly context: SkillContext;
  /** The board's manual clock: it moves only when a case advances it. */
  readonly clock: ReturnType<typeof createFakeClock>;
}

interface Setup {
  /** The other members, with the tastes each told; all are on the board and in the game. */
  readonly members?: Readonly<Record<string, Preferences | undefined>>;
  readonly bands?: Readonly<Record<string, Band>>;
  readonly offline?: readonly string[];
  readonly offBoard?: readonly string[];
}

/** Finn asks; by default Theo loves woodcutting and Ayla likes it. */
function world(setup: Setup = {}): World {
  const members = setup.members ?? { Theo: tastes(["woodcutting"]), Ayla: tastes([], ["woodcutting"]) };
  const runtime = new FakeRuntime();
  runtime.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] }, torch: { makes: 4, needs: [{ item: "coal", count: 1 }, { item: "stick", count: 1 }] }, stick: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
  runtime.dropSources = { coal: [{ block: "coal_ore", chance: 1, planted: false }] };
  runtime.blockTags = { oak_log: ["logs"], spruce_log: ["logs"], coal_ore: ["mineable/pickaxe"] };
  runtime.notItems = new Set(["moon_dust"]);
  const names = Object.keys(members);
  runtime.snapshot = { ...runtime.snapshot, players: names.filter((name) => !setup.offline?.includes(name)).map((username) => ({ username, position: { x: 3, y: 64, z: 0 } })) };
  const clock = createFakeClock({ mode: "manual", startMs: 1_000_000 });
  const journal: NeedJournalEvent[] = [];
  const ended: { why: NeedEnd }[] = [];
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => clock.now(), log: () => {} });
  board.join("Finn", { needJournal: (event) => journal.push(event), needEnded: (_need, why) => ended.push({ why }) });
  for (const name of names) if (!setup.offBoard?.includes(name)) board.join(name, {});
  const host: HelpHost = {
    board, self: "Finn", facts: new GameFacts(runtime, () => undefined), bounds,
    members: () => names,
    bandOf: (name) => setup.bands?.[name] ?? "neutral",
    tastesOf: (name) => members[name],
  };
  const ownWhispers: { text: string; to: string }[] = [];
  const context = contextFor(runtime, { self: "Finn", ownObjective: true, help: host, recordOwnWhisper: (text, to) => ownWhispers.push({ text, to }) });
  return { runtime, board, host, journal, ended, ownWhispers, context, clock };
}

const askStep = (items: readonly { item: string; count: number }[] = [{ item: "spruce_log", count: 64 }], say = "Could you fetch me logs?") =>
  stepSchema.parse({ skill: "ask_help", items, say });
const cancelStep = stepSchema.parse({ skill: "ask_help", cancel: true });

const run = (w: World, step = askStep(), extra: Partial<SkillContext> = {}): Promise<SkillResult> => runStep(step, { ...w.context, ...extra });

const whispers = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "send_message").map((call) => call.input);

const failed = (detail: string): SkillResult => ({ status: "failed", detail });
const openWood = (w: World) => w.board.openNeed("Finn", "woodcutting");

/** Runs `answer` during the whisper to `to`, before the whisper settles: what a fast helper does while the asker still types. */
function duringWhisper(w: World, to: string, answer: () => unknown): void {
  const say = w.runtime.say.bind(w.runtime);
  w.runtime.say = async (message, name, shout) => {
    const said = await say(message, name, shout);
    if (name === to) await answer();
    return said;
  };
}

/** The whisper to `to` fails: refused by the server (`refused`) or thrown (`throws`). */
function failWhisper(w: World, to: string, how: "refused" | "throws"): void {
  const say = w.runtime.say.bind(w.runtime);
  w.runtime.say = async (message, name, shout) => {
    if (name !== to) return say(message, name, shout);
    if (how === "throws") throw new Error(`no chat for ${to}`);
    return { status: "failed", error: "message refused" } as unknown as Awaited<ReturnType<typeof say>>;
  };
}

test("a helper is a member on this board, in the game, not disliked or an enemy, whose told tastes love or like the work", () => {
  const w = world({
    members: {
      Theo: tastes(["woodcutting"]), Ayla: tastes([], ["woodcutting"]), Nils: tastes([], [], ["woodcutting"]), Olga: tastes([], [], [], ["woodcutting"]),
      Pia: tastes(["mining"]), Quin: undefined, Rex: tastes(["woodcutting"]), Sam: tastes(["woodcutting"]), Uma: tastes(["woodcutting"]),
      Vik: tastes(["woodcutting"]), Wim: tastes(["woodcutting"]),
    },
    bands: { Rex: "dislike", Sam: "enemy", Uma: "friend", Vik: "like" },
    offline: ["Wim"],
  });
  assert.deepEqual(helpers(w.host, "woodcutting", w.runtime.snapshot.players.map((player) => player.username)), ["Theo", "Ayla", "Uma", "Vik"]);
  const offBoard = world({ offBoard: ["Theo"] });
  assert.deepEqual(helpers(offBoard.host, "woodcutting", ["Theo", "Ayla"]), ["Ayla"], "a member of another brain has no need to see");
  assert.deepEqual(helpers(w.host, "woodcutting", ["theo", "AYLA"]), ["Theo", "Ayla"], "names are matched as Minecraft does, without case");
});

test("the need is posted before the first whisper and whispered after the last, one whisper to each helper", async () => {
  const w = world();
  const seenAtWhisper: unknown[] = [];
  const see = () => seenAtWhisper.push([openWood(w)?.to, openWood(w)?.postedAt]);
  duringWhisper(w, "Theo", see);
  // Typing the second whisper takes time: the answer clock starts after it, not at the post.
  duringWhisper(w, "Ayla", async () => {
    await w.clock.advance(5_000);
    see();
  });
  const result = await run(w);
  assert.deepEqual(seenAtWhisper, [[["Theo", "Ayla"], null], [["Theo", "Ayla"], null]], "a helper that answers at once finds the need, its clock not started");
  assert.equal(openWood(w)?.postedAt, w.clock.now());
  assert.deepEqual(whispers(w.runtime), [{ message: "Could you fetch me logs?", to: "Theo" }, { message: "Could you fetch me logs?", to: "Ayla" }]);
  assert.deepEqual(w.ownWhispers, [{ text: "Could you fetch me logs?", to: "Theo" }, { text: "Could you fetch me logs?", to: "Ayla" }]);
  const need = openWood(w);
  assert.deepEqual([need?.poster, need?.items, need?.to, need?.bounds], ["Finn", [{ item: "spruce_log", count: 64 }], ["Theo", "Ayla"], bounds]);
  assert.deepEqual(w.journal.map((line) => [line.event, line.poster, line.activity, line.items, line.to]), [["need", "Finn", "woodcutting", [{ item: "spruce_log", count: 64 }], ["Theo", "Ayla"]]]);
  assert.deepEqual(result, { status: "done", detail: `asked "Theo" and "Ayla" for 64 spruce_log: no yes yet. The ask for these is made; your other work is open to go on with, or say "done" for now. With no yes in 2 minutes the ask is over.` });
  const oneMinute = world({ members: { Theo: tastes(["woodcutting"]) } });
  const said = await run(oneMinute, askStep(), { help: { ...oneMinute.host, bounds: { ...bounds, answerMs: minute } } });
  assert.equal(said.status === "done" && said.detail.endsWith("With no yes in 1 minute the ask is over."), true, JSON.stringify(said));
});

test("a whisper the server refuses drops that helper from the need; all refused ends it failed and says so", async () => {
  const one = world();
  failWhisper(one, "Theo", "refused");
  const result = await run(one);
  assert.deepEqual(openWood(one)?.to, ["Ayla"]);
  assert.deepEqual(one.ownWhispers, [{ text: "Could you fetch me logs?", to: "Ayla" }], "a refused whisper is no line of the chat history");
  assert.equal(result.status === "done" && result.detail.startsWith(`asked "Ayla" for 64 spruce_log:`), true);
  const all = world({ members: { Theo: tastes(["woodcutting"]) } });
  failWhisper(all, "Theo", "refused");
  assert.deepEqual(await run(all), failed("nobody will fetch 64 spruce_log for you: get it yourself."));
  assert.equal(openWood(all), null);
  assert.deepEqual(all.ended, [{ why: "failed" }]);
});

for (const how of ["refused", "throws"] as const) {
  test(`each helper whose whisper was sent is told this bot's card; one whose whisper is ${how} is not`, async () => {
    const w = world();
    failWhisper(w, "Ayla", how);
    const told: string[] = [];
    const asked = run(w, askStep(), { tellCard: (to) => told.push(to) });
    if (how === "throws") await assert.rejects(asked, /no chat for Ayla/u);
    else await asked;
    assert.deepEqual(told, ["Theo"]);
  });
}

test("a whisper that throws leaves the need whispered to those already told, or ends it failed when none were", async () => {
  const second = world();
  failWhisper(second, "Ayla", "throws");
  await assert.rejects(run(second), /no chat for Ayla/u);
  assert.deepEqual([openWood(second)?.to, openWood(second)?.postedAt !== null], [["Theo"], true]);
  const first = world();
  failWhisper(first, "Theo", "throws");
  await assert.rejects(run(first), /no chat for Theo/u);
  assert.equal(openWood(first), null);
  assert.deepEqual(first.ended, [{ why: "failed" }]);
});

test("a helper that takes the need during the first whisper stops the whispers, and the result says who fetches", async () => {
  const w = world();
  duringWhisper(w, "Theo", () => assert.equal(w.board.takeNeed(openWood(w)!.id, "Theo"), true));
  const result = await run(w);
  assert.deepEqual(whispers(w.runtime), [{ message: "Could you fetch me logs?", to: "Theo" }]);
  assert.deepEqual(result, { status: "done", detail: `"Theo" already said yes to fetching 64 spruce_log: go on with something else, or say "done" for now.` });
});

test("the only helper declining during the whisper ends the need, and the result says to get it oneself", async () => {
  const w = world({ members: { Theo: tastes(["woodcutting"]) } });
  duringWhisper(w, "Theo", () => w.board.declineNeed(openWood(w)!.id, "Theo"));
  assert.deepEqual(await run(w), failed("nobody will fetch 64 spruce_log for you: get it yourself."));
  assert.deepEqual(w.ended, [{ why: "declined" }]);
});

test("a stop during the first whisper sends no second one and leaves the need whispered to the first", async () => {
  const w = world();
  const stop = new AbortController();
  duringWhisper(w, "Theo", () => stop.abort());
  assert.deepEqual(await run(w, askStep(), { signal: stop.signal }), { status: "stopped" });
  assert.deepEqual(whispers(w.runtime), [{ message: "Could you fetch me logs?", to: "Theo" }]);
  assert.deepEqual([openWood(w)?.to, openWood(w)?.postedAt !== null], [["Theo"], true], "the need can still lapse");
});

test("a stop while the players are read posts no need", async () => {
  const w = world();
  const stop = new AbortController();
  const status = w.runtime.status.bind(w.runtime);
  w.runtime.status = async () => {
    const snapshot = await status();
    stop.abort();
    return snapshot;
  };
  assert.deepEqual(await run(w, askStep(), { signal: stop.signal }), { status: "stopped" });
  assert.deepEqual([w.journal, w.ended, w.board.endedLately("Finn", "woodcutting", 60 * minute)], [[], [], false]);
});

test("an ask is refused outside an own objective (an order, or an errand, hand-off or situation) and with no village to ask", async () => {
  for (const extra of [{ requester: "Steve" }, { ownObjective: false }, { ownObjective: undefined }] as const) {
    const w = world();
    assert.deepEqual(await run(w, askStep(), extra), failed("ask_help is only for a goal of your own: go on without it."), JSON.stringify(extra));
    assert.deepEqual([whispers(w.runtime), openWood(w)], [[], null]);
  }
  const unwired = world();
  assert.deepEqual(await run(unwired, askStep(), { help: undefined }), failed("there is nobody of a village to ask: get it yourself."));
  // A cancel is refused the same way, and the open need stays.
  const open = world();
  await run(open);
  assert.deepEqual(await run(open, cancelStep, { ownObjective: false }), failed("ask_help is only for a goal of your own: go on without it."));
  assert.equal(openWood(open)?.poster, "Finn");
});

test("items of two kinds of work are refused, naming both", async () => {
  const w = world({ members: { Theo: tastes(["woodcutting", "mining"]) } });
  assert.deepEqual(await run(w, askStep([{ item: "spruce_log", count: 8 }, { item: "coal", count: 8 }])),
    failed("these need different work: spruce_log (cutting wood), coal (mining): ask for one kind of work at a time."));
  // One item whose parts are got by two works is told the same, naming the parts that can be asked for.
  assert.deepEqual(await run(w, askStep([{ item: "torch", count: 8 }])),
    failed("these need different work: coal (mining), oak_log (cutting wood): ask for one kind of work at a time."));
  assert.deepEqual([whispers(w.runtime), openWood(w)], [[], null]);
});

test("an item with no known way, an unknown item, or one the carried things make is refused by its name, with no whisper", async () => {
  const w = world();
  w.runtime.snapshot = { ...w.runtime.snapshot, inventory: [{ name: "oak_log", count: 4 }] };
  for (const item of ["moon_dust", "oak_planks", "food"]) {
    assert.deepEqual(await run(w, askStep([{ item: "spruce_log", count: 8 }, { item, count: 4 }])),
      failed(`"${item}" cannot be asked for: it is no single item with a known way to get it, or what you carry already makes it: get it yourself.`), item);
  }
  assert.deepEqual([whispers(w.runtime), openWood(w)], [[], null]);
});

test("nobody who likes the work is told in one line, and nothing is posted", async () => {
  const w = world({ members: { Theo: tastes([], [], [], ["woodcutting"]), Ayla: tastes(["mining"]) } });
  assert.deepEqual(await run(w), failed("nobody here likes cutting wood: get it yourself."));
  assert.deepEqual([whispers(w.runtime), openWood(w), w.journal], [[], null, []]);
});

test("a second ask for the same work while one is open is refused and names the cancel", async () => {
  const w = world();
  await run(w);
  const before = whispers(w.runtime).length;
  assert.deepEqual(await run(w, askStep([{ item: "oak_log", count: 4 }])),
    failed(`you already asked for cutting wood (64 spruce_log): do something else, or stop asking with {"skill":"ask_help","cancel":true}.`));
  assert.equal(whispers(w.runtime).length, before);
  const id = openWood(w)!.id;
  w.board.takeNeed(id, "Theo");
  w.board.givenNeed(id, "taker", "spruce_log", 20);
  assert.deepEqual(await run(w, askStep([{ item: "oak_log", count: 4 }])),
    failed(`you already asked for cutting wood (64 spruce_log; 20 spruce_log came, 44 spruce_log still missing): do something else, or stop asking with {"skill":"ask_help","cancel":true}.`));
  w.board.unsureNeed(openWood(w)!, { x: 2, y: 64, z: 2, dimension: "minecraft:overworld" }, "spruce_log", 4);
  assert.deepEqual(await run(w, askStep([{ item: "oak_log", count: 4 }])),
    failed(`you already asked for cutting wood (64 spruce_log; 20 spruce_log came, 40 spruce_log still missing; "Theo" may have put 4 spruce_log in your chest at 2 64 2: the deposit was not counted): do something else, or stop asking with {"skill":"ask_help","cancel":true}.`));
});

test("the ask again that a stalled need's end names posts a need for what is still missing", async () => {
  const w = world();
  const told: string[] = [];
  const part = new NeedPart({ self: "Finn", board: w.board, memory: { areas: [], memorize: async () => true, rememberOwnOutcome: (line) => told.push(line) } }, () => "neutral");
  w.board.join("Finn", { needEnded: (need, why) => part.ended(need, why) });
  await run(w);
  const id = openWood(w)!.id;
  w.board.takeNeed(id, "Theo");
  w.board.progressNeed(id, 64, true);
  w.board.givenNeed(id, "taker", "spruce_log", 20);
  await w.clock.advance(30 * minute + 1);
  w.board.lapse();
  const form = /ask again with (\{.*\})\.$/u.exec(told.join("\n"))?.[1];
  assert.ok(form, `no ask again in: ${told.join("\n")}`);
  const result = await run(w, stepSchema.parse({ ...JSON.parse(form) as object, say: "Could you fetch me the rest?" }));
  assert.equal(result.status, "done");
  assert.deepEqual([openWood(w)?.items, openWood(w)?.to], [[{ item: "spruce_log", count: 44 }], ["Theo", "Ayla"]]);
});

test("a repeated item is asked once, with its counts added and held to 64", async () => {
  const w = world();
  await run(w, askStep([{ item: "spruce_log", count: 40 }, { item: "spruce_log", count: 50 }]));
  assert.deepEqual(openWood(w)?.items, [{ item: "spruce_log", count: 64 }]);
});

/** Theo, a helper on Finn's board, told how Finn and Theo feel about the work, with the need Finn posted. */
function asked() {
  const w = world();
  const theo: HelpHost = { ...w.host, self: "Theo", members: () => ["Finn"], tastesOf: () => tastes([], [], [], ["woodcutting"]) };
  w.board.postNeed({ id: "n1", poster: "Finn", items: [{ item: "spruce_log", count: 64 }], activity: "woodcutting", to: ["Theo"], bounds });
  w.board.whispered("n1", ["Theo"]);
  return { ...w, theo, log: () => {} };
}
const mine = tastes(["woodcutting"]);
const card = (door: { x: number; y: number; z: number } | null) => ({ owner: "Finn", dimension: "minecraft:overworld", door, temporary: false, houses: [], plots: [] });

test("the chat call is shown the need asked of the bot: who, what, the work, both feelings and the needs it holds", () => {
  const w = asked();
  assert.deepEqual(shownNeed(w.theo, "finn", mine), { id: "n1", facts: { from: "Finn", list: [{ item: "spruce_log", count: 64 }], work: "woodcutting", theirs: "hates", mine: "loves", held: 0 } });
  assert.equal(shownNeed(w.theo, "Ayla", mine), undefined, "a speaker with no need of its own");
  assert.equal(shownNeed(undefined, "Finn", mine), undefined, "no village");
  assert.deepEqual([asksMe(w.theo, "Finn"), asksMe(w.theo, "Ayla"), asksMe(undefined, "Finn")], [true, false, false]);
  w.board.postNeed({ id: "ore", poster: "Ayla", items: [{ item: "coal", count: 8 }], activity: "mining", to: ["Theo"], bounds });
  w.board.takeNeed("ore", "Theo");
  assert.deepEqual([shownNeed(w.theo, "Finn", undefined)?.facts.mine, shownNeed(w.theo, "Finn", undefined)?.facts.held], ["neutral", 1]);
});

for (const [home, place] of [[{ x: 10, y: 64, z: -3 }, " (their home: 10 64 -3)"], [null, ""]] as const) {
  test(`a yes makes the errand with the items, the poster and ${home === null ? "no place when its card names no home" : "its home"}`, () => {
    const w = asked();
    w.board.tell("Finn", "Theo", card(home));
    const shown = shownNeed(w.theo, "Finn", mine)!;
    assert.deepEqual([answerNeed(undefined, "yes", shown, w.log), answerNeed(w.theo, "yes", undefined, w.log)], [null, null], "no village, or no need shown");
    assert.deepEqual(answerNeed(w.theo, "yes", shown, w.log), {
      text: `"Finn" asked you for 64 spruce_log and you said yes: get them, then give_item them to "Finn"${place}. give_item walks to "Finn" by itself, so call it without a go_to first; when it cannot reach them, its result says what to do.`,
      requester: null, purpose: "woodcutting", needErrand: { needId: "n1", poster: "Finn", items: [{ item: "spruce_log", count: 64 }] },
    });
  });
}

test("a help answer is no order: act, later and request are dropped with the trade, a yes drops a stop too, a vote is kept", () => {
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const base = { say: "Sure.", request: "give bread", trade: { action: "propose" as const, give: [], get: [], first: "me" as const } };
  for (const route of ["act", "later"] as const) {
    assert.deepEqual(helpOnly({ ...base, route, help: "yes", vote: "no" }, "Finn", log), { say: "Sure.", route: "talk", request: "", help: "yes", vote: "no" });
  }
  assert.match(logs[0] ?? "", /^the line answers Finn's need \(help yes\): its request and trade are not taken \("give bread"\)$/u);
  assert.equal(helpOnly({ say: "", route: "stop", request: "stop", help: "yes" }, "Finn", log).route, "talk");
  assert.deepEqual(helpOnly({ say: "", route: "stop", request: "stop", help: "no" }, "Finn", log), { say: "", route: "stop", request: "", help: "no" });
  const plain = { say: "Sure.", route: "act" as const, request: "come" };
  assert.equal(helpOnly(plain, "Finn", log), plain, "a reply with no help is left as it is");
});

test("the work a member covered is left out only while the bot would still ask that member for it (spec D6)", () => {
  const covered = { woodcutting: "theo", mining: "Ayla" };
  const inGame = ["Theo", "Ayla"];
  const members = { Theo: tastes(["woodcutting"]), Ayla: tastes([], ["mining"]) };
  const of = (setup: Setup, present: readonly string[] = inGame) => [...coveredWork(world({ members, ...setup }).host, covered, present)];
  assert.deepEqual(of({}), ["mining", "woodcutting"], "the taker's name in any case");
  assert.deepEqual([...coveredWork(world({ members }).host, {}, inGame)], [], "nothing noted");
  assert.deepEqual(of({}, ["Ayla"]), ["mining"], "out of the game");
  // Who else would not be asked is the helpers test's; this one shows the cover reads the told tastes.
  assert.deepEqual(of({ members: { ...members, Theo: tastes([], [], ["woodcutting"]) } }), ["mining"], "no longer likes the work");
  // By default Theo loves woodcutting and Ayla likes it: another member that would do the work does not keep the cover.
  assert.deepEqual([...coveredWork(world().host, { woodcutting: "Theo" }, ["Ayla"])], [], "only the taker covers");
});

test("cancel ends every open need of the bot, told once each, and says so; with none open it says that", async () => {
  const w = world({ members: { Theo: tastes(["woodcutting", "mining"]) } });
  await run(w, askStep([{ item: "spruce_log", count: 64 }]));
  await run(w, askStep([{ item: "coal", count: 8 }]));
  // The needs are named in the order of the activities: mining before woodcutting.
  assert.deepEqual(await run(w, cancelStep), { status: "done", detail: "you stopped asking for 8 coal and 64 spruce_log: get them yourself, or go on with something else." });
  assert.deepEqual([openWood(w), w.board.openNeed("Finn", "mining"), w.ended], [null, null, [{ why: "cancelled" }, { why: "cancelled" }]]);
  assert.deepEqual(await run(w, cancelStep), { status: "done", detail: "you have no open ask: there is nothing to stop, so go on with your goal.", told: true });
});
