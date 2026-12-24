// Tests of the consent guard in the step loop (plan 2026-11-29-destructive-orders-rest T1b): an untrusted speaker's
// order may not make the character release an area, give up its house, or give or drop more than a share of an item.
import assert from "node:assert/strict";
import test from "node:test";
import { pickUpItemsResultSchema } from "#src/actions/pick-up-items/contract.js";
import type { BrainEvent } from "../brain-log.ts";
import { memoryNote } from "../memory.ts";
import { OtherAgents } from "../other-agents.ts";
import type { Persona } from "../persona.ts";
import { TradeBoard } from "../relations/board.ts";
import { newRelation } from "../relations/record.ts";
import { snapshotWith } from "../prompt-fixtures.ts";
import type { StockEvent } from "../stock-log.ts";
import { FakeRuntime, testPersona, untrustingPersona, until } from "../testing.ts";
import type { AgentOptions } from "../agent.ts";
import { answersTo, clockUntil, journaledAgent, onClock, others, restingAgent, say, talkOptions } from "./agent-fixtures.test.ts";
import { PREFS, THEO_OFFER } from "./trade-fixtures.test.ts";
import { newWork, noteStepEnd } from "./work.ts";

/** Server is trusted; Mia, Tom and Kev are not (no trusted list: only the names of the authority are trusted). */
const UNTRUSTING: Persona = untrustingPersona({ authority: ["Server"] });
/** The same untrusting persona, with the default opinion of a stranger (the rating before any record) set to `defaultOpinion`. */
function strangerRated(defaultOpinion: number, relations = true): Persona {
  const base = testPersona({ authority: ["Server"] });
  return untrustingPersona({ authority: ["Server"], settings: { ...base.settings, relations: { ...base.settings.relations, enabled: relations, temperament: { ...base.settings.relations.temperament, defaultOpinion } } } });
}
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
  // Rated 60 (a friend): a quarter of the 40 logs is 10, so dropping all of them is refused and the 10 runs.
  const f = ayla(t, carrying(40), strangerRated(60), { obeyRandom: () => 0 });
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "give me your logs", DROP_ALL, give(10), { done: "Mia has 10 logs" });
  const steps = stepEvents(f.events);
  assert.equal(steps[0]?.outcome, "failed");
  assert.match(steps[0]?.detail ?? "", /^\[NOT_TRUSTED\] Mia may not take that much of your stock \(you rate them 60\): on their word you may give or drop at most 10 more oak_log/u);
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
  // Rated 62: the second order is judged at 60, where the share is 10, so only the tally of the first give refuses it.
  const f = ayla(t, carrying(40), strangerRated(62), { obeyRandom: () => 0 });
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
  // Rated 62, as the test above: the second order is judged at 60, so only the tally of the aborted give refuses it.
  const f = ayla(t, carrying(40), strangerRated(62), { obeyRandom: () => 0 });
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
  // Rated 63: the first give is judged at 63 (a share of 10 of 40). The order's cost (-2) and the stock it left (2 of 40: -1)
  // leave Mia at 60 for the second, judged at 60 (a quarter of the 42). At 58 she is below the friend band and nothing more
  // is shared (spec 2026-12-23 section 9).
  const f = ayla(t, carrying(40), strangerRated(63), { obeyRandom: () => 0 });
  // The drop settled (Mia took 2), then the bot died before the after status was read: everything else fell. A death
  // during the drop would cancel it instead (src/runtime/minecraft-runtime.ts:398), so this covers the after snapshot's
  // new death, the watch having seen none.
  handsOver(f.runtime, 10, 2, () => {
    f.runtime.die("fell from a high place", { cancelRunning: false });
    setLogs(f.runtime, 0);
  });
  await ordered(f, "Mia", "give me 10 logs", give(10), { done: "given" });
  // The 2 that left are the stock given: a share of 2 of 40 costs -1 (the death clears the levels, not the stock it set aside).
  await until(() => stockRows(f.events).length === 1);
  assert.deepEqual(stockRows(f.events).map((event) => [event.partner, event.delta, event.why]), [["Mia", -1, "you gave 2 oak_log"]]);
  setLogs(f.runtime, 40);
  handsOver(f.runtime, 8);
  // floor(0.25 × (40 + 2)) − 2 = 8: 9 is one over, 8 runs.
  await ordered(f, "Mia", "give me 9 logs", give(9), give(8), { done: "given" });
  const [refused, ran] = stepEvents(f.events).slice(-2);
  assert.match(refused?.detail ?? "", /at most 8 more oak_log/u);
  assert.equal(ran?.outcome, "done", ran?.detail);
});

test("an order costs its requester before the next one is judged: a friend at 60 gives 5 logs, their next give is judged at 56", async (t) => {
  // The first give is judged at 60 (its own cost of -2 is not counted against it); the order's cost and the stock it gave (5 of 20: -2)
  // land on Mia's score, so the next give reads 56 (58 with the order's cost not counted against it).
  const f = ayla(t, carrying(20), strangerRated(60), { obeyRandom: () => 0 });
  handsOver(f.runtime, 5);
  await ordered(f, "Mia", "give me 5 logs", give(5), { done: "given" });
  assert.equal(stepEvents(f.events)[0]?.outcome, "done", stepEvents(f.events)[0]?.detail);
  const costs = (): number[] => f.events.flatMap((event) => (event.kind === "relation" && event.partner === "Mia" && event.scoreKind === "order_followed" ? [event.score] : []));
  await until(() => costs().includes(58));
  await until(() => stockRows(f.events).length === 1);
  await ordered(f, "Mia", "give me 5 more logs", give(5), { give_up: "no more for Mia" });
  const refused = stepEvents(f.events).at(-1);
  assert.match(refused?.detail ?? "", /^\[NOT_TRUSTED\] Mia may not take that much of your stock \(you rate them 56\)/u);
  assert.equal(tosses(f.runtime, "Mia").length, 1, "the second give never reached the body");
});

test("fetch 20, give 20, then give 1 runs", async (t) => {
  const f = ayla(t, carrying(5), strangerRated(60), { obeyRandom: () => 0 });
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

// A stock refusal is the requester's only news of the order (spec 2026-12-23-relation-score-range-a2 Task 8): a work reply's
// "say" is spoken once, and the order ends with no narration after it.
const LINE = "Not for free. A trade?";

test("a refused give ended by give_up with a say: the requester hears the line once, the chat model is asked once, the next work call holds the refusal", async (t) => {
  const f = ayla(t, carrying(40), strangerRated(0), { obeyRandom: () => 0 });
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give me 10 logs" });
  f.action.reply(give(10), { give_up: "no", say: LINE });
  await f.agent.handle(say("Mia", "Ayla, give me 10 logs"));
  await until(() => f.runtime.said.includes(LINE) && finished(f.events).length === 1);
  assert.equal(f.runtime.said.filter((line) => line === LINE).length, 1, "said once");
  assert.equal(f.chat.requests.length, 1, "the chat model is asked for the order's ack only: no narration");
  assert.match(JSON.stringify(f.action.requests[1]), /Mia does not see this/u, "the second work request holds the whole refusal");
});

test("an order ended with no narration after a said line: the next order of the same requester runs", async (t) => {
  const f = ayla(t, carrying(40), strangerRated(0), { obeyRandom: () => 0 });
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give me 10 logs" });
  f.action.reply(give(10), { give_up: "no", say: LINE });
  await f.agent.handle(say("Mia", "Ayla, give me 10 logs"));
  await until(() => f.runtime.said.includes(LINE) && finished(f.events).length === 1);
  await ordered(f, "Mia", "walk over here", { thought: "Walk over.", step: { skill: "go_to", x: 2, y: 64, z: 0 } }, { done: "walked over" });
  assert.equal(finished(f.events)[1]?.outcome, "done", "the second order ends done");
  assert.equal(stepEvents(f.events).at(-1)?.outcome, "done", stepEvents(f.events).at(-1)?.detail ?? "");
  assert.equal(f.runtime.said.filter((line) => line === LINE).length, 1, "the first order's line is still said once");
});

test("a refused give ended by done with a say: said once, no narration", async (t) => {
  const f = ayla(t, carrying(40), strangerRated(0), { obeyRandom: () => 0 });
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give me 10 logs" });
  f.action.reply(give(10), { done: "no logs given", say: LINE });
  await f.agent.handle(say("Mia", "Ayla, give me 10 logs"));
  await until(() => f.runtime.said.includes(LINE) && finished(f.events).length === 1);
  assert.equal(f.runtime.said.filter((line) => line === LINE).length, 1, "said once");
  assert.equal(f.chat.requests.length, 1, "no narration of the done");
  assert.equal(finished(f.events)[0]?.outcome, "done");
});

test("a say on a step after a refused give is said, and that step runs", async (t) => {
  const f = ayla(t, carrying(40), strangerRated(0), { obeyRandom: () => 0 });
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give me 10 logs" }, { say: "There.", route: "talk" });
  f.action.reply(give(10), { thought: "Walk off.", step: { skill: "go_to", x: 2, y: 64, z: 0 }, say: LINE }, { done: "walked" });
  await f.agent.handle(say("Mia", "Ayla, give me 10 logs"));
  await until(() => finished(f.events).length === 1);
  assert.equal(f.runtime.said.filter((line) => line === LINE).length, 1, "said once");
  assert.equal(stepEvents(f.events)[1]?.outcome, "done", stepEvents(f.events)[1]?.detail);
});

test("a say on the step that meets the step cap is said, and no narration follows", async (t) => {
  const persona = strangerRated(0);
  const f = ayla(t, carrying(40), { ...persona, settings: { ...persona.settings, maxStepsPerObjective: 1 } }, { obeyRandom: () => 0 });
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give me 10 logs" });
  f.action.reply(give(10), { thought: "Walk off.", step: { skill: "go_to", x: 2, y: 64, z: 0 }, say: LINE });
  await f.agent.handle(say("Mia", "Ayla, give me 10 logs"));
  await until(() => f.runtime.said.includes(LINE) && finished(f.events).length === 1);
  assert.equal(finished(f.events)[0]?.outcome, "failed");
  assert.match(finished(f.events)[0]?.detail ?? "", /still not done after 1 steps/u);
  assert.equal(f.runtime.said.filter((line) => line === LINE).length, 1, "said once");
  assert.equal(f.chat.requests.length, 1, "the step-cap end is not narrated again");
});

test("a say on a first answer is not said", async (t) => {
  const f = ayla(t, carrying(40), strangerRated(0), { obeyRandom: () => 0 });
  await ordered(f, "Mia", "give me 10 logs", { thought: "Too soon.", step: give(10).step, say: "Too early." }, { give_up: "no" });
  assert.equal(f.runtime.said.includes("Too early."), false);
  assert.equal(stepEvents(f.events)[0]?.outcome, "failed");
});

test("three refused gives with no say: the narration's request holds no 'does not see this'", async (t) => {
  const f = ayla(t, carrying(40), strangerRated(0), { obeyRandom: () => 0 });
  await ordered(f, "Mia", "give me 10 logs", give(10), give(10), give(10));
  const narration = JSON.stringify(f.chat.requests[1]);
  assert.match(narration, /failed the same way 3 times/u);
  assert.doesNotMatch(narration, /does not see this/u, "the narration is the line the requester sees: no hint");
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
  assert.match(stepEvents(f.events)[0]?.detail ?? "", /^\[NOT_TRUSTED\] you do not trust Mia enough for that \(you rate them 0\): only Kev or someone you trust may have you release area #4 'the patch'/u);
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
  assert.match(stepEvents(f.events)[0]?.detail ?? "", /^\[NOT_TRUSTED\] you do not trust Tom enough for that \(you rate them 0\): you give up your house only for your own goal/u);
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

// With relations on, a stranger the character first rates as a friend (60) may have a quarter of what it carries dropped; with relations
// off the first impression is still the rating.
test("a stranger the character first rates as a friend (60) may have a quarter of what it carries dropped, relations on or off", async (t) => {
  for (const relations of [true, false]) {
    // The obey roll is pinned: at 60 the chance of an order taken is 88 %, so an unpinned roll would flake.
    const f = ayla(t, carrying(40), strangerRated(60, relations), { obeyRandom: () => 0 });
    await ordered(f, "Mia", "drop some of your logs", give(11), give(10), { done: "dropped" });
    assert.equal(stepEvents(f.events)[0]?.outcome, "failed", `relations ${relations}: 11 of 40 is over a quarter`);
    assert.equal(stepEvents(f.events)[1]?.outcome, "done", `relations ${relations}: ${stepEvents(f.events)[1]?.detail}`);
    assert.equal(tosses(f.runtime, "Mia").length, 1, `relations ${relations}`);
  }
});

test("a stranger's order to fetch 10 logs hands over all 10, none of the 5 of her own", async (t) => {
  const f = ayla(t, carrying(5), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "get 10 logs and give them to me", { step: { skill: "get_items", items: [{ item: "oak_log", count: 10 }] } }, give(10), give(1), { done: "given" });
  const steps = stepEvents(f.events);
  assert.equal(steps[1]?.outcome, "done", `the fetched 10 go: ${steps[1]?.detail}`);
  assert.match(steps[2]?.detail ?? "", /^\[NOT_TRUSTED\] Mia may not take that much of your stock .*no more oak_log/u, "none of the 5 of her own");
});

// Stock from chests and old piles (plan 2026-12-23-relation-score-range-a2 Task 4): what a get_items or a recover_items brings is stock; what is fetched is not.
const GET20 = { step: { skill: "get_items", items: [{ item: "oak_log", count: 20 }] } };
/** A chest of `count` oak_log in reach: the any-chest read answers one row, and a withdraw puts what it asks in the bag (as get-items-chests.test.ts). */
function chestOf(runtime: FakeRuntime, count: number): void {
  runtime.queryBotData = async (sql) => {
    runtime.queries.push(sql);
    return sql.includes("observed_container_items") ? [[10, 64, 0, "chest", "oak_log", count]] : [];
  };
  runtime.succeedEffects.use_container = (input) => {
    if (input.operation !== "withdraw") return;
    for (const { item_name: item, count: asked } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, asked);
  };
}
/** A pickup receipt of `count` of one item (contract.ts; the fields recover_items reads). */
/** `observedAt` is the death id of the pile the receipt visited (FakeRuntime's `death-N`). */
const pickupOf = (item: string, count: number, observedAt = "death-1") => pickUpItemsResultSchema.parse({ status: "succeeded", pickup: { item: null, center: { x: 10, y: 64, z: 20 }, radius: 16, observed: 1, collected: 1, gainedByItem: { [item]: count }, emptySlots: 34,
  sightings: [{ id: 1, item, observedCount: count, position: { x: 10, y: 64, z: 20 }, outcome: "collected", takenBy: null }],
  recovery: { dimension: "overworld", position: { x: 10, y: 64, z: 20 }, observedAt, cause: null, wallAgeMs: 1_000 } } });

test("stranger, chest 20: get_items 20 is stock, so give 20 fails no more oak_log and says it came out of the chests", async (t) => {
  const f = ayla(t, carrying(0), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  chestOf(f.runtime, 20);
  await ordered(f, "Mia", "get 20 logs and give them to me", GET20, give(20), { give_up: "no" });
  const steps = stepEvents(f.events);
  assert.equal(steps[0]?.outcome, "done", steps[0]?.detail);
  assert.equal(steps[1]?.outcome, "failed");
  assert.match(steps[1]?.detail ?? "", /^\[NOT_TRUSTED\] .*no more oak_log .*20 of your oak_log came out of your chests or an old pile of yours: collect_block and hunt take from the world, get_items empties your chests and uses what you carry first\./u);
  assert.deepEqual(tosses(f.runtime), []);
});

test("friend rated 100, chest 20: get_items 20, give 10 runs, give 1 fails", async (t) => {
  const f = ayla(t, carrying(0), strangerRated(100), { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  chestOf(f.runtime, 20);
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "get 20 logs and give 10 to me", GET20, give(10), give(1), { give_up: "no" });
  const steps = stepEvents(f.events);
  assert.equal(steps[1]?.outcome, "done", steps[1]?.detail);
  assert.equal(steps[2]?.outcome, "failed");
  assert.match(steps[2]?.detail ?? "", NOT_TRUSTED);
});

test("stranger, chest 5 and 15 more collected: give 16 fails at most 15 more, give 15 runs", async (t) => {
  const f = ayla(t, carrying(0), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  chestOf(f.runtime, 5);
  handsOver(f.runtime, 15);
  await ordered(f, "Mia", "get 20 logs and give them to me", GET20, give(16), give(15), { done: "given" });
  const steps = stepEvents(f.events);
  assert.equal(steps[1]?.outcome, "failed");
  assert.match(steps[1]?.detail ?? "", /at most 15 more oak_log/u);
  assert.equal(steps[2]?.outcome, "done", steps[2]?.detail);
});

test("Server's same order as the stranger's chest 20 gives all 20", async (t) => {
  const f = ayla(t, carrying(0), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  chestOf(f.runtime, 20);
  handsOver(f.runtime, 20);
  await ordered(f, "Server", "get 20 logs and give them to me", GET20, give(20, "Server"), { done: "given" });
  assert.equal(stepEvents(f.events)[1]?.outcome, "done", stepEvents(f.events)[1]?.detail);
});

test("a death before the order, recover_items of 20: give 1 fails no more oak_log", async (t) => {
  const runtime = carrying(0);
  runtime.die("zombie");
  runtime.simulateInventory = true;
  const f = ayla(t, runtime, UNTRUSTING, { obeyRandom: () => 0 });
  runtime.succeedNext.pick_up_items = { result: pickupOf("oak_log", 20), effect: () => runtime.addItem("oak_log", 20) };
  await ordered(f, "Mia", "bring back your things and give me one log", { step: { skill: "recover_items" } }, give(1), { give_up: "no" });
  const steps = stepEvents(f.events);
  assert.equal(steps[0]?.outcome, "done", steps[0]?.detail);
  assert.equal(steps[1]?.outcome, "failed");
  assert.match(steps[1]?.detail ?? "", /^\[NOT_TRUSTED\] .*no more oak_log/u);
});

test("20 collected for the order, a death that drops them, then recover_items of the same death: give 20 runs", async (t) => {
  const runtime = carrying(0);
  runtime.simulateInventory = true;
  const f = ayla(t, runtime, UNTRUSTING, { obeyRandom: () => 0 });
  // The collect's 20 are carried until the death, which drops them; the recovery brings them back.
  runtime.succeedEffects.collect_block = () => {
    runtime.addItem("oak_log", 20);
    runtime.die("zombie", { cancelRunning: false });
    runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  };
  runtime.succeedNext.pick_up_items = { result: pickupOf("oak_log", 20), effect: () => runtime.addItem("oak_log", 20) };
  handsOver(runtime, 20);
  await ordered(f, "Mia", "collect 20 logs, and give them to me", { step: { skill: "collect_block", block: "oak_log", count: 20 } }, { step: { skill: "recover_items" } }, give(20), { done: "given" });
  const steps = stepEvents(f.events);
  assert.equal(steps[1]?.outcome, "done", steps[1]?.detail);
  assert.equal(steps[2]?.outcome, "done", steps[2]?.detail);
});

test("two deaths, the first pile holds fetched items and the second the bot's chest stock: recover_items brings back the FIRST pile, and give 20 runs (the chest stock died with the second)", async (t) => {
  const runtime = carrying(0);
  runtime.simulateInventory = true;
  const f = ayla(t, runtime, UNTRUSTING, { obeyRandom: () => 0 });
  chestOf(runtime, 20);
  // The first collect carries 20 fetched from the world and the death after it drops them (death-1). The chest's 20 are the
  // bot's stock; the second collect's death drops them (death-2). The recovery walks to death-1's pile, the fetched 20.
  let collects = 0;
  runtime.succeedEffects.collect_block = () => {
    collects += 1;
    if (collects === 1) runtime.addItem("oak_log", 20);
    runtime.die("zombie", { cancelRunning: false });
    runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  };
  runtime.succeedNext.pick_up_items = { result: pickupOf("oak_log", 20, "death-1"), effect: () => runtime.addItem("oak_log", 20) };
  await ordered(f, "Mia", "collect 20 logs, get 20 from a chest, collect 1 more, bring back your things, and give me 20 logs",
    { step: { skill: "collect_block", block: "oak_log", count: 20 } }, GET20, { step: { skill: "collect_block", block: "oak_log", count: 1 } }, { step: { skill: "recover_items" } }, give(20), { give_up: "no" });
  const steps = stepEvents(f.events);
  // The bag's 20 are the fetched ones of death-1: gained, not stock. A receipt tagged with the last death (death-2) would set
  // the chest's 20 aside and refuse this give: that is the red for the receipt-tag fix.
  assert.equal(steps[3]?.outcome, "done", steps[3]?.detail);
  assert.equal(steps[4]?.outcome, "done", steps[4]?.detail);
  assert.deepEqual(tosses(runtime), []);
});

test("stranger, chest 74: get_items 20, give 20 fails, collect_block 20, give 20 runs", async (t) => {
  const f = ayla(t, carrying(0), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  chestOf(f.runtime, 74);
  handsOver(f.runtime, 20);
  await ordered(f, "Mia", "get 20 logs, collect 20 more, and give them to me", GET20, give(20), { step: { skill: "collect_block", block: "oak_log", count: 20 } }, give(20), { done: "given" });
  const steps = stepEvents(f.events);
  assert.equal(steps[1]?.outcome, "failed");
  assert.match(steps[1]?.detail ?? "", /no more oak_log/u);
  assert.equal(steps[3]?.outcome, "done", steps[3]?.detail);
});

test("40 oak_log held at the order's start, a death that loses them, 10 collected after it: give 10 runs", async (t) => {
  const f = ayla(t, carrying(40), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  f.runtime.succeedEffects.collect_block = () => {
    f.runtime.die("zombie", { cancelRunning: false });
    f.runtime.snapshot = { ...f.runtime.snapshot, inventory: [{ name: "oak_log", count: 10 }] };
  };
  handsOver(f.runtime, 10);
  await ordered(f, "Mia", "collect 10 logs and give them to me", { step: { skill: "collect_block", block: "oak_log", count: 10 } }, give(10), { done: "given" });
  assert.equal(stepEvents(f.events)[1]?.outcome, "done", stepEvents(f.events)[1]?.detail);
});

test("a stranger's collect is set aside while another order takes 5 from a chest; when the first order resumes its give of 5 fails no more oak_log, named as from the chest", async (t) => {
  const f = ayla(t, carrying(0), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  chestOf(f.runtime, 5);
  f.runtime.durations.collect_block = 100_000;
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give me 5 logs" });
  f.action.reply({ step: { skill: "collect_block", block: "oak_log", count: 5 } });
  void f.agent.handle(say("Mia", "Ayla, give me 5 logs"));
  await until(() => f.runtime.submitted.some((call) => call.tool === "collect_block"));
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "get 5 logs" }, { say: "There." });
  f.action.reply({ step: { skill: "get_items", items: [{ item: "oak_log", count: 5 }] } }, { done: "fetched" }, give(5), { done: "given" });
  await f.agent.handle(say("Tom", "Ayla, get 5 logs"));
  await until(() => finished(f.events).length >= 2);
  // The step event names the step by its text ("give 5 oak_log to Mia"), so the give is found by its text. Mia's order
  // resumes after Tom's, and the give of 5 it asks for is the only give of the run.
  const gives = stepEvents(f.events).filter((event) => event.step.startsWith("give "));
  assert.equal(gives.length, 1, "one give of the run");
  assert.equal(gives[0]?.requester, "Mia");
  assert.equal(gives[0]?.outcome, "failed", gives[0]?.detail ?? "no detail");
  assert.match(gives[0]?.detail ?? "", /no more oak_log .*came out of your chests or an old pile of yours/u);
});

test("a stored record's score wins over the first impression: a record at -50 gives nothing, though the first impression is 60", async (t) => {
  const runtime = carrying(40);
  // A record's time is wall time (the book's clock): stamped now, so no drift moves the -50 before the read. At -50 the
  // obey chance is 12 %, so the roll is pinned to take the order; at -100 the chance is 0 and the order never reaches the guard.
  runtime.notes = [memoryNote({ kind: "relation", relation: newRelation("Mia", Date.now(), -50) })];
  const f = ayla(t, runtime, strangerRated(60), { obeyRandom: () => 0 });
  await ordered(f, "Mia", "drop all your logs", DROP_ALL, { give_up: "no" });
  assert.match(stepEvents(f.events)[0]?.detail ?? "", /^\[NOT_TRUSTED\] Mia may not take that much of your stock \(you rate them -50\): on their word you may give or drop no more oak_log/u);
  assert.deepEqual(tosses(f.runtime), []);
});

test("logs that arrive between two of a stranger's steps are not her gain: after Tom's collect of 5 her give of 5 fails no more oak_log", async (t) => {
  const f = ayla(t, carrying(0), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  f.runtime.durations.navigate = 100_000;
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "walk over and give me 5 logs" });
  f.action.reply({ thought: "Walk over.", step: { skill: "go_to", x: 2, y: 64, z: 0 } });
  void f.agent.handle(say("Mia", "Ayla, walk over and give me 5 logs"));
  await until(() => f.runtime.submitted.some((call) => call.tool === "navigate"));
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 logs" }, { say: "There." });
  f.action.reply({ step: { skill: "collect_block", block: "oak_log", count: 5 } }, { done: "collected" }, give(5), { done: "given" });
  await f.agent.handle(say("Tom", "Ayla, collect 5 logs"));
  await until(() => finished(f.events).length >= 2);
  const gives = stepEvents(f.events).filter((event) => event.step.startsWith("give "));
  assert.equal(gives.length, 1, "one give of the run");
  assert.equal(gives[0]?.requester, "Mia");
  assert.equal(gives[0]?.outcome, "failed", gives[0]?.detail ?? "no detail");
  assert.match(gives[0]?.detail ?? "", /no more oak_log/u);
  assert.deepEqual(tosses(f.runtime), []);
});

test("after Tom's collect of 5 a stranger's own collect of 5 is her gain: her give of 5 runs", async (t) => {
  const f = ayla(t, carrying(0), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  f.runtime.durations.navigate = 100_000;
  handsOver(f.runtime, 5);
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "walk over, collect 5 logs and give them to me" });
  f.action.reply({ thought: "Walk over.", step: { skill: "go_to", x: 2, y: 64, z: 0 } });
  void f.agent.handle(say("Mia", "Ayla, walk over, collect 5 logs and give them to me"));
  await until(() => f.runtime.submitted.some((call) => call.tool === "navigate"));
  // The give walks to Mia first (a navigate): it must not share the set-aside walk's long duration.
  f.runtime.durations.navigate = 0;
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 logs" }, { say: "There." });
  f.action.reply({ step: { skill: "collect_block", block: "oak_log", count: 5 } }, { done: "collected" }, { step: { skill: "collect_block", block: "oak_log", count: 5 } }, give(5), { done: "given" });
  await f.agent.handle(say("Tom", "Ayla, collect 5 logs"));
  await until(() => finished(f.events).length >= 2);
  const gives = stepEvents(f.events).filter((event) => event.step.startsWith("give "));
  assert.equal(gives.length, 1, "one give of the run");
  assert.equal(gives[0]?.requester, "Mia");
  assert.equal(gives[0]?.outcome, "done", gives[0]?.detail ?? "no detail");
  assert.deepEqual(tosses(f.runtime, "Mia").length, 1);
});

test("10 logs held by a stranger, her order set aside, another order's step dies and 5 logs arrive after it: her give of 5 fails no more oak_log", async (t) => {
  const f = ayla(t, carrying(10), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  f.runtime.durations.navigate = 100_000;
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "walk over and give me 5 logs" });
  f.action.reply({ thought: "Walk over.", step: { skill: "go_to", x: 2, y: 64, z: 0 } });
  void f.agent.handle(say("Mia", "Ayla, walk over and give me 5 logs"));
  await until(() => f.runtime.submitted.some((call) => call.tool === "navigate"));
  // The other order's collect dies (the bag of 10 is lost), then 5 logs arrive: they are not Mia's stock.
  f.runtime.succeedEffects.collect_block = () => {
    f.runtime.die("zombie", { cancelRunning: false });
    f.runtime.snapshot = { ...f.runtime.snapshot, inventory: [] };
    f.runtime.addItem("oak_log", 5);
  };
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 logs" }, { say: "There." });
  f.action.reply({ step: { skill: "collect_block", block: "oak_log", count: 5 } }, { done: "collected" }, give(5), { done: "given" });
  await f.agent.handle(say("Tom", "Ayla, collect 5 logs"));
  await until(() => finished(f.events).length >= 2);
  const gives = stepEvents(f.events).filter((event) => event.step.startsWith("give "));
  assert.equal(gives.length, 1, "one give of the run");
  assert.equal(gives[0]?.requester, "Mia");
  assert.equal(gives[0]?.outcome, "failed", gives[0]?.detail ?? "no detail");
  assert.match(gives[0]?.detail ?? "", /no more oak_log/u);
  assert.deepEqual(tosses(f.runtime), []);
});

test("a death during a step drops what arrived before it: the step's own bag after it is her gain, not arrived", () => {
  const work = newWork({ text: "collect 5 logs", requester: "Mia", purpose: null });
  work.seen = { totals: new Map([["oak_log", 0]]), mark: 0 };
  work.arrived.set("oak_log", 5);
  const stock: StockEvent[] = [{ kind: "died", deathAt: undefined }];
  noteStepEnd(work, "collected 5 oak_log", snapshotWith([{ name: "oak_log", count: 5 }]), stock);
  assert.equal(work.arrived.get("oak_log") ?? 0, 0);
  assert.equal(work.seen?.mark, 1);
});

test("a stranger's collect set aside part way keeps what it brought: after it resumes her give of 3 runs", async (t) => {
  const f = ayla(t, carrying(0), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  f.runtime.durations.collect_block = 100_000;
  handsOver(f.runtime, 3);
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give me 3 logs" });
  f.action.reply({ step: { skill: "collect_block", block: "oak_log", count: 3 } });
  void f.agent.handle(say("Mia", "Ayla, give me 3 logs"));
  await until(() => f.runtime.submitted.some((call) => call.tool === "collect_block"));
  // The collect brings 3 while it runs; then another order takes the step's place.
  setLogs(f.runtime, 3);
  f.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "walk over" }, { say: "There." });
  f.action.reply({ thought: "Walk over.", step: { skill: "go_to", x: 2, y: 64, z: 0 } }, { done: "walked" }, give(3), { done: "given" });
  await f.agent.handle(say("Tom", "Ayla, walk over"));
  await until(() => finished(f.events).length >= 2);
  const gives = stepEvents(f.events).filter((event) => event.step.startsWith("give "));
  assert.equal(gives[0]?.outcome, "done", gives[0]?.detail ?? "no detail");
});

// What an order crafts from stock is stock (plan 2026-12-23-relation-score-range-a3 Task 6): planks made from the bot's own logs
// are stock to a stranger; planks made from logs the order fetched are the order's own work and go at the share.
const TABLE = [{ name: "crafting_table", count: 1 }];
const CRAFT12 = { step: { skill: "craft_item", item: "oak_planks", count: 12 } };
const GET3 = { step: { skill: "get_items", items: [{ item: "oak_log", count: 3 }] } };
const GET12_PLANKS = { step: { skill: "get_items", items: [{ item: "oak_planks", count: 12 }] } };
const COLLECT3 = { step: { skill: "collect_block", block: "oak_log", count: 3 } };
const planksGive = (count: number, player = "Mia") => ({ step: { skill: "give_item", player, item: "oak_planks", count } });
/** Planks take one log for four: 12 planks need 3 logs. */
function plankRecipe(runtime: FakeRuntime): void {
  runtime.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
}
/** The next give of planks: `count` leave the bag, all of them picked up (the planks' twin of `handsOver`). */
function plankHandsOver(runtime: FakeRuntime, count: number): void {
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "oak_planks", dropped: count }], recipient: { collected: true, collectedCount: count }, effect: () => runtime.addItem("oak_planks", -count) });
}

test("stranger, 3 own logs: 12 planks crafted from them are stock, so give 12 fails no more oak_planks and says they were made from your own oak_log", async (t) => {
  const f = ayla(t, carrying(3, TABLE), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  plankRecipe(f.runtime);
  await ordered(f, "Mia", "craft 12 planks and give them to me", CRAFT12, planksGive(12), { give_up: "no" });
  const steps = stepEvents(f.events);
  assert.equal(steps[0]?.outcome, "done", steps[0]?.detail);
  assert.equal(steps[1]?.outcome, "failed");
  assert.match(steps[1]?.detail ?? "", /^\[NOT_TRUSTED\] .*no more oak_planks .*12 of your oak_planks were made from your own oak_log: collect_block and hunt take from the world, get_items empties your chests and uses what you carry first\./u);
  assert.deepEqual(tosses(f.runtime), []);
});

test("friend rated 100, 3 own logs: 12 planks crafted from them go at the share, give 6 runs and one more fails", async (t) => {
  const f = ayla(t, carrying(3, TABLE), strangerRated(100), { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  plankRecipe(f.runtime);
  plankHandsOver(f.runtime, 6);
  await ordered(f, "Mia", "craft 12 planks and give 6 to me", CRAFT12, planksGive(6), planksGive(1), { give_up: "no" });
  const steps = stepEvents(f.events);
  assert.equal(steps[1]?.outcome, "done", steps[1]?.detail);
  assert.equal(steps[2]?.outcome, "failed");
  assert.match(steps[2]?.detail ?? "", NOT_TRUSTED);
  assert.equal(tosses(f.runtime, "Mia").length, 1);
});

// Two empty-bag routes to planks: both are the order's own work, so the give of 12 runs.
for (const { request, steps } of [
  { request: "get 3 logs, craft 12 planks and give them to me", steps: [GET3, CRAFT12] },
  { request: "get 12 planks and give them to me", steps: [GET12_PLANKS] },
]) {
  test(`stranger, empty bag: "${request}": the planks from fetched logs are the order's own work, give 12 runs`, async (t) => {
    const f = ayla(t, carrying(0, TABLE), UNTRUSTING, { obeyRandom: () => 0 });
    f.runtime.simulateInventory = true;
    plankRecipe(f.runtime);
    plankHandsOver(f.runtime, 12);
    await ordered(f, "Mia", request, ...steps, planksGive(12), { done: "given" });
    assert.equal(stepEvents(f.events)[steps.length]?.outcome, "done", stepEvents(f.events)[steps.length]?.detail);
    assert.equal(tosses(f.runtime, "Mia").length, 1);
  });
}

test("stranger, 3 own logs: 12 planks crafted, then 3 logs fetched, give 12 runs (the fetched logs make the planks the order's own)", async (t) => {
  const f = ayla(t, carrying(3, TABLE), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  plankRecipe(f.runtime);
  plankHandsOver(f.runtime, 12);
  await ordered(f, "Mia", "craft 12 planks, get 3 logs and give the planks to me", CRAFT12, GET3, planksGive(12), { done: "given" });
  assert.equal(stepEvents(f.events)[2]?.outcome, "done", stepEvents(f.events)[2]?.detail);
  assert.equal(tosses(f.runtime, "Mia").length, 1);
});

test("stranger, 3 own logs: get_items 12 planks is stock, so give 12 fails; after collect_block 3 logs the same give runs", async (t) => {
  const f = ayla(t, carrying(3, TABLE), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  plankRecipe(f.runtime);
  plankHandsOver(f.runtime, 12);
  await ordered(f, "Mia", "get 12 planks and give them to me", GET12_PLANKS, planksGive(12), COLLECT3, planksGive(12), { done: "given" });
  const steps = stepEvents(f.events);
  assert.equal(steps[0]?.outcome, "done", steps[0]?.detail);
  assert.equal(steps[1]?.outcome, "failed");
  assert.match(steps[1]?.detail ?? "", /^\[NOT_TRUSTED\] .*no more oak_planks .*12 of your oak_planks were made from your own oak_log/u);
  assert.equal(steps[3]?.outcome, "done", steps[3]?.detail);
  assert.equal(tosses(f.runtime, "Mia").length, 1);
});

// Review fix (task review items 1-2, 2026-12-24): the made stock is lent once, in order, and the planks fetched or crafted from
// the order's own logs are the order's own work. Probes A1, A2 and B of the review, kept as tests.
const planksStep = (count: number) => ({ step: { skill: "get_items", items: [{ item: "oak_planks", count }] } });
/** Own logs crafted into 12 planks; the stranger's give of the planks is refused by the stock rule. */
function ownThree(t: Parameters<typeof journaledAgent>[0]): Fixture {
  const f = ayla(t, carrying(3, TABLE), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  plankRecipe(f.runtime);
  plankHandsOver(f.runtime, 12);
  return f;
}

test("own logs crafted, then 3 logs collected and crafted: the 12 planks from the fetched logs can be given", async (t) => {
  const f = ownThree(t);
  await ordered(f, "Mia", "craft 12 planks, get 3 logs, craft 12 planks and give them to me", CRAFT12, COLLECT3, CRAFT12, planksGive(12), { done: "given" }, { give_up: "no" });
  assert.equal(stepEvents(f.events)[3]?.outcome, "done", stepEvents(f.events)[3]?.detail);
});

test("own logs crafted, then get_items 24 planks: 12 of them can be given (the 12 fetched planks are the order's own)", async (t) => {
  const f = ownThree(t);
  await ordered(f, "Mia", "craft 12 planks, get 24 planks and give 12 to me", CRAFT12, planksStep(24), planksGive(12), { done: "given" }, { give_up: "no" });
  assert.equal(stepEvents(f.events)[2]?.outcome, "done", stepEvents(f.events)[2]?.detail);
});

test("a carried table the craft sets down, fetched logs, then a chest crafted: the chest can be given (a bag loss is not a material)", async (t) => {
  const f = ayla(t, carrying(0, TABLE), UNTRUSTING, { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  f.runtime.recipes = { chest: { makes: 1, needs: [{ item: "oak_planks", count: 8 }] }, oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
  f.runtime.succeedEffects.craft_item = () => f.runtime.addItem("crafting_table", -1); // crafting-station.ts leaves it standing
  f.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "chest", dropped: 1 }], recipient: { collected: true, collectedCount: 1 }, effect: () => f.runtime.addItem("chest", -1) });
  await ordered(f, "Mia", "make me a chest", { step: { skill: "get_items", items: [{ item: "oak_log", count: 2 }] } }, { step: { skill: "craft_item", item: "chest", count: 1 } }, { step: { skill: "give_item", player: "Mia", item: "chest", count: 1 } }, { done: "given" }, { give_up: "no" });
  assert.equal(stepEvents(f.events)[2]?.outcome, "done", stepEvents(f.events)[2]?.detail);
});

// Stock that leaves costs the requester (spec 2026-12-23-relation-score-range section 9, plan a3 Task 14): a friend's give or
// drop of stock is journaled once as a stock_given of its partner.
const stockRows = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "relation" && event.scoreKind === "stock_given" ? [event] : []));

test("a friend's two gives in one order both run and journal one stock_given row, for the first give", async (t) => {
  // The first give of 2 of 20 is charged (a share of 0.1: -1); the order's second give runs (judged at 57, a share of 3 of 18 is 0.17)
  // and adds no row: the stock charge is once per order.
  const f = ayla(t, carrying(20), strangerRated(60), { obeyRandom: () => 0 });
  handsOver(f.runtime, 2);
  handsOver(f.runtime, 3);
  await ordered(f, "Mia", "give me 5 logs", give(2), give(3), { done: "given" });
  assert.deepEqual(stepEvents(f.events).map((event) => event.outcome), ["done", "done"], stepEvents(f.events).map((event) => event.detail).join("; "));
  await until(() => stockRows(f.events).length >= 1);
  assert.deepEqual(stockRows(f.events).map((event) => [event.partner, event.delta, event.why]), [["Mia", -1, "you gave 2 oak_log"]]);
});

test("a friend's drop of 5 of 20 held journals stock_given -2 for Mia", async (t) => {
  const f = ayla(t, carrying(20), strangerRated(60), { obeyRandom: () => 0 });
  handsOver(f.runtime, 5);
  await ordered(f, "Mia", "drop 5 logs", { step: { skill: "drop_item", items: [{ item: "oak_log", count: 5 }] } }, { done: "dropped" });
  await until(() => stockRows(f.events).length === 1);
  assert.deepEqual(stockRows(f.events).map((event) => [event.partner, event.delta]), [["Mia", -2]]);
});

test("a give of logs the order collected adds no stock_given row", async (t) => {
  const f = ayla(t, carrying(0), strangerRated(60), { obeyRandom: () => 0 });
  f.runtime.simulateInventory = true;
  handsOver(f.runtime, 5);
  await ordered(f, "Mia", "get 5 logs and give them to me", { step: { skill: "get_items", items: [{ item: "oak_log", count: 5 }] } }, give(5), { done: "given" });
  assert.equal(stepEvents(f.events)[1]?.outcome, "done", stepEvents(f.events)[1]?.detail);
  assert.deepEqual(stockRows(f.events), []);
});

test("an own goal's give of 5 to Mia charges Mia's record with stock_given", async (t) => {
  const f = ayla(t, carrying(20), untrustingPersona({ authority: ["Server"], goal: "help Mia" }));
  f.planner.reply({ objective: "give Mia 5 logs" });
  handsOver(f.runtime, 5);
  f.action.reply(give(5), { done: "given" });
  await until(() => stockRows(f.events).length === 1);
  assert.deepEqual(stockRows(f.events).map((event) => [event.partner, event.delta]), [["Mia", -2]]);
});

// Answers to a bot of this brain (plan 2026-12-23-relation-score-range-a3 Task 16): an order taken is "agreed"; its end is "done" when
// it ended done, "refused" when the share refused a give and nothing reached the requester; any other end is "dropped" (a6 Task 24).
const LOGS_ORDER = { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give me 20 logs" };
const DIRT_ORDER = { spoken_to: ["Ayla"], say: "Sure!", route: "act", request: "collect 3 dirt", starts_now: true };
const BUILD_WITH_WORK = { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "build a small shelter", work: "building" };
const GIVE_UP = { give_up: "no" };

interface AnswerCase {
  readonly name: string;
  readonly answers: readonly string[];
  /** Theo's trade offer to Ayla is on the board. */
  readonly offer?: boolean;
  /** One entry per line Theo says: the chat replies to it. */
  readonly lines?: readonly (readonly object[])[];
  /** The work tier's replies; with them the agent runs until the order ends, without them it is at rest. */
  readonly steps?: readonly object[];
  /** The tosses the runtime answers: `[left the bag, picked up]`. */
  readonly tosses?: readonly (readonly [number, number])[];
  /** Ayla's rolls on the orders, in turn (the last one repeats); with a second roll the mood of the first has lapsed. */
  readonly rolls?: readonly number[];
  readonly cap?: number;
  /** How Ayla rates Theo: 60 (a friend, who may take a share of her stock) unless said otherwise. */
  readonly rated?: number;
  /** A log line that shows the branch under test ran. */
  readonly logged?: RegExp;
}

const ANSWERS_TO_A_BOT: readonly AnswerCase[] = [
  { name: "a give refused by the share, then a give within it, ends done: done", steps: [give(20, "Theo"), give(10, "Theo"), { done: "given" }], tosses: [[10, 10]], answers: ["agreed", "done"] },
  { name: "a refused drop_item in an order that ends done: done", steps: [DROP_ALL, { done: "nothing to drop after all" }], answers: ["agreed", "done"] },
  { name: "three gives refused by the share, then give_up: refused once", steps: [give(20, "Theo"), give(20, "Theo"), give(20, "Theo"), GIVE_UP], answers: ["agreed", "refused"] },
  { name: "a refused drop_item, then give_up: refused", steps: [DROP_ALL, GIVE_UP], answers: ["agreed", "refused"] },
  { name: "a refused give, then a toss nobody picks up, then give_up: refused", steps: [give(20, "Theo"), give(10, "Theo"), GIVE_UP], tosses: [[10, 0]], answers: ["agreed", "refused"] },
  { name: "a refused give, then a give a third player takes, then give_up: refused", steps: [give(20, "Theo"), give(10, "Mia"), GIVE_UP], tosses: [[10, 10]], answers: ["agreed", "refused"] },
  { name: "a refused give, then a give the asker takes, then give_up: dropped", steps: [give(20, "Theo"), give(10, "Theo"), GIVE_UP], tosses: [[10, 10]], answers: ["agreed", "dropped"] },
  { name: "give_up with no stock refusal: dropped", steps: [GIVE_UP], answers: ["agreed", "dropped"] },
  { name: "a refused release_area is no stock refusal: dropped", rated: 0, steps: [{ step: { skill: "release_area", area: 4 } }, GIVE_UP], logged: /\[NOT_TRUSTED\] .*release area #4/u, answers: ["agreed", "dropped"] },
  { name: "taken during a trade: agreed", offer: true, lines: [[BUILD_WITH_WORK]], logged: /^taken during trade Theo-Ayla-1/u, answers: ["agreed"] },
  { name: "refused for a trade under way: nothing", offer: true, lines: [[{ ...LOGS_ORDER, work: "none" }]], logged: /^not taken: Theo and I have trade/u, answers: [] },
  { name: "the same request again: nothing more", lines: [[LOGS_ORDER], [LOGS_ORDER]], logged: /^already on/u, answers: ["agreed"] },
  { name: "the same request again, refused by the roll: nothing more", lines: [[LOGS_ORDER], [LOGS_ORDER]], rolls: [0, 0.999], logged: /rolled no/u, answers: ["agreed"] },
  { name: "over the cap of open orders: nothing more", cap: 1, lines: [[LOGS_ORDER], [DIRT_ORDER, DIRT_ORDER]], logged: /^not taken: Theo already holds/u, answers: ["agreed"] },
];

/** Carrying 40 logs with Theo (a bot of this brain, not on her trusted list) two blocks away, and an area of Kev's. */
function carryingForTheo(): FakeRuntime {
  const runtime = carrying(40);
  runtime.snapshot = { ...runtime.snapshot, players: [...PLAYERS, { username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
  runtime.areas.push({ regionId: 4, owner: "Kev", label: "the patch", min: { x: 10, y: 60, z: 10 }, max: { x: 14, y: 70, z: 14 } });
  return runtime;
}

for (const row of ANSWERS_TO_A_BOT) {
  test(`a bot's order, ${row.name}`, onClock(async (clock, t) => {
    const board = new TradeBoard();
    const answers = answersTo(board, "Theo");
    if (row.offer === true) board.post(THEO_OFFER);
    const runtime = carryingForTheo();
    for (const [left, taken] of row.tosses ?? []) handsOver(runtime, left, taken);
    let rolled = 0;
    const rolls = row.rolls ?? [0];
    const persona: Persona = { ...strangerRated(row.rated ?? 60), preferences: PREFS };
    const logs: string[] = [];
    // A bot's line outside a conversation is not heard: both agents take conversations.
    const options = talkOptions({ tradeBoard: board, otherAgents: others("Theo"), obeyRandom: () => rolls[Math.min(rolled++, rolls.length - 1)]!, log: (line) => logs.push(line) });
    const lines = row.lines ?? [[LOGS_ORDER]];
    const bot = row.steps === undefined ? restingAgent(runtime, row.cap ?? 3, persona, options) : journaledAgent(t, runtime, persona, options);
    bot.action.reply(...(row.steps ?? []));
    for (const [i, replies] of lines.entries()) {
      // The mood of a roll is held `moodMinutes`: a second roll needs it to lapse.
      if (i > 0 && rolls.length > 1) await clock.advance(persona.settings.relations.obey.moodMinutes * 60_000 + 1_000);
      // Queued line by line: a conversation that ends makes a call of its own, which would take a later line's reply.
      bot.chat.reply(...replies, { say: "There." });
      await bot.agent.handle(say("Theo", `Ayla, line ${i + 1}`));
    }
    if (row.steps !== undefined) await clockUntil(clock, () => finished(bot.events).length === 1);
    assert.deepEqual(answers, row.answers, logs.join("\n"));
    if (row.logged !== undefined) assert.ok(logs.some((line) => row.logged!.test(line)), logs.join("\n"));
  }));
}
