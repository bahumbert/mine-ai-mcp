// Concurrent situation decisions and the work loop's fences around their answers.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { DEFAULT_COMBAT_POLICY } from "../../../src/survival/policy/combat/contract.ts";
import { describeStep, stepKey, stepSchema } from "../actions.ts";
import { testPersona } from "../testing.ts";
import { SKILL_NAMES } from "../actions.ts";
import { say } from "./agent-fixtures.test.ts";
import { CARRY, FETCH, HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { newWork } from "./work.ts";
import { ModelQueue } from "../model-queue.ts";
import { LlmMind } from "../llm-mind.ts";
import { ModelUnavailable } from "../chat-model.ts";
import { scriptedMind } from "../testing.ts";
import type { WorkInput } from "../mind.ts";
import { createFakeServer } from "../../../src/test-support/fake-bot/fake-server.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import type { KnownPlace } from "../mind.ts";
import { shelterRuntime } from "../skills/dig-shelter.test.ts";

// A `sleep` in its bed shelter's phase counts as sheltering (spec 2026-12-07-l4b-shelter-bed D5).
for (const running of [null, "dig", "sleep shelter"] as const) test(`low-health request journals why the night dig is hidden (${running === null ? "close home" : `running ${running}`})`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const work = ordinary(h);
  const controller = new AbortController();
  h.agent["memory"].knownPlaces = () => [{ name: "Home", detail: "", own: true, house: { size: "small", style: "medieval", door: { x: 3, y: 64, z: 0 }, facing: "north", materials: {} } }];
  h.action.reply(CARRY);
  const inputs: WorkInput[] = [];
  const next = h.mind.next.bind(h.mind);
  h.mind.next = async (input, signal) => { inputs.push(input); return next(input, signal); };
  try {
    h.runtime.snapshot = { ...h.runtime.snapshot, position: { x: 0, y: 64, z: 0 }, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1 } };
    decisions.underCover = async () => true;
    await decisions.watch.observe(h.runtime.snapshot);
    if (running === "dig") work.running = { step: { skill: "dig_shelter" }, controller };
    if (running === "sleep shelter") work.running = { step: { skill: "sleep" }, controller, shelterPhase: true };
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 6 };
    decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    const requested = h.situations().find((e) => e.event === "requested" && e.situation === "low_health")!;
    const sleepRunning = running === "sleep shelter";
    assert.deepEqual(requested.hidden, [running === null ? "dig an emergency shelter here: home 3 blocks away (close: 92.4 or less)" : `dig an emergency shelter here: ${sleepRunning ? "sleep" : "dig_shelter"} is running`]);
    assert.equal(requested.offeredForms?.includes('{"skill":"dig_shelter"}'), false);
    const facts = inputs.find((input) => input.situation?.info.kind === "low_health")?.situation?.view.facts ?? [];
    assert.equal(facts.includes("sleep is running in its shelter; carry on keeps it."), sleepRunning, "the carry-on fact is shown in a sleep shelter only");
  } finally { controller.abort(); decisions.stopFor(null); await h.stop(); }
});

test("a sleep step walking to a far bed does not mark the night handled; one in its shelter phase does", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const work = ordinary(h);
  decisions.underCover = async () => true;
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1 } };
  try {
    work.running = { step: { skill: "sleep" }, controller: new AbortController() };
    await decisions.watch.observe(h.runtime.snapshot);
    assert.equal(decisions.answeringNight(), null);
    assert.equal(decisions.watch.nightHandled(), false, "the walk to a bed may fail: the night is still to be answered");
    work.running.shelterPhase = true;
    assert.equal(decisions.answeringNight(), "night");
    await decisions.watch.observe(h.runtime.snapshot);
    assert.equal(decisions.watch.nightHandled(), true);
  } finally { decisions.stopFor(null); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a night event asked after the sleep's shelter began shows the sleep fact", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const work = ordinary(h);
  const inputs: WorkInput[] = [];
  const next = h.mind.next.bind(h.mind);
  h.mind.next = async (input, signal) => { inputs.push(input); return next(input, signal); };
  decisions.underCover = async () => true;
  // One reply per event: a call with none left is an unusable answer, and the decision then asks a second time.
  h.action.reply(CARRY, CARRY);
  const release = h.hold();
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "white_bed", count: 1, families: ["bed"] }], clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 } };
  try {
    // The sleep runs before the first observation: no bedtime event, so the held request is the low-health one.
    work.running = { step: { skill: "sleep" }, controller: new AbortController() };
    await decisions.watch.observe(h.runtime.snapshot);
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 6 };
    decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.action.requests.length === 1);
    decisions.raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
    work.running!.shelterPhase = true;
    release();
    await clock.settle(decisions.settled(), 20_000);
    const nights = inputs.filter((input) => input.situation?.info.kind === "night");
    assert.deepEqual(inputs.map((input) => input.situation?.info.kind), ["low_health", "night"], "each event is asked once, the night after the shelter began");
    assert.equal(nights[0]!.situation!.view.facts.includes("sleep is running in its shelter; carry on keeps it."), true, "the night ask in the shelter shows the carry-on fact");
  } finally { release(); decisions.stopFor(null); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

for (const skill of ["sleep", "collect_block"] as const) test(`${skill === "sleep" ? "no" : "a"} bedtime event while a ${skill} step runs`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const work = ordinary(h);
  decisions.underCover = async () => true;
  h.action.reply(CARRY);
  const raised = () => h.situations().filter((e) => e.event === "raised" && e.situation === "bedtime").length;
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "white_bed", count: 1, families: ["bed"] }], clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1, sleeping: false } };
  try {
    work.running = skill === "sleep" ? { step: { skill }, controller: new AbortController() } : { step: { skill, block: "dirt", count: 1 }, controller: new AbortController() };
    await decisions.watch.observe(h.runtime.snapshot);
    assert.equal(raised(), skill === "sleep" ? 0 : 1);
    // A sleep that ended without a night in bed leaves this night's offer unused.
    work.running = null;
    await decisions.watch.observe(h.runtime.snapshot);
    assert.equal(raised(), 1);
    await clock.settle(decisions.settled(), 20_000);
  } finally { decisions.stopFor(null); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a bedtime answer that returns after a sleep step began is dropped as no longer eligible", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const work = ordinary(h);
  const sleeping = new AbortController();
  decisions.underCover = async () => true;
  h.action.reply(HOME);
  const release = h.hold();
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "white_bed", count: 1, families: ["bed"] }], clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1, sleeping: false } };
  try {
    await decisions.watch.observe(h.runtime.snapshot);
    await reaches(clock, () => h.action.requests.length === 1);
    work.running = { step: { skill: "sleep" }, controller: sleeping };
    release();
    await clock.settle(decisions.settled(), 20_000);
    assert.equal(h.situations().find((e) => e.event === "ended" && e.situation === "bedtime")?.detail, "no longer eligible");
    assert.deepEqual(h.stack, [work]);
    assert.equal(sleeping.signal.aborted, false);
  } finally { decisions.stopFor(null); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

for (const tps of [20, 10]) for (const [start, later, offered] of [[11_900, 13_000, true], [14_000, 23_500, false]] as const) test(`${tps} tps: a waiting low-health decision is asked with the night's menu at the request (${start})`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const server = createFakeServer(clock, { ticksPerSecond: tps, timeOfDay: start });
  const mind = scriptedMind().mind;
  let calls = 0;
  mind.next = async (input) => { if (input.situation?.info.kind === "low_health" && ++calls === 1) throw new ModelUnavailable("away"); return { kind: "done", summary: "carry on" }; };
  const h = setup(clock, { mind });
  const work = ordinary(h), decisions = h.agent["situations"];
  const observe = () => { h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null } }; decisions.observe(h.runtime.snapshot); };
  const removeTime = server.onTimePacket(observe);
  try {
    observe();
    await decisions.watch.observe(h.runtime.snapshot);
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 6 };
    decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => calls === 1);
    server.setDayTime(later); observe();
    await clock.settle(decisions.settled(), 20_000);
    const rows = h.situations().filter((e) => e.situation === "low_health");
    const raised = rows.find((e) => e.event === "raised")!;
    const requests = rows.filter((e) => e.event === "requested");
    assert.equal(requests.length, 2);
    assert.equal(requests[1]!.eventId, raised.eventId);
    assert.equal(requests[1]!.offeredForms?.includes('{"skill":"dig_shelter"}'), offered);
    if (!offered) assert.equal(requests[1]!.hidden, undefined, "an empty hidden list is omitted");
    assert.equal(work.running, null);
    assert.deepEqual(h.runtime.cancelled, []);
  } finally { removeTime(); server.stop(); decisions.stopFor(null); await h.stop(); }
});

test("a low-health event at night with no ground is still asked, the dig withheld", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const blocksIn = h.runtime.blocksIn.bind(h.runtime);
  h.runtime.blocksIn = async (min, max) => {
    const area = await blocksIn(min, max);
    return max.x - min.x !== 14 ? area : { blocks: new Map([...area.blocks].map(([key, name]) => [key, name === "dirt" ? "water" : name])), kinds: { ...area.kinds, water: { tool: null, solid: false, fullCube: false, harvest: null, fluid: true } } };
  };
  h.action.reply(CARRY);
  try {
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1 } };
    decisions.underCover = async () => true;
    await decisions.watch.observe(h.runtime.snapshot);
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 6 };
    decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    const requested = h.situations().find((e) => e.event === "requested" && e.situation === "low_health")!;
    assert.ok(requested.noGround);
    assert.equal(requested.offeredForms?.includes('{"skill":"dig_shelter"}'), false);
    assert.equal(h.action.requests.length, 1);
  } finally { decisions.stopFor(null); await h.stop(); }
});

for (const tps of [20, 10]) test(`${tps} tps: a dig chosen on a low-health event at night shelters until dawn, then the next step runs`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const server = createFakeServer(clock, { ticksPerSecond: tps, timeOfDay: 14_000 });
  const runtime = shelterRuntime(14_000), mind = scriptedMind().mind;
  mind.next = async () => ({ kind: "step", step: { skill: "dig_shelter" }, thought: "" });
  const h = setup(clock, { runtime, mind });
  const decisions = h.agent["situations"];
  const observe = () => { runtime.snapshot = { ...runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null } }; decisions.observe(runtime.snapshot); };
  const removeTime = server.onTimePacket(observe);
  let running: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let work: (typeof h.stack)[number] | undefined;
  try {
    decisions.underCover = async () => true;
    runtime.snapshot = { ...runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null } };
    await decisions.watch.observe(runtime.snapshot);
    assert.equal(h.situations().filter((e) => e.event === "raised" && e.situation === "night").length, 0);
    runtime.snapshot = { ...runtime.snapshot, health: 6 };
    await decisions.watch.observe(runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    const raised = h.situations().find((e) => e.event === "raised" && e.situation === "low_health")!;
    assert.ok(raised.offeredForms?.includes('{"skill":"dig_shelter"}'));
    work = h.stack.at(-1)!;
    assert.equal(work.situation?.info.kind, "low_health");
    running = h.agent["advance"](work);
    await reaches(clock, () => h.agent["memory"].shelter !== null);
    const captured = work.running!;
    controller = captured.controller;
    assert.equal(captured.step.skill, "dig_shelter");
    assert.equal(runtime.snapshot.position.y, 61);
    const age = server.age; await clock.advance(2_000); assert.equal(server.age - age, tps * 2);
    runtime.snapshot = { ...runtime.snapshot, health: 20 }; await decisions.watch.observe(runtime.snapshot);
    assert.equal(captured.controller.signal.aborted, false);
    decisions.underCover = async () => false;
    assert.equal(decisions.answeringNight(), "night");
    server.setDayTime(13_400); observe(); await decisions.watch.observe(runtime.snapshot);
    assert.equal(h.situations().filter((e) => e.event === "raised" && e.situation === "night").length, 0);
    server.setDayTime(23_459); observe();
    await clock.settle(running, 20_000);
    await decisions.settled();
    assert.ok(work.steps.some((step) => step.step === "dig in and wait for the day" && step.outcome === "done"));
    assert.equal(runtime.snapshot.position.y, 63);
    assert.equal(h.situations().filter((e) => e.event === "ended" && e.situation === "low_health").length, 1);
    assert.equal(h.stack.includes(work), false);
    assert.equal((await h.agent["body"].act("navigate", { x: 2, y: 64, z: 0, range: 0 }, "leave shelter")).status, "succeeded");
  } finally {
    removeTime(); server.stop(); decisions.stopFor(null);
    controller ??= work?.running?.controller;
    controller?.abort();
    h.agent["stopAll"]();
    if (running !== undefined) await clock.settle(running, 20_000);
    await h.stop();
    const calls = runtime.submitted.length;
    const records = h.events.length;
    await clock.advance(600_000, 15_000);
    assert.equal(runtime.submitted.length, calls);
    assert.equal(h.events.length, records);
    assert.equal(clock.pendingGlobalTimers(), 0);
    if (controller !== undefined) assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }
});

test("night journal records close, far and absent homes for each menu", async () => {
  for (const [distance, expected] of [[3, { distance: 3, closeLimit: 114, class: "close" }], [200, { distance: 200, closeLimit: 114, class: "far" }], [null, null]] as const) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = setup(clock, { persona: { ...testPersona(), boldness: "cautious" }, random: () => 0 });
    const decisions = h.agent["situations"];
    const places: KnownPlace[] = distance === null ? [] : [{ name: "Home", detail: "", own: true, house: { size: "small", style: "medieval", door: { x: distance, y: 64, z: 0 }, facing: "north", materials: {} } }];
    h.agent["memory"].knownPlaces = () => places;
    h.runtime.snapshot = { ...h.runtime.snapshot, position: { x: 0, y: 64, z: 0 }, clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 }, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: .3 } };
    h.action.reply(CARRY);
    try {
      await decisions.watch.observe(h.runtime.snapshot);
      decisions.raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
      await clock.settle(decisions.settled(), 20_000);
      for (const phase of ["raised", "requested", "decided"]) {
        const row = h.situations().find((event) => event.event === phase);
        assert.ok(row, phase);
        assert.deepEqual(Reflect.get(row, "home"), expected, `${distance} ${phase}`);
      }
    } finally { decisions.stopFor(null); await h.stop(); }
  }
});

test("night raise records literal scaled chances and strict draw boundaries, including unknown gear", async () => {
  const rows = [[1, .95, .90, .85], [.98, .940909091, .872727273, .786363636], [.89, .90, .75, .50], [.84, .80, .50, .20], [.62, .6625, .3625, .096875], [.52, .60, .30, .05], [.24, .15, .05, 0], [.19, 0, 0, 0], [null, .95, .90, .85]] as const;
  const failures: string[] = [];
  for (const [exposure, ...chances] of rows) for (const [index, boldness] of (["cautious", "steady", "bold"] as const).entries()) for (const draw of [0, .999999, ...(exposure === .24 ? [index === 0 ? .1 : .03, chances[index]!, .8] : [])]) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = setup(clock, { persona: { ...testPersona(), boldness }, random: () => draw });
    const decisions = h.agent["situations"];
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1 }, combat: { melee: null, bow: null, arrows: 0, shield: null, ...(exposure === null ? {} : { exposure }) } };
    decisions.underCover = async () => true;
    h.action.reply(CARRY);
    try {
      await decisions.watch.observe(h.runtime.snapshot);
      decisions.raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
      await clock.settle(decisions.settled(), 20_000);
      const opportunity = h.situations().find((event) => event.event === "raised" || event.event === "skipped")!;
      assert.ok(opportunity.caution, `${boldness}/${exposure}/${draw}: missing evidence`);
      assert.equal(opportunity.caution.chance, chances[index]!);
      assert.equal(opportunity.caution.exposure, exposure);
      assert.equal(opportunity.caution.boldness, boldness);
      assert.equal(opportunity.caution.danger, 1); assert.equal(opportunity.caution.factor, 1);
      assert.equal(opportunity.caution.draw, draw); assert.equal(opportunity.caution.playSafe, draw < chances[index]!);
      assert.deepEqual(opportunity.offeredForms, ['{"done":"carry on"}', ...(draw < chances[index]! ? ['{"skill":"dig_shelter"}'] : [])]);
      assert.equal(h.action.requests.length, draw < chances[index]! ? 1 : 0);
      assert.ok(opportunity.eventId?.startsWith("risk-curve/v1/"));
    } catch (error) { failures.push(`${boldness}/${exposure}/${draw}: ${String(error)}`); }
    finally { decisions.stopFor(null); await h.stop(); }
  }
  assert.deepEqual(failures, []);
});

test("retry, queued night and pushed views retain the draw while facts and a new event change", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const inputs: WorkInput[] = [];
  let release!: () => void, draws = 0;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const mind = scriptedMind().mind;
  mind.next = async (input) => { inputs.push(input); if (input.situation?.info.kind === "low_health") { await held; return { kind: "done", summary: "carry on" }; } if (inputs.filter((i) => i.situation?.info.kind === "night").length === 1) throw new ModelUnavailable("away"); return { kind: "step", step: HOME.step, thought: "" }; };
  const h = setup(clock, { mind, persona: { ...testPersona(), boldness: "cautious" }, random: () => { draws++; return .1; } });
  const decisions = h.agent["situations"];
  ordinary(h);
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 }, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: .24 } };
  try {
    decisions.underCover = async () => true;
    await decisions.watch.observe(h.runtime.snapshot); draws = 0;
    decisions.raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    decisions.raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
    const raised = h.situations().find((event) => event.event === "raised" && event.situation === "night")!;
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 12, inventory: [{ name: "arbitrary", count: 1, families: ["bed"] }], combat: { ...h.runtime.snapshot.combat!, exposure: 1 }, clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 } };
    decisions.observe(h.runtime.snapshot);
    release(); await clock.settle(decisions.settled(), 20_000);
    for (const input of inputs.filter((entry) => entry.situation?.info.kind === "night")) {
      assert.equal(input.snapshot.health, 12);
      assert.ok(input.situation!.view.options.some((option) => option.form === '{"skill":"sleep"}'), "the queued and retried request sees the acquired bed");
      assert.equal(input.situation!.view.caution, raised.caution);
    }
    const event = h.stack.find((work) => work.situation?.info.kind === "night")!;
    const later = (await decisions.laterInput(event, h.runtime.snapshot))!;
    assert.equal(later.view.caution, raised.caution); assert.equal(later.view.caution?.chance, .15);
    assert.ok(later.view.options.some((option) => option.form === '{"skill":"sleep"}'));
    assert.equal(later.view.weigh[2], "health 12/20");
    const requests = h.situations().filter((entry) => entry.event === "requested" && entry.situation === "night");
    assert.equal(requests.length, 2); assert.equal(new Set(requests.map((entry) => entry.eventId)).size, 1);
    assert.ok(requests.every((entry) => entry.offeredForms?.includes('{"skill":"sleep"}')));
    const decided = h.situations().find((entry) => entry.event === "decided" && entry.situation === "night")!;
    assert.equal(decided.eventId, raised.eventId); assert.equal(decided.caution, raised.caution);
    assert.equal(decided.choiceForm, '{"skill":"go_to","x":100,"y":64,"z":0}');
    assert.equal(draws, 2, "one caution draw and existing retry jitter only");
    assert.equal(inputs.filter((i) => i.situation?.info.kind === "night").every((i) => i.situation?.view.caution === raised.caution), true);
    decisions.end("night", "day came", h.runtime.snapshot);
    assert.equal(h.situations().at(-1)?.eventId, raised.eventId);
    decisions.raise({ kind: "night", cause: "Next night", raisedAt: 1 }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    const fresh = h.situations().find((entry) => entry.event === "raised" && entry.text === "Next night")!;
    assert.notEqual(fresh.eventId, raised.eventId); assert.equal(fresh.caution?.chance, .95); assert.equal(draws, 3);
  } finally { release(); decisions.stopFor(null); await h.stop(); }
});

for (const tps of [20, 10, 0]) for (const ending of ["dawn", "death", "stop"] as const) test(`${tps || "stopped"} tps: a real held model slot records requested but no dispatch or late choice after ${ending}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const server = createFakeServer(clock, { ticksPerSecond: tps || 20, timeOfDay: 11_900 });
  const queue = new ModelQueue({ slots: 1, file: null });
  const models = scriptedMind();
  const release = models.action.hold(); models.action.reply(CARRY);
  const tracked = queue.track(models.action, "test");
  const occupying = tracked.complete([], new AbortController().signal);
  const h = setup(clock, { mind: new LlmMind({ chat: models.chat, planner: models.planner, action: tracked }) });
  const decisions = h.agent["situations"];
  const removeTime = server.onTimePacket(() => { h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null } }; decisions.observe(h.runtime.snapshot); });
  try {
    server.setDayTime(12_100);
    await reaches(clock, () => queue.waiting() === 1);
    assert.equal(h.situations().filter((event) => event.event === "requested").length, 1);
    if (tps === 0) server.stop();
    const age = server.age;
    await clock.advance(2_000);
    assert.equal(server.age - age, tps === 0 ? 0 : tps * 2);
    if (ending === "dawn") decisions.end("night", "day came", h.runtime.snapshot);
    if (ending === "death") decisions.observe({ ...h.runtime.snapshot, health: 0 });
    if (ending === "stop") decisions.stopFor(null);
    await clock.settle(decisions.settled(), 20_000); await flush();
    assert.equal(queue.waiting(), 0);
    release(); await occupying; await flush();
    assert.equal(models.action.requests.length, 1, "only the occupying call dispatched");
    assert.equal(h.situations().filter((event) => event.event === "decided").length, 0);
    assert.equal(h.situations().filter((event) => event.event === "ended").length, 1);
    assert.equal(queue.inFlight(), 0);
    const records = h.situations().length;
    await clock.advance(60_000);
    assert.equal(h.situations().length, records, "no late journal or choice");
    assert.equal(clock.pendingGlobalTimers(), 0);
    if (tps === 0) assert.equal(server.age, age);
  } finally { release(); removeTime(); server.stop(); decisions.stopFor(null); await occupying; await h.stop(); }
});

test("a situation answer waits for a deferred combat stance choice and its following step finishes", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.durations.navigate = 0;
  h.runtime.walkOnNavigate = true;
  const keeper = h.agent["stanceKeeper"];
  const choose = keeper.choose.bind(keeper);
  let release = () => {};
  let begun = false;
  const held = new Promise<void>((resolve) => { release = resolve; });
  keeper.choose = async (name) => { begun = true; await held; return choose(name); };
  h.action.reply({ step: { skill: "combat_stance", stance: "balanced" } }, HOME, { done: "home" });
  try {
    await h.start();
    await reaches(clock, () => begun || work.steps.length > 0);
    assert.equal(begun, true, "the stance choice began");
    const running = work.running;
    assert.ok(running);
    await h.night();
    await reaches(clock, () => h.situations().some((event) => event.event === "decided"));
    assert.equal(running.controller.signal.aborted, false);
    assert.equal(work.steps.length, 0, "the choice is still finishing");
    assert.equal(h.runtime.submitted.some((call) => call.tool === "navigate"), false);
    release();
    await reaches(clock, () => h.events.some((event) => event.kind === "step" && event.step === "go to 100 64 0" && event.outcome === "done"));
    assert.equal(work.steps[0]?.outcome, "done");
    assert.match(work.steps[0]?.detail ?? "", /^combat stance balanced /u);
    assert.equal(h.runtime.snapshot.position.x, 100);
    assert.equal(h.runtime.cancelled.length, 0);
  } finally { release(); keeper.choose = choose; await h.stop(); }
});

test("a skipped one-option night journals normal or low vitals, finishes work and lets the next night raise", async () => {
  for (const low of [false, true]) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = setup(clock, { persona: { ...testPersona(), boldness: "bold" } });
    h.runtime.durations.collect_block = 100;
    h.runtime.snapshot = { ...h.runtime.snapshot, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.24 } };
    const work = ordinary(h);
    h.action.reply(FETCH, CARRY);
    try {
      await h.start();
      await reaches(clock, () => work.running !== null);
      const running = work.running;
      if (low) await h.sample({ health: 8, food: 5, foods: [] });
      const requests = h.action.requests.length;
      await h.night();
      assert.equal(h.action.requests.length, requests);
      assert.equal(work.running, running);
      assert.equal(running?.controller.signal.aborted, false);
      const last = h.situations().at(-1);
      assert.equal(last?.event, "skipped");
      assert.equal(last?.reason, "one option");
      assert.deepEqual(last?.offeredForms, ['{"done":"carry on"}']);
      assert.deepEqual(last?.caution, { curveVersion: "overworld-v1", danger: 1, factor: 1, chance: 0, draw: 0, playSafe: false, boldness: "bold", exposure: .24 });
      assert.deepEqual(last?.hidden, ["dig an emergency shelter here: chance 0, draw 0: off"]);
      assert.deepEqual(last?.weigh, ["boldness bold (cautious, steady or bold)", "gear: armour 0 points, bare hands; risk with this gear 24% (100% = no gear)", low ? "health 8/20" : "health 20/20", low ? "food 5/20, you do not heal by yourself, you cannot sprint, no food carried" : "food 20/20, no food carried", "your own goal"]);
      await reaches(clock, () => work.steps.some((step) => step.outcome === "done"));
      await h.sample({ clock: { timeOfDay: 2_000, phase: "day", minutesUntilChange: 10, sleeping: false }, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 1 } });
      await h.night();
      assert.equal(h.situations().some((event) => event.event === "raised" && event.situation === "night"), true);
    } finally { await h.stop(); }
  }
});

test("night respawn with recoverable things is raised despite high gear", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { persona: { ...testPersona(), boldness: "bold" } });
  h.runtime.snapshot = { ...h.runtime.snapshot, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.24 } };
  ordinary(h);
  h.action.reply(FETCH, CARRY, CARRY);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: { dimension: "overworld", position: { x: 10, y: 64, z: 0 }, observedAt: "2026-11-16T10:00:00Z", minutesAgo: 1, cause: "death", worldTicksAgo: null, carried: null } };
    h.agent["situations"].raise({ kind: "respawn", cause: "respawn", raisedAt: 0 }, h.runtime.snapshot);
    const raised = h.situations().find((event) => event.event === "raised" && event.situation === "respawn");
    assert.ok(raised?.options?.includes("go back for your things"));
    assert.equal(raised?.hidden, undefined);
    assert.ok(raised?.offeredForms?.includes('{"skill":"dig_shelter"}'));
  } finally { await h.stop(); }
});

for (const ending of ["dawn", "stop", "death"] as const) test(`${ending} drops a held decision at once and tells its captured requester once`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h, "Bob");
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH);
  h.chat.reply({ say: "The event ended." });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    if (ending === "death") await h.sample({ health: 7 }); else await h.night();
    assert.equal(h.action.requests.length, 2);
    if (ending === "dawn") await h.sample({ clock: { timeOfDay: 23_459, phase: "day", minutesUntilChange: 13_083 / 1_200, sleeping: false } });
    if (ending === "death") await h.sample({ health: 0 });
    if (ending === "stop") h.agent["stopWorkOf"]("Bob");
    await clock.settle(h.agent["situations"].settled(), 500);
    await reaches(clock, () => h.chat.requests.length === 1);
    assert.equal(h.situations().filter((event) => event.event === "ended").length, 1);
    assert.equal(h.situations().at(-1)?.detail, ending === "dawn" ? "day came" : ending === "death" ? "died" : "stopped by Bob");
    const notification = h.chat.requests[0]?.at(-1)?.content ?? "";
    assert.doesNotMatch(notification, /You are working on|Now you start/u, "event endings never claim the stopped order is active or starting a phase");
    assert.doesNotMatch(notification, /reply with an empty say/u, "the captured requester must hear the event");
    assert.ok(notification.includes(ending === "dawn" ? "day came" : ending === "death" ? "died" : "stopped by Bob"));
    h.action.reply(HOME);
    answer();
    await flush();
    assert.equal(h.runtime.submitted.some((call) => call.tool === "navigate"), false, "the detached answer submits nothing");
    assert.equal(h.chat.requests.length, 1);
  } finally { await h.stop(); }
});

for (const reply of ["done", "give_up", "limit"] as const) test(`model ${reply} closes the situation once, keeps later context and resumes work`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.durations.navigate = 100;
  h.runtime.walkOnNavigate = true;
  h.action.reply(FETCH, HOME, reply === "give_up" ? { give_up: "home" } : reply === "done" ? { done: "home" } : { step: { ...HOME.step, x: 200 } }, FETCH);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.stack.at(-1)?.situation !== null && h.runtime.submitted.some((call) => call.tool === "navigate"));
    const event = h.stack.at(-1)!;
    if (reply === "limit") event.taken = h.agent["options"].persona.settings.maxStepsPerObjective;
    await reaches(clock, () => h.runtime.submitted.filter((call) => call.tool === "collect_block").length === 2);
    const prompt = h.action.requests[2]?.at(-1)?.content ?? "";
    assert.match(prompt, /leave this event/u);
    assert.match(prompt, /Set aside: "get 2 oak logs"/u);
    assert.match(prompt, /Weigh: boldness steady/u);
    assert.doesNotMatch(prompt, /"skill":"wait"/u);
    assert.deepEqual(h.stack, [work]);
    assert.equal(h.situations().filter((entry) => entry.event === "ended").length, 1);
    h.agent["situations"].closed(event, "duplicate close");
    assert.equal(h.situations().filter((entry) => entry.event === "ended").length, 1);
  } finally { await h.stop(); }
});

for (const underOrder of [false, true]) test(`dawn ends the night situation ${underOrder ? "under an order" : "at home during craft"} and resumes the set-aside work`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.durations.navigate = 0;
  h.runtime.durations.craft_item = 100_000;
  h.action.reply(FETCH, HOME, { step: { skill: "craft_item", item: "stick", count: 4 } }, ...(underOrder ? [HOME, CARRY] : []), FETCH);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "craft_item"));
    const event = h.stack.at(-1)!;
    if (underOrder) {
      h.runtime.durations.navigate = 100;
      h.agent["take"]({ text: "walk for Alice", requester: "Alice", purpose: null });
      await reaches(clock, () => h.stack.at(-1)?.running?.step.skill === "go_to");
    }
    h.runtime.durations.collect_block = 0;
    await h.sample({ clock: { timeOfDay: 23_459, phase: "day", minutesUntilChange: 13_083 / 1_200, sleeping: false } });
    await reaches(clock, () => !h.stack.includes(event));
    assert.equal(h.situations().filter((entry) => entry.event === "ended" && entry.detail === "day came").length, 1);
    await reaches(clock, () => work.steps.some((step) => step.outcome === "done"));
  } finally { await h.stop(); }
});

test("dawn while dig_shelter climbs out does not cut it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  const controller = new AbortController();
  const event = newWork({ text: "night", requester: null, purpose: null }, null, { info: { kind: "night", cause: "Night", raisedAt: 0 }, order: null, told: true });
  event.running = { step: { skill: "dig_shelter" }, controller };
  h.stack.push(event);
  h.agent["situations"].end("night", "day came", h.runtime.snapshot);
  await flush();
  assert.equal(controller.signal.aborted, false);
  assert.ok(h.stack.includes(event));
  event.running = null;
  await h.agent["situations"].settled();
  assert.equal(h.stack.includes(event), false);
  assert.equal(h.situations().at(-1)?.detail, "day came");
});

for (const whispered of [false, true]) test(`a new ${whispered ? "whispered " : ""}order during a held event keeps running when the old answer returns`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h, "Bob");
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH);
  h.chat.reply({ say: "The work changed." });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    h.agent["take"]({ text: "new walk", requester: "Alice", purpose: null }, whispered ? "Alice" : null);
    h.action.reply(HOME, FETCH);
    answer();
    await reaches(clock, () => h.stack.at(-1)?.running !== null && h.stack.at(-1)?.objective.requester === "Alice");
    assert.equal(h.situations().at(-1)?.detail, "the work changed");
    assert.equal(h.stack.some((entry) => entry.situation !== null), false);
    assert.equal(h.stack.at(-1)?.running?.controller.signal.aborted, false);
    assert.equal(h.chat.requests.length, 1);
  } finally { await h.stop(); }
});

test("one order hears each of two event decisions once, including a whispered answer", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h, "Bob").whisperTo = "Bob";
  h.action.reply(FETCH, CARRY, CARRY);
  h.chat.reply({ say: "Night choice." }, { say: "Health choice." });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await h.sample({ health: 7 });
    await reaches(clock, () => h.runtime.said.length === 2);
    assert.equal(h.chat.requests.length, 2);
    assert.ok(h.runtime.submitted.filter((call) => call.tool === "send_message").every((call) => call.input.to === "Bob"));
    await h.sample({});
    assert.equal(h.chat.requests.length, 2);
  } finally { await h.stop(); }
});

test("low health on top of night closes after its step recovers and night goes on", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, HOME, HOME, HOME);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.stack.at(-1)?.running?.step.skill === "go_to");
    h.runtime.durations.navigate = 100;
    await h.sample({ health: 7 });
    await reaches(clock, () => h.stack.at(-1)?.situation?.info.kind === "low_health" && h.stack.at(-1)?.running !== null);
    const low = h.stack.at(-1)!;
    await h.sample({ health: 20 });
    assert.equal(low.running?.controller.signal.aborted, false, "recovery never cuts the running step");
    assert.ok(h.stack.includes(low));
    await reaches(clock, () => !h.stack.includes(low));
    await reaches(clock, () => h.stack.at(-1)?.situation?.info.kind === "night");
    assert.equal(h.situations().filter((entry) => entry.event === "ended" && entry.situation === "low_health").length, 1);
  } finally { await h.stop(); }
});

for (const held of [false, true]) test(`a second death ends ${held ? "a held respawn decision before respawn" : "the running respawn situation"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const release = held ? h.hold() : () => {};
  if (!held) h.action.reply(HOME);
  try {
    await h.start();
    h.runtime.die("Zombie");
    await h.sample({});
    await reaches(clock, () => held ? h.action.requests.length === 1 : h.runtime.submitted.some((call) => call.tool === "navigate"));
    await h.sample({ health: 0 });
    await clock.settle(h.agent["situations"].settled(), 500);
    if (!held) await reaches(clock, () => h.situations().some((entry) => entry.event === "ended"));
    assert.equal(h.situations().filter((entry) => entry.event === "ended").length, 1);
    h.runtime.die("Skeleton");
    h.action.reply(CARRY);
    await h.sample({ health: 20 });
    await reaches(clock, () => h.situations().filter((entry) => entry.event === "raised" && entry.situation === "respawn").length === 2);
    assert.equal(h.action.requests.length, 2);
    if (held) {
      await clock.settle(h.agent["situations"].settled(), 500);
      h.action.reply(HOME);
      release();
      await flush();
      assert.equal(h.runtime.submitted.some((call) => call.tool === "navigate"), false, "the old respawn answer cannot submit go_to");
    }
  } finally { await h.stop(); }
});

test("a respawn detaches a held night decision before raising its decision", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.hold()();
  h.hold();
  h.action.reply(FETCH);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    h.runtime.die("Zombie");
    h.action.reply(CARRY);
    await h.sample({});
    await reaches(clock, () => h.situations().some((entry) => entry.event === "decided" && entry.situation === "respawn"));
    assert.ok(h.situations().some((entry) => entry.event === "ended" && entry.situation === "night" && entry.detail === "died"));
  } finally { await h.stop(); }
});

test("later respawn call past five wall minutes keeps go back (no wall cut, spec D5) and refreshes age", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.durations.navigate = 100;
  h.action.reply(HOME, CARRY);
  try {
    await h.start();
    h.runtime.die("Zombie");
    h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: { ...h.runtime.snapshot.lastDeath!, minutesAgo: 2 } };
    await h.sample({});
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /go back for your things/u);
    h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: { ...h.runtime.snapshot.lastDeath!, minutesAgo: 6 } };
    await reaches(clock, () => h.action.requests.length >= 2);
    const later = h.action.requests[1]?.at(-1)?.content ?? "";
    assert.match(later, /go back for your things: \{"skill":"recover_items"\}/u);
    assert.doesNotMatch(later, /no longer takes them/u);
    assert.match(later, /last death 6 min ago/u);
  } finally { await h.stop(); }
});

test("a later respawn prompt follows its newest snapshot: items back in the inventory drop the pile sentence, its facts and go back; the respawn place stays the one at the raise", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.durations.navigate = 100;
  h.action.reply(HOME, CARRY);
  try {
    await h.start();
    h.runtime.die("Zombie");
    const died = { ...h.runtime.snapshot.lastDeath!, carried: [{ item: "stone", count: 2 }] };
    h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: died, recentDeaths: [died] };
    await h.sample({});
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    const work = h.stack.find((item) => item.situation?.info.kind === "respawn")!;
    const raised = work.situation!.info;
    assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /Your things lie at that place/u);
    h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "stone", count: 2 }], respawn: { kind: "bed", position: { x: 150, y: 70, z: 40 }, distance: null }, lastDeath: { ...died, minutesAgo: 6 }, recentDeaths: [{ ...died, minutesAgo: 6 }] };
    await reaches(clock, () => h.action.requests.length >= 2);
    const later = h.action.requests[1]?.at(-1)?.content ?? "";
    assert.match(later, /last death 6 min ago/u);
    assert.doesNotMatch(later, /go back for your things/u);
    assert.doesNotMatch(later, /Your things lie|dropped things vanish/u);
    assert.match(later, /and respawned at 0 64 0\./u);
    assert.doesNotMatch(later, /150 70 40/u);
    assert.equal(work.situation!.info, raised);
  } finally { await h.stop(); }
});

for (const night of [true, false]) test(`a respawn that carried nothing with one option is ${night ? "skipped at night" : "raised by day"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // Without the fight reflex and the dig, carry on is the only option: the night menu then has nothing to choose.
  const h = setup(clock, { persona: { ...testPersona(), skills: SKILL_NAMES.filter((skill) => skill !== "combat_stance" && skill !== "dig_shelter") } });
  h.action.reply(CARRY);
  try {
    await h.start();
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: night ? { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 } : { phase: "day", timeOfDay: 2_000, minutesUntilChange: 10 } };
    h.runtime.die("Zombie");
    h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: { ...h.runtime.snapshot.lastDeath!, carried: [] } };
    await h.sample({});
    await reaches(clock, () => h.situations().some((entry) => (entry.event === "raised" || entry.event === "skipped") && entry.situation === "respawn"));
    const entry = h.situations().find((item) => item.situation === "respawn" && (item.event === "raised" || item.event === "skipped"))!;
    assert.equal(entry.event, night ? "skipped" : "raised");
    if (night) assert.equal(entry.reason, "one option");
    assert.deepEqual(entry.offeredForms, ['{"done":"carry on"}']);
  } finally { await h.stop(); }
});

test("a player's stop ends pushed situations and decisions; the night stays handled", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.stack.at(-1)?.running?.step.skill === "go_to");
    h.agent["stopWorkOf"]("Bob");
    await h.sample({});
    assert.equal(h.stack.length, 0);
    assert.equal(h.situations().filter((entry) => entry.event === "ended").length, 1);
    assert.equal(h.situations().filter((entry) => entry.event === "raised").length, 1);
  } finally { await h.stop(); }
});

test("a covered bot at dusk has the open-sky report on, with no night event (plan 2026-11-15-p4-18-night-reflex-l2-part2 T9)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.snapshot = { ...h.runtime.snapshot, policy: { revision: "r1", digStraightDown: false, reportOpenSky: false } };
  const decisions = h.agent["situations"];
  decisions.underCover = async () => true;
  ordinary(h);
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    assert.equal(h.runtime.snapshot.policy?.reportOpenSky, false);
    await h.night();
    await reaches(clock, () => h.runtime.snapshot.policy?.reportOpenSky === true);
    assert.equal(h.runtime.snapshot.policy?.reportOpenSky, true);
    assert.equal(h.situations().filter((entry) => entry.event === "raised").length, 0);
  } finally { await h.stop(); }
});

test("an order on top of a covered night sets the open-sky report on as for an own goal (plan 2026-11-15-p4-18-night-reflex-l2-part2 T9)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.snapshot = { ...h.runtime.snapshot, policy: { revision: "r1", digStraightDown: false, reportOpenSky: false } };
  h.agent["situations"].underCover = async () => true;
  ordinary(h, "Bob");
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    await h.night();
    await reaches(clock, () => h.runtime.snapshot.policy?.reportOpenSky === true);
    assert.equal(h.situations().filter((entry) => entry.event === "raised").length, 0);
  } finally { await h.stop(); }
});

test("a fallback poll sets the open-sky report like any observation (plan 2026-11-15-p4-18-night-reflex-l2-part2 T9)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false }, policy: { revision: "r1", digStraightDown: false, reportOpenSky: false } };
  h.agent["situations"].underCover = async () => true;
  await h.agent["situations"].poll();
  assert.equal(h.runtime.snapshot.policy?.reportOpenSky, true);
});

test("a held open-sky write never holds back a fallback poll (plan 2026-11-15-p4-18-night-reflex-l2-part2 T9)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false }, policy: { revision: "r1", digStraightDown: false, reportOpenSky: false } };
  h.agent["situations"].underCover = async () => true;
  let writes = 0;
  h.runtime.setReportOpenSky = () => { writes++; return new Promise<boolean>(() => undefined); };
  await h.agent["situations"].poll();
  assert.equal(writes, 1);
});

test("stop while a cover read is held raises nothing after release", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH);
  let release!: () => void;
  const held = new Promise<boolean>((resolve) => { release = () => resolve(false); });
  const decisions = h.agent["situations"];
  const cover = decisions.underCover.bind(decisions);
  let reading = false;
  decisions.underCover = () => { reading = true; return held; };
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => reading);
    h.agent["stopWorkOf"]("Bob");
    release();
    await flush();
    assert.equal(h.situations().length, 0);
    assert.equal(h.action.requests.length, 1);
  } finally { release(); decisions.underCover = cover; await h.stop(); }
});

test("an order above a pushed situation completes then resumes it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, HOME, { step: { ...HOME.step, x: 200 } }, CARRY, { step: { ...HOME.step, x: 300 } });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    const event = h.stack.at(-1)!;
    h.runtime.durations.navigate = 10;
    h.agent["take"]({ text: "new order", requester: "Alice", purpose: null });
    await reaches(clock, () => h.runtime.submitted.some((call) => call.input.x === 300));
    assert.equal(h.stack.at(-1), event);
    assert.equal(h.situations().filter((entry) => entry.event === "ended").length, 0);
  } finally { await h.stop(); }
});

test("dawn drops an idle held decision and the next order finishes", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.hold();
  h.runtime.durations.navigate = 0;
  try {
    await h.start();
    await h.night();
    await reaches(clock, () => h.action.requests.length === 1);
    await h.sample({ clock: { timeOfDay: 23_459, phase: "day", minutesUntilChange: 13_083 / 1_200, sleeping: false } });
    await clock.settle(h.agent["situations"].settled(), 500);
    h.action.reply(HOME, CARRY);
    h.agent["take"]({ text: "walk", requester: "Alice", purpose: null });
    await reaches(clock, () => h.events.some((event) => event.kind === "step" && event.outcome === "done"));
    assert.equal(h.situations().filter((event) => event.event === "ended").length, 1);
  } finally { await h.stop(); }
});

test("a stale fallback status answer cannot detach the new life's held respawn decision", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  h.runtime.die("Zombie");
  decisions.observe(h.runtime.snapshot);
  await flush();
  const held = h.runtime.holdNextStatus();
  const read = decisions.status();
  await clock.settle(held.started, 500);
  h.hold();
  try {
    h.runtime.die("Skeleton");
    decisions.observe(h.runtime.snapshot);
    await reaches(clock, () => h.action.requests.length === 1);
    held.release();
    await read;
    await flush();
    assert.equal(h.situations().filter((event) => event.event === "ended").length, 0);
  } finally { held.release(); decisions.stopFor(null); await h.stop(); }
});

const UNSAFE = [
  ["in a boat", { vehicle: { id: 12, name: "oak_boat" } }],
  ["while swimming", { footing: { onGround: true, inWater: true, inLava: false } }],
  ["in lava", { footing: { onGround: true, inWater: false, inLava: true } }],
  ["mid-fall", { footing: { onGround: false, inWater: false, inLava: false } }],
  ["with unknown footing", { footing: undefined }],
  ["with unknown footing and a known vehicle", { footing: undefined, vehicle: { id: 12, name: "oak_boat" } }],
  ["while asleep", { clock: { timeOfDay: 13_000, phase: "night", minutesUntilChange: 10_459 / 1_200, sleeping: true } }],
] as const;

for (const [where, change] of UNSAFE) test(`an answer ${where} waits for a fresh land read`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    await reaches(clock, () => work.running !== null);
    await h.night();
    // The raising sample was on land; only the answer's new read sees the hazard.
    h.runtime.snapshot = { ...h.runtime.snapshot, ...change };
    answer();
    await reaches(clock, () => h.stack.length === 2);
    await flush();
    assert.equal(work.running?.controller.signal.aborted, false, "a stale land sample cannot authorize a stop");
    assert.equal(h.runtime.submitted.some((call) => call.tool === "navigate"), false);
    await h.sample({ vehicle: null, footing: { onGround: true, inWater: false, inLava: false }, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } });
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(work.steps[0]?.outcome, "interrupted");
    assert.equal(h.runtime.cancelled.length, 1);
  } finally { await h.stop(); }
});

// `sleep` is not here: a chosen step ends it (a7 Design C), tested in sleep-stop.test.ts.
for (const skill of ["eat", "equip", "equip best", "dig_shelter"] as const) test(`an answer during ${skill} lets the step finish, even before sleeping metadata arrives`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  const controller = new AbortController();
  const step = skill === "equip best" ? stepSchema.parse({ skill: "equip", best: true }) : skill === "equip" ? { skill, item: "iron_sword" } as const : skill === "eat" ? { skill, food: "bread" } as const : { skill };
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
  work.running = { step, controller };
  h.action.reply(HOME);
  h.agent["situations"].raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
  await clock.settle(h.agent["situations"].settled(), 20_000);
  assert.equal(controller.signal.aborted, false);
  work.running = null;
  await h.start();
  try {
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(controller.signal.aborted, false, "the finished protected step's pending stop is gone");
  } finally { await h.stop(); }
});

for (const tps of [20, 10, 0]) test(`${tps || "stopped"} tps: a delayed safety read cannot stop a replacement step`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const server = createFakeServer(clock, { ticksPerSecond: tps || 20 });
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
  const old = new AbortController();
  work.running = { step: FETCH.step, controller: old };
  const held = h.runtime.holdNextStatus();
  h.action.reply(HOME);
  try {
    h.agent["situations"].raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
    await clock.settle(held.started, 20_000);
    const replacement = new AbortController();
    work.running = { step: FETCH.step, controller: replacement };
    if (tps === 0) server.stop();
    const age = server.age;
    await clock.advance(2_000);
    assert.equal(server.age - age, tps * 2);
    held.release();
    await flush();
    h.agent["situations"].observe(h.runtime.snapshot);
    await flush();
    assert.equal(old.signal.aborted, false);
    assert.equal(replacement.signal.aborted, false);
    assert.equal(clock.pendingGlobalTimers(), 0);
  } finally { held.release(); server.stop(); await h.stop(); }
});

for (const end of ["itself", "dawn", "stop", "death"] as const) test(`a pending stop is cleared when the step ends by ${end}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.snapshot = { ...h.runtime.snapshot, footing: undefined };
  if (end === "itself" || end === "dawn") h.runtime.durations.collect_block = 100;
  h.action.reply(FETCH, HOME, HOME);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.stack.length === 2);
    assert.equal(work.running?.controller.signal.aborted, false);
    const event = h.stack[1]!;
    if (end === "dawn") h.agent["situations"].end("night", "day came", h.runtime.snapshot);
    if (end === "stop") h.agent["stopAll"]();
    if (end === "death") h.runtime.die("Zombie");
    if (end === "itself" || end === "dawn") {
      // Complete the existing action through its fake-runtime answer, without interrupting the step.
      h.runtime.durations.navigate = 0;
      await reaches(clock, () => work.steps.length > 0);
      assert.equal(work.steps[0]?.outcome, "done");
    } else {
      work.step?.abort();
      await reaches(clock, () => work.steps.length > 0);
    }
    if (end === "dawn") assert.equal(h.stack.includes(event), false);
    if (end === "stop") h.stack.push(newWork({ text: "walk", requester: null, purpose: null }, null, null, { kind: "step", thought: "", step: HOME.step }));
    await h.sample({ footing: { onGround: true, inWater: false, inLava: false } });
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(h.stack.at(-1)?.running?.controller.signal.aborted ?? false, false);
  } finally { await h.stop(); }
});

for (const ending of ["land", "dawn", "stop"] as const) test(`a failed fresh safety read retries on observe unless ${ending} ends it`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
  const controller = new AbortController();
  work.running = { step: FETCH.step, controller };
  const status = h.runtime.status.bind(h.runtime);
  let failed = false;
  h.runtime.status = () => { if (!failed) { failed = true; return Promise.reject(new Error("transport away")); } return status(); };
  h.action.reply(HOME);
  h.agent["situations"].raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
  await clock.settle(h.agent["situations"].settled(), 20_000);
  await flush();
  assert.equal(controller.signal.aborted, false);
  if (ending === "dawn") h.agent["situations"].end("night", "day came", h.runtime.snapshot);
  if (ending === "stop") h.agent["situations"].stopFor("Bob");
  h.agent["situations"].observe(h.runtime.snapshot);
  await flush();
  assert.equal(controller.signal.aborted, ending === "land");
});

for (const reply of ["done", "give_up", "unusable"] as const) test(`dusk asks while the step runs; ${reply} carries on without changing work`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.durations.collect_block = 100;
  const work = ordinary(h);
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH, ...(reply === "done" ? [CARRY] : reply === "give_up" ? [{ give_up: "keep going" }] : Array(6).fill("nope")));
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    assert.equal(h.action.requests.length, 2, "the event asks beside get_items");
    assert.equal(work.running?.controller.signal.aborted, false);
    assert.deepEqual(h.runtime.cancelled, [], "raising cancels nothing");
    await clock.advance(250);
    answer();
    await reaches(clock, () => h.situations().some((event) => event.event === "decided"));
    h.hold();
    assert.deepEqual(h.stack, [work]);
    assert.equal(work.running?.controller.signal.aborted, false);
    const decided = h.situations().find((event) => event.event === "decided");
    assert.equal(decided?.answer, reply === "unusable" ? "no usable answer" : "carried on");
    assert.equal(decided?.choiceForm, reply === "unusable" ? null : '{"done":"carry on"}');
    assert.ok((decided?.latencyMs ?? 0) >= 250);
    await h.sample({ clock: { timeOfDay: 14_000, phase: "night", minutesUntilChange: 9_459 / 1_200, sleeping: false } });
    assert.equal(h.situations().filter((event) => event.event === "raised").length, 1, "one ask in the night");
    assert.equal(h.action.requests.length, reply === "unusable" ? 7 : 2);
    await reaches(clock, () => work.steps.length === 1);
    assert.equal(work.steps[0]?.outcome, "done", "the original get_items finishes normally");
  } finally { await h.stop(); }
});

test("an answer to go home pushes the situation and runs go_to with no extra model call", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.deepEqual(h.stack.map((entry) => entry.situation?.info.kind ?? "own"), ["own", "night"]);
    assert.equal(h.action.requests.length, 2);
    assert.equal(work.steps[0]?.outcome, "interrupted");
    assert.equal(h.stack[1]?.taken, 1);
  } finally { await h.stop(); }
});

test("the step ends before the answer: the next step waits", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.durations.collect_block = 20;
  h.runtime.durations.navigate = 0;
  h.runtime.walkOnNavigate = true;
  const work = ordinary(h);
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH, CARRY, HOME, { done: "arrived" });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => work.steps.length === 1);
    assert.equal(work.steps[0]?.outcome, "done");
    assert.equal(h.action.requests.length, 2, "no next decision before the event answer");
    answer();
    await reaches(clock, () => work.steps.length === 2);
    assert.equal(work.steps[1]?.outcome, "done", "the next action finishes after carry-on");
    assert.equal(h.runtime.snapshot.position.x, 100);
    assert.equal(work.running, null);
    assert.equal(work.step, null);
  } finally { await h.stop(); }
});

for (const kind of ["work", "refused work", "repeated work", "goal"] as const) for (const answerFirst of [false, true]) for (const carry of [false, true]) test(`${kind} answer ${answerFirst ? "after" : "before"} held event answer: ${carry ? "accepted after carry-on" : "dropped when a situation is pushed"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const goal = kind === "goal";
  const refused = kind === "refused work";
  const repeated = kind === "repeated work";
  const h = setup(clock, goal ? { persona: testPersona({ goal: "make a home" }) } : {});
  const work = goal ? null : ordinary(h, kind === "work" ? null : "Bob");
  const key = stepKey(FETCH.step);
  const label = describeStep(FETCH.step);
  if (refused) for (let i = 0; i < 2; i++) h.agent["failedSteps"].remember(work!.objective, label, key, "blocked", "", h.runtime.snapshot.position);
  if (repeated) {
    work!.steps.push({ step: label, outcome: "done", detail: "collected 2 oak_log" });
    work!.carried.push("");
  }
  const workAnswer = goal ? h.planner.hold() : h.hold();
  const eventAnswer = h.hold();
  const eventReply = carry ? CARRY : HOME;
  const replies = Array(refused ? 3 : repeated ? 2 : 1).fill(FETCH);
  if (goal) {
    h.planner.reply({ objective: "get 2 oak logs", for: "woodcutting" });
    h.action.reply(eventReply, FETCH);
  } else h.action.reply(...(answerFirst ? [eventReply, ...replies] : [...replies, eventReply]));
  h.chat.reply({ say: "I cannot get those logs." });
  try {
    await h.start();
    await reaches(clock, () => (goal ? h.planner : h.action).requests.length === 1);
    await h.night();
    assert.equal(h.action.requests.length, goal ? 1 : 2);
    assert.deepEqual(h.runtime.cancelled, []);
    if (answerFirst) eventAnswer(); else workAnswer();
    await flush();
    assert.equal(h.runtime.submitted.filter((call) => call.tool === "collect_block" || call.tool === "navigate").length, 0, "no step starts ahead of both answers");
    assert.equal(h.events.some((event) => event.kind === "objective" && event.event === "own"), false);
    assert.equal(work?.refused.size ?? 0, 0, "pending event fences refusal mutations");
    assert.equal(work?.sentBackSteps.size ?? 0, 0, "pending event fences send-back memory");
    if (answerFirst) workAnswer(); else eventAnswer();
    await reaches(clock, () => carry && refused ? !h.stack.includes(work!) : h.runtime.submitted.some((call) => call.tool === (carry ? "collect_block" : "navigate")));
    if (work !== null) {
      assert.equal(work.badReplies, 0);
      assert.equal(work.taken, carry && !refused ? 1 : 0);
      assert.equal(work.refused.get(key) ?? 0, carry && refused ? 3 : 0);
      assert.equal(work.sentBackSteps.has(label), carry && repeated);
      assert.equal(h.stack.includes(work), !(carry && refused));
      assert.equal(h.events.some((event) => event.kind === "objective" && event.event === "finished"), carry && refused);
    } else assert.equal(h.events.some((event) => event.kind === "objective" && event.event === "own"), carry);
    assert.equal(h.logs.some((line) => line.includes("work loop error")), false);
    assert.equal(h.runtime.submitted.filter((call) => call.tool === "collect_block").length, carry && !refused ? 1 : 0);
  } finally { workAnswer(); await h.stop(); }
});

for (const errorFirst of [false, true]) test(`unusable work reply ${errorFirst ? "before a held situation answer" : "after situation push"} does not count or finish the set-aside order`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h, "Bob");
  work.badReplies = 1;
  work.taken = h.agent["options"].persona.settings.maxSameStepInARow - 1;
  work.failing = { skill: "get_items", count: h.agent["options"].persona.settings.maxSkillFailuresInARow - 1 };
  const before = { taken: work.taken, failing: { ...work.failing } };
  const workAnswer = h.hold();
  const eventAnswer = h.hold();
  h.action.reply(...(errorFirst ? ["nope", "nope", "nope", HOME] : [HOME, "nope", "nope", "nope"]));
  try {
    await h.start();
    await reaches(clock, () => h.action.requests.length === 1);
    await h.night();
    if (errorFirst) workAnswer(); else eventAnswer();
    await flush();
    assert.equal(work.badReplies, 1, "a pending decision fences the error too");
    if (errorFirst) eventAnswer(); else workAnswer();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.ok(h.stack.includes(work));
    assert.equal(work.badReplies, 1);
    assert.equal(work.taken, before.taken);
    assert.deepEqual(work.failing, before.failing);
    assert.equal(h.events.some((event) => event.kind === "objective" && event.event === "finished"), false);
    assert.equal(h.chat.requests.length, 1, "only the accepted situation decision narrates");
  } finally { await h.stop(); }
});

test("an unusable reply on still-current work counts and ends the order as before", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h, "Bob");
  work.badReplies = 1;
  h.runtime.snapshot = { ...h.runtime.snapshot, health: 7 };
  h.action.reply(CARRY, "nope", "nope", "nope");
  h.chat.reply({ say: "I cannot work it out." });
  try {
    await h.start();
    await reaches(clock, () => !h.stack.includes(work));
    assert.equal(work.badReplies, 2);
    assert.ok(h.events.some((event) => event.kind === "objective" && event.event === "finished" && event.outcome === "failed"));
  } finally { await h.stop(); }
});

test("held situation status read does not delay reading and applying a player stop", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { noGain: { minutes: 5, sampleMs: 30_000 } });
  ordinary(h, "Bob");
  h.action.reply(FETCH, CARRY);
  h.chat.reply({ say: "Stopping.", route: "stop", request: "" });
  let release = () => {};
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
    const held = h.runtime.holdNextStatus();
    release = held.release;
    await clock.settle(held.started, 20_000);
    h.runtime.inbox.push(say("Bob", "Ayla, stop"));
    await reaches(clock, () => h.agent.activity === "idle");
    release();
    await flush();
    assert.deepEqual(h.situations(), [], "the read from before stop is invalidated");
  } finally { release(); await h.stop(); }
});

test("a second event while a decision is in flight waits behind it; the same kind is dropped", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.hold()();
  const first = h.hold();
  h.action.reply(FETCH, CARRY, CARRY);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.sample({ health: 7 });
    assert.equal(h.action.requests.length, 2);
    await h.night();
    await h.sample({ health: 3 });
    assert.equal(h.action.requests.length, 2, "only one decision in flight");
    first();
    await reaches(clock, () => h.situations().filter((event) => event.event === "decided").length === 2);
    assert.deepEqual(h.situations().filter((event) => event.event === "raised").map((event) => event.situation), ["low_health", "night"]);
    assert.equal(h.action.requests.length, 3);
  } finally { await h.stop(); }
});

test("the model away at the event: the decision retries, the step keeps running", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.action.reply(FETCH, CARRY);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    h.action.unavailable(2);
    await h.night();
    await reaches(clock, () => h.situations().some((event) => event.answer === "carried on"));
    assert.equal(h.action.requests.length, 4);
    assert.equal(work.running?.controller.signal.aborted, false);
    assert.deepEqual(h.runtime.cancelled, []);
  } finally { await h.stop(); }
});

test("situation decisions are not paced; an idle goal-less bot's first death after startup raises respawn", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { persona: testPersona({ settings: { ...testPersona().settings, goalCallsPerMinute: 1 } }) });
  h.action.reply(HOME, CARRY);
  try {
    await h.start();
    h.runtime.die("Zombie");
    await h.sample({});
    await reaches(clock, () => h.situations().some((event) => event.situation === "respawn" && event.event === "decided"));
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    const before = clock.now();
    await h.sample({ health: 7 });
    await reaches(clock, () => h.situations().some((event) => event.situation === "low_health" && event.event === "decided"));
    assert.ok(clock.now() - before < 1_000, "no goal pacing for either event");
    assert.equal(h.planner.requests.length, 0);
  } finally { await h.stop(); }
});

test("poll reads nothing while samples come", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, CARRY);
  let reads = 0, groundChecks = 0; // the night menu's ground check reads one fresh status and then the shelter box (15 wide): counted apart
  const status = h.runtime.status.bind(h.runtime), blocksIn = h.runtime.blocksIn.bind(h.runtime);
  h.runtime.status = () => { reads++; return status(); }; h.runtime.blocksIn = (min, max) => { if (max.x - min.x === 14) groundChecks++; return blocksIn(min, max); };
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    const before = reads;
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
    await clock.advance(20_000);
    assert.deepEqual([groundChecks, reads - before - groundChecks], [1, 200], "one ground check for the night request, and only the 100 ms gain samples besides it: no extra status polls");
    assert.equal(h.situations().filter((event) => event.event === "raised").length, 1, "the samples reach the event watch");
  } finally { await h.stop(); }
});

test("a situation's planned step does not wait for an ordinary goal's spent budget", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { persona: testPersona({ settings: { ...testPersona().settings, goalCallsPerMinute: 1 } }) });
  ordinary(h);
  h.runtime.durations.collect_block = 0;
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    await reaches(clock, () => h.events.some((event) => event.kind === "step"));
    await h.night();
    const answered = clock.now();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.ok(clock.now() - answered < 1_000);
  } finally { await h.stop(); }
});

for (const eventFirst of [false, true]) test(`a goal error ${eventFirst ? "after" : "before"} a held situation answer is dropped without a work loop error`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { persona: testPersona({ goal: "make a home" }) });
  const goalAnswer = h.planner.hold();
  const eventAnswer = h.hold();
  h.planner.reply("nope", "nope", "nope");
  h.action.reply(HOME);
  try {
    await h.start();
    await reaches(clock, () => h.planner.requests.length === 1);
    await h.night();
    if (eventFirst) eventAnswer(); else goalAnswer();
    await flush();
    assert.equal(h.logs.some((line) => line.includes("work loop error")), false);
    if (eventFirst) goalAnswer(); else eventAnswer();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(h.logs.some((line) => line.includes("work loop error")), false);
  } finally { goalAnswer(); await h.stop(); }
});

for (const requester of [null, "Bob"]) for (const nested of [false, true]) test(`the decision prompt holds the event and weighs boldness, gear, health and food, and ${requester ?? "own goal"}${nested ? " under a night walk" : ""}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { persona: testPersona({ boldness: "cautious" }) });
  const work = ordinary(h, requester);
  if (nested) h.stack.push(newWork({ text: "night walk", requester: null, purpose: null }, null, { info: { kind: "night", cause: "night", raisedAt: 0 }, order: requester === null ? null : work, told: false }, { kind: "step", thought: "", step: HOME.step }));
  if (nested) h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
  h.action.reply(...(nested ? [CARRY] : [FETCH, CARRY]));
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === (nested ? "navigate" : "collect_block")));
    if (nested) await h.sample({ health: 7 }); else await h.night();
    const prompt = h.action.requests.at(-1)?.at(-1)?.content ?? "";
    assert.match(prompt, nested ? /Running now: go to 100 64 0/u : /- Event: Night has just fallen/u);
    const whose = requester === null ? "your own goal" : "order from Bob";
    const { health, food } = h.runtime.snapshot;
    const vitals = [`health ${health}/20`, `food ${food}/20, no food carried`];
    assert.ok(prompt.includes(`- Weigh: boldness cautious (cautious, steady or bold); gear: armour 0 points, bare hands; ${vitals.join("; ")}; ${whose}`));
    const raised = h.situations().find((event) => event.event === "raised");
    assert.ok(raised);
    assert.deepEqual(raised.weigh, ["boldness cautious (cautious, steady or bold)", "gear: armour 0 points, bare hands", ...vitals, whose]);
    assert.equal("hidden" in raised, false);
  } finally { await h.stop(); }
});

/** A survival policy the runtime would report before any stance edit: revision r1, critical health 20. */
const STANCE_POLICY = { revision: "r1", digStraightDown: false, criticalHealth: 20, combatDefaults: DEFAULT_COMBAT_POLICY, combatSet: { critical_health: 20 } };

test("a night respawn bypasses the draw and offers digging beside the fight reflex", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { persona: testPersona({ boldness: "bold" }) });
  ordinary(h);
  h.action.reply(HOME, CARRY);
  try {
    await h.start();
    await h.sample({ clock: { timeOfDay: 13_000, phase: "night", minutesUntilChange: 2, sleeping: false }, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.24 } });
    h.agent["situations"].raise({ kind: "respawn", cause: "respawn", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.situations().some((entry) => entry.event === "decided" && entry.situation === "respawn"));
    const raised = h.situations().find((entry) => entry.event === "raised" && entry.situation === "respawn")!;
    assert.equal(raised.options?.length, 3);
    assert.ok(raised.offeredForms?.includes('{"skill":"dig_shelter"}'));
    assert.ok(raised.options?.some((label) => label.startsWith("change how your fight reflex acts")));
  } finally { await h.stop(); }
});

test("polling a situation never sets the combat policy", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, CARRY);
  h.hold()();
  const answer = h.hold();
  const signals: AbortSignal[] = [];
  const next = h.mind.next.bind(h.mind);
  h.mind.next = (input, signal) => { if (input.situation?.deciding && signal) signals.push(signal); return next(input, signal); };
  const calls: unknown[] = [];
  const set = h.runtime.setCombatPolicy.bind(h.runtime);
  h.runtime.setCombatPolicy = (...args: Parameters<typeof set>) => { calls.push(args); return set(...args); };
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.sample({ policy: STANCE_POLICY, health: 7 });
    await reaches(clock, () => h.situations().some((entry) => entry.event === "raised" && entry.situation === "low_health"));
    assert.equal(h.situations().some((entry) => entry.event === "decided" && entry.situation === "low_health"), false);
    await h.sample({ health: 6 });
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.aborted, false, "polling does not abort the pending model request");
    assert.equal(h.situations().some((entry) => entry.event === "decided" && entry.situation === "low_health"), false);
    assert.deepEqual(calls, [], "no keep or set call while the situation is polled and held");
    answer();
    await reaches(clock, () => h.situations().some((entry) => entry.event === "decided" && entry.situation === "low_health"));
  } finally { await h.stop(); }
});

for (const [health, raises] of [[12, false], [11.9, true]] as const) test(`defend_and_run at criticalHealth 12 raises low health at ${health}: ${raises}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(HOME);
  try {
    await h.start();
    await h.sample({ policy: STANCE_POLICY });
    await h.agent["stanceKeeper"].choose("defend_and_run");
    await h.sample({ health });
    if (raises) await reaches(clock, () => h.situations().some((entry) => entry.event === "raised" && entry.situation === "low_health"));
    else await clock.settle(h.agent["situations"].settled(), 500);
    assert.equal(h.situations().some((entry) => entry.event === "raised" && entry.situation === "low_health"), raises);
  } finally { await h.stop(); }
});

test("the raised situation input carries the combat stance view of its raise snapshot", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.fights = [{ at: "2026-11-27T10:00:01.000Z", response: "fight", outcome: "target_died", threats: ["Zombie"], healthBefore: 20, healthAfter: 16, policyRevision: null, killedTargetIds: [7] }];
  ordinary(h);
  h.action.reply(HOME);
  const next = h.mind.next.bind(h.mind);
  const seen: Parameters<typeof next>[0][] = [];
  h.mind.next = (input, signal) => { seen.push(input); return next(input, signal); };
  try {
    await h.start();
    await h.sample({ health: 7 });
    await reaches(clock, () => h.situations().some((entry) => entry.event === "raised" && entry.situation === "low_health"));
    const deciding = seen.find((input) => input.situation?.deciding === true);
    assert.ok(deciding, "the raise asked the model");
    assert.equal(deciding.combatStance?.name, h.agent["stanceKeeper"].chosen);
    assert.equal(deciding.combatStance?.inForce, false);
    assert.equal(deciding.combatStance?.fights, "last 1 fights: other stance won 1, lost 4 health");
    const raised = h.situations().find((entry) => entry.event === "raised" && entry.situation === "low_health")!;
    assert.ok(raised.options?.some((label) => label.includes("last 1 fights: other stance won 1, lost 4 health")));
  } finally { await h.stop(); }
});

test("the fight reflex option, taken at low health, runs combat_stance in place and the ordinary work goes on", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.fights = [{ at: "2026-11-27T10:00:01.000Z", response: "fight", outcome: "target_died", threats: ["Zombie"], healthBefore: 20, healthAfter: 16, policyRevision: null, killedTargetIds: [7] }];
  const work = ordinary(h);
  h.runtime.durations.navigate = 0;
  h.runtime.walkOnNavigate = true;
  const next = h.mind.next.bind(h.mind);
  const seen: Parameters<typeof next>[0][] = [];
  h.mind.next = (input, signal) => { seen.push(input); return next(input, signal); };
  h.action.reply(FETCH, { step: { skill: "combat_stance", stance: "defend_and_run" } }, CARRY, HOME, { done: "home" });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    h.runtime.durations.collect_block = 0;
    await h.sample({ policy: STANCE_POLICY });
    await h.sample({ health: 7 });
    await reaches(clock, () => h.situations().some((entry) => entry.event === "ended" && entry.situation === "low_health"));
    assert.equal(h.agent["stanceKeeper"].chosen, "defend_and_run");
    const later = seen.find((input) => input.situation?.deciding === false);
    assert.ok(later?.situation?.view.options.some((option) => option.label.startsWith("change how your fight reflex acts (now defend_and_run, in force")));
    assert.ok(later?.situation?.view.options.some((option) => option.label.includes("last 1 fights: other stance won 1, lost 4 health")));
    assert.equal(later?.situation?.objective?.text, "get 2 oak logs");
    assert.equal(h.stack.some((work) => work.situation !== null), false, "the reflex is gone");
    await reaches(clock, () => work.steps.some((step) => step.outcome === "done" && step.step === "go to 100 64 0"));
    assert.equal(h.runtime.snapshot.position.x, 100);
  } finally { await h.stop(); }
});

test("a night answer journals the offered form it matched, or its raw step when it is off the menu", async () => {
  const cases = [
    { step: { skill: "dig_shelter", minutes: 5 }, choiceForm: '{"skill":"dig_shelter"}' },
    { step: { skill: "go_to", x: 101, y: 64, z: 0 }, choiceForm: '{"skill":"go_to","x":101,"y":64,"z":0}' },
  ] as const;
  for (const { step, choiceForm } of cases) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const mind = scriptedMind().mind;
    mind.next = async () => ({ kind: "step" as const, step, thought: "" });
    const h = setup(clock, { mind, persona: { ...testPersona(), boldness: "cautious" }, random: () => 0 });
    const decisions = h.agent["situations"];
    ordinary(h);
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 }, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 1 } };
    decisions.underCover = async () => true;
    try {
      await decisions.watch.observe(h.runtime.snapshot);
      decisions.raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
      await clock.settle(decisions.settled(), 20_000);
      const decided = h.situations().find((entry) => entry.event === "decided" && entry.situation === "night")!;
      assert.equal(decided.choiceForm, choiceForm, JSON.stringify(step));
    } finally { decisions.stopFor(null); await h.stop(); }
  }
});
