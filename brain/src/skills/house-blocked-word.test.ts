// A build stopped by a body says so at once, once per stop, and only for a body (plan 2026-12-22-level6-leftovers-brain, task 16).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { clockedAgentFor, clockUntil, others, say } from "../agent/agent-fixtures.test.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { AgentNarration } from "../agent/narration.ts";
import { newWork } from "../agent/work.ts";
import { type AgentOptions } from "../agent.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { BrainEvent } from "../brain-log.ts";
import { planTemplate, type HousePlan } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, scriptedMind, testPersona } from "../testing.ts";
import { buildParts } from "./house-parts.ts";
import { contextFor, refusedBuild } from "./skill-fixtures.test.ts";

const SITE = { door: { x: 0, y: 64, z: 2 }, facing: "north" as const };
const MEDIEVAL_SMALL = (): HousePlan => planTemplate(templateFor("medieval-small")!, SITE);
const BODY = "Placement cell (1, 64, 1) overlaps player Steve at (1.5, 64, 1.5): ask Steve to step out.";
const OWN_BODY = "Placement cell (1, 64, 1) overlaps your own body at (1.5, 64, 1.5): step out of the cell.";
const STOPPED = `I stopped building my house: ${BODY}`;

interface Told { readonly fact: string; readonly now: true | undefined }

/** Builds the house as `build` builds it, the progress lines it gives recorded with their `now` flag. */
async function buildTold(runtime: FakeRuntime) {
  const told: Told[] = [];
  const context = contextFor(runtime, { progress: (fact: string, how?: true | { readonly now?: boolean }) => { told.push({ fact, now: how === true ? true : undefined }); } });
  const result = await buildParts(context, MEDIEVAL_SMALL(), "my house", { reserved: [], leave: () => {}, again: "; resume here", told: "my house", remadeNotes: [] });
  return { result, told };
}

const POLICY = "crafting_table there could not be cleared: movement policy prohibits breaking this block";

const SHORT_OF_BLOCKS = {
  error: "[BUILD_INCOMPLETE] 41 cells still wrong: 40 were short of blocks, 1 was refused.",
  result: { status: "failed", error: "refused", structure: { placed: 0, dug: 0, wrong: 41, missing: [{ block: "dirt", count: 40 }], left: [
    { reason: "block_not_carried", count: 40, named: [] },
    { reason: "refused", count: 1, named: [{ x: 1, y: 64, z: 1, cause: "entity", detail: BODY }] },
  ] } },
};
const TOOL_LOST = { error: "[TOOL_TIER_LOST] stone_pickaxe was lost at 1,64,1; family: pickaxe; no pickaxe remains.", result: refusedBuild([{ x: 1, y: 64, z: 1, detail: BODY, cause: "entity" }]).result };

test("a part stopped by a body is named at once, told now; a policy, route, placement, short or lost-tool stop names no body", async () => {
  const rows: { name: string; answer: { error: string; result: Record<string, unknown> }; told: Told[]; keepsForm?: true }[] = [
    { name: "a body in the cell", answer: refusedBuild([{ x: 1, y: 64, z: 1, detail: BODY, cause: "entity" }]), told: [{ fact: STOPPED, now: true }], keepsForm: true },
    { name: "the bot's own body in the cell", answer: refusedBuild([{ x: 1, y: 64, z: 1, detail: OWN_BODY, cause: "own_body" }]), told: [] },
    { name: "a refusal by policy", answer: refusedBuild([{ x: 1, y: 64, z: 1, detail: POLICY, cause: "policy" }]), told: [] },
    { name: "a route that failed", answer: refusedBuild([{ x: 1, y: 64, z: 1, detail: "no route to the cell", cause: "route" }]), told: [] },
    { name: "a placement that did not take", answer: refusedBuild([{ x: 1, y: 64, z: 1, detail: "the block did not take", cause: "placement" }]), told: [] },
    { name: "a part short of blocks, with a body in one cell", answer: SHORT_OF_BLOCKS, told: [] },
    { name: "a tool lost in the part, with a body in one cell", answer: TOOL_LOST, told: [] },
  ];
  for (const row of rows) {
    const runtime = new FakeRuntime();
    runtime.failNext.build_structure = row.answer;
    const { result, told } = await buildTold(runtime);
    assert.deepEqual(told.filter((line) => line.fact.startsWith("I stopped building")), row.told, row.name);
    assert.equal(result?.status, "failed", row.name);
    if (row.keepsForm) assert.match(result?.detail ?? "", /^my house stopped at stage 1 of 4 \(floor\): \[BUILD_INCOMPLETE\]/u, "the failed answer keeps its form");
  }
});

test("after the player steps out, the next build finishes the house", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL_HOUSE] };
  runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: BODY, cause: "entity" }]);
  const told: string[] = [];
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, body);
  const context = contextFor(runtime, { body, style: "medieval", self: "Ayla", building: memory.building, saveUnfinished: () => memory.memorizeUnfinishedHouse(), progress: (fact: string, how?: true | { readonly now?: boolean }) => { if (how === true) told.push(fact); } });
  const build = { skill: "build", structure: "house", size: "small" } as const;
  const stopped = await runStep(build, context);
  assert.equal(stopped.status, "failed");
  assert.deepEqual(told, [`I stopped building a small medieval house: ${BODY}`]);
  assert.notEqual(memory.building.unfinished, null, "the stopped house keeps its note");
  const finished = await runStep(build, context);
  assert.equal(finished.status, "done");
  assert.equal(told.length, 1, "the finishing build says nothing more about a body");
  assert.equal(memory.building.unfinished, null);
});

test("a line told now is narrated whatever the cadence; an ordinary line inside it is only logged", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const events: BrainEvent[] = [];
  const options: AgentOptions = { runtime: new FakeRuntime(), persona: testPersona({ settings: { ...testPersona().settings, narrateEverySeconds: 30 } }), mind: scriptedMind().mind,
    otherAgents: others(), log: () => {}, journal: (event) => events.push(event) };
  const work = newWork({ text: "build my house", requester: "Steve", purpose: null });
  const narration = new AgentNarration({ options, stack: [work], history: [], runSignal: () => new AbortController().signal, speak: () => {} });
  narration.progress(work, "building my house, part 1/9");
  await clock.advance(1_000);
  narration.progress(work, STOPPED, true);
  await clock.advance(1_000);
  narration.progress(work, "building my house, part 2/9");
  await clock.advance(31_000);
  narration.progress(work, "building my house, part 3/9");
  assert.deepEqual(events.filter((event) => event.kind === "progress").map((event) => [event.fact, event.asked]), [
    ["building my house, part 1/9", false],
    [STOPPED, true],
    ["building my house, part 2/9", false],
    ["building my house, part 3/9", true],
  ]);
});

test("a build stopped by a body reaches the chat tier as an event at once, not as a thing started", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.blockTags = { ...runtime.blockTags, air: ["air"] };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL_HOUSE, players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }] };
  runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: BODY, cause: "entity" }]);
  const { agent, chat, action, mind, stop } = clockedAgentFor(clock, runtime);
  try {
    mind.signLines = async () => [];
    chat.reply({ say: "Sure.", route: "act", request: "build Steve a small house" }, { say: "Steve, step out, please." }, { say: "I gave up." });
    action.reply({ step: { skill: "build" } }, { give_up: "blocked" });
    await clock.settle(agent.handle(say("Steve", "build me a house")), 10_000);
    const contents = () => chat.requests.map((turns) => turns[1]?.content ?? "");
    await clockUntil(clock, () => contents().some((content) => content.includes("I stopped building")));
    assert.ok(contents().some((content) => /has this answer or end: "I stopped building .+: Placement cell \(1, 64, 1\) overlaps player Steve/u.test(content)), "the stop is an event fact");
    assert.ok(!contents().some((content) => content.includes("Now you start")), "the stop is not framed as a thing started");
  } finally { await stop(); }
});
