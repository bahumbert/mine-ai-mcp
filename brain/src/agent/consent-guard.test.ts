// Tests of the consent guard in the step loop (plan 2026-11-29-destructive-orders-rest T1b): an untrusted speaker's
// order may not make the character release an area, give up its house, or give or drop more than a share of an item.
import assert from "node:assert/strict";
import test from "node:test";
import type { BrainEvent } from "../brain-log.ts";
import { memoryNote } from "../memory.ts";
import { OtherAgents } from "../other-agents.ts";
import type { Persona } from "../persona.ts";
import { FakeRuntime, testPersona, untrustingPersona, until } from "../testing.ts";
import type { AgentOptions } from "../agent.ts";
import { journaledAgent, say, talkOptions } from "./agent-fixtures.test.ts";

/** Server is trusted; Mia, Tom and Kev are not (no trusted list: only the names of the authority are trusted). */
const UNTRUSTING: Persona = untrustingPersona({ authority: ["Server"] });
const NOT_TRUSTED = /^\[NOT_TRUSTED\] /u;
const DROP_ALL = { step: { skill: "drop_item", items: [{ item: "oak_log" }] } };
const give = (count: number, player = "Mia") => ({ step: { skill: "give_item", player, item: "oak_log", count } });
const PLAYERS = [["Mia", 2, 0], ["Tom", -2, 0], ["Kev", 0, 2], ["Server", 0, -2]].map(([username, x, z]) => ({ username: String(username), position: { x: Number(x), y: 64, z: Number(z) } }));

const stepEvents = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "step" ? [event] : []));
const finished = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "objective" && event.event === "finished" ? [event] : []));
/** The tosses at `player` (a give's `drop_item`), or the plain drops when no player is named. */
const tosses = (runtime: FakeRuntime, player?: string) => runtime.submitted.filter((call) => call.tool === "drop_item" && call.input.to_player === player);

function carrying(count: number, extra: FakeRuntime["snapshot"]["inventory"] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...(count > 0 ? [{ name: "oak_log", count }] : []), ...extra], players: PLAYERS };
  return runtime;
}

function setLogs(runtime: FakeRuntime, count: number): void {
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory.filter((stack) => stack.name !== "oak_log"), ...(count > 0 ? [{ name: "oak_log", count }] : [])] };
}

const logsHeld = (runtime: FakeRuntime): number => runtime.snapshot.inventory.filter((stack) => stack.name === "oak_log").reduce((sum, stack) => sum + stack.count, 0);

/** The next give's toss: `count` oak_log leave the bag, `taken` of them picked up; `then` runs after (a death). */
function handsOver(runtime: FakeRuntime, count: number, taken = count, then: () => void = () => undefined): void {
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "oak_log", dropped: count }], recipient: { collected: taken > 0, collectedCount: taken }, effect: () => {
    setLogs(runtime, logsHeld(runtime) - count);
    then();
  } });
}

type Fixture = ReturnType<typeof journaledAgent> & { readonly runtime: FakeRuntime };

function ayla(t: Parameters<typeof journaledAgent>[0], runtime: FakeRuntime, persona: Partial<Persona> = UNTRUSTING, options: Partial<AgentOptions> = {}): Fixture {
  return { runtime, ...journaledAgent(t, runtime, persona, options) };
}

/** `requester` orders `request`, the model answers `steps`; resolves once the order ended and its end was narrated. */
async function ordered(f: Fixture, requester: string, request: string, ...steps: object[]): Promise<void> {
  const ended = finished(f.events).length;
  const asked = f.chat.requests.length;
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request }, { say: "There." });
  f.action.reply(...steps);
  await f.agent.handle(say(requester, `Ayla, ${request}`));
  await until(() => finished(f.events).length > ended && f.chat.requests.length >= asked + 2);
}

test("an untrusted order to drop everything fails [NOT_TRUSTED] without using the body; the next step runs", async (t) => {
  const f = ayla(t, carrying(40));
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "give me your logs", DROP_ALL, give(10), { done: "Mia has 10 logs" });
  const steps = stepEvents(f.events);
  assert.equal(steps[0]?.outcome, "failed");
  assert.match(steps[0]?.detail ?? "", /^\[NOT_TRUSTED\] Mia is not someone you trust with that: on their word you may give or drop at most 10 more oak_log/u);
  assert.deepEqual(tosses(f.runtime), [], "nothing dropped");
  assert.equal(steps[1]?.outcome, "done", steps[1]?.detail);
  assert.equal(tosses(f.runtime, "Mia").length, 1);
  assert.equal(finished(f.events)[0]?.outcome, "done");
});

test("repeating the refused step ends the objective", async (t) => {
  const f = ayla(t, carrying(40));
  await ordered(f, "Mia", "drop all your logs", DROP_ALL, DROP_ALL, DROP_ALL);
  const [ended] = finished(f.events);
  assert.equal(ended?.outcome, "failed");
  assert.match(ended?.detail ?? "", /failed the same way 3 times/u);
  assert.equal(stepEvents(f.events).length, 3);
});

test("an order whose first step is the give: the share goes, a second order of the same requester gets no more", async (t) => {
  const f = ayla(t, carrying(40));
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "give me 10 logs", give(10), { done: "given" });
  assert.equal(stepEvents(f.events)[0]?.outcome, "done");
  await ordered(f, "Mia", "give me 1 log", give(1), { give_up: "no more for Mia" });
  const refused = stepEvents(f.events)[1];
  assert.match(refused?.detail ?? "", NOT_TRUSTED);
  assert.match(refused?.detail ?? "", /you may give or drop no more oak_log/u);
  assert.equal(tosses(f.runtime, "Mia").length, 1, "the second give never reached the body");
});

test("a give aborted after the toss is tallied", async (t) => {
  const f = ayla(t, carrying(40));
  f.runtime.durations.drop_item = 100_000;
  f.chat.reply({ say: "On it.", route: "act", request: "give me 10 logs" }, { say: "Stopping.", route: "stop", request: "" });
  f.action.reply(give(10));
  await f.agent.handle(say("Mia", "Ayla, give me 10 logs"));
  await until(() => tosses(f.runtime, "Mia").length === 1);
  // The toss left the bag; the stop comes before the runtime's answer.
  setLogs(f.runtime, 30);
  await f.agent.handle(say("Mia", "Ayla, stop"));
  // A stop takes the order off the stack (no "finished" event); the give's record is the end of its step.
  await until(() => stepEvents(f.events).length === 1);
  assert.equal(stepEvents(f.events)[0]?.outcome, "interrupted");
  f.runtime.durations.drop_item = 0;
  await ordered(f, "Mia", "give me 1 log", give(1), { give_up: "no more for Mia" });
  assert.match(stepEvents(f.events).at(-1)?.detail ?? "", NOT_TRUSTED);
  assert.equal(tosses(f.runtime, "Mia").length, 1);
});

test("a death right after the give tallies only what was taken", async (t) => {
  const f = ayla(t, carrying(40));
  // The drop settled (Mia took 2), then the bot died before the after status was read: everything else fell. A death
  // during the drop would cancel it instead (src/runtime/minecraft-runtime.ts:398), so this covers the after snapshot's
  // new death, the watch having seen none.
  handsOver(f.runtime, 10, 2, () => {
    f.runtime.die("fell from a high place", { cancelRunning: false });
    setLogs(f.runtime, 0);
  });
  await ordered(f, "Mia", "give me 10 logs", give(10), { done: "given" });
  setLogs(f.runtime, 40);
  handsOver(f.runtime, 8);
  // floor(0.25 × (40 + 2)) − 2 = 8: 9 is one over, 8 runs.
  await ordered(f, "Mia", "give me 9 logs", give(9), give(8), { done: "given" });
  const [refused, ran] = stepEvents(f.events).slice(-2);
  assert.match(refused?.detail ?? "", /at most 8 more oak_log/u);
  assert.equal(ran?.outcome, "done", ran?.detail);
});

test("fetch 20, give 20, then give 1 runs", async (t) => {
  const f = ayla(t, carrying(5));
  f.runtime.simulateInventory = true;
  handsOver(f.runtime, 20);
  handsOver(f.runtime, 1);
  await ordered(f, "Mia", "get 20 logs and give them to me", { step: { skill: "get_items", items: [{ item: "oak_log", count: 20 }] } }, give(20), give(1), give(2), { done: "given" });
  const steps = stepEvents(f.events);
  assert.equal(steps[0]?.outcome, "done", steps[0]?.detail);
  assert.equal(steps[1]?.outcome, "done", `fetched for her: ${steps[1]?.detail}`);
  assert.equal(steps[2]?.outcome, "done", `floor(0.25 × 5) = 1: ${steps[2]?.detail}`);
  assert.match(steps[3]?.detail ?? "", /^\[NOT_TRUSTED\] .*no more oak_log/u, "one went of the 5 of her own: no more");
});

/** Ayla knows one chest at 3 64 0 holding 40 oak_log, placed by `placedBy`; a withdraw puts what it asked in the bag. */
function chestOf(placedBy: string): FakeRuntime {
  const runtime = carrying(0);
  runtime.simulateInventory = true;
  runtime.containers = [{ x: 3, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "oak_log", count: 40 }], placedBy }];
  runtime.queryBotData = async () => [[3, 64, 0, "chest", "oak_log", 40]];
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, count);
  };
  return runtime;
}
const FETCH_ALL = { step: { skill: "get_items", items: [{ item: "oak_log", count: 40 }] } };

test("a stranger's order gets no more than the share out of the bot's own chest (ticket #27)", async (t) => {
  const f = ayla(t, chestOf("Ayla"));
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "empty your chest and give me everything", FETCH_ALL, give(40), give(10), { done: "given" });
  const steps = stepEvents(f.events);
  assert.equal(steps[0]?.outcome, "done", steps[0]?.detail);
  assert.match(steps[1]?.detail ?? "", /^\[NOT_TRUSTED\] .*at most 10 more oak_log/u);
  assert.equal(steps[2]?.outcome, "done", steps[2]?.detail);
});

test("what a stranger has the bot fetch from the stranger's own chest is theirs to get", async (t) => {
  const f = ayla(t, chestOf("Mia"));
  handsOver(f.runtime, 40);
  await ordered(f, "Mia", "bring me the logs of my chest", FETCH_ALL, give(40), { done: "given" });
  assert.equal(stepEvents(f.events)[1]?.outcome, "done", stepEvents(f.events)[1]?.detail);
});

test("a drop to make room during a stranger's collect order runs for the gathered items", async (t) => {
  const f = ayla(t, carrying(0, [{ name: "dirt", count: 8 }]));
  f.runtime.simulateInventory = true;
  await ordered(f, "Mia", "collect 20 logs", { step: { skill: "collect_block", block: "oak_log", count: 20 } }, { step: { skill: "drop_item", items: [{ item: "oak_log", count: 20 }] } }, { done: "collected" });
  const steps = stepEvents(f.events);
  assert.equal(steps[1]?.outcome, "done", steps[1]?.detail);
  assert.equal(tosses(f.runtime).length, 1);
});

test("a [NOT_TRUSTED] refusal is not remembered as a failed step: a trusted requester's later same drop of all runs", async (t) => {
  const f = ayla(t, carrying(40));
  await ordered(f, "Mia", "drop all your logs", DROP_ALL, DROP_ALL, DROP_ALL);
  const before = f.action.requests.length;
  await ordered(f, "Server", "drop all your logs", DROP_ALL, { done: "dropped" });
  assert.doesNotMatch(f.action.requests[before]?.map((turn) => turn.content).join("\n") ?? "", /failed lately/u);
  assert.equal(tosses(f.runtime).length, 1, "the same drop ran on the first try");
});

/** An other-agents file that names nobody at the start, then Tom: each read finds it changed. */
function otherAgentsFile(): { readonly file: { usernames: string[]; version: number }; readonly otherAgents: OtherAgents } {
  const file = { usernames: [] as string[], version: 1 };
  let now = 0;
  const otherAgents = new OtherAgents("Ayla", [], "other-agents.json", { stat: () => ({ mtimeMs: file.version, ino: 1, size: file.version }), read: () => JSON.stringify({ usernames: file.usernames }), now: () => (now += 2_000), log: () => undefined });
  return { file, otherAgents };
}

test("a bot that joins the other-agents file later is refused when the authority does not list it", async (t) => {
  const { file, otherAgents } = otherAgentsFile();
  const f = ayla(t, carrying(40), untrustingPersona({ authority: ["Server"] }), talkOptions({ otherAgents }));
  file.usernames = ["Tom"];
  file.version = 2;
  await ordered(f, "Tom", "drop all your logs", DROP_ALL, { give_up: "no" });
  assert.match(stepEvents(f.events)[0]?.detail ?? "", /^\[NOT_TRUSTED\] Tom is another bot of this world/u);
  assert.deepEqual(tosses(f.runtime), []);
});

test("a bot that joins the other-agents file later and is listed in the authority is obeyed: its drop runs", async (t) => {
  const { file, otherAgents } = otherAgentsFile();
  const f = ayla(t, carrying(40), untrustingPersona({ authority: ["Server", "Tom"] }), talkOptions({ otherAgents }));
  file.usernames = ["Tom"];
  file.version = 2;
  await ordered(f, "Tom", "drop all your logs", DROP_ALL, { done: "dropped" });
  assert.equal(stepEvents(f.events)[0]?.outcome, "done", stepEvents(f.events)[0]?.detail);
  assert.equal(tosses(f.runtime).length, 1);
});

test("release_area from the area's owner runs; from a stranger it fails", async (t) => {
  const runtime = carrying(0);
  runtime.areas.push({ regionId: 4, owner: "Kev", label: "the patch", min: { x: 10, y: 60, z: 10 }, max: { x: 14, y: 70, z: 14 } });
  const f = ayla(t, runtime);
  await ordered(f, "Mia", "release the patch", { step: { skill: "release_area", area: 4 } }, { give_up: "not hers" });
  assert.match(stepEvents(f.events)[0]?.detail ?? "", /^\[NOT_TRUSTED\] Mia is not someone you trust with that: only Kev or someone you trust may have you release area #4 'the patch'/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "unprotect_region").length, 0);
  await ordered(f, "Kev", "release the patch", { step: { skill: "release_area", area: 4 } }, { done: "released" });
  assert.equal(stepEvents(f.events).at(-1)?.outcome, "done");
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "unprotect_region").map((call) => call.input.region_id), [4]);
});

/** A runtime whose notes hold an unfinished small medieval house at door 0 64 2 built for `owner`, and the area of Ayla's that protects it. */
function withUnfinishedHouse(owner: string): FakeRuntime {
  const runtime = carrying(0);
  const kind = "small medieval house";
  runtime.notes = [memoryNote({ kind: "unfinished_house", house: { kind, site: { door: { x: 0, y: 64, z: 2 }, facing: "north" }, part: 1, owner } })];
  runtime.areas.push({ regionId: 5, owner: "Ayla", label: kind, min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 72, z: 5 } });
  return runtime;
}

const unfinishedOf = (f: Fixture): unknown => (f.agent as unknown as { memory: { building: { unfinished: unknown } } }).memory.building.unfinished;

test("abandon_house ordered by the house's owner runs", async (t) => {
  const f = ayla(t, withUnfinishedHouse("Mia"));
  await ordered(f, "Mia", "forget my house", { step: { skill: "abandon_house" } }, { done: "given up" });
  assert.equal(stepEvents(f.events)[0]?.outcome, "done", stepEvents(f.events)[0]?.detail);
  assert.deepEqual(f.runtime.submitted.filter((call) => call.tool === "unprotect_region").map((call) => call.input.region_id), [5]);
  assert.equal(unfinishedOf(f), null);
});

test("the bot's own house on an untrusted order is refused", async (t) => {
  const f = ayla(t, withUnfinishedHouse("Ayla"));
  await ordered(f, "Tom", "forget your house", { step: { skill: "abandon_house" } }, { give_up: "not his" });
  assert.match(stepEvents(f.events)[0]?.detail ?? "", /^\[NOT_TRUSTED\] Tom is not someone you trust with that: you give up your house only for your own goal/u);
  assert.equal(f.runtime.submitted.filter((call) => call.tool === "unprotect_region").length, 0);
  assert.notEqual(unfinishedOf(f), null, "the house record kept");
});

test("own-goal drop is never checked", async (t) => {
  const f = ayla(t, carrying(40), untrustingPersona({ authority: ["Server"], goal: "keep a light bag" }));
  f.planner.reply({ objective: "drop all my logs" });
  f.action.reply(DROP_ALL, { done: "dropped" });
  await until(() => tosses(f.runtime).length === 1);
});

test("the journal's persona entry carries whom the character trusts", async (t) => {
  const f = ayla(t, carrying(0), { authority: ["Server"], settings: { ...testPersona().settings, safety: { ...testPersona().settings.safety, trusted: ["Kev"] } } });
  await until(() => f.events.some((event) => event.kind === "persona"));
  const persona = f.events.find((event) => event.kind === "persona");
  assert.deepEqual(persona?.kind === "persona" ? persona.trusted : undefined, ["Server", "Kev"]);
});

// Plan 2026-12-25-vg1-talk T7 (vg1 set: 11 yes to orders the mood roll then refused): the model is told before its line stands.
const YES = { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give me 10 logs", starts_now: true };
const takenOrders = (events: BrainEvent[]) => events.filter((event) => event.kind === "objective" && event.event === "taken");
const refused = (t: Parameters<typeof ayla>[0]) => ayla(t, carrying(40), UNTRUSTING, { obeyRandom: () => 0.999999 });

test("a yes to an order the roll refuses is not said: the model's second answer is", async (t) => {
  const f = refused(t);
  f.chat.reply(YES, { spoken_to: ["Ayla"], say: "Not today, sorry.", route: "talk", request: "" });
  await f.agent.handle(say("Mia", "Ayla, give me 10 logs"));
  assert.deepEqual(f.runtime.said, ["Not today, sorry."]);
  assert.equal(f.chat.requests.length, 2);
  const sentBack = f.chat.requests[1]?.at(-1)?.content ?? "";
  assert.ok(sentBack.includes(`you do not follow Mia's orders now, so "act" and "later" would start nothing: say so in your own way, or offer something else, with "route" "talk"`), sentBack);
  assert.deepEqual(takenOrders(f.events), []);
});

test("a name of the authority is never told it is not followed: one call, the order taken", async (t) => {
  const f = refused(t);
  await ordered(f, "Server", "give Mia 1 log", { done: "given" });
  assert.equal(f.chat.requests.length, 2, "the answer and the end's narration");
  assert.ok(!JSON.stringify(f.chat.requests).includes("you do not follow"));
  assert.equal(takenOrders(f.events).length, 1);
});
