// Tests of chat on a server that carries every line to everyone (no Localized Chat): what is said beyond talk range is not her talk unless it names her.
import assert from "node:assert/strict";
import test from "node:test";
import { beyondTalkRange, FAR_NO_POSITION_MS } from "../conversation/state.ts";
import type { ChatInput } from "../mind.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { agentFor, noChanceTalkSettings, others, say, talk, talkOptions, toAyla } from "./agent-fixtures.test.ts";

const signal = new AbortController().signal;
/** The test persona's talk range without Localized Chat (`conversation.stayingDistance`). */
const RANGE = testPersona().settings.conversation.stayingDistance;
const at = (username: string, x: number) => ({ username, position: { x, y: 64, z: 0 } });

function worldWith(...players: { username: string; position: { x: number; y: number; z: number } | null }[]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, players };
  return runtime;
}

/** The agent with its positions read once, as its conversation look does every 2 s. */
function lookedAgent(t: Parameters<typeof agentFor>[0], runtime: FakeRuntime, persona: Parameters<typeof agentFor>[2] = {}, options: Parameters<typeof agentFor>[3] = {}) {
  const made = agentFor(t, runtime, persona, talkOptions(options));
  const { state } = made.agent as unknown as { state: { lastLook: unknown; onlineNames: readonly string[] } };
  state.lastLook = runtime.snapshot;
  state.onlineNames = runtime.snapshot.players.map((player) => player.username);
  return made;
}

test("beyondTalkRange: past the range or without a position for a while is beyond it; an unknown name or a fresh gap is not", () => {
  const { snapshot } = worldWith(at("Near", RANGE), at("Far", RANGE + 1), { username: "Unseen", position: null });
  const since = new Map([["unseen", 1_000]]);
  const beyond = (name: string, now = 1_000 + FAR_NO_POSITION_MS) => beyondTalkRange(name, snapshot, since, RANGE, now);
  assert.deepEqual([beyond("near"), beyond("far"), beyond("Unseen"), beyond("Unseen", 999 + FAR_NO_POSITION_MS), beyond("Opus")], [false, true, true, false, false]);
  assert.equal(beyondTalkRange("Far", null, since, RANGE, 5_000), false, "no look yet: nothing is known to be far");
});

test("another bot's line from beyond talk range that names a member, not her, is not heard (live t27o: two camps 90 blocks apart answered each other)", async (t) => {
  const runtime = worldWith(at("Vex", 3), at("Bruno", RANGE + 1));
  const { agent, chat } = lookedAgent(t, runtime);
  chat.reply({ ...toAyla, say: "Hello, Vex." }, { ...toAyla, say: "Never said." });
  await agent.handle(say("Vex", "Ayla, hi"));
  await agent.handle(say("Bruno", "Vex, it is a crowd today", false));
  assert.deepEqual([runtime.said, chat.requests.length, agent.conversation?.members], [["Hello, Vex."], 1, ["Ayla", "Vex"]]);
});

test("the same line from within talk range joins the talk, as before", async (t) => {
  const runtime = worldWith(at("Vex", 3), at("Bruno", RANGE));
  const { agent, chat } = lookedAgent(t, runtime);
  chat.reply({ ...toAyla, say: "Hello, Vex." });
  await agent.handle(say("Vex", "Ayla, hi"));
  await agent.handle(say("Bruno", "Vex, it is a crowd today", false));
  assert.deepEqual(agent.conversation?.members, ["Ayla", "Vex", "Bruno"]);
});

test("a line from beyond talk range that names her is answered; the others it names join only when near", async (t) => {
  const runtime = worldWith(at("Vex", RANGE + 1), at("Bruno", RANGE + 1), at("Theo", 4));
  const { agent, chat } = lookedAgent(t, runtime);
  chat.reply({ ...toAyla, say: "I see you." });
  await agent.handle(say("Vex", "Ayla, Bruno and Theo are over there"));
  assert.deepEqual([runtime.said, agent.conversation?.members], [["I see you."], ["Ayla", "Vex", "Theo"]]);
});

// Words carry to a bot of this brain at any distance, so its line in a talk with me is no far talk about someone else.
for (const [blocks, others6] of [[30, true], [200, true], [200, false]] as const) {
  test(`a bot member ${blocks} blocks away, ${others6 ? "six lines of other bots between" : "no line between"}: its line naming nobody is answered`, async (t) => {
    const runtime = worldWith(at("Vex", blocks), at("Bruno", 300), at("Theo", 310));
    const { agent, chat } = lookedAgent(t, runtime, { settings: noChanceTalkSettings() }, { otherAgents: others("Vex", "Bruno", "Theo") });
    chat.reply({ ...toAyla, say: "Iron? What would you give, Vex?" }, { ...toAyla, say: "Deal." });
    await agent.handle(say("Vex", "Ayla, do you have iron?"));
    for (let i = 0; others6 && i < 3; i += 1) {
      await agent.handle(say("Bruno", `Theo, nice wall ${i}`, false));
      await agent.handle(say("Theo", `Bruno, thanks ${i}`, false));
    }
    assert.equal(agent.conversation?.members.includes("Vex"), true, "still in the talk");
    await agent.handle(say("Vex", "I can give 5 oak logs for it.", false));
    assert.deepEqual([chat.requests.length, runtime.said.length], [2, 2]);
  });
}

test("the chat tier is told that a line came from beyond talk range; a whisper never does", async (t) => {
  const seen: (boolean | undefined)[] = [];
  const mind = scriptedMind().mind;
  mind.chat = async (input) => { seen.push(input.beyondTalk); return { route: "ignore", say: "", request: "" }; };
  const read = async (distance: number, line: ChatInput["message"] = say("Steve", "hello", false)) => {
    const { agent } = agentFor(t, worldWith(at("Steve", distance)), {}, { mind });
    await agent.handle(line);
  };
  await read(RANGE);
  await read(RANGE + 1);
  await read(RANGE + 1, { ...say("Steve", "hello", false), channel: "whisper" });
  assert.deepEqual(seen, [undefined, true, undefined]);
});

/** Steve and Ayla spoke a moment ago; his new line names nobody unless it says so. */
function followUp(message: string, extra: Partial<ChatInput> = {}): ChatInput {
  const { snapshot } = worldWith(at("Steve", RANGE + 1), at("Bruno", 90));
  return {
    persona: testPersona(), message: { username: "Steve", channel: "chat", message, addressed: false }, snapshot, activity: "idle", places: [], areas: [],
    history: [{ speaker: "Steve", text: "Ayla, how many torches?", to: ["Ayla"] }, { speaker: "Ayla", text: "Sixteen.", to: ["Steve"] }], ...extra,
  };
}
const comes = { spoken_to: ["Ayla"], asks: "come", type: "request", say: "Coming.", starts_now: true, route: "act", place: "speaker", request: "come here" };
const talkedTo = { name: "Bruno", secondsAgo: 20 };

for (const [name, input, route] of [
  ["far, after the speaker named another: not hers (live t27o: Lena set off from 90 blocks away)", followUp("come here please", { talkedTo, beyondTalk: true }), "ignore"],
  ["near, after the speaker named another: the model's reading stands", followUp("come here please", { talkedTo }), "act"],
  ["far, going on with her: still hers", followUp("come here please", { beyondTalk: true }), "act"],
] as const) {
  test(`a follow-up naming nobody, ${name}`, async () => {
    const { chat, mind } = scriptedMind();
    chat.reply(comes, comes);
    assert.equal((await mind.chat(input, signal)).route, route);
  });
}

test("a far line about someone else is left alone without a model call; a near one is read", async () => {
  const far = scriptedMind();
  assert.equal((await far.mind.chat(followUp("I think Bruno is a good miner", { beyondTalk: true }), signal)).route, "ignore");
  assert.equal(far.chat.requests.length, 0);
  const near = scriptedMind();
  near.chat.reply(talk("He is."));
  assert.equal((await near.mind.chat(followUp("I think Bruno is a good miner"), signal)).say, "He is.");
});

test("a far greeting to everyone, after the speaker named another, is answered by the nearest bot only; a far question to everyone by each", async () => {
  const everyone = { spoken_to: ["everyone"], say: "Hello.", route: "talk", request: "" };
  const greeted = async (claim: boolean, asks: string) => {
    const { chat, mind } = scriptedMind();
    chat.reply({ ...everyone, asks });
    return (await mind.chat(followUp("hello everyone", { talkedTo, beyondTalk: true, claimEveryoneLine: () => claim }), signal)).say;
  };
  assert.deepEqual([await greeted(true, ""), await greeted(false, ""), await greeted(false, "bread")], ["Hello.", "", "Hello."]);
});
