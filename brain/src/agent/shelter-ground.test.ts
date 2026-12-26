// The dig offer meets the ground before each model request (plan 2026-11-28-risk-curve-a1 Task 1). The read is wall-time
// bounded and not paced by server ticks (the runtime answers from loaded chunks): the fake clock only, no tps rows.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { ModelUnavailable } from "../chat-model.ts";
import { digShelterFlow, searchShelter } from "../shelter/dig-in.ts";
import { describeNoSpot } from "../shelter/spot.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { KnownPlace, WorkInput } from "../mind.ts";
import { SKILL_NAMES, stepSchema } from "../actions.ts";
import { situationEventPart } from "../prompt-parts-event.ts";
import type { BlockArea, BotSnapshot, Position } from "../runtime-client.ts";
import { centre, DOOR, HOUSE, homeRig, INNER, OUTER, RECORD } from "../shelter/home-shelter-fixtures.test.ts";
import { runStep } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { checkShelterOffer, coveredForNight } from "./shelter-ground.ts";
import { HOME_STAY_LABEL } from "./shut-in-menu.ts";
import { HOME_SHELTER_LABEL, situationView, type SituationView } from "./situation-options.ts";
import { scriptedMind, testPersona } from "../testing.ts";
import { homePlot, setShelterTime, shelterRuntime } from "../skills/dig-shelter-fixture.test.ts";
import { FETCH, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

const DIG = '{"skill":"dig_shelter"}';
const CARRY_FORM = '{"done":"carry on"}';
const SLEEP_FORM = '{"skill":"sleep"}';
const HOME_FORM = '{"skill":"go_to","x":400,"y":64,"z":0}';
const NO_GROUND = "no ground near here";
const NIGHT = { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 } as const;
const BED_RESPAWN = { kind: "bed" as const, position: { x: 3, y: 64, z: 0 }, distance: 3 };
const DIED = { dimension: "overworld", position: { x: 10, y: 64, z: 0 }, observedAt: "2026-11-29T10:00:00Z", minutesAgo: 1, cause: "death", worldTicksAgo: null, carried: null };
const homeAt = (x: number): KnownPlace => ({ name: "Home", detail: "", own: true, house: { size: "small", style: "medieval", door: { x, y: 64, z: 0 }, facing: "north", materials: {} } });

/** A water world: the fake's dirt read as water, with the measured water kind (`view-blocks/contract.ts` `fluid`; the fake's `kindOf` lacks it). */
const flooded = (area: BlockArea): BlockArea => ({ blocks: new Map([...area.blocks].map(([key, name]) => [key, name === "dirt" ? "water" : name])), kinds: { ...area.kinds, water: { tool: null, solid: false, fullCube: false, harvest: null, fluid: true } } });

interface Options { readonly boldness?: "cautious" | "steady" | "bold"; readonly home?: number | null; readonly unavailable?: number; readonly random?: number; readonly noReflex?: boolean }

/** The real agent over the shared fake, its model input recorded, the ground water or dirt on demand, each `blocksIn` counted. */
function rig(clock: FakeClock, options: Options = {}) {
  const tiers = scriptedMind();
  const inputs: WorkInput[] = [];
  const next = tiers.mind.next.bind(tiers.mind);
  const state = { water: true, failures: options.unavailable ?? 0, afterFailure: () => {}, reads: [] as { min: { x: number; y: number; z: number } }[], blocksIn: null as null | ((area: BlockArea) => Promise<BlockArea>) };
  tiers.mind.next = async (input, signal) => {
    inputs.push(input);
    if (input.situation?.deciding === true && state.failures > 0) { state.failures--; state.afterFailure(); throw new ModelUnavailable("[LLM_UNAVAILABLE] action: the model server did not answer"); }
    return next(input, signal);
  };
  // `noReflex`: a persona without combat_stance, so a respawn menu has no fight-reflex option (`fightReflexOption`).
  const skills = options.noReflex === true ? SKILL_NAMES.filter((name) => name !== "combat_stance") : undefined;
  const h = setup(clock, { persona: { ...testPersona(), boldness: options.boldness ?? "cautious", ...(skills === undefined ? {} : { skills }) }, random: () => options.random ?? 0, mind: tiers.mind });
  const places = options.home == null ? [] : [homeAt(options.home)];
  h.agent["memory"].knownPlaces = () => places;
  const blocksIn = h.runtime.blocksIn.bind(h.runtime);
  h.runtime.blocksIn = async (min, max) => {
    // The shelter box (`shelterBox`: 15 wide, 9 high) only: the cover check of the night watch reads blocks too, as a plain column.
    const shelterBox = max.x - min.x === 14 && max.y - min.y === 8;
    if (shelterBox) state.reads.push({ min });
    const area = await blocksIn(min, max);
    if (!shelterBox) return area;
    return state.blocksIn !== null ? state.blocksIn(area) : state.water ? flooded(area) : area;
  };
  const decisions = h.agent["situations"];
  const raise = async (kind: "night" | "respawn" | "bedtime" | "low_health", snapshot: Partial<BotSnapshot> = {}) => {
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: NIGHT, ...snapshot };
    await decisions.watch.observe(h.runtime.snapshot);
    const info = kind === "low_health" ? { kind, health: 4, cause: "health", raisedAt: 0 } as const : { kind, cause: kind, raisedAt: 0 } as const;
    decisions.raise(info, h.runtime.snapshot);
  };
  const settle = () => clock.settle(decisions.settled(), 20_000);
  const rows = (event: string) => h.situations().filter((row) => row.event === event);
  const asked = () => inputs.filter((input) => input.situation?.deciding === true);
  return { ...h, tiers, inputs, state, decisions, raise, settle, rows, asked };
}
type Rig = ReturnType<typeof rig>;

/** One test body on a mocked clock, the agent always stopped at its end. */
function scene(name: string, body: (clock: FakeClock) => Promise<void>) {
  test(name, async () => { const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install(); await body(clock); });
}
const formsOf = (input: WorkInput) => input.situation!.view.options.map(({ form }) => form);
const withRig = async (clock: FakeClock, options: Options, body: (r: Rig) => Promise<void>) => { const r = rig(clock, options); try { await body(r); } finally { r.decisions.stopFor(null); await r.stop(); } };

scene("a far-home night on water is asked without the dig and the reason is on the options line at both shrink levels", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("night"); await r.settle();
    assert.deepEqual(r.rows("raised")[0]!.offeredForms, [CARRY_FORM, HOME_FORM, DIG], "the raised row keeps the menu at raise");
    const requested = r.rows("requested")[0]!;
    assert.deepEqual(requested.offeredForms, [CARRY_FORM, HOME_FORM]);
    assert.ok(requested.noGround?.startsWith("no ground near here to dig a closed hole in (of 169 columns"), String(requested.noGround));
    assert.ok(requested.hidden?.some((line) => line.startsWith(`dig an emergency shelter here: ${NO_GROUND}`)), String(requested.hidden));
    const input = r.asked()[0]!;
    assert.equal(formsOf(input).includes(DIG), false);
    // The reason on the options line at both levels is `prompt-parts.test.ts`; here the model's own input carries the row's reason, and the facts line goes at level 1.
    const part = situationEventPart(input.situation!);
    assert.equal(input.situation!.view.noGround, requested.noGround);
    assert.ok(part.render(1).includes(`Not listed: dig an emergency shelter here: ${NO_GROUND}`) && part.render(0).includes("- Facts:") && !part.render(1).includes("- Facts:"), "the facts line goes at level 1, the reason stays");
  });
});

scene("a night whose menu is carry on only after the ground read is skipped with no model request and frees the slot", async (clock) => {
  await withRig(clock, {}, async (r) => {
    await r.raise("night"); await r.settle();
    assert.deepEqual(r.rows("raised")[0]!.offeredForms, [CARRY_FORM, DIG]);
    const skipped = r.rows("skipped");
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0]!.reason, "one option");
    assert.ok(skipped[0]!.noGround?.startsWith("no ground near here to dig a closed hole in"));
    assert.deepEqual(skipped[0]!.offeredForms, [CARRY_FORM]);
    assert.equal(r.inputs.length, 0, "no model call");
    assert.equal(r.rows("requested").length + r.rows("decided").length, 0);
    // The slot is free: a respawn raised afterwards gets its request.
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("respawn", { lastDeath: DIED }); await r.settle();
    assert.equal(r.rows("requested").filter((row) => row.situation === "respawn").length, 1);
  });
});

scene("a respawn at night with carry on and the dig only is skipped once the dig is withheld, and the slot frees", async (clock) => {
  await withRig(clock, { noReflex: true }, async (r) => {
    await r.raise("respawn", { lastDeath: null }); await r.settle();
    assert.deepEqual(r.rows("raised").filter((row) => row.situation === "respawn")[0]!.offeredForms, [CARRY_FORM, DIG]);
    const skipped = r.rows("skipped").filter((row) => row.situation === "respawn");
    assert.equal(skipped.length, 1);
    assert.deepEqual([skipped[0]!.reason, skipped[0]!.offeredForms, skipped[0]!.noGround?.startsWith(NO_GROUND)], ["one option", [CARRY_FORM], true]);
    assert.equal(r.inputs.length, 0, "no model call");
    // The next action: a bedtime raised afterwards is asked (the slot was released).
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("bedtime", { clock: { phase: "day", timeOfDay: 12_600, minutesUntilChange: 10, sleeping: false }, respawn: BED_RESPAWN }); await r.settle();
    assert.equal(r.rows("requested").filter((row) => row.situation === "bedtime").length, 1);
  });
});

scene("the next action from a skipped night and from a menu asked without the dig", async (clock) => {
  for (const [name, home] of [["skipped", null], ["far home", 400]] as const) await withRig(clock, { home }, async (r) => {
    const work = ordinary(r); r.runtime.durations.collect_block = 100;
    r.tiers.action.reply(FETCH, home === null ? { done: "carry on" } : { step: { skill: "go_to", x: 400, y: 64, z: 0 } }, { done: "carry on" });
    await r.start(); await reaches(clock, () => work.running !== null);
    await r.night(); await r.settle();
    if (home === null) {
      assert.equal(r.rows("skipped").length, 1, name);
      await reaches(clock, () => work.steps.some((step) => step.outcome === "done"));
      return;
    }
    await reaches(clock, () => r.runtime.submitted.some((call) => call.tool === "navigate"));
    const event = r.stack.find((entry) => entry.situation?.info.kind === "night")!;
    const water = await r.decisions.laterInput(event, r.runtime.snapshot);
    assert.equal(water!.view.options.some(({ form }) => form === DIG), false);
    assert.ok(water!.view.noGround?.startsWith(NO_GROUND));
    r.state.water = false;
    const dry = await r.decisions.laterInput(event, r.runtime.snapshot);
    assert.ok(dry!.view.options.some(({ form }) => form === DIG) && dry!.view.noGround === undefined, "on ground the dig is offered again");
    const flow = await searchShelter(r.runtime, r.runtime.snapshot, []);
    assert.ok(flow.spots.length > 0, "the following dig_shelter finds its spot");
  });
});

scene("dry ground that lies in another bot's area is no ground: the search finds no spot and the menu is asked without the dig", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    r.state.water = false;
    assert.ok((await searchShelter(r.runtime, r.runtime.snapshot, [])).spots.length > 0, "dry ground, no peer: spots");
    // Bruno's house covers every column the search reads; his row has no id of hers.
    r.runtime.peers = [{ regionId: -1, label: "house", owner: "Bruno", holder: "Bruno", min: { x: -30, y: 40, z: -30 }, max: { x: 30, y: 90, z: 30 } }];
    assert.equal((await searchShelter(r.runtime, r.runtime.snapshot, [])).spots.length, 0, "the search offers nothing in a peer's area");
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("night"); await r.settle();
    const requested = r.rows("requested")[0]!;
    assert.equal(requested.offeredForms!.includes(DIG), false, "the menu carries no dig");
    assert.ok(requested.noGround?.startsWith(NO_GROUND), String(requested.noGround));
  });
});

scene("a carry-on answer to the far-home menu ends the event once and the ordinary work finishes", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    const work = ordinary(r); r.runtime.durations.collect_block = 100;
    r.tiers.action.reply(FETCH, { done: "carry on" }, { done: "carry on" });
    await r.start(); await reaches(clock, () => work.running !== null);
    await r.night(); await r.settle();
    await reaches(clock, () => work.steps.some((step) => step.outcome === "done"));
    assert.equal(r.rows("decided").length, 1);
    assert.equal(r.rows("decided")[0]!.noGround?.startsWith(NO_GROUND), true);
  });
});

scene("dry ground keeps the dig with one ground read per request; draw off, close home, low health and a running dig read nothing", async (clock) => {
  for (const [name, options, kind, extra] of [
    ["dry", { home: 400 }, "night", {}], ["draw off", { home: 400, random: 0.999 }, "night", {}], ["close home", { home: 3 }, "night", {}],
    ["low health", { home: 400 }, "low_health", { health: 4, clock: { phase: "day", timeOfDay: 6_000, minutesUntilChange: 10, sleeping: false } }], ["bedtime while digging", { home: 400 }, "bedtime", { clock: { phase: "day", timeOfDay: 12_600, minutesUntilChange: 10, sleeping: false }, respawn: BED_RESPAWN }],
  ] as const) await withRig(clock, options, async (r) => {
    r.state.water = name !== "dry";
    r.tiers.action.reply({ done: "carry on" });
    if (name === "bedtime while digging") { const work = ordinary(r); work.running = { step: { skill: "dig_shelter" }, controller: new AbortController() }; }
    await r.raise(kind, extra as Partial<BotSnapshot>); await r.settle();
    const requested = r.rows("requested")[0]!;
    assert.equal(requested.noGround, undefined, name);
    assert.equal(r.state.reads.length, name === "dry" ? 1 : 0, `${name}: ground reads`);
    if (name === "dry" || name === "bedtime while digging") assert.ok(requested.offeredForms!.includes(DIG), name);
    if (name === "dry") assert.equal(clock.pendingGlobalTimers(), 0, "a read that won the race leaves no 5000 ms timer behind (T6): checked before the clock moves");
  });
});

scene("a respawn at night on water is asked without the dig (the fight reflex option keeps the menu a decision); bedtime keeps sleep", async (clock) => {
  await withRig(clock, {}, async (r) => {
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("respawn", { lastDeath: DIED }); await r.settle();
    const requested = r.rows("requested")[0]!;
    assert.ok(requested.options?.includes("go back for your things"), String(requested.options));
    assert.equal(requested.offeredForms!.includes(DIG), false);
    assert.ok(requested.noGround?.startsWith(NO_GROUND));
    assert.ok(situationEventPart(r.asked()[0]!.situation!).render(0).includes("Not listed: dig an emergency shelter here"));
  });
  await withRig(clock, {}, async (r) => {
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("bedtime", { clock: { phase: "day", timeOfDay: 12_600, minutesUntilChange: 10, sleeping: false }, respawn: BED_RESPAWN }); await r.settle();
    const requested = r.rows("requested")[0]!;
    assert.deepEqual(requested.offeredForms, [CARRY_FORM, SLEEP_FORM]);
    assert.ok(requested.noGround?.startsWith(NO_GROUND));
  });
});

for (const kind of ["night", "respawn"] as const) scene(`a retried ${kind} request reads the ground again and a rebuilt menu is checked, never bypassed`, async (clock) => {
  await withRig(clock, kind === "night" ? { home: 400, unavailable: 1 } : { unavailable: 1 }, async (r) => {
    r.state.afterFailure = () => { r.state.water = false; r.runtime.snapshot = { ...r.runtime.snapshot, position: { x: 3, y: 64, z: 0 } }; };
    r.tiers.action.reply({ done: "carry on" });
    await r.raise(kind, kind === "respawn" ? { lastDeath: DIED } : {}); await r.settle();
    const requests = r.rows("requested");
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.offeredForms!.includes(DIG), false);
    assert.equal(requests[1]!.offeredForms!.includes(DIG), true, "ground came back: the dig is offered again");
    assert.equal(requests[1]!.noGround, undefined);
    assert.deepEqual(requests[1]!.caution, requests[0]!.caution, "same draw");
    assert.equal(r.state.reads.some((read) => read.min.x === 0 - 7), true, "the first read is centred on the bot");
    assert.equal(r.state.reads.some((read) => read.min.x === 3 - 7), true, "the second read is centred on the bot's fresh position");
  });
});

scene("a waiting choice (a7) on water: the menu has no dig and still carries chosen and its carry-on label", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    const work = ordinary(r);
    work.situation = { info: { kind: "bedtime", cause: "bedtime", raisedAt: 0 }, order: null, told: false };
    work.planned = { kind: "step", step: { skill: "sleep" }, thought: "" };
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("night"); await r.settle();
    const input = r.asked()[0]!.situation!;
    assert.equal(input.chosen, "sleep");
    assert.equal(formsOf(r.asked()[0]!).includes(DIG), false);
    assert.ok(input.view.options[0]!.label.startsWith("carry on with the step chosen just before: sleep"));
  });
});

scene("a read that fails keeps the dig; one that never settles keeps it at 5000 ms; a late rejection is unhandled nowhere", async (clock) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await withRig(clock, { home: 400 }, async (r) => {
      r.state.blocksIn = async () => { throw new Error("read failed"); };
      r.tiers.action.reply({ done: "carry on" });
      await r.raise("night"); await r.settle();
      assert.equal(r.rows("requested")[0]!.offeredForms!.includes(DIG), true, "unknown is not no ground");
    });
    await withRig(clock, { home: 400 }, async (r) => {
      let reject!: (error: Error) => void;
      r.state.blocksIn = () => new Promise<BlockArea>((_resolve, fail) => { reject = fail; });
      r.tiers.action.reply({ done: "carry on" });
      await r.raise("night");
      await clock.advance(4_999); await flush();
      assert.equal(r.rows("requested").length, 0, "still reading at 4999 ms");
      await clock.advance(1); await flush();
      assert.equal(r.rows("requested")[0]?.offeredForms?.includes(DIG), true, "unknown at 5000 ms: asked, the dig stays");
      await r.settle();
      reject(new Error("late")); await flush(); await flush();
    });
  } finally { process.off("unhandledRejection", onUnhandled); }
  assert.deepEqual(unhandled, []);
});

for (const ending of ["stop", "death", "dawn"] as const) scene(`${ending} while the read hangs: no request, ended once, nothing left on the clock`, async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    r.state.blocksIn = () => new Promise<BlockArea>(() => {});
    await r.raise("night");
    assert.equal(r.rows("requested").length, 0);
    if (ending === "stop") r.decisions.stopFor(null);
    else {
      r.runtime.snapshot = ending === "death" ? { ...r.runtime.snapshot, health: 0 } : { ...r.runtime.snapshot, clock: { timeOfDay: 23_459, phase: "day", minutesUntilChange: 10, sleeping: false } };
      r.decisions.observe(r.runtime.snapshot);
    }
    await flush();
    await clock.advance(6_000); await flush();
    assert.equal(r.rows("requested").length, 0);
    assert.equal(r.inputs.length, 0);
    assert.equal(r.rows("ended").length, 1);
    assert.equal(clock.pendingGlobalTimers(), 0, "the 5000 ms bound's timer is released with the abort");
  });
});

scene("laterInput with the run signal aborted settles at once", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    const work = ordinary(r);
    work.situation = { info: { kind: "night", cause: "night", raisedAt: 0 }, order: null, told: false };
    r.state.blocksIn = () => new Promise<BlockArea>(() => {});
    r.runtime.snapshot = { ...r.runtime.snapshot, clock: NIGHT };
    await r.decisions.watch.observe(r.runtime.snapshot);
    const controller = new AbortController();
    (r.agent as unknown as { runSignal: AbortSignal }).runSignal = controller.signal;
    const later = r.decisions.laterInput(work, r.runtime.snapshot);
    controller.abort();
    const input = await clock.settle(later, 100);
    assert.equal(input!.view.options.some(({ form }) => form === DIG), true, "an aborted read is unknown, not no ground: the dig stays");
    await clock.advance(6_000);
    assert.equal(clock.pendingGlobalTimers(), 0, "no 5000 ms timer is left after the abort (T6)");
  });
});

/** A closed cell at (0, 64, 0) in the fake's world: dirt on its four sides at feet and head, dirt on its top. */
function closedCellAtOrigin(r: Rig) {
  for (const y of [64, 65]) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) r.runtime.world.set(`${dx},${y},${dz}`, "dirt");
  r.runtime.world.set("0,66,0", "dirt");
  r.runtime.snapshot = { ...r.runtime.snapshot, position: { x: 0, y: 64, z: 0 } };
}

scene("a closed cell the bot stands in, with no spot in the box, keeps the dig offer", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    closedCellAtOrigin(r);
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("night"); await r.settle();
    const requested = r.rows("requested")[0]!;
    assert.equal(requested.offeredForms!.includes(DIG), true, "the closed cell is the shelter: the dig stays");
    assert.equal(requested.noGround, undefined, "no ground is not said for a closed cell");
  });
});

scene("a closed cell the bot stands in, whose second read fails, keeps the dig offer (unknown is not no ground)", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    closedCellAtOrigin(r);
    const shelterRead = r.runtime.blocksIn.bind(r.runtime);
    // The cell read is the 3 by 3 by 3 box; the shelter box (15 by 9) and the rest of the world are read as before.
    r.runtime.blocksIn = async (min, max) => { if (max.x - min.x === 2) throw new Error("read failed"); return shelterRead(min, max); };
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("night"); await r.settle();
    assert.equal(r.rows("requested")[0]!.offeredForms!.includes(DIG), true, "a failed second read leaves the menu as it was");
  });
});

scene("searchShelter equals the flow: a water world fails dig_shelter with the same text the menu carries", async (clock) => {
  await withRig(clock, {}, async (r) => {
    const search = await searchShelter(r.runtime, r.runtime.snapshot, []);
    assert.equal(search.spots.length, 0);
    const flow = (signal: AbortSignal) => digShelterFlow({ runtime: r.runtime, body: new Body(r.runtime, () => undefined, INSTANT_TYPING), signal, areas: [], dayCame: async () => true, timings: { landingMs: 60, landingPollMs: 5, waitSliceMs: 5 } }, { minutes: 1 });
    const result = await flow(new AbortController().signal);
    const detail = result.status === "failed" ? result.detail : result.status;
    assert.ok(detail.startsWith(describeNoSpot(search)), `${result.status}: ${detail}`);
    // The next action: on ground the same flow gets past its search and acts (a walk or a dig), never "no ground".
    r.state.water = false;
    assert.ok((await searchShelter(r.runtime, r.runtime.snapshot, [])).spots.length > 0);
    const submitted = r.runtime.submitted.length, controller = new AbortController();
    const dry = flow(controller.signal);
    await reaches(clock, () => r.runtime.submitted.length > submitted);
    controller.abort();
    const ended = await clock.settle(dry, 20_000);
    assert.equal(ended.status === "failed" && ended.detail.startsWith(NO_GROUND), false, "dig_shelter on ground does not fail with no ground");
  });
});

// The night path saves her life: the menu's ground check, the pick and the step each have to know her plot is hers.
scene("the night situation on her own home plot offers the dig, and the pick digs in, waits and climbs out", async (clock) => {
  const runtime = shelterRuntime(11_900);
  runtime.areas = [homePlot("Ayla")];
  const h = setup(clock, {}, runtime);
  runtime.durations.navigate = 0; // The walk out of the hole is not what is under test.
  try {
    h.action.reply({ step: { skill: "dig_shelter" } }, { done: "carry on" });
    await h.start(); await h.night();
    await reaches(clock, () => h.situations().some((row) => row.event === "decided" || row.event === "skipped"));
    const asked = h.situations().find((row) => row.event === "requested");
    assert.ok(asked?.offeredForms?.includes(DIG), JSON.stringify(h.situations().map((row) => [row.event, row.noGround])));
    await reaches(clock, () => runtime.snapshot.position.y === 61);
    // The menu built again for a later request (`laterInput`, a night event still on the stack) knows the plot is hers too.
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
    const event = h.stack.find((work) => work.situation?.info.kind === "night");
    assert.ok(event, "the night event is still on the stack");
    const later = await h.agent["situations"].laterInput(event, runtime.snapshot);
    assert.ok(later!.view.options.some(({ form }) => form === DIG), String(later!.view.noGround));
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 61, z: 0.5 } };
    setShelterTime(runtime, 23_459);
    await reaches(clock, () => runtime.snapshot.position.y === 63);
  } finally { await h.stop(); }
});

/** The night menu of her close small home recorded hung, its door shut, built before the ground is read. */
function hungNight() {
  const rigged = homeRig({ outside: true });
  const hang = (open: boolean | null) => {
    for (const key of ["0,64,0", "0,65,0"]) {
      rigged.runtime.world.set(key, "oak_door");
      if (open === null) rigged.runtime.openCells.delete(key);
      else rigged.runtime.openCells.set(key, open);
    }
  };
  hang(false);
  const places = [{ name: "home", detail: "", own: true, home: true, house: { ...HOUSE, hung: true } }];
  const view = situationView({ info: { kind: "night", cause: "night", raisedAt: 0 }, snapshot: rigged.runtime.snapshot, places, objective: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", ordinary: null, deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000 });
  const marks: boolean[] = [];
  const check = async (): Promise<SituationView> => checkShelterOffer(view, { runtime: rigged.runtime, areas: [], signal: new AbortController().signal, reserved: () => new Set(), onHomeHung: (_door, _dimension, hung) => marks.push(hung) });
  return { ...rigged, hang, view, marks, check };
}

const STAY_FORM = '{"skill":"dig_shelter","home":true}';
// The go home walk of a home recorded hung ends at its inner cell, 0,64,1 (plan 2026-12-25-vg1-homes T2).
const HUNG_WALK = '{"skill":"go_to","x":0,"y":64,"z":1}';
const OPEN_FACT = "your small home: its door stands open";
const formsIn = (view: SituationView) => view.options.map(({ form }) => form);
const stayLabel = (view: SituationView) => view.options.find(({ form }) => form === STAY_FORM)?.label;
const unhang = (r: ReturnType<typeof hungNight>) => { for (const key of ["0,64,0", "0,65,0"]) { r.runtime.world.set(key, "air"); r.runtime.openCells.delete(key); } };
const BACK = [CARRY_FORM, HUNG_WALK, DIG];

test("a hung home with its door shut and nobody inside keeps the stay behind the door", async () => {
  const r = hungNight();
  assert.deepEqual(formsIn(r.view), [CARRY_FORM, STAY_FORM]);
  const read = await r.check();
  assert.deepEqual(formsIn(read), [CARRY_FORM, STAY_FORM]);
  assert.equal(stayLabel(read), HOME_STAY_LABEL);
});

for (const open of [true, null] as const) test(`a hung home whose door reads ${open === null ? "with no state" : "open"}: go home and the plain dig are back, and the door is named`, async () => {
  const r = hungNight();
  r.hang(open);
  const read = await r.check();
  assert.deepEqual(formsIn(read), BACK);
  assert.ok(read.facts.includes(OPEN_FACT), read.facts.join(" | "));
});

test("someone in the room of a hung home at the read: go home and the plain dig are back", async () => {
  const r = hungNight();
  r.runtime.snapshot = { ...r.runtime.snapshot, players: [{ username: "Bob", position: { x: 0.5, y: 64, z: 1.5 } }] };
  const read = await r.check();
  assert.deepEqual(formsIn(read), BACK);
  assert.equal(read.facts.includes(OPEN_FACT), false);
});

test("a hung home whose door is gone, with blocks enough: the record is corrected and the doorless shut-in stands in its place", async () => {
  const r = hungNight();
  unhang(r);
  const read = await r.check();
  assert.deepEqual(formsIn(read), [CARRY_FORM, STAY_FORM]);
  assert.equal(stayLabel(read), HOME_SHELTER_LABEL);
  assert.deepEqual(r.marks, [false]);
});

test("a hung home whose door is gone, short of blocks: the record is corrected and the plain dig is offered", async () => {
  const r = hungNight();
  unhang(r);
  r.runtime.snapshot = { ...r.runtime.snapshot, inventory: [] };
  assert.deepEqual(formsIn(await r.check()), BACK);
  assert.deepEqual(r.marks, [false]);
});

test("a hung home with a wall open: the plain dig is offered and the wall is named", async () => {
  const r = hungNight();
  r.runtime.world.set("-1,64,0", "air");
  const read = await r.check();
  assert.deepEqual(formsIn(read), BACK);
  assert.ok(read.facts.some((fact) => fact.startsWith("your small home: the wall at -1 64 0 is open; ")), read.facts.join(" | "));
});

for (const [name, spoil] of [
  ["whose doorway is not loaded", (r: ReturnType<typeof hungNight>) => { for (const key of ["0,64,0", "0,65,0"]) r.runtime.unloadedCells.add(key); }],
  ["whose read fails", (r: ReturnType<typeof hungNight>) => { r.runtime.cellsAt = () => Promise.reject(new Error("[READ_FAILED] no answer")); }],
] as const) test(`a hung home ${name} keeps its menu`, async () => {
  const r = hungNight();
  spoil(r);
  assert.deepEqual(formsIn(await r.check()), [CARRY_FORM, STAY_FORM]);
  assert.deepEqual(r.marks, []);
});

// A carried bed with no pair of the room left and none there is put in the yard: neither offer of her home promises it
// (plan 2026-12-25-vg1-review-fixes RF1a, review r2 #1).
const STAY_NO_PAIR = "go home, walk in and stay behind your shut door until day (you sleep there when a bed is in the room)";
const SHUT_IN_NO_PAIR = "go home and shut yourself in until day (blocks close the doorway; you sleep there when a bed is in the room; it is opened again when day comes)";
/** The room's floor cells behind the door's 3 x 3 columns: where a bed pair fits. */
const BACK_ROW = ["-1,64,2", "0,64,2", "1,64,2"];
const CARRIED_BED = { name: "white_bed", count: 1, families: ["bed"] };

/** The night menu of her close small home, hung or not, with a bed carried unless `carried` is false. */
function bedNight(hung: boolean, carried = true) {
  const r = homeRig({ outside: true });
  r.runtime.snapshot = { ...r.runtime.snapshot, inventory: [...r.runtime.snapshot.inventory, ...(carried ? [CARRIED_BED] : [])] };
  for (const key of hung ? ["0,64,0", "0,65,0"] : []) {
    r.runtime.world.set(key, "oak_door");
    r.runtime.openCells.set(key, false);
  }
  const places = [{ name: "home", detail: "", own: true, home: true, house: { ...HOUSE, ...(hung && { hung: true }) } }];
  const view = situationView({ info: { kind: "night", cause: "night", raisedAt: 0 }, snapshot: r.runtime.snapshot, places, objective: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", ordinary: null, deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000 });
  const check = () => checkShelterOffer(view, { runtime: r.runtime, areas: [], signal: new AbortController().signal, reserved: () => new Set() });
  const fill = (cells: readonly string[]) => { for (const key of cells) r.runtime.world.set(key, "chest"); };
  return { ...r, fill, check };
}

for (const [offer, hung, label, noPair] of [["the stay behind the door", true, HOME_STAY_LABEL, STAY_NO_PAIR], ["the shut-in", false, HOME_SHELTER_LABEL, SHUT_IN_NO_PAIR]] as const) {
  for (const [name, filled, bedThere, expected] of [
    ["a pair free, no bed there", [], false, label],
    ["a pair free, a bed there", [], true, label],
    ["no pair, a bed there", BACK_ROW, true, label],
    ["no pair, no bed there", BACK_ROW, false, noPair],
  ] as const) test(`${offer} with a carried bed, ${name}: ${expected === noPair ? "only a bed in the room is promised" : "as ever"}`, async () => {
    const r = bedNight(hung);
    r.fill(filled);
    if (bedThere) r.bedInRoom();
    const read = await r.check();
    assert.equal(stayLabel(read), expected);
  });

  for (const [name, spoil] of [
    ["fails", (r: ReturnType<typeof bedNight>) => { const read = r.runtime.cellsAt.bind(r.runtime); r.runtime.cellsAt = (cells) => cells.some((cell) => cell.x === INNER.x && cell.y === INNER.y && cell.z === INNER.z) ? Promise.reject(new Error("[READ_FAILED] no answer")) : read(cells); }],
    ["finds a cell not loaded", (r: ReturnType<typeof bedNight>) => { r.runtime.unloadedCells.add(BACK_ROW[0]!); }],
  ] as const) test(`${offer} with a carried bed and no pair, the room's read ${name}: the label stands`, async () => {
    const r = bedNight(hung);
    r.fill(BACK_ROW.slice(1));
    spoil(r);
    assert.equal(stayLabel(await r.check()), label);
  });
}

test("a hung home whose door is gone, with a carried bed and no pair: the shut-in in its place promises only a bed in the room", async () => {
  const r = bedNight(true);
  r.fill(BACK_ROW);
  for (const key of ["0,64,0", "0,65,0"]) { r.runtime.world.set(key, "air"); r.runtime.openCells.delete(key); }
  assert.equal(stayLabel(await r.check()), SHUT_IN_NO_PAIR);
});

test("a hung home whose doorway is not loaded, with a carried bed and no pair: the stay promises only a bed in the room", async () => {
  const r = bedNight(true);
  r.fill(BACK_ROW);
  for (const key of ["0,64,0", "0,65,0"]) r.runtime.unloadedCells.add(key);
  assert.equal(stayLabel(await r.check()), STAY_NO_PAIR);
});

test("with no bed carried the room is not read for one", async () => {
  const r = bedNight(true, false);
  r.fill(BACK_ROW);
  assert.equal(stayLabel(await r.check()), HOME_STAY_LABEL);
  assert.equal(r.runtime.cellsRead.some((cells) => cells.some((cell) => cell.x === INNER.x && cell.y === INNER.y && cell.z === INNER.z)), false);
});

// Who is asked inside an own small home (spec 2026-12-24-small-homes D2a "Asked inside too"; review s6 F2, G15): cover
// only behind a doorway of full blocks or a shut door, with the walls whole. A loaded door read open, or with no state, is
// no cover (plan 2026-12-25-vg1-review-fixes RF1b, review r2 #3): `open` gives each door half's state, lower first.
const DOOR_CELLS = { "0,64,0": "oak_door", "0,65,0": "oak_door" };
for (const [name, put, covered, marks, hung, open = []] of [
  ["a shut doorway", { "0,64,0": "oak_planks", "0,65,0": "oak_planks" }, true, [], false],
  ["a torch in the lower cell", { "0,64,0": "torch", "0,65,0": "oak_planks" }, false, [], false],
  ["a shut doorway and a wall open", { "0,64,0": "oak_planks", "0,65,0": "oak_planks", "-1,64,0": "air" }, false, [], false],
  ["a door the record does not know", DOOR_CELLS, true, [true], false, [false, false]],
  ["a door the record does not know, standing open", DOOR_CELLS, false, [true], false, [true, true]],
  ["hung, its door standing", DOOR_CELLS, true, [], true, [false, false]],
  ["hung, its door open", DOOR_CELLS, false, [], true, [true, true]],
  ["hung, its door of unknown state", DOOR_CELLS, false, [], true],
  ["hung, its doorway not loaded", {}, true, [], true],
  ["hung, its door gone", {}, false, [false], true],
  ["hung, its door gone and the doorway shut with blocks", { "0,64,0": "oak_planks", "0,65,0": "oak_planks" }, true, [false], true],
  ["hung, with a wall open", { ...DOOR_CELLS, "-1,64,0": "air" }, false, [], true, [false, false]],
] as const) test(`inside her small home, ${name}: ${covered ? "covered" : "asked"}`, async () => {
  const rigged = homeRig();
  rigged.runtime.blockKindOverrides = { ...rigged.runtime.blockKindOverrides, torch: { fullCube: false } };
  for (const [key, block] of Object.entries(put)) rigged.runtime.world.set(key, block);
  for (const [index, state] of open.entries()) rigged.runtime.openCells.set(`0,${64 + index},0`, state);
  if (name === "hung, its doorway not loaded") for (const key of Object.keys(DOOR_CELLS)) rigged.runtime.unloadedCells.add(key);
  const found: [Position, string, boolean][] = [];
  const places = [{ name: "home", detail: "", own: true, house: { ...HOUSE, ...(hung && { hung: true }) } }];
  assert.equal(await coveredForNight(rigged.runtime, places, centre(INNER), (door, dimension, mark) => found.push([door, dimension, mark])), covered);
  assert.deepEqual(found, marks.map((mark) => [DOOR, "overworld", mark]));
});

// The next actions from the state "go home" now leaves at a second own small home (plan 2026-12-25-vg1-review-fixes
// RF1b): she stands on its inner cell behind the shut door, is covered there, and walks out again.
test("from the inner cell of a second own small home, door shut: she is covered and a go_to outside succeeds", async () => {
  const rigged = homeRig({ outside: true });
  for (const key of Object.keys(DOOR_CELLS)) {
    rigged.runtime.world.set(key, "oak_door");
    rigged.runtime.openCells.set(key, false);
  }
  const old: KnownPlace = { name: "my old home", detail: "", own: true, house: { ...HOUSE, hung: true } };
  const places: KnownPlace[] = [{ ...homeAt(300), home: true }, old];
  const view = situationView({ info: { kind: "night", cause: "night", raisedAt: 0 }, snapshot: rigged.runtime.snapshot, places, objective: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", ordinary: null, deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000 });
  const goHome = view.options.find(({ label }) => label === "go home")!;
  const step = stepSchema.parse(JSON.parse(goHome.form));
  const context = contextFor(rigged.runtime, { body: rigged.context.body, home: () => ({ ...RECORD, door: homeAt(300).house!.door, house: homeAt(300).house! }), ownHouses: () => [old] });
  assert.equal((await runStep(step, context)).status, "done");
  assert.deepEqual(rigged.runtime.submitted.filter(({ tool }) => tool === "navigate").map(({ input }) => input.range), [0]);
  assert.equal(await coveredForNight(rigged.runtime, places, rigged.runtime.snapshot.position), true);
  assert.equal((await runStep({ skill: "go_to", ...OUTER }, context)).status, "done");
  assert.deepEqual(rigged.runtime.snapshot.position, centre(OUTER));
});

// The same spot with the door standing open: she is asked there, and the plain dig the menu then lists ends.
test("on the inner cell of a second own small home, door open: asked, and the listed plain dig runs to an end", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const rigged = homeRig();
  for (const key of Object.keys(DOOR_CELLS)) {
    rigged.runtime.world.set(key, "oak_door");
    rigged.runtime.openCells.set(key, true);
  }
  const places: KnownPlace[] = [{ ...homeAt(300), home: true }, { name: "my old home", detail: "", own: true, house: { ...HOUSE, hung: true } }];
  assert.equal(await coveredForNight(rigged.runtime, places, rigged.runtime.snapshot.position), false);
  const view = situationView({ info: { kind: "night", cause: "night", raisedAt: 0 }, snapshot: rigged.runtime.snapshot, places, objective: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", ordinary: null, deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000 });
  const offered = await clock.settle(checkShelterOffer(view, { runtime: rigged.runtime, areas: [], signal: new AbortController().signal, reserved: () => new Set() }), 10_000);
  assert.ok(offered.options.some(({ form }) => form === DIG), String(offered.noGround));
  const flow = digShelterFlow({ ...rigged.context, dayCame: async () => true }, { minutes: 1 });
  const result = await clock.settle(flow, 120_000);
  assert.ok(result.status === "done" || result.status === "failed", JSON.stringify(result));
});
