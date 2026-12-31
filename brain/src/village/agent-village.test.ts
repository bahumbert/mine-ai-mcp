// Tests of the village move through real agents on one village board (collaboration S1, spec D3-D4): the offer heard and
// answered in chat, the land cards told, the hints of the goal tier. Each agent has its own fake runtime, so a test
// delivers each whisper.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentOptions } from "../agent.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { VillageOffer } from "./offer.ts";
import { clockUntil, journaledAgent, onClock, others, say, spokenTo, stepRunnerFor } from "../agent/agent-fixtures.test.ts";
import { ARMED } from "../agent/trade-fixtures.test.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { ConversationBudget } from "../conversation/controller.ts";
import { memoryNote, recall } from "../memory.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { TradeBoard } from "../relations/board.ts";
import { newRelation, withTrade } from "../relations/record.ts";
import { agreeTrade } from "../relations/trade.ts";
import type { TradeAsks } from "../relations/trading.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime, testPersona, until } from "../testing.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { newWork } from "../agent/work.ts";
import { VillageBoard } from "./board.ts";
import { endForMove } from "./errand.ts";
import { joinAyla, joinBoard, voteOf } from "./vote-fixtures.test.ts";
import { AYLA_DOOR, DIRK_DOOR, homeAt, plotRow } from "./village-fixtures.test.ts";

type Context = Parameters<typeof journaledAgent>[0];
type Action = "accept" | "refuse";

interface ResidentSpec {
  readonly door?: Position;
  /** How it rates each partner, seeded as its relation record. */
  readonly feels?: Readonly<Record<string, number>>;
  /** Rows stored before it starts, besides its home plot. */
  readonly rows?: readonly ProtectedArea[];
  /** The other agents it knows; every other name of the village by default. */
  readonly knows?: readonly string[];
  readonly goal?: string;
  readonly settings?: ReturnType<typeof testPersona>["settings"];
  readonly options?: Partial<AgentOptions>;
  /** Scripts its models before its first call. */
  readonly script?: (tiers: ReturnType<typeof journaledAgent>) => void;
  /** How its start is waited for: `clockUntil` in a test on the mocked clock. */
  readonly wait?: (condition: () => boolean) => Promise<void>;
}

/** One agent with a signed home, listening, on `board`; `names` are the village's bots. */
async function resident(t: Context, board: VillageBoard, name: string, names: readonly string[], spec: ResidentSpec = {}) {
  const runtime = new FakeRuntime();
  const rest = names.filter((other) => other !== name);
  runtime.snapshot = { ...runtime.snapshot, players: rest.map((username) => ({ username, position: { x: 3, y: 64, z: 3 } })) };
  if (spec.door !== undefined) {
    runtime.seedLand({ home: spec.door, owner: name });
    runtime.notes.push(memoryNote({ kind: "home", home: homeAt(spec.door) }));
  }
  runtime.areas.push(...(spec.rows ?? []));
  for (const [partner, score] of Object.entries(spec.feels ?? {})) runtime.notes.push(memoryNote({ kind: "relation", relation: newRelation(partner, Date.now(), score) }));
  const logs: string[] = [];
  const persona = { id: name, username: name, displayName: name, ...(spec.goal !== undefined && { goal: spec.goal }), ...(spec.settings !== undefined && { settings: spec.settings }) };
  // Without conversations an agent hears no other agent. No model is free, so none opens a talk by chance and takes a scripted reply.
  const conversations = { budget: new ConversationBudget(2), modelFree: () => false };
  const started = journaledAgent(t, runtime, persona, { villageBoard: board, conversations, otherAgents: others(...(spec.knows ?? rest)), log: (line) => logs.push(line), ...spec.options });
  spec.script?.(started);
  await (spec.wait ?? until)(() => logs.some((line) => line.startsWith("listening as")));
  return { ...started, name, runtime, logs };
}

type Resident = Awaited<ReturnType<typeof resident>>;

const newBoard = () => new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
const villageEvents = (bot: Resident) => bot.events.flatMap((event) => (event.kind === "village" ? [event.event] : []));
const prompt = (bot: Resident, call: number) => bot.chat.requests[call]?.[1]?.content ?? "";
/** The user turn of the bot's `call`th goal call. */
const goalInput = (bot: Resident, call: number) => bot.planner.requests[call]?.[1]?.content ?? "";
const whisper = (username: string, message: string) => ({ username, channel: "whisper" as const, message, addressed: false });

/** `proposer`'s model proposes while it answers a line of `to`; returns the whisper it sent. */
async function proposes(proposer: Resident, to: string, mover: "me" | "them" = "me") {
  proposer.chat.reply({ spoken_to: [proposer.name], say: "Shall we live side by side?", route: "talk", request: "", village: { action: "propose", mover } });
  proposer.runtime.inbox.push(say(to, `${proposer.name}, how are you?`));
  await until(() => proposer.runtime.said.length === 1);
  assert.deepEqual(spokenTo(proposer.runtime), [to], `a proposal goes by whisper to the partner\n${proposer.logs.join("\n")}\n${prompt(proposer, 0)}`);
  return whisper(proposer.name, proposer.runtime.said[0]!);
}

/** Ayla and Dirk with signed homes, Ayla counting Dirk its best friend; Dirk rates Ayla `dirkFeels`. */
async function pair(t: Context, dirkFeels: number, dirk: ResidentSpec = {}) {
  const board = newBoard();
  const names = ["Ayla", "Dirk"];
  const farm = plotRow(50, "farm", { x: 0, y: 64, z: 17 }, "Ayla");
  const ayla = await resident(t, board, "Ayla", names, { door: AYLA_DOOR, feels: { Dirk: 70 }, rows: [farm] });
  const asked = await resident(t, board, "Dirk", names, { door: DIRK_DOOR, feels: { Ayla: dirkFeels }, ...dirk });
  return { board, ayla, dirk: asked };
}

/** Dirk's model answering the offer: on an `ignore` route it reads the line as another's and says nothing. */
const reply = (action: Action, route: "ignore" | "talk" | "act") => ({ ...(route === "ignore" ? { spoken_to: ["Vex"], say: "" } : { spoken_to: ["Dirk"], say: "Alright then." }), route, request: route === "act" ? "give me bread" : "", village: { action } });
const SILENT = { spoken_to: ["Vex"], say: "", route: "ignore", request: "" };
const whisperedTo = (bot: Resident, to: string) => bot.runtime.submitted.flatMap((sent) => sent.tool === "send_message" && sent.input.to === to ? [sent.input.message] : []);
/** The bot is done with a line it says nothing to. */
const saidNothing = (bot: Resident) => until(() => bot.logs.some((line) => line.endsWith(`say ""`)));
const notedPending = (bot: Resident) => bot.runtime.notes.some((note) => note.context.includes(`"pending":{`));

/** Both sides ended the offer as `action` says, and no order was taken from the line. */
async function ends(action: Action, ayla: Resident, dirk: Resident) {
  const outcome = action === "accept" ? "accepted" : "refused";
  await until(() => villageEvents(dirk).length === 1 && villageEvents(ayla).length === 2);
  assert.deepEqual([villageEvents(ayla), villageEvents(dirk)], [["proposed", outcome], [outcome]]);
  assert.deepEqual(dirk.events.filter((event) => event.kind === "objective"), [], "the answer is no order");
}

for (const action of ["accept", "refuse"] as const) {
  for (const route of ["ignore", "talk", "act"] as const) {
    test(`a proposal to a bot that dislikes the proposer is asked of its model with the hint, and ${action} on a ${route} line ends it`, async (t) => {
      const { board, ayla, dirk } = await pair(t, -40);
      // Each start tell gave the other its card already, so a card told anew is judged by its being another object.
      const atStart = board.cardOf("Dirk", "Ayla");
      const offer = await proposes(ayla, "Dirk");
      assert.notEqual(board.cardOf("Dirk", "Ayla"), atStart, "the line is told with the proposer's card");
      const before = board.cardOf("Ayla", "Dirk");
      dirk.chat.reply(reply(action, route));
      dirk.runtime.inbox.push(offer);
      await ends(action, ayla, dirk);
      assert.match(prompt(dirk, 0), /You do not feel like accepting: /u);
      assert.match(prompt(dirk, 0), /Ayla proposed living together: Ayla would move, you stay/u);
      assert.match(prompt(dirk, 0), /their land: home, 1 farms, 0 pens/u, "the proposer's land is read from its card");
      const after = board.cardOf("Ayla", "Dirk");
      if (action === "accept" || route !== "ignore") assert.notEqual(after, before, "an accept or a sent line tells Ayla Dirk's card anew");
      else assert.equal(after, before, "a silent refusal tells nothing new");
      assert.deepEqual(spokenTo(dirk.runtime), route === "ignore" ? [] : ["Ayla"]);
    });
  }

  // Main's rule for a bot's line it has spoken past (ticket 27): the line is read again with what was added, and the
  // answer ends the offer at that reading.
  test(`${action} of a superseded line ends the offer at the line's second reading`, async (t) => {
    const { ayla, dirk } = await pair(t, 70);
    const offer = await proposes(ayla, "Dirk");
    const release = dirk.chat.hold();
    dirk.chat.reply(reply(action, "talk"), reply(action, "talk"));
    dirk.runtime.inbox.push(offer);
    await until(() => dirk.chat.requests.length === 1);
    dirk.runtime.inbox.push(whisper("Ayla", "and bring your things"));
    await until(() => dirk.runtime.inbox.length === 0);
    release();
    await ends(action, ayla, dirk);
    assert.ok(dirk.events.some((event) => event.kind === "chat" && event.superseded), "the first line was superseded");
    assert.equal(dirk.chat.requests.length, 2, "read once more, and ended by that reading");
  });

  test(`${action} just after its speaker named another character still ends the offer`, async (t) => {
    // Dirk does not know Ayla as an agent, so Ayla's lines are read as a player's: named-another applies to them.
    const { ayla, dirk } = await pair(t, 70, { knows: ["Vex"] });
    const offer = await proposes(ayla, "Dirk");
    dirk.chat.reply(SILENT, reply(action, "ignore"));
    dirk.runtime.inbox.push(say("Ayla", "Vex, come here"));
    await until(() => dirk.chat.requests.length === 1);
    dirk.runtime.inbox.push(offer);
    await ends(action, ayla, dirk);
    assert.ok(dirk.logs.some((line) => /ignored: Ayla was talking to Vex/u.test(line)), "the line itself is not taken");
    assert.deepEqual(dirk.runtime.said, []);
  });
}

/** The chat journal event of the line `text` this bot heard. */
const heardEvent = (bot: Resident, text: string) => bot.events.flatMap((event) => (event.kind === "chat" && event.text === text ? [event] : []))[0];
/** Dirk, in a talk with Vex since it asked Dirk a question and was answered. */
async function talkingWithVex(dirk: Resident) {
  dirk.chat.reply({ spoken_to: ["Dirk"], say: "Hello Vex.", route: "talk", request: "" });
  dirk.runtime.inbox.push(say("Vex", "Dirk, how is your house?"));
  await until(() => dirk.runtime.said.length === 1);
}

test("a proposal whisper naming nobody is heard in a talk with a third bot, joins no conversation, and its reply is no line of the talk", async (t) => {
  const { ayla, dirk } = await pair(t, 70, { knows: ["Ayla", "Vex"] });
  await talkingWithVex(dirk);
  const offer = await proposes(ayla, "Dirk");
  const lines = dirk.agent.conversation?.lines;
  assert.ok(lines !== undefined);
  dirk.chat.reply({ ...reply("refuse", "talk"), close: true });
  dirk.runtime.inbox.push(offer);
  await ends("refuse", ayla, dirk);
  await until(() => heardEvent(dirk, offer.message) !== undefined && dirk.runtime.said.length === 2);
  dirk.runtime.inbox.push({ username: "Ayla", channel: "chat", message: "as you like", addressed: false });
  await until(() => dirk.runtime.inbox.length === 0);
  assert.equal(dirk.chat.requests.length, 2, "a member of the talk would be heard: Ayla is not one");
  assert.deepEqual([dirk.agent.conversation?.members.includes("Vex"), dirk.agent.conversation?.lines], [true, lines], "the talk is as it was");
  assert.equal(heardEvent(dirk, offer.message)?.conversation, undefined);
});

for (const close of [false, true]) {
  test(`a reply to a whisper of a member of the talk is a line of it${close ? ", and a goodbye ends it" : ""}`, async (t) => {
    const { dirk } = await pair(t, 70, { knows: ["Ayla", "Vex"] });
    await talkingWithVex(dirk);
    const { id, lines } = dirk.agent.conversation!;
    dirk.chat.reply({ spoken_to: ["Dirk"], say: "Sure.", route: "talk", request: "", close });
    dirk.runtime.inbox.push(whisper("Vex", "Dirk, a secret?"));
    await until(() => dirk.runtime.said.length === 2 && heardEvent(dirk, "Dirk, a secret?") !== undefined);
    assert.equal(heardEvent(dirk, "Dirk, a secret?")?.conversation, id);
    if (close) await until(() => dirk.events.some((event) => event.kind === "conversation" && event.event === "ended" && event.reason === "goodbye"));
    else assert.equal(dirk.agent.conversation?.lines, lines + 2, "what Vex said and the answer");
  });
}

/** Ayla and Dirk, a bot closer to Dirk being Vex (so Dirk is not asked to move for Ayla), on one trade board; Ayla carries bread. */
async function bestFriendElsewhere(t: Context, options: Partial<AgentOptions> = {}) {
  const board = newBoard();
  board.join("Vex", { bestFriend: () => null });
  const names = ["Ayla", "Dirk", "Vex"];
  const ayla = await resident(t, board, "Ayla", names, { door: AYLA_DOOR, feels: { Dirk: 70 }, options });
  const dirk = await resident(t, board, "Dirk", names, { door: DIRK_DOOR, feels: { Ayla: 65, Vex: 80 }, options });
  return { ayla, dirk };
}

/** Ayla's reply proposing that Dirk move beside her, with what else the reply carries. */
const invites = (extra: object) => ({ spoken_to: ["Ayla"], say: "Come and live beside me?", route: "talk", request: "", village: { action: "propose", mover: "them" }, ...extra });
/** Ayla's model answers `answered` with a reply; resolves once the line is handled (a second line was answered after it). */
async function answersDirk(ayla: Resident, message: ReturnType<typeof say>, first: object, ...between: object[]) {
  ayla.chat.reply(first, ...between, { spoken_to: ["Ayla"], say: "Never mind.", route: "talk", request: "" });
  ayla.runtime.inbox.push(message);
  await until(() => ayla.runtime.notes.some((note) => note.context.includes("\"refusedBy\":{\"partner\":\"Dirk\"")));
  ayla.runtime.inbox.push(say("Dirk", "Ayla, anything else?"));
  await until(() => ayla.runtime.said.length === 1);
  assert.deepEqual(ayla.runtime.said, ["Never mind."], "the proposal was not sent");
}
const relationWith = (bot: Resident, partner: string) => recall(bot.runtime.notes.map((note) => note.context).reverse(), { places: 8, lately: 5, farms: 4, times: 3 }).relations.find((relation) => relation.partner === partner);
const objectives = (bot: Resident) => bot.events.filter((event) => event.kind === "objective");

test("a proposal the board refuses takes its line's trade and the order given for it", async (t) => {
  const tradeBoard = new TradeBoard();
  const { ayla } = await bestFriendElsewhere(t, { tradeBoard });
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, inventory: [{ name: "bread", count: 5 }] };
  await answersDirk(ayla, say("Dirk", "Ayla, how are you?"), invites({ route: "act", request: "give Dirk 1 bread", starts_now: true, trade: { action: "propose", give: [{ item: "bread", count: 1 }], get: [], first: "me" } }));
  assert.equal(tradeBoard.offerFrom("Ayla", "Dirk"), undefined);
  assert.deepEqual(relationWith(ayla, "Dirk")?.trades, []);
  assert.deepEqual(objectives(ayla), []);
  assert.ok(ayla.logs.some((line) => line.includes("the line is not said: its trade propose is not taken")), ayla.logs.join("\n"));
  assert.ok(ayla.logs.some((line) => line.includes("not taken: the line's trade with Dirk came to nothing (\"give Dirk 1 bread\")")), ayla.logs.join("\n"));
});

test("a proposal the board refuses says no goodbye: its talk goes on", async (t) => {
  const { ayla } = await bestFriendElsewhere(t);
  await answersDirk(ayla, say("Dirk", "Ayla, how are you?"), invites({ close: true }));
  assert.equal(ayla.events.some((event) => event.kind === "conversation" && event.event === "ended" && event.reason === "goodbye"), false);
  assert.equal(ayla.agent.conversation?.members.includes("Dirk"), true);
});

test("a proposal the board refuses leaves the order of a reply with no trade", async (t) => {
  const { ayla } = await bestFriendElsewhere(t);
  ayla.action.reply({ done: "followed" });
  // The order takes the talk over, and the ended talk's summary is asked at once: it takes the next scripted reply.
  await answersDirk(ayla, say("Dirk", "Ayla, follow me"), invites({ route: "act", request: "follow Dirk", starts_now: true }), { gist: "Dirk asked me to follow." });
  assert.notDeepEqual(objectives(ayla), []);
  assert.equal(ayla.logs.some((line) => line.includes("is not taken")), false);
});

test("a proposal the board refuses keeps the accept of a standing offer", async (t) => {
  const tradeBoard = new TradeBoard();
  const { ayla, dirk } = await bestFriendElsewhere(t, { tradeBoard });
  dirk.runtime.snapshot = { ...dirk.runtime.snapshot, inventory: [{ name: "apple", count: 1 }] };
  dirk.chat.reply({ spoken_to: ["Dirk"], say: "Ayla, an apple for you?", route: "talk", request: "", trade: { action: "propose", give: [{ item: "apple", count: 1 }], get: [], first: "me" } });
  dirk.runtime.inbox.push(say("Ayla", "Dirk, hi"));
  await until(() => tradeBoard.offerFrom("Dirk", "Ayla") !== undefined && dirk.runtime.said.length === 1);
  await answersDirk(ayla, say("Dirk", dirk.runtime.said[0]!), invites({ trade: { action: "accept", give: [], get: [{ item: "apple", count: 1 }], first: "them" } }));
  await until(() => tradeBoard.offerFrom("Dirk", "Ayla") === undefined && (relationWith(ayla, "Dirk")?.trades.length ?? 0) === 1);
  // Agreed; Dirk's hand-off may have ended it again, so the agreement is read from its time, not its state.
  assert.notEqual(relationWith(ayla, "Dirk")?.trades[0]?.agreedAt ?? null, null);
});

test("the one asked to move whose best friend is another is not asked, and the proposer is told", async (t) => {
  const { ayla, dirk } = await bestFriendElsewhere(t);
  ayla.chat.reply({ spoken_to: ["Ayla"], say: "Come and live beside me?", route: "talk", request: "", village: { action: "propose", mover: "them" } }, { spoken_to: ["Ayla"], say: "Never mind.", route: "talk", request: "" });
  ayla.runtime.inbox.push(say("Dirk", "Ayla, how are you?"));
  await until(() => ayla.runtime.notes.some((note) => note.context.includes("\"refusedBy\":{\"partner\":\"Dirk\"")));
  ayla.runtime.inbox.push(say("Dirk", "Ayla, anything else?"));
  await until(() => ayla.runtime.said.length === 1);
  assert.deepEqual(ayla.runtime.said, ["Never mind."], "the proposal was not sent");
  assert.equal(dirk.chat.requests.length, 0, "the one asked is never asked");
});

for (const feels of [-40, 0]) {
  test(`at ${feels} the not-obeying line is left out while an offer is shown, and is there otherwise`, async (t) => {
    const { ayla, dirk } = await pair(t, feels, { options: { obeyRandom: () => 1 } });
    dirk.chat.reply({ spoken_to: ["Dirk"], say: "Hi.", route: "talk", request: "" }, reply("refuse", "talk"));
    dirk.runtime.inbox.push(say("Ayla", "Dirk, hello"));
    await until(() => dirk.runtime.said.length === 1);
    const offer = await proposes(ayla, "Dirk");
    dirk.runtime.inbox.push(offer); // after the await: a poll replaces the inbox array
    await ends("refuse", ayla, dirk);
    assert.match(prompt(dirk, 0), /You don't feel like doing what Ayla asks right now/u);
    assert.doesNotMatch(prompt(dirk, 1), /You don't feel like doing what Ayla asks/u);
  });
}

// What the code does now, no spec decides it: a turned-down yes is handed to `village.talk.speaking` with empty words, and an empty line was told to nobody.
test("a yes to an order the roll turned down that also proposes living together is left unsaid and proposes nothing: no line sent, no offer on the board, no village event (the join of main's turned-down yes left unsaid and the collaboration track's proposal made when its line is said)", async (t) => {
  const { board, dirk } = await pair(t, 70, { options: { obeyRandom: () => 1 } });
  const yes = { spoken_to: ["Dirk"], say: "Sure, and shall we live side by side?", route: "act", request: "chop some oak logs", starts_now: true, village: { action: "propose", mover: "me" } };
  dirk.chat.reply(yes, yes);
  dirk.runtime.inbox.push(say("Ayla", "Dirk, chop some oak logs for me"));
  await until(() => dirk.logs.some((line) => line.startsWith("not taken: Ayla rated 70")));
  const row = heardEvent(dirk, "Dirk, chop some oak logs for me");
  assert.deepEqual([dirk.chat.requests.length, row?.unspoken, row?.say], [2, true, ""], "sent back once, then left unsaid");
  assert.deepEqual([dirk.runtime.said, board.offerBetween("Dirk", "Ayla"), villageEvents(dirk)], [[], null, []]);
});

// What the code does now, no spec decides it: an overtaken line returns before `village.talk.speaking`, so the move it proposed is never offered.
test("a plain reply to a bot that proposes living together, overtaken by a hand-over with that bot, is not said and proposes nothing: no line sent, no offer on the board, no village event (the join of main's line overtaken by a hand-over and the collaboration track's proposal made when its line is said)", async (t) => {
  const { board, ayla } = await pair(t, 70);
  const relations = ayla.agent["relations"]!;
  await relations.book.update("Dirk", (relation) => withTrade(relation, agreeTrade(null, { self: "Ayla", partner: "Dirk", give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: 5 }], first: "them", now: relation.lastDealt })));
  const release = ayla.chat.hold();
  ayla.chat.reply({ spoken_to: ["Ayla"], say: "Shall we live side by side?", route: "talk", request: "", village: { action: "propose", mover: "me" } });
  ayla.runtime.inbox.push(say("Dirk", "Ayla, where are you?"));
  await until(() => ayla.chat.requests.length === 1);
  // Dirk paid meanwhile, as a tick of the trade controller would note it.
  await relations.book.update("Dirk", (relation) => ({ ...relation, trades: relation.trades.map((trade) => ({ ...trade, receivedAt: 5 })) }));
  release();
  await until(() => heardEvent(ayla, "Ayla, where are you?") !== undefined);
  assert.equal(heardEvent(ayla, "Ayla, where are you?")?.overtaken, true);
  assert.deepEqual([ayla.runtime.said, board.offerBetween("Ayla", "Dirk"), villageEvents(ayla)], [[], null, []]);
});

// A yes the code refuses (plan 2026-12-23-collab-s1-move-in Task 5d): Dirk has no signed home, so it cannot host Ayla.
test("a yes said twice to an offer the code refuses is never said, and the offer ends refused", async (t) => {
  const { ayla, dirk } = await pair(t, 70, { door: undefined });
  const offer = await proposes(ayla, "Dirk", "me");
  dirk.chat.reply(reply("accept", "talk"), reply("accept", "talk"));
  dirk.runtime.inbox.push(offer);
  await ends("refuse", ayla, dirk);
  await saidNothing(dirk);
  assert.deepEqual(dirk.runtime.said, []);
  assert.equal(dirk.chat.requests.length, 2);
  assert.deepEqual([notedPending(ayla), notedPending(dirk)], [false, false]);
});

test("a yes to an offer the code refuses, then a reply that cannot be read: nothing is said and the offer stays open", async (t) => {
  const { board, ayla, dirk } = await pair(t, 70, { door: undefined });
  const offer = await proposes(ayla, "Dirk", "me");
  dirk.chat.reply(reply("accept", "talk"), "no", "no", "no");
  dirk.runtime.inbox.push(offer);
  await until(() => dirk.logs.some((line) => line.startsWith("chat tier failed")));
  assert.deepEqual(dirk.runtime.said, []);
  assert.deepEqual(villageEvents(ayla), ["proposed"]);
  assert.notEqual(board.offerBetween("Ayla", "Dirk"), null);
});

test("a yes to an offer cancelled while the model thinks is never said", async (t) => {
  const { board, ayla, dirk } = await pair(t, 70);
  const offer = await proposes(ayla, "Dirk");
  const release = dirk.chat.hold();
  dirk.chat.reply(reply("accept", "talk"), reply("accept", "talk"));
  dirk.runtime.inbox.push(offer);
  await until(() => dirk.chat.requests.length === 1);
  board.end(board.offerBetween("Ayla", "Dirk")!.id, "Ayla", "cancelled");
  release();
  await saidNothing(dirk);
  assert.deepEqual(dirk.runtime.said, []);
  assert.deepEqual(villageEvents(dirk), ["cancelled"]);
  assert.deepEqual([notedPending(ayla), notedPending(dirk)], [false, false]);
});

test("a yes the code refuses on a superseded line ends the offer refused and says nothing", async (t) => {
  const { ayla, dirk } = await pair(t, 70, { door: undefined });
  const offer = await proposes(ayla, "Dirk", "me");
  const release = dirk.chat.hold();
  // Both readings say the yes: each is sent back once, and only the second one counts (main's read-again rule).
  dirk.chat.reply(reply("accept", "talk"), reply("accept", "talk"), reply("accept", "talk"), reply("accept", "talk"));
  dirk.runtime.inbox.push(offer);
  await until(() => dirk.chat.requests.length === 1);
  dirk.runtime.inbox.push(whisper("Ayla", "and bring your things"));
  await until(() => dirk.runtime.inbox.length === 0);
  release();
  await ends("refuse", ayla, dirk);
  assert.ok(dirk.events.some((event) => event.kind === "chat" && event.superseded), "the first line was superseded");
  assert.match(dirk.chat.requests[1]?.at(-1)?.content ?? "", /"accept" cannot be done: /u, "the superseded line's yes was sent back");
  assert.equal(dirk.chat.requests.length, 4);
  assert.deepEqual(dirk.runtime.said, []);
});

test("a yes whose move lapses after the reply is read is never said", async (t) => {
  const { ayla, dirk } = await pair(t, 70);
  const offer = await proposes(ayla, "Dirk", "me");
  // Ayla, the mover, is a member of a village by the time Dirk answers: the proposer lapses its own offer.
  const tomsHome = plotRow(900, "home", { x: 21, y: 64, z: 0 }, "Tom", { village: true });
  ayla.runtime.areas.push(tomsHome);
  ayla.agent["memory"].areas.push(tomsHome);
  dirk.chat.reply(reply("accept", "talk"));
  dirk.runtime.inbox.push(offer);
  await saidNothing(dirk);
  assert.deepEqual(dirk.runtime.said, []);
  assert.deepEqual(villageEvents(ayla), ["proposed", "lapsed"]);
  assert.equal(dirk.chat.requests.length, 1, "the read found nothing wrong");
});

test("after an agreement and the house sign, no second move of either side is offered or accepted", async (t) => {
  const board = newBoard();
  const names = ["Ayla", "Dirk", "Tom"];
  const all = (rest: readonly string[]) => Object.fromEntries(rest.map((other) => [other, 70]));
  const ayla = await resident(t, board, "Ayla", names, { door: AYLA_DOOR, feels: all(["Dirk", "Tom"]) });
  const dirk = await resident(t, board, "Dirk", names, { door: DIRK_DOOR, feels: all(["Ayla", "Tom"]) });
  const tom = await resident(t, board, "Tom", names, { door: { x: 200, y: 64, z: 0 }, feels: { Ayla: 90, Dirk: 70 } });
  // Dirk asks to move beside Ayla, and Ayla accepts.
  const move = await proposes(dirk, "Ayla", "me");
  ayla.chat.reply({ spoken_to: ["Dirk"], say: "Yes.", route: "talk", request: "", village: { action: "accept" } });
  ayla.runtime.inbox.push(move);
  await until(() => villageEvents(dirk).includes("accepted"));
  // Before the house is signed, Ayla waits on it: a third bot's proposal to move beside it is refused.
  const early = await proposes(tom, "Ayla", "me");
  ayla.chat.reply(
    { spoken_to: ["Tom"], say: "Sure.", route: "talk", request: "", village: { action: "accept" } },
    { spoken_to: ["Tom"], say: "Not while I wait for Dirk, Tom.", route: "talk", request: "", village: { action: "refuse" } },
  );
  ayla.runtime.inbox.push(early);
  await until(() => villageEvents(ayla).includes("refused") && whisperedTo(ayla, "Tom").length > 0);
  assert.deepEqual(whisperedTo(ayla, "Tom"), ["Not while I wait for Dirk, Tom."]);
  assert.ok(ayla.events.some((event) => event.kind === "village" && "partner" in event && event.detail === "you are waiting on another move: answer or end it first"));
  // Dirk's house is built and signed beside Ayla's: Ayla sees the sign, and neither side is offered a move again.
  const door = { x: 21, y: 64, z: 0 };
  ayla.runtime.claims = [{ owner: "Dirk", kind: "structure", pending: false, dimension: ayla.runtime.snapshot.dimension, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 }, sign: { x: 19, y: 65, z: 0 }, lines: ["Dirk"], door }];
  ayla.chat.reply({ spoken_to: ["Ayla"], say: "Nice house.", route: "talk", request: "" });
  ayla.runtime.inbox.push(say("Dirk", "Ayla, my house is up"));
  await until(() => ayla.runtime.areas.some((area) => area.owner === "Dirk" && area.village === true));
  ayla.chat.reply({ spoken_to: ["Ayla"], say: "Good day.", route: "talk", request: "" });
  ayla.runtime.inbox.push(say("Tom", "Ayla, good day"));
  await until(() => ayla.runtime.said.length >= 3);
  assert.doesNotMatch(prompt(ayla, ayla.chat.requests.length - 1), /Living together with|agreed to live together/u);
  // Dirk, the mover, is offered nothing either: no move line for a third bot.
  const said = dirk.runtime.said.length;
  dirk.chat.reply({ spoken_to: ["Dirk"], say: "Hello Tom.", route: "talk", request: "" });
  dirk.runtime.inbox.push(say("Tom", "Dirk, good day"));
  await until(() => dirk.runtime.said.length === said + 1);
  assert.doesNotMatch(prompt(dirk, dirk.chat.requests.length - 1), /Living together with|proposed living together/u);
});

test("a card told while the bot works is written at the work step's status, with no chat line", async (t) => {
  const board = newBoard();
  board.join("Ayla", { bestFriend: () => "Dirk" });
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Ayla", position: { x: 3, y: 64, z: 3 } }] };
  runtime.seedLand({ home: DIRK_DOOR, owner: "Dirk" });
  runtime.notes.push(memoryNote({ kind: "home", home: homeAt(DIRK_DOOR) }), memoryNote({ kind: "relation", relation: newRelation("Ayla", Date.now(), 70) }),
    memoryNote({ kind: "village", pending: { partner: "Ayla", role: "mover", door: AYLA_DOOR, at: new Date().toISOString() }, refusedBy: null }));
  const logs: string[] = [];
  const tiers = journaledAgent(t, runtime, { id: "Dirk", username: "Dirk", displayName: "Dirk", goal: "Make a good life here.", settings: testPersona().settings }, { villageBoard: board, otherAgents: others("Ayla"), log: (line) => logs.push(line) });
  const release = tiers.planner.hold();
  tiers.planner.reply({ objective: "rest a while" });
  await until(() => tiers.planner.requests.length === 1 && logs.some((line) => line.startsWith("listening as")));
  board.tell("Ayla", "Dirk", { owner: "Ayla", dimension: runtime.snapshot.dimension, door: AYLA_DOOR, temporary: false, houses: [], plots: [] });
  assert.equal(runtime.areas.some((area) => area.village === true), false, "nothing wrote it yet");
  release();
  await until(() => runtime.areas.some((area) => area.owner === "Ayla" && area.village === true));
});

test("after a cancel that leaves the reserved plot, the next build order is taken and ends done", async (t) => {
  const board = newBoard();
  board.join("Ayla", { bestFriend: () => "Dirk" });
  const rows = [plotRow(930, "home", { x: 21, y: 64, z: 0 }, "Dirk"), plotRow(931, "home", AYLA_DOOR, "Ayla", { village: true })];
  const names = ["Ayla", "Dirk"];
  const dirk = await resident(t, board, "Dirk", names, { door: DIRK_DOOR, feels: { Ayla: 70 }, rows });
  dirk.runtime.snapshot = { ...dirk.runtime.snapshot, players: [...dirk.runtime.snapshot.players, { username: "Steve", position: { x: 2, y: 64, z: 2 } }] };
  dirk.chat.reply({ spoken_to: ["Dirk"], say: "Building it.", route: "act", request: "build your house" });
  dirk.action.reply({ step: { skill: "build", structure: "house", size: "small" } }, { done: "built the house" });
  dirk.runtime.inbox.push(say("Steve", "Dirk, build your house"));
  await until(() => dirk.events.some((event) => event.kind === "objective" && event.event === "finished"));
  assert.deepEqual(dirk.events.filter((event) => event.kind === "objective" && event.event === "finished").map((event) => event.kind === "objective" && event.outcome), ["done"]);
});

test("a member is told this bot's land once after the first status", async (t) => {
  const board = newBoard();
  const rows = [plotRow(60, "home", { x: 21, y: 64, z: 0 }, "Dirk", { village: true }), plotRow(61, "farm", { x: 0, y: 64, z: 17 }, "Ayla")];
  await resident(t, board, "Ayla", ["Ayla", "Dirk"], { door: AYLA_DOOR, rows });
  await until(() => board.cardOf("Dirk", "Ayla") !== null);
  assert.deepEqual(board.cardOf("Dirk", "Ayla")?.plots, [{ kind: "farm", centre: { x: 0, y: 64, z: 17 }, owner: "Ayla" }]);
});

for (const [step, told] of [["farm", 1], ["build", 0]] as const) {
  test(`after a ${step} step the members are told ${told === 1 ? "again" : "nothing"}`, async () => {
    let calls = 0;
    const { runner } = stepRunnerFor(new FakeRuntime(), {}, undefined, undefined, { village: { tellIfPlotsChanged: () => { calls += 1; }, told: () => {} } });
    const decision = step === "farm" ? { kind: "step", thought: "", step: { skill: "farm", action: "create" } } as const : { kind: "step", thought: "", step: { skill: "build", structure: "house", size: "small" } } as const;
    const snapshot = await new FakeRuntime().status();
    await runner.recordStep(newWork({ text: "work the land", requester: null, purpose: "farming" }), decision, { label: step, result: { status: "done", detail: "done" }, started: monotonicNow(), actions: [], phases: [], after: null, stalled: null, died: null }, snapshot);
    assert.equal(calls, told);
  });
}

for (const [note, hint] of [["offer", /"Dirk", your best friend, does not live with you yet: go and ask them about living together/u], ["pending", /move beside "Dirk" as you agreed/u], ["no board", null]] as const) {
  test(`the goal tier is given the village hint: ${note}`, async (t) => {
    const board = newBoard();
    board.join("Dirk", { bestFriend: () => "Ayla" });
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Dirk", position: { x: 3, y: 64, z: 3 } }] };
    runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
    runtime.notes.push(memoryNote({ kind: "home", home: homeAt(AYLA_DOOR) }), memoryNote({ kind: "relation", relation: newRelation("Dirk", Date.now(), 70) }));
    if (note === "pending") runtime.notes.push(memoryNote({ kind: "village", pending: { partner: "Dirk", role: "mover", door: DIRK_DOOR, at: new Date().toISOString() }, refusedBy: null }));
    const persona = { goal: "Make a good life here.", settings: testPersona().settings };
    const { planner } = journaledAgent(t, runtime, persona, { otherAgents: others("Dirk"), ...(note !== "no board" && { villageBoard: board }) });
    planner.reply({ objective: "rest a while" });
    await until(() => planner.requests.length >= 1);
    const asked = planner.requests[0]?.[1]?.content ?? "";
    if (hint === null) assert.doesNotMatch(asked, /about living together|move beside/u);
    else assert.match(asked, hint);
  });
}

test("the agreed move's work takes the second place of the goal's own draw: a mover that loves farming and hates building is told farming, or else building", async (t) => {
  const board = newBoard();
  board.join("Dirk", { bestFriend: () => "Ayla" });
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Dirk", position: { x: 3, y: 64, z: 3 } }] };
  runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
  runtime.notes.push(memoryNote({ kind: "home", home: homeAt(AYLA_DOOR) }), memoryNote({ kind: "relation", relation: newRelation("Dirk", Date.now(), 70) }));
  runtime.notes.push(memoryNote({ kind: "village", pending: { partner: "Dirk", role: "mover", door: DIRK_DOOR, at: new Date().toISOString() }, refusedBy: null }));
  const persona = { goal: "Make a good life here.", settings: testPersona().settings, preferences: { loves: ["farming" as const], likes: ["mining" as const], dislikes: [], hates: ["building" as const] } };
  const { planner } = journaledAgent(t, runtime, persona, { otherAgents: others("Dirk"), villageBoard: board, random: () => 0 });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length >= 1);
  assert.match(planner.requests[0]?.[1]?.content ?? "", /Right now you feel most like farming, or else building\./u);
});

// The agreed move and a need to trade, both after the second place. The mover carries a weapon in the first case: with none,
// the need for one lets no trade go beside it (`trade-held-back.ts`), and a bot in reach is asked only for what answers it.
for (const { title, armed, drawn } of [
  { title: "an agreed move's work takes the second place after trading: with a need to trade and a partner in reach the draw is farming, or else trading, not building (plan 2026-12-23-collab-s1-move-in-ref Task 9l, trade case)", armed: true, drawn: /Right now you feel most like farming, or else trading items with someone\./u },
  { title: "an agreed move's work keeps the second place while a missing weapon holds the trade back: with a need to trade, no weapon and only a bot in reach the draw is farming, or else building (the join of main's weapon rule and the agreed move)", armed: false, drawn: /Right now you feel most like farming, or else building\./u },
]) {
  test(title, async (t) => {
    const board = newBoard();
    board.join("Dirk", { bestFriend: () => "Ayla" });
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Dirk", position: { x: 3, y: 64, z: 3 } }] };
    runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
    runtime.notes.push(memoryNote({ kind: "home", home: homeAt(AYLA_DOOR) }), memoryNote({ kind: "relation", relation: newRelation("Dirk", Date.now(), 70) }));
    runtime.notes.push(memoryNote({ kind: "village", pending: { partner: "Dirk", role: "mover", door: DIRK_DOOR, at: new Date().toISOString() }, refusedBy: null }));
    const persona = { goal: "Make a good life here.", settings: testPersona().settings, preferences: { loves: ["farming" as const], likes: ["mining" as const], dislikes: [], hates: ["building" as const] } };
    // Trading is drawn only with a partner (a talk controller makes one count) and something to give (10 bread).
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 10 }], ...(armed && { combat: ARMED }) };
    const conversations = { budget: new ConversationBudget(2), modelFree: () => true };
    const { agent, planner } = journaledAgent(t, runtime, persona, { conversations, otherAgents: others("Dirk"), villageBoard: board, random: () => 0 });
    (agent as unknown as { asks: TradeAsks }).asks.needs.set([{ item: "iron_ingot", count: 1 }], monotonicNow());
    planner.reply({ objective: "rest a while" });
    await until(() => planner.requests.length >= 1);
    assert.match(planner.requests[0]?.[1]?.content ?? "", drawn);
  });
}

/** The village calls a test sets by hand: a move agreed or ended while a step runs (the controller's own methods, and the private `notePending` of its pending move). */
type VillageHand = { move: { notePending(role: "mover" | "host", partner: string, voted: boolean): void; acceptedByPartner(offer: Pick<VillageOffer, "proposer" | "partner" | "mover">): void }; moveDone(door: Position): void; moveEnded(by: string): void };

/**
 * Ayla, a mover whose move with Dirk is pending (Dirk online unless `online` is false). Its goal and work replies are the
 * test's. `preferences` gives her a persona with one feeling (an empty set reads as none, `persona.ts`), which keeps the
 * work a chat reply names (`chat-reply.ts`).
 */
function moverAgent(t: { after(fn: () => Promise<void>): void }, options: { readonly online?: boolean; readonly pending?: boolean; readonly preferences?: boolean } = {}) {
  const board = newBoard();
  board.join("Dirk", { bestFriend: () => "Ayla" });
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: options.online === false ? [] : [{ username: "Dirk", position: { x: 3, y: 64, z: 3 } }] };
  runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
  runtime.notes.push(memoryNote({ kind: "home", home: homeAt(AYLA_DOOR) }), memoryNote({ kind: "relation", relation: newRelation("Dirk", Date.now(), 70) }));
  if (options.pending !== false) runtime.notes.push(memoryNote({ kind: "village", pending: { partner: "Dirk", role: "mover", door: DIRK_DOOR, at: new Date().toISOString() }, refusedBy: null }));
  const persona = { goal: "Make a good life here.", settings: testPersona().settings, ...(options.preferences === true && { preferences: { loves: ["farming" as const], likes: [], dislikes: [], hates: [] } }) };
  const built = journaledAgent(t, runtime, persona, { otherAgents: others("Dirk"), villageBoard: board });
  const village = (built.agent as unknown as { village: VillageHand }).village;
  return { ...built, runtime, village };
}

/** Runs each hook on the next navigate the bot submits, in order: a hook sets the village state a step meets on its way. */
function onNavigates(runtime: FakeRuntime, ...hooks: (() => void)[]): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input) => {
    if (tool === "navigate") hooks.shift()?.();
    return submit(tool, input);
  };
}

test("a building objective whose move is made during its step ends as done, with one work request and no move in the next goal (plan 2026-12-23-collab-s1-move-in-ref Task 9m, run-8 row)", async (t) => {
  const { events, planner, action, village, runtime } = moverAgent(t);
  onNavigates(runtime, () => village.moveDone(DIRK_DOOR));
  planner.reply({ objective: "I'll head over to Dirk's land and build a house there.", for: "building" }, { objective: "rest a while" });
  action.reply({ step: { skill: "go_to", x: 3, y: 64, z: 3 } }, { done: "beside Dirk" });
  const finished = () => events.filter((event) => event.kind === "objective" && event.event === "finished");
  await until(() => finished().length >= 1 || action.requests.length >= 2);
  assert.equal(action.requests.length, 1, "the move's making ends the objective before a second work request");
  const [end] = finished();
  assert.equal(finished().length, 1);
  assert.ok(end?.kind === "objective" && end.event === "finished" && end.ended === "move-made" && end.outcome === "done", `ended as done, move-made: ${JSON.stringify(end)}`);
  assert.ok(end?.kind === "objective" && end.event === "finished" && (end.detail ?? "").includes('"Dirk"') && (end.detail ?? "").includes(placeText(DIRK_DOOR)), "the detail names the partner and the door");
  await until(() => planner.requests.length >= 2);
  assert.doesNotMatch(planner.requests[1]?.[1]?.content ?? "", /move beside/u, "the next goal is not told of the move");
});

test("a building objective picked with no move, whose move is agreed in the first step and made in the second, ends as done after two work requests (plan 2026-12-23-collab-s1-move-in-ref Task 9m, case b)", async (t) => {
  const { events, planner, action, village, runtime } = moverAgent(t, { pending: false });
  onNavigates(runtime, () => village.move.notePending("mover", "Dirk", false), () => village.moveDone(DIRK_DOOR));
  planner.reply({ objective: "I'll head over to Dirk's land and build a house there.", for: "building" });
  action.reply({ step: { skill: "go_to", x: 3, y: 64, z: 3 } }, { step: { skill: "go_to", x: 4, y: 64, z: 3 } }, { done: "beside Dirk" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished") || action.requests.length >= 3);
  assert.equal(action.requests.length, 2, "the move agreed in step one is watched; the move made in step two ends the objective");
  const ends = events.filter((event) => event.kind === "objective" && event.event === "finished");
  assert.equal(ends.length, 1);
  assert.ok(ends[0]?.kind === "objective" && ends[0].event === "finished" && ends[0].ended === "move-made", `ended move-made: ${JSON.stringify(ends[0])}`);
});

test("a goal reply held while the move is made, then released: the objective ends as done with no work request, because the move was read before the goal call (plan 2026-12-23-collab-s1-move-in-ref Task 9m, case c)", async (t) => {
  const { events, planner, action, village } = moverAgent(t);
  const release = planner.hold();
  planner.reply({ objective: "I'll head over to Dirk's land and build a house there.", for: "building" });
  await until(() => planner.requests.length >= 1);
  village.moveDone(DIRK_DOOR);
  release();
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished") || action.requests.length >= 1);
  assert.equal(action.requests.length, 0, "no work request is made for a move already made");
  const ends = events.filter((event) => event.kind === "objective" && event.event === "finished");
  assert.equal(ends.length, 1);
  assert.ok(ends[0]?.kind === "objective" && ends[0].event === "finished" && ends[0].ended === "move-made", `ended move-made: ${JSON.stringify(ends[0])}`);
});

/** The guards: a move made, cancelled or never watched does not end an objective; each row asserts a second work request and no move-made end. */
const GUARD_ROWS: { readonly name: string; readonly options: { readonly online?: boolean }; readonly end: (village: VillageHand) => void; readonly objective: string; readonly purpose: "farming" | "building" }[] = [
  { name: "a farming objective goes on when its move is made during its step: the move ends only a building objective (plan 2026-12-23-collab-s1-move-in-ref Task 9m, case d: purpose)", options: {}, end: (village) => village.moveDone(DIRK_DOOR), objective: "I'll work the fields by the road.", purpose: "farming" },
  { name: "a building objective goes on when its move is cancelled, not made, during its step (plan 2026-12-23-collab-s1-move-in-ref Task 9m, case d: cancelled)", options: {}, end: (village) => village.moveEnded("Dirk"), objective: "I'll head over to Dirk's land and build a house there.", purpose: "building" },
  { name: "a building objective picked while its partner is offline, whose partner stays offline, is not tied to the move: a move made in its step does not end it (plan 2026-12-23-collab-s1-move-in-ref Task 9m, case d: online)", options: { online: false }, end: (village) => village.moveDone(DIRK_DOOR), objective: "I'll head over to Dirk's land and build a house there.", purpose: "building" },
];

for (const row of GUARD_ROWS) {
  test(row.name, async (t) => {
    const { events, planner, action, village, runtime } = moverAgent(t, row.options);
    onNavigates(runtime, () => row.end(village));
    planner.reply({ objective: row.objective, for: row.purpose });
    action.reply({ step: { skill: "go_to", x: 3, y: 64, z: 3 } }, { done: "beside Dirk" });
    await until(() => events.some((event) => event.kind === "objective" && event.event === "finished") || action.requests.length >= 2);
    assert.equal(action.requests.length, 2, "the objective takes its second work request");
    assert.equal(events.filter((event) => event.kind === "objective" && event.event === "finished" && event.ended === "move-made").length, 0);
  });
}

test("a building order from a player goes on when the move is made during its step: only an own objective ends on the move (plan 2026-12-23-collab-s1-move-in-ref Task 9m, case d: requester)", async (t) => {
  const { events, chat, action, village, runtime } = moverAgent(t, { preferences: true });
  onNavigates(runtime, () => village.moveDone(DIRK_DOOR));
  chat.reply({ say: "On it.", route: "act", request: "build a shed", work: "building" });
  action.reply({ step: { skill: "go_to", x: 3, y: 64, z: 3 } }, { done: "beside Dirk" });
  runtime.inbox.push(say("Steve", "Ayla, build a shed"));
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished") || action.requests.length >= 2);
  assert.ok(events.some((event) => event.kind === "objective" && event.event === "taken" && event.requester === "Steve" && event.purpose === "building"), "the order is taken as building, so only the requester check keeps the move from ending it");
  assert.equal(action.requests.length, 2, "the player's order takes its second work request: the move does not end it");
  assert.equal(events.filter((event) => event.kind === "objective" && event.event === "finished" && event.ended === "move-made").length, 0);
});

// The own goal chosen before the mover agreed to move (plan 2026-12-29-agreed-move-chooses-again).

const BASE_GOAL = { objective: "I need to find a spot to set up my own base since I'm not moving in with Dirk just yet.", for: "exploring" } as const;
const goStep = (x: number) => ({ step: { skill: "go_to", x, y: 64, z: 3 } });
const endRows = (events: readonly BrainEvent[]) => events.flatMap((event) => (event.kind === "objective" && event.event === "finished" ? [event] : []));

for (const row of [
  { how: "it accepted an invitation", agree: (village: VillageHand) => village.move.notePending("mover", "Dirk", false) },
  { how: "its own offer was accepted", agree: (village: VillageHand) => village.move.acceptedByPartner({ proposer: "Ayla", partner: "Dirk", mover: "proposer" }) },
]) {
  test(`an own goal running when the bot agrees to move (${row.how}) ends at its step's end, not as a failure; the next goal is told of the move and runs as any other`, async (t) => {
    const { events, planner, action, village, runtime } = moverAgent(t, { pending: false });
    onNavigates(runtime, () => row.agree(village));
    planner.reply(BASE_GOAL, { objective: "I'll look around the swamp.", for: "exploring" });
    action.reply(goStep(3), goStep(4), { done: "seen the swamp" });
    await until(() => endRows(events).length >= 2 || action.requests.length >= 4);
    const [before, after] = endRows(events);
    assert.deepEqual([before?.ended, before?.outcome, before?.detail], ["move-agreed", "done", 'you agreed to move beside "Dirk" since this goal was chosen']);
    assert.match(planner.requests[1]?.[1]?.content ?? "", /move beside "Dirk" as you agreed/u);
    assert.match(planner.requests[1]?.[1]?.content ?? "", /set up my own base[^\n]*: left off \(reason/u, "the goal tier does not read the dropped goal as done");
    assert.equal(after?.ended, "model", "the goal chosen after the agreement ends on its own");
    assert.equal(action.requests.length, 3, "one work request for the old goal, then a step and a done for the new one");
  });
}

test("an order running when the bot agrees to move goes on; the own goal under it ends when it comes back on top", async (t) => {
  const { events, planner, chat, action, village, runtime } = moverAgent(t, { pending: false, preferences: true });
  const release = action.hold();
  planner.reply(BASE_GOAL);
  chat.reply({ say: "On it.", route: "act", request: "build a shed", work: "building" });
  action.reply(goStep(3), goStep(4), { done: "built" });
  await until(() => action.requests.length >= 1);
  runtime.inbox.push(say("Steve", "Ayla, build a shed"));
  await until(() => events.some((event) => event.kind === "objective" && event.event === "taken" && event.requester === "Steve"));
  onNavigates(runtime, () => village.move.notePending("mover", "Dirk", false));
  release();
  await until(() => endRows(events).length >= 2);
  assert.deepEqual(endRows(events).slice(0, 2).map((event) => [event.requester, event.ended]), [["Steve", "model"], [null, "move-agreed"]]);
});

test("a goal call in flight when the bot agrees to move chose without the move: its goal ends before a work request, and the next is told of the move", async (t) => {
  const { events, planner, action, village } = moverAgent(t, { pending: false });
  const release = planner.hold();
  planner.reply(BASE_GOAL, { objective: "I'll look around the swamp.", for: "exploring" });
  action.reply({ done: "seen the swamp" });
  await until(() => planner.requests.length >= 1);
  village.move.notePending("mover", "Dirk", false);
  release();
  await until(() => endRows(events).length >= 1);
  assert.equal(endRows(events)[0]?.ended, "move-agreed");
  await until(() => planner.requests.length >= 2);
  assert.match(planner.requests[1]?.[1]?.content ?? "", /move beside "Dirk" as you agreed/u);
});

test("an own goal ends on the yes, a talk about the move included; a trading goal, an errand, a trade's hand-off, a situation and the move's own work keep their course", () => {
  const goal = { text: "explore the hills", requester: null, purpose: "exploring" } as const;
  const situation = newWork(goal, null, { id: "s1", info: { kind: "hungry" } } as never);
  const moveWork = Object.assign(newWork(goal), { move: "Dirk" });
  const rows = [
    ["own goal", newWork(goal)],
    ["the move's own talk", newWork({ text: "heading over to Dirk to share a plot", requester: null, purpose: "socialising" })],
    ["trading goal", newWork({ ...goal, purpose: "trading" })],
    ["errand", newWork({ ...goal, needErrand: { needId: "n1", poster: "Dirk" } } as never)],
    ["hand-off", newWork({ ...goal, handoff: { kind: "give" } } as never)],
    ["situation", situation],
    ["the move's own work", moveWork],
  ] as const;
  const village = { pendingMove: () => null, moveMade: () => null, moveAgreed: () => ({ partner: "Dirk", at: Number.POSITIVE_INFINITY }) };
  const ended = rows.filter(([, work]) => endForMove(village, work, () => undefined)).map(([name]) => name);
  assert.deepEqual(ended, ["own goal", "the move's own talk"]);
});

/** Each leaves the own goal in place: it takes its second work request and ends on its own. */
for (const row of [
  { name: "the host of a move agreed during its own goal keeps that goal", pending: false, during: (village: VillageHand) => village.move.notePending("host", "Dirk", false) },
  { name: "a move agreed and cancelled before the step's end ends no goal", pending: false, during: (village: VillageHand) => { village.move.notePending("mover", "Dirk", false); village.moveEnded("Dirk"); } },
  { name: "a move noted before a restart ends no goal: the goal was chosen with it", pending: true, during: () => undefined },
  { name: "a mover whose partner is offline at the step's end keeps its goal: no goal call could be told of the move", pending: false, online: false, during: (village: VillageHand) => village.move.notePending("mover", "Dirk", false) },
]) {
  test(row.name, async (t) => {
    const { events, planner, action, village, runtime } = moverAgent(t, { pending: row.pending, online: row.online ?? true });
    onNavigates(runtime, () => row.during(village));
    planner.reply(BASE_GOAL);
    action.reply(goStep(3), { done: "seen enough" });
    await until(() => endRows(events).length >= 1);
    assert.deepEqual([action.requests.length, endRows(events)[0]?.ended], [2, "model"]);
  });
}

test("the goal pick puts the bot's caring needs on the card its member is told", async (t) => {
  const board = newBoard();
  board.join("Dirk", {});
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Dirk", position: { x: 3, y: 64, z: 3 } }] };
  runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
  runtime.areas.push(plotRow(60, "home", { x: 21, y: 64, z: 0 }, "Dirk", { village: true }));
  runtime.notes.push(memoryNote({ kind: "home", home: homeAt(AYLA_DOOR) }));
  const persona = { goal: "Make a good life here.", settings: testPersona().settings };
  const { planner } = journaledAgent(t, runtime, persona, { villageBoard: board, otherAgents: others("Dirk") });
  planner.reply({ objective: "rest a while" });
  await until(() => board.cardOf("Dirk", "Ayla")?.needs !== undefined);
  const needs = board.cardOf("Dirk", "Ayla")!.needs!;
  assert.ok(needs.length > 0 && needs.every((need) => need.families.length > 0), JSON.stringify(needs));
});

for (const noted of [false, true]) {
  test(`after a restart the goal ${noted ? "never draws the work the help note says a partner covers" : "draws the hated work while no help note covers it"} (spec S2b D6)`, async (t) => {
    const board = newBoard();
    board.join("Theo", {});
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 3, y: 64, z: 3 } }] };
    runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
    runtime.areas.push(plotRow(60, "home", { x: 21, y: 64, z: 0 }, "Theo", { village: true }));
    runtime.notes.push(memoryNote({ kind: "home", home: homeAt(AYLA_DOOR) }));
    if (noted) runtime.notes.push(memoryNote({ kind: "help", covered: { woodcutting: "Theo" } }));
    board.tell("Theo", "Ayla", { owner: "Theo", dimension: runtime.snapshot.dimension, door: DIRK_DOOR, temporary: false, houses: [], plots: [], tastes: { loves: ["woodcutting"], likes: [], dislikes: [], hates: [] } });
    const persona = { goal: "Make a good life here.", settings: testPersona().settings, preferences: { loves: [], likes: [], dislikes: [], hates: ["woodcutting" as const] } };
    // The highest number draws the least likely activity first: woodcutting, the only hated one.
    const { planner, events } = journaledAgent(t, runtime, persona, { villageBoard: board, otherAgents: others("Theo"), random: () => 0.999999 });
    planner.reply({ objective: "rest a while" });
    const own = () => events.find((event) => event.kind === "objective" && event.event === "own");
    await until(() => own() !== undefined);
    const objective = own();
    assert.ok(objective?.kind === "objective" && objective.event === "own");
    assert.equal(objective.drawn?.includes("woodcutting"), !noted, `drawn: ${objective.drawn?.join()}`);
    assert.ok(objective.eligible?.includes("woodcutting"), "still an activity the goal may name");
  });
}

// Needs and errands through real agents (collaboration S2b, spec D4, D5, D7): the errand's end, the poster's score, and the
// board's clock read by the relations poll.

const NEED_BOUNDS = { answerMs: 60_000, startMs: 600_000, quietMs: 900_000 };
const logNeed = (poster: string, to: string) => ({ id: "n1", poster, items: [{ item: "spruce_log", count: 4 }], activity: "woodcutting" as const, to: [to], bounds: NEED_BOUNDS });

/** Theo, an agent on a board where Ayla (a peer of the test) asked it for 4 spruce_log, and said yes in chat: its errand. */
async function theoOnErrand(t: Context, carried = 0, decide: (theo: Resident) => void = () => {}, spec: ResidentSpec = {}) {
  const board = newBoard();
  const ended: string[] = [];
  board.join("Ayla", { needEnded: (_need, why) => ended.push(why), position: () => ({ x: 3, y: 64, z: 3 }) });
  let stop = async () => {};
  const theo = await resident({ after: (fn) => { stop = fn; } }, board, "Theo", ["Ayla", "Theo"], { door: DIRK_DOOR, ...spec });
  t.after(() => stop());
  theo.runtime.walkOnNavigate = true;
  if (carried > 0) theo.runtime.snapshot = { ...theo.runtime.snapshot, inventory: [{ name: "spruce_log", count: carried }] };
  decide(theo);
  theo.chat.reply({ spoken_to: ["Theo"], say: "Sure.", route: "talk", request: "", help: "yes" });
  board.postNeed(logNeed("Ayla", "Theo"));
  board.whispered("n1", ["Theo"]);
  theo.runtime.inbox.push(whisper("Ayla", "Could you fetch me 4 spruce logs?"));
  return { board, ended, theo, stop: () => stop() };
}

const finished = (bot: Resident) => bot.events.flatMap((event) => (event.kind === "objective" && event.event === "finished" ? [{ outcome: event.outcome, detail: event.detail }] : []));
const ownFailure = (bot: Resident) => (bot.agent as unknown as { readonly lastFailed: unknown }).lastFailed;

for (const [had, carried, given, owed] of [["nothing", 0, 0, 4], ["the logs carried, none given", 4, 0, 4], ["a part given", 2, 2, 2]] as const) {
  test(`an errand's done with ${had} is answered once with what is owed; said again, the need fails, with no own failure`, async (t) => {
    const { ended, theo } = await theoOnErrand(t, carried, (bot) => {
      if (given > 0) {
        bot.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "spruce_log", dropped: given }], recipient: { collected: true, collectedCount: given } });
        bot.action.reply({ step: { skill: "give_item", player: "Ayla", item: "spruce_log", count: given } });
      }
      bot.action.reply({ done: "got them" }, { done: "that is all" });
    });
    await until(() => finished(theo).length === 1);
    const asked = theo.action.requests.at(-1)?.at(-1)?.content ?? "";
    assert.ok(asked.includes(`you still owe "Ayla" ${owed} spruce_log: give_item them, or say "done" again to give this up.`), asked);
    assert.equal(theo.action.requests.length, given > 0 ? 3 : 2);
    // With a step done, a failed objective is recorded as partly done.
    assert.deepEqual(finished(theo), [{ outcome: given > 0 ? "partly" : "failed", detail: "that is all" }]);
    assert.deepEqual(ended, ["failed"]);
    assert.equal(ownFailure(theo), null);
  });
}

// An errand has no requester, yet its hand-over is judged as an order's (plan 2026-12-25-collab-after-trust Task 1b; spec
// 2026-12-23-relation-score-range section 9): what its own work fetched costs nothing, what it takes from stock costs.
const charging = () => { const base = testPersona(); return { ...base.settings, safety: { ...base.settings.safety, trusted: [] } }; };

for (const { had, carried, fetch, charged } of [
  { had: "what it fetched", carried: 0, fetch: 4, charged: [] },
  { had: "logs from its own stock", carried: 4, fetch: 0, charged: ["you gave 4 spruce_log"] },
  { had: "half from its stock and half fetched", carried: 2, fetch: 2, charged: ["you gave 2 spruce_log"] },
]) {
  test(`an errand that hands over ${had} charges its poster ${charged.length === 0 ? "nothing" : "for the stock"}, once`, async (t) => {
    const { theo } = await theoOnErrand(t, carried, (bot) => {
      bot.runtime.simulateInventory = true;
      bot.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "spruce_log", dropped: 4 }], recipient: { collected: true, collectedCount: 4 }, effect: () => bot.runtime.addItem("spruce_log", -4) });
      const collect = fetch > 0 ? [{ step: { skill: "collect_block", block: "spruce_log", count: fetch } }] : [];
      bot.action.reply(...collect, { step: { skill: "give_item", player: "Ayla", item: "spruce_log", count: 4 } }, { done: "given" });
    }, { settings: charging() });
    await until(() => finished(theo).length === 1);
    const costs = theo.events.flatMap((event) => (event.kind === "relation" && (event.scoreKind === "stock_given" || event.scoreKind === "request_helped") ? [`${event.scoreKind}: ${event.why}`] : []));
    assert.deepEqual(costs, charged.map((why) => `stock_given: ${why}`));
  });
}

test("an errand's hand-over of what an earlier order of its poster fetched and kept charges nothing", async (t) => {
  const board = newBoard();
  board.join("Ayla", { position: () => ({ x: 3, y: 64, z: 3 }) });
  const theo = await resident(t, board, "Theo", ["Ayla", "Theo"], { door: DIRK_DOOR, settings: charging() });
  theo.runtime.walkOnNavigate = true;
  theo.runtime.simulateInventory = true;
  theo.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "spruce_log", dropped: 4 }], recipient: { collected: true, collectedCount: 4 }, effect: () => theo.runtime.addItem("spruce_log", -4) });
  // The order takes the talk over, and the ended talk's summary is asked before the narration.
  theo.chat.reply({ spoken_to: ["Theo"], say: "On it.", route: "act", request: "collect 4 spruce logs" }, { gist: "Ayla asked for logs." }, { say: "There." }, { spoken_to: ["Theo"], say: "Sure.", route: "talk", request: "", help: "yes" });
  theo.action.reply({ step: { skill: "collect_block", block: "spruce_log", count: 4 } }, { done: "collected" }, { step: { skill: "give_item", player: "Ayla", item: "spruce_log", count: 4 } }, { done: "given" });
  theo.runtime.inbox.push(whisper("Ayla", "Theo, collect 4 spruce logs"));
  await until(() => finished(theo).length === 1 && theo.chat.requests.length === 3);
  board.postNeed(logNeed("Ayla", "Theo"));
  board.whispered("n1", ["Theo"]);
  theo.runtime.inbox.push(whisper("Ayla", "Theo, could you fetch me 4 spruce logs?"));
  await until(() => finished(theo).length === 2);
  assert.deepEqual(theo.events.flatMap((event) => (event.kind === "relation" && event.scoreKind === "stock_given" ? [event.why] : [])), []);
});

test("a failed errand records no want of its own: what its fetch did not get is not asked for in a trade", async (t) => {
  const { theo } = await theoOnErrand(t, 0, (bot) => {
    bot.runtime.failNext.collect_block = { error: "[NO_BLOCK] No spruce_log near." };
    bot.action.reply({ step: { skill: "collect_block", block: "spruce_log", count: 4 } }, { give_up: "no spruce near" });
  });
  await until(() => finished(theo).length === 1);
  const { asks } = theo.agent as unknown as { asks: TradeAsks };
  assert.deepEqual(asks.needs.current(monotonicNow(), []), []);
});

test("an errand at its step cap fails the need, with no own failure", async (t) => {
  const capped = testPersona({ id: "Theo", username: "Theo", displayName: "Theo", settings: { ...testPersona().settings, maxStepsPerObjective: 1 } });
  const look = { step: { skill: "list_houses", family: "nobody" } };
  const { ended, theo } = await theoOnErrand(t, 0, (bot) => bot.action.reply(look, look), { options: { persona: capped } });
  await until(() => finished(theo).length === 1);
  assert.deepEqual(finished(theo), [{ outcome: "failed", detail: "still not done after 1 steps" }]);
  assert.deepEqual(ended, ["failed"]);
  assert.equal(ownFailure(theo), null);
});

test("an errand given up fails the need, with no own failure", async (t) => {
  const { board, ended, theo } = await theoOnErrand(t, 0, (bot) => bot.action.reply({ give_up: "no spruce near" }));
  await until(() => finished(theo).length === 1);
  assert.deepEqual(finished(theo), [{ outcome: "failed", detail: "no spruce near" }]);
  assert.deepEqual(ended, ["failed"]);
  assert.equal(ownFailure(theo), null);
  // What the poster's next fetch of that work reads: no open need, so its step runs.
  assert.equal(board.openNeed("Ayla", "woodcutting"), null);
});

test("an errand that hands all over ends done without asking the model again", async (t) => {
  const { ended, theo } = await theoOnErrand(t, 4, (bot) => {
    bot.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "spruce_log", dropped: 4 }], recipient: { collected: true, collectedCount: 4 } });
    bot.action.reply({ step: { skill: "give_item", player: "Ayla", item: "spruce_log", count: 4 } });
  });
  await until(() => finished(theo).length === 1);
  assert.deepEqual(finished(theo).map((end) => end.outcome), ["done"]);
  assert.deepEqual(ended, ["delivered"]);
  assert.equal(theo.action.requests.length, 1);
});

// Village run PL1, 28 Dec: the iron left at Dirk's feet, the helper's objective closed, the need was booked failed.
test("an errand said done after a give left at the asker's feet ends done, and the need waits for the asker's bag", async (t) => {
  const { board, ended, theo } = await theoOnErrand(t, 4, (bot) => {
    bot.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "spruce_log", dropped: 4 }], recipient: { collected: false, collectedCount: 0 } });
    bot.action.reply({ step: { skill: "give_item", player: "Ayla", item: "spruce_log", count: 4 } }, { done: "left them by Ayla" });
  });
  await until(() => finished(theo).length === 1);
  assert.deepEqual(finished(theo).map((end) => end.outcome), ["done"]);
  assert.equal(theo.action.requests.length, 2, "no send-back asks for the logs again");
  assert.deepEqual(ended, []);
  board.receive("Ayla", [{ item: "spruce_log", count: 4 }], board.awaitedBy("Ayla").ids, new Set());
  assert.deepEqual(ended, ["delivered"]);
});

test("an agent names its own chest near a giver to the board, however far from it the agent is", async (t) => {
  const board = newBoard();
  const theo = await resident(t, board, "Theo", ["Ayla", "Theo"], { door: DIRK_DOOR });
  theo.runtime.containers = [{ x: 20, y: 64, z: 20, blockName: "chest", slotCount: 27, usedSlots: 0 }];
  theo.runtime.snapshot = { ...theo.runtime.snapshot, position: { x: 900, y: 64, z: 900 } };
  const from = { position: { x: 22, y: 64, z: 20 }, dimension: theo.runtime.snapshot.dimension };
  assert.deepEqual(await board.chestOf("Theo", from), { x: 20, y: 64, z: 20 });
  assert.equal(await board.chestOf("Theo", { ...from, position: { x: 200, y: 64, z: 20 } }), null, "not near the giver");
});

for (const [why, told] of [["cancelled", '"Ayla" stopped asking for it'], ["lapsed", 'the ask of "Ayla" is over: nothing new reached it in time, one of you left, or "Ayla" no longer asks you']] as const) {
  test(`a ${why} need lets the running step finish, then ends the errand with why at its next turn`, async (t) => {
    let release = () => {};
    const { board, theo } = await theoOnErrand(t, 0, (bot) => {
      release = bot.action.hold();
      bot.action.reply({ step: { skill: "list_houses", family: "nobody" } });
    });
    await until(() => theo.action.requests.length === 1);
    board.endNeed("n1", why);
    release();
    await until(() => finished(theo).length === 1);
    assert.deepEqual(finished(theo), [{ outcome: "failed", detail: told }]);
    assert.equal(theo.events.filter((event) => event.kind === "step").length, 1, "the step ran");
    assert.equal(theo.action.requests.length, 1);
    assert.equal(ownFailure(theo), null);
  });
}

for (const by of ["a stop word", "the agent's stop"] as const) {
  test(`an errand stopped by ${by} fails the need`, async (t) => {
    let release = () => {};
    const { ended, theo, stop } = await theoOnErrand(t, 0, (bot) => { release = bot.action.hold(); });
    await until(() => theo.action.requests.length === 1);
    let stopped = Promise.resolve();
    if (by === "a stop word") {
      theo.chat.reply({ spoken_to: ["Theo"], say: "All right.", route: "stop", request: "" });
      theo.runtime.inbox.push(whisper("Ayla", "Theo stop"));
    } else stopped = stop();
    await until(() => ended.length === 1);
    assert.deepEqual(ended, ["failed"]);
    release();
    await stopped;
  });
}

/** Ayla, an agent on a board on a manual clock, whose need Theo (a peer of the test) is asked. */
async function aylaAsking(t: Context) {
  const clock = createFakeClock({ mode: "manual", startMs: 1_000_000 });
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => clock.now(), log: () => undefined });
  board.join("Theo", {});
  const rows = [plotRow(930, "home", { x: 21, y: 64, z: 0 }, "Theo", { village: true })];
  const ayla = await resident(t, board, "Ayla", ["Ayla", "Theo"], { door: AYLA_DOOR, rows });
  board.postNeed(logNeed("Ayla", "Theo"));
  board.whispered("n1", ["Theo"]);
  return { clock, board, ayla };
}

test("a helper back in the game while the poster's step lasts keeps its need: the relations poll keeps the poster's view fresh", async (t) => {
  const { clock, board, ayla } = await aylaAsking(t);
  board.takeNeed("n1", "Theo");
  const back = ayla.runtime.snapshot;
  ayla.runtime.snapshot = { ...back, players: [] }; // Theo reconnecting
  ayla.chat.reply({ spoken_to: ["Ayla"], say: "ok", route: "act", request: "Ayla, rest" });
  const release = ayla.action.hold(); // her step lasts
  ayla.runtime.inbox.push(say("Steve", "Ayla, rest"));
  await until(() => ayla.action.requests.length === 1); // the step's status, without Theo, was read
  ayla.runtime.snapshot = back; // back seconds later
  let reads = 0;
  const status = ayla.runtime.status.bind(ayla.runtime);
  ayla.runtime.status = () => { reads += 1; return status(); };
  await until(() => reads > 2); // the poll has seen him
  board.lapse();
  await clock.advance(2 * 60_000 + 1);
  const need = board.needOf("n1");
  release();
  assert.notEqual(need, null);
});

test("an open vote with one yes and the rest silent closes at its deadline through a character's relations poll", async (t) => {
  const { b, clock, hana } = joinBoard();
  await resident(t, b, "Zed", ["Zed"]); // on the board, asked nothing: only its poll reads it
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.equal(b.votes.answerVote(vote.id, "Hana", true, clock.now()), "taken");
  await clock.advance(3 * 60_000 + 1);
  await until(() => hana.calls.includes("closed passed"));
});

test("a claim's result is told on the next work call only (collaboration S4)", async (t) => {
  const board = newBoard();
  board.join("Dirk", {});
  board.join("Finn", {});
  const rows = [plotRow(930, "home", { x: 21, y: 64, z: 0 }, "Dirk", { village: true }), plotRow(931, "home", { x: -21, y: 64, z: 0 }, "Finn", { village: true })];
  const ayla = await resident(t, board, "Ayla", ["Ayla", "Dirk", "Finn"], { door: AYLA_DOOR, rows });
  const vote = voteOf(board.votes.openVote({ kind: "claim", asker: "Ayla", candidate: "Ayla", host: null, door: { x: 0, y: 64, z: 21 } }, monotonicNow()));
  // Of two asked, one no already leaves no majority: the vote closes on it.
  board.votes.answerVote(vote.id, "Dirk", false);
  const work = (call: number) => ayla.action.requests[call]?.[1]?.content ?? "";
  for (const [call, order] of ["Ayla, rest", "Ayla, rest again"].entries()) {
    ayla.chat.reply({ spoken_to: ["Ayla"], say: "ok", route: "act", request: order });
    ayla.action.reply({ done: "rested" });
    ayla.runtime.inbox.push(say("Steve", order));
    await until(() => ayla.action.requests.length === call + 1);
  }
  assert.match(work(0), /^- the members said no \(0 yes, 1 no\) to your claim of the house at 0 64 21\.$/mu);
  assert.doesNotMatch(work(1), /members said/u);
});

test("a claim sent without its words twice is no failed step: sent with them, the members are asked (collaboration S4)", async (t) => {
  const board = newBoard();
  const members = ["Dirk", "Finn", "Mo"];
  for (const member of members) board.join(member, {});
  const rows = [{ x: 21, y: 64, z: 0 }, { x: -21, y: 64, z: 0 }, { x: 0, y: 64, z: -21 }].map((centre, index) => plotRow(930 + index, "home", centre, members[index]!, { village: true }));
  const ayla = await resident(t, board, "Ayla", ["Ayla", ...members], { rows });
  // A free house a player's sign offers on the village land, beside Dirk's plot, its sign a block beside the door.
  const door = { x: 21, y: 64, z: 21 };
  for (const up of [0, 1]) ayla.runtime.world.set(`${door.x},${door.y + up},${door.z}`, "oak_door");
  ayla.runtime.freeSignRows = [[door.x + 1, door.y, door.z + 1, JSON.stringify(["", "come in", "", ""])]];
  const claim = { skill: "claim_house", ...door };
  ayla.chat.reply({ spoken_to: ["Ayla"], say: "ok", route: "act", request: "Ayla, claim that house" });
  ayla.action.reply({ step: claim }, { step: claim }, { step: { ...claim, say: "May I take it?" } }, { done: "asked" });
  ayla.runtime.inbox.push(say("Steve", "Ayla, claim that house"));
  await until(() => ayla.action.requests.length === 4);
  const whispered = ayla.runtime.submitted.flatMap((call) => call.tool === "send_message" && call.input.message === "May I take it?" ? [call.input.to] : []);
  assert.deepEqual(whispered, members);
});

const helpScores = (bot: Resident) => bot.events.flatMap((event) => (event.kind === "relation" && event.scoreKind === "request_helped" ? [event.partner] : []));

test("a need nobody answers ends with no step and no chat: one line in the poster's journal", async (t) => {
  const { clock, ayla } = await aylaAsking(t);
  await clock.advance(NEED_BOUNDS.answerMs + 1);
  await until(() => villageEvents(ayla).includes("need_over"));
  assert.deepEqual(villageEvents(ayla), ["need", "need_over"]);
  assert.equal(ayla.chat.requests.length + ayla.action.requests.length, 0);
});

test("a delivery scores request_helped once for the taker", async (t) => {
  const { board, ayla } = await aylaAsking(t);
  board.takeNeed("n1", "Theo");
  board.givenNeed("n1", "taker", "spruce_log", 2);
  board.givenNeed("n1", "taker", "spruce_log", 4);
  await until(() => helpScores(ayla).length > 0);
  assert.deepEqual(helpScores(ayla), ["Theo"]);
  assert.deepEqual(ayla.events.flatMap((event) => (event.kind === "relation" && event.scoreKind === "request_helped" ? [event.why] : [])), ["fetched 4 spruce_log for you"]);
});

test("logs that reach the poster's bag after the yes deliver the need, with no report from the taker, and score it once", async (t) => {
  const { board, ayla } = await aylaAsking(t);
  board.takeNeed("n1", "Theo");
  // Theo stands by Ayla, as after a toss. The count starts at the look that first sees the need taken: two polls later it is watched.
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, players: [{ username: "Theo", position: ayla.runtime.snapshot.position }] };
  let looks = 0;
  const status = ayla.runtime.status.bind(ayla.runtime);
  ayla.runtime.status = () => { looks += 1; return status(); };
  await until(() => looks > 2);
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, inventory: [{ name: "spruce_log", count: 4 }] };
  await until(() => helpScores(ayla).length > 0);
  assert.deepEqual(helpScores(ayla), ["Theo"]);
  assert.equal(board.needOf("n1"), null);
  assert.equal(board.endedLately("Ayla", "woodcutting", 60_000), false, "a delivery");
});

test("a need that lapses after a part still scores it once; one with nothing given scores nothing", async (t) => {
  for (const [given, scores] of [[1, ["Theo"]], [0, []]] as const) {
    const { clock, board, ayla } = await aylaAsking(t);
    board.takeNeed("n1", "Theo");
    board.progressNeed("n1", 0, false);
    if (given > 0) board.givenNeed("n1", "taker", "spruce_log", given);
    await clock.advance(NEED_BOUNDS.quietMs + 1);
    await until(() => villageEvents(ayla).includes("need_over"));
    // A later score is written after this one's queued book update: an empty list is read once that queue is through.
    await ayla.agent.endTalk();
    if (scores.length > 0) await until(() => helpScores(ayla).length > 0);
    assert.deepEqual(helpScores(ayla), scores);
  }
});

// Move-in plan Task 5f: a socialising objective whose opening proposes a move to its partner posts it; one the board
// refuses is not said. Both run real agents on the mocked clock, the partner up first so it has joined the board.
/** Ayla, with a farm and Dirk its best friend, whose first goal is to go and talk with Dirk; its opening carries `village`. */
function asker(t: Context, board: VillageBoard, names: readonly string[], wait: ResidentSpec["wait"], village: object) {
  const { settings } = testPersona();
  return resident(t, board, "Ayla", names, {
    door: AYLA_DOOR, feels: { Dirk: 70 }, rows: [plotRow(50, "farm", { x: 0, y: 64, z: 17 }, "Ayla")], goal: "Make a good life here.", wait,
    // No chance opening: the one opening is the objective's.
    settings: { ...settings, conversation: { ...settings.conversation, sociability: 0 } },
    options: { conversations: { budget: new ConversationBudget(2), modelFree: () => true } },
    script: ({ planner, chat }) => {
      planner.reply({ objective: "go and ask Dirk about living together", for: "socialising" }, { objective: "rest a while" });
      chat.reply({ open: true, to: ["Dirk"], topic: "living together", length: "short", say: "Dirk, shall we live side by side?", village });
    },
  });
}

test("a socialising objective whose opening proposes posts the offer, the friend as the mover when none is named: the friend is whispered the line and holds it, and its accept leaves the move pending on both sides", onClock(async (clock, scope) => {
  const board = newBoard();
  const names = ["Ayla", "Dirk"];
  const wait = (condition: () => boolean) => clockUntil(clock, condition);
  const dirk = await resident(scope, board, "Dirk", names, { door: DIRK_DOOR, feels: { Ayla: 60 }, wait });
  const ayla = await asker(scope, board, names, wait, { action: "propose" });
  await wait(() => ayla.runtime.said.length === 1);
  assert.deepEqual(spokenTo(ayla.runtime), ["Dirk"], `the opening is whispered to its partner\n${ayla.logs.join("\n")}`);
  assert.equal(board.offerBetween("Ayla", "Dirk")?.mover, "partner", "no mover named: the one with less moves");
  dirk.chat.reply(reply("accept", "talk"));
  dirk.runtime.inbox.push(whisper("Ayla", ayla.runtime.said[0]!));
  await wait(() => notedPending(ayla) && notedPending(dirk));
  assert.deepEqual([villageEvents(ayla), villageEvents(dirk)], [["proposed", "accepted"], ["accepted"]]);
}));

test("an opening's proposal the board refuses is not said: the socialising objective fails, and the next goal call has no hint to ask", onClock(async (clock, scope) => {
  const board = newBoard();
  board.join("Vex", { bestFriend: () => null });
  const names = ["Ayla", "Dirk", "Vex"];
  const wait = (condition: () => boolean) => clockUntil(clock, condition);
  // Dirk's best friend is Vex, so it is not asked to move for Ayla.
  const dirk = await resident(scope, board, "Dirk", names, { door: DIRK_DOOR, feels: { Ayla: 65, Vex: 80 }, wait });
  const ayla = await asker(scope, board, names, wait, { action: "propose", mover: "them" });
  await wait(() => ayla.planner.requests.length === 2);
  assert.deepEqual(finished(ayla), [{ outcome: "failed", detail: "could not open a talk with Dirk (the proposal to live together was not sent)" }]);
  assert.deepEqual([ayla.runtime.said, dirk.chat.requests.length, board.offerBetween("Ayla", "Dirk")], [[], 0, null]);
  assert.match(goalInput(ayla, 0), /go and ask them about living together/u);
  assert.doesNotMatch(goalInput(ayla, 1), /go and ask them about living together/u);
}));

/** Ayla asks Dirk for 4 spruce_log, Dirk answers (`done` yes, `refused` no) and Ayla marks the answer on her record of Dirk. */
async function askAndAnswer(clock: ReturnType<typeof createFakeClock>, scope: Context, answer: "done" | "refused") {
  const board = newBoard();
  const names = ["Ayla", "Dirk"];
  const wait = (condition: () => boolean) => clockUntil(clock, condition);
  const dirk = await resident(scope, board, "Dirk", names, { door: DIRK_DOOR, feels: { Ayla: 70 }, wait });
  const ayla = await resident(scope, board, "Ayla", names, { door: AYLA_DOOR, feels: { Dirk: 70 }, wait });
  ayla.chat.reply({ spoken_to: ["Ayla"], say: "Dirk, could you spare 4 spruce_log?", route: "talk", request: "", asks_of: ["Dirk"], asks_what: "4 spruce_log" });
  ayla.chat.reply({ spoken_to: ["Ayla"], say: "Thank you.", route: "talk", request: "", my_request: { n: 1, answer } });
  dirk.chat.reply({ spoken_to: ["Dirk"], say: answer === "done" ? "Here they are." : "No, I cannot.", route: "talk", request: "" });
  ayla.runtime.inbox.push(say("Dirk", "Ayla, how are you?"));
  await wait(() => ayla.runtime.said.length === 1);
  await wait(() => relationWith(ayla, "Dirk")?.requests.length === 1);
  dirk.runtime.inbox.push(whisper("Ayla", ayla.runtime.said[0]!));
  await wait(() => dirk.runtime.said.length === 1);
  ayla.runtime.inbox.push(whisper("Dirk", dirk.runtime.said[0]!));
  await wait(() => ayla.runtime.said.length === 2);
  return { ayla, dirk };
}

const scoreKinds = (bot: Resident) => bot.events.flatMap((event) => (event.kind === "relation" ? [event.scoreKind] : []));

for (const [answer, score] of [["done", "request_helped"], ["refused", "request_refused"]] as const) {
  test(`a spoken request asked and answered ${answer === "done" ? "yes" : "no"} leaves no open request on either record and no request_ignored after the answer time (collaboration Task 2)`, onClock(async (clock, scope) => {
    const { ayla, dirk } = await askAndAnswer(clock, scope, answer);
    assert.deepEqual(relationWith(ayla, "Dirk")?.requests, []);
    assert.deepEqual(relationWith(dirk, "Ayla")?.requests ?? [], []);
    assert.deepEqual(scoreKinds(ayla), [score]);
    await clock.advance(2 * 60_000 + 1);
    assert.deepEqual([scoreKinds(ayla), scoreKinds(dirk)].flat().filter((kind) => kind === "request_ignored"), []);
    assert.deepEqual(relationWith(ayla, "Dirk")?.requests, []);
  }));
}

/** Ayla's need for 4 spruce_log, posted to the board for Theo, and Theo's chat answer to it: `help` yes or no. */
async function needAnsweredInChat(clock: ReturnType<typeof createFakeClock>, scope: Context, help: "yes" | "no") {
  const board = newBoard();
  const wait = (condition: () => boolean) => clockUntil(clock, condition);
  board.join("Ayla", { needEnded: () => undefined, position: () => ({ x: 3, y: 64, z: 3 }) });
  const theo = await resident(scope, board, "Theo", ["Ayla", "Theo"], { door: DIRK_DOOR, wait });
  theo.runtime.walkOnNavigate = true;
  theo.chat.reply({ spoken_to: ["Theo"], say: help === "yes" ? "Sure." : "Sorry, not now.", route: "talk", request: "", help });
  board.postNeed(logNeed("Ayla", "Theo"));
  board.whispered("n1", ["Theo"]);
  theo.runtime.inbox.push(whisper("Ayla", "Could you fetch me 4 spruce logs?"));
  await wait(() => theo.runtime.said.length === 1);
  return theo;
}

for (const help of ["yes", "no"] as const) {
  test(`a need answered ${help} leaves no open request on Theo's record of Ayla and no request_ignored after the answer time (collaboration Task 2)`, onClock(async (clock, scope) => {
    const theo = await needAnsweredInChat(clock, scope, help);
    assert.deepEqual(relationWith(theo, "Ayla")?.requests ?? [], []);
    await clock.advance(NEED_BOUNDS.answerMs + 1);
    assert.deepEqual(scoreKinds(theo).filter((kind) => kind === "request_ignored"), []);
    assert.deepEqual(relationWith(theo, "Ayla")?.requests ?? [], []);
  }));
}
