// Tests of the village move through real agents on one village board (collaboration S1, spec D3-D4): the offer heard and
// answered in chat, the land cards told, the hints of the goal tier. Each agent has its own fake runtime, so a test
// delivers each whisper.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentOptions } from "../agent.ts";
import { journaledAgent, others, say, spokenTo, stepRunnerFor } from "../agent/agent-fixtures.test.ts";
import { ConversationBudget } from "../conversation/controller.ts";
import { memoryNote } from "../memory.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { newRelation } from "../relations/record.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime, testPersona, until } from "../testing.ts";
import { newWork } from "../agent/work.ts";
import { VillageBoard } from "./board.ts";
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
  readonly options?: Partial<AgentOptions>;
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
  const persona = { id: name, username: name, displayName: name, ...(spec.goal !== undefined && { goal: spec.goal }) };
  // Without conversations an agent hears no other agent. No model is free, so none opens a talk by chance and takes a scripted reply.
  const conversations = { budget: new ConversationBudget(2), modelFree: () => false };
  const started = journaledAgent(t, runtime, persona, { villageBoard: board, conversations, otherAgents: others(...(spec.knows ?? rest)), log: (line) => logs.push(line), ...spec.options });
  await until(() => logs.some((line) => line.startsWith("listening as")));
  return { ...started, name, runtime, logs };
}

type Resident = Awaited<ReturnType<typeof resident>>;

const newBoard = () => new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
const villageEvents = (bot: Resident) => bot.events.flatMap((event) => (event.kind === "village" ? [event.event] : []));
const prompt = (bot: Resident, call: number) => bot.chat.requests[call]?.[1]?.content ?? "";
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
      assert.match(prompt(dirk, 0), /Ayla proposed living together, they would move/u);
      assert.match(prompt(dirk, 0), /their land: home, 1 farms, 0 pens/u, "the proposer's land is read from its card");
      const after = board.cardOf("Ayla", "Dirk");
      if (action === "accept" || route !== "ignore") assert.notEqual(after, before, "an accept or a sent line tells Ayla Dirk's card anew");
      else assert.equal(after, before, "a silent refusal tells nothing new");
      assert.deepEqual(spokenTo(dirk.runtime), route === "ignore" ? [] : ["Ayla"]);
    });
  }

  test(`${action} of a superseded line still ends the offer`, async (t) => {
    const { ayla, dirk } = await pair(t, 70);
    const offer = await proposes(ayla, "Dirk");
    const release = dirk.chat.hold();
    dirk.chat.reply(reply(action, "talk"), SILENT);
    dirk.runtime.inbox.push(offer);
    await until(() => dirk.chat.requests.length === 1);
    dirk.runtime.inbox.push(whisper("Ayla", "and bring your things"));
    await until(() => dirk.runtime.inbox.length === 0);
    release();
    await ends(action, ayla, dirk);
    assert.ok(dirk.events.some((event) => event.kind === "chat" && event.superseded), "the first line was superseded");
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

test("a proposal whisper naming nobody is heard in a talk with a third bot, and joins no conversation", async (t) => {
  const { ayla, dirk } = await pair(t, 70, { knows: ["Ayla", "Vex"] });
  dirk.chat.reply({ spoken_to: ["Dirk"], say: "Hello Vex.", route: "talk", request: "" });
  dirk.runtime.inbox.push(say("Vex", "Dirk, how is your house?"));
  await until(() => dirk.runtime.said.length === 1);
  const offer = await proposes(ayla, "Dirk");
  dirk.chat.reply(reply("refuse", "talk"));
  dirk.runtime.inbox.push(offer);
  await ends("refuse", ayla, dirk);
  dirk.runtime.inbox.push({ username: "Ayla", channel: "chat", message: "as you like", addressed: false });
  await until(() => dirk.runtime.inbox.length === 0);
  assert.equal(dirk.chat.requests.length, 2, "a member of the talk would be heard: Ayla is not one");
});

test("the one asked to move whose best friend is another is not asked, and the proposer is told", async (t) => {
  const board = newBoard();
  board.join("Vex", { bestFriend: () => null });
  const names = ["Ayla", "Dirk", "Vex"];
  const ayla = await resident(t, board, "Ayla", names, { door: AYLA_DOOR, feels: { Dirk: 70 } });
  const dirk = await resident(t, board, "Dirk", names, { door: DIRK_DOOR, feels: { Ayla: 65, Vex: 80 } });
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
  ayla.chat.reply({ spoken_to: ["Tom"], say: "Sure.", route: "talk", request: "", village: { action: "accept" } });
  ayla.runtime.inbox.push(early);
  await until(() => villageEvents(ayla).includes("refused"));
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
    const { runner } = stepRunnerFor(new FakeRuntime(), {}, undefined, undefined, { village: { tellIfPlotsChanged: () => { calls += 1; } } });
    const decision = step === "farm" ? { kind: "step", thought: "", step: { skill: "farm", action: "create" } } as const : { kind: "step", thought: "", step: { skill: "build", structure: "house", size: "small" } } as const;
    const snapshot = await new FakeRuntime().status();
    await runner.recordStep(newWork({ text: "work the land", requester: null, purpose: "farming" }), decision, { label: step, result: { status: "done", detail: "done" }, started: monotonicNow(), actions: [], phases: [], after: null, stalled: null, died: null }, snapshot);
    assert.equal(calls, told);
  });
}

for (const [note, hint] of [["offer", /live together with "Dirk", your best friend/u], ["pending", /move beside "Dirk" as you agreed/u], ["no board", null]] as const) {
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
    if (hint === null) assert.doesNotMatch(asked, /live together with|move beside/u);
    else assert.match(asked, hint);
  });
}
