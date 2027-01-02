// Where a `store_items` step with no place named goes, the warehouse or the home, by the character (plan
// 2026-12-28-collab-store-default): the rule, the usage line, the step the mind takes and what follows from its place.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { skillUsage, stepKey, stepSchema, type Step } from "../actions.ts";
import { stepRunnerFor } from "../agent/agent-fixtures.test.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { caringFor } from "../agent/house-opportunities.ts";
import { newWork } from "../agent/work.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { TEMPLATES } from "../building/templates.ts";
import { LlmMind } from "../llm-mind.ts";
import { MAX_STEP_FAILURES, type WorkInput } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { consentRefusal, LetGoTally, NOT_TRUSTED } from "../order-consent.ts";
import { personaSchema, type Persona } from "../persona.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { runStep } from "../skills.ts";
import { situationWorst } from "../prompt-fixtures.ts";
import { FakeRuntime, ScriptedModel, testPersona } from "../testing.ts";
import { offeredSkillLines } from "../work-skill-lines.ts";
import { DIM, homeAt, warehouseMember, AYLA_DOOR } from "./village-fixtures.test.ts";
import { defaultStorePlace, SHARED_STORE_USAGE } from "./warehouse.ts";

type Feeling = "loves" | "likes" | "dislikes" | "hates" | "none";

/** A character as a file writes it: how it feels about caring and how easily it trusts. */
function character(feeling: Feeling, trustfulness: string | number = "measured"): Persona {
  const preferences = { loves: [], likes: [], dislikes: [], hates: [], ...(feeling !== "none" && { [feeling]: ["caring"] }) };
  return personaSchema.parse({ username: "Ayla", stance: "companion", description: "d", preferences, temperament: { trustfulness } });
}

const SHARING = character("none", "trusting");
const KEEPING = character("none", "wary");

// The plan's rule, with a home and a usable warehouse: what caring is to it decides, else whether it trusts less than the default.
const TABLE: readonly (readonly [Feeling, "home" | "warehouse", "home" | "warehouse", "home" | "warehouse"])[] = [
  // feeling about caring, then trust under, at and above the default
  ["loves", "warehouse", "warehouse", "warehouse"],
  ["likes", "warehouse", "warehouse", "warehouse"],
  ["none", "home", "warehouse", "warehouse"],
  ["dislikes", "home", "home", "home"],
  ["hates", "home", "home", "home"],
];

test("the default place: caring loved or liked shares, disliked or hated keeps, else trust under the default keeps", () => {
  for (const [feeling, ...places] of TABLE) {
    for (const [index, trustfulness] of [0.99, 1, 1.01].entries()) {
      const persona = character(feeling, trustfulness);
      const at = `${feeling}, trust ${trustfulness}`;
      assert.equal(defaultStorePlace(persona, { hasHome: true, hasWarehouse: true }), places[index], at);
      assert.equal(defaultStorePlace(persona, { hasHome: true, hasWarehouse: false }), "home", `${at}, no warehouse`);
      assert.equal(defaultStorePlace(persona, { hasHome: false, hasWarehouse: true }), "warehouse", `${at}, no home`);
      assert.equal(defaultStorePlace(persona, { hasHome: false, hasWarehouse: false }), "home", `${at}, neither: the home store says what to do`);
    }
  }
});

const NO_FACT = { fact: null };

function workInput(persona: Persona, overrides: Partial<WorkInput> = {}): WorkInput {
  return {
    persona, objective: { text: "put your things away", requester: null, purpose: null }, snapshot: new FakeRuntime().snapshot,
    places: [], areas: [], steps: [], paused: [], hasHome: true, sharedWarehouse: NO_FACT, ...overrides,
  };
}

const usageLine = (persona: Persona, overrides: Partial<WorkInput> = {}): string => offeredSkillLines(workInput(persona, overrides)).get("store_items")!;
const homeLine = (): string => skillUsage("store_items", "europe", TEMPLATES);
const STEP = `{"skill":"store_items","items":[{"item":"<item id>","count":<n>}, ...]`;
const HOME_WORDS = `walk home and put items you carry into a chest there (no "count": all of that item), so they are kept, not buried; with no chest there with room, it places a chest you carry inside your home, or beside it on your plot`;
const WAREHOUSE_WORDS = `walk to your village's shared warehouse, where every member takes freely, and put items you carry into a chest there (no "count": all of that item); with no chest there with room, it places a chest you carry in it`;

test("with a home the usage line shows the step with the character's own default and names the other place before its words", () => {
  assert.equal(homeLine(), `${STEP}}  ${HOME_WORDS}`);
  assert.equal(usageLine(KEEPING), `${STEP},"to":"home"}  (or "warehouse": into your village's shared warehouse, where every member takes freely) ${HOME_WORDS}`);
  assert.equal(usageLine(SHARING), `${STEP},"to":"warehouse"}  (or "home": into a chest at your home, where they stay yours) ${WAREHOUSE_WORDS}`);
  for (const persona of [KEEPING, SHARING]) {
    assert.equal(usageLine(persona, { hasHome: false }), SHARED_STORE_USAGE, "no home: the warehouse's line, as it was");
    assert.equal(usageLine(persona, { sharedWarehouse: undefined }), homeLine(), "no warehouse: the home's line, byte for byte");
  }
});

const ITEMS = [{ item: "cobblestone" }];
const store = (to?: "home" | "warehouse"): string => JSON.stringify({ thought: "", step: { skill: "store_items", items: ITEMS, ...(to && { to }) } });
const DONE = JSON.stringify({ thought: "", done: "ok" });

/** The step the mind takes from `replies`, the work tier's answers in order, and how often it was asked. */
async function taken(input: WorkInput, ...replies: readonly string[]) {
  const action = new ScriptedModel("action", [...replies]);
  const mind = new LlmMind({ chat: action, action, planner: action });
  const decision = await mind.next(input, new AbortController().signal);
  return { step: decision.kind === "step" ? decision.step : null, kind: decision.kind, requests: action.requests };
}

test("a step that names no place is taken with the character's default named; a named place stays", async () => {
  const placed = async (persona: Persona, overrides: Partial<WorkInput> = {}, to?: "home" | "warehouse") => (await taken(workInput(persona, overrides), store(to))).step;
  const step = (to: "home" | "warehouse") => ({ skill: "store_items", items: ITEMS, to });
  assert.deepEqual(await placed(SHARING), step("warehouse"));
  assert.deepEqual(await placed(KEEPING), step("home"));
  assert.deepEqual(await placed(SHARING, {}, "home"), step("home"), "the model may always name the home");
  assert.deepEqual(await placed(KEEPING, {}, "warehouse"), step("warehouse"), "and the warehouse");
  assert.deepEqual(await placed(KEEPING, { hasHome: false }), step("warehouse"), "no home: the warehouse");
  for (const persona of [SHARING, KEEPING]) {
    assert.deepEqual(await placed(persona, { sharedWarehouse: undefined }), { skill: "store_items", items: ITEMS }, "no warehouse: the step as sent");
  }
  const drop = { skill: "drop_item", items: ITEMS };
  assert.deepEqual((await taken(workInput(SHARING), JSON.stringify({ thought: "", step: drop }))).step, drop, "no other step is touched");
});

test("a situation's later call offers the home's store line, so its unnamed store is not sent to the warehouse", async () => {
  const { step, requests } = await taken(workInput(SHARING, { situation: { ...situationWorst(), deciding: false } }), store());
  assert.ok(requests[0]![0]!.content.includes(homeLine()), "the prompt says the home");
  assert.deepEqual(step, { skill: "store_items", items: ITEMS });
});

test("a default store that failed lately is refused again though the model names no place", async () => {
  const key = stepKey(stepSchema.parse({ skill: "store_items", items: ITEMS, to: "warehouse" }));
  const failed = { step: "store all cobblestone in the shared warehouse", key, detail: "no room", objective: "put your things away", minutesAgo: 1, count: MAX_STEP_FAILURES, changed: false };
  const { kind, requests } = await taken(workInput(SHARING, { earlierFailures: [failed] }), store(), DONE);
  assert.equal(kind, "done");
  assert.equal(requests.length, 2, "the failed step went back once");
  assert.match(requests[1]!.map((turn) => turn.content).join("\n"), /"store all cobblestone in the shared warehouse" failed 2 times/u);
});

test("the consent check judges a default that goes to the warehouse as a give; a default home store lets nothing go", async () => {
  const refusal = async (persona: Persona, hasHome = true, to?: "home") => {
    const { step } = await taken(workInput(persona), store(to));
    return consentRefusal({
      persona, otherAgents: [], objective: { text: "put your things away", requester: "Mia", purpose: null }, step: step as Step,
      inventory: [{ name: "cobblestone", count: 64 }], gained: () => 0, areas: [], tally: new LetGoTally(), now: 0, score: 0, hasHome,
    });
  };
  const refused = await refusal(SHARING);
  assert.ok(refused?.startsWith(`${NOT_TRUSTED} Mia may not take that much of your stock`), String(refused));
  assert.ok(refused?.includes(' for now (ask Server, or keep them at home with "to":"home"). '), String(refused));
  assert.ok(!(await refusal(SHARING, false))?.includes('"to":"home"'), "with no home there is none to name");
  assert.equal(await refusal(SHARING, true, "home"), null, "the step the refusal names passes");
  assert.equal(await refusal(KEEPING), null);
});

/** The chest need's text of a member with a home of no chest, whose warehouse is `ready` or still being built. */
async function chestNeed(ready: boolean): Promise<string | undefined> {
  const { ayla } = warehouseMember({ ready });
  const { runtime, controller } = ayla;
  const snapshot = { ...runtime.snapshot, dimension: DIM, position: { x: 40, y: 64, z: 2 }, chestItem: "chest", inventory: [] };
  runtime.snapshot = snapshot;
  runtime.containers = [];
  runtime.craftingNeeds = async () => ({ status: "ready", missing: [], inputs: [] });
  const quiet = (): void => {};
  const memory = new AgentMemory({ runtime, log: quiet, persona: testPersona() }, new Body(runtime, quiet, INSTANT_TYPING));
  memory.areas.push(...ayla.memory.areas);
  memory.setHome(homeAt(AYLA_DOOR));
  const source = { memory, facts: new GameFacts(runtime, quiet), runtime, style: undefined, log: quiet, self: "Ayla", village: { warehouse: controller.warehouse, opportunityFacts: () => undefined, coveredWork: () => new Set<never>(), agreedWork: () => null } };
  const { needs } = await caringFor(source, snapshot, 1);
  return needs.find((need) => need.kind === "chest")?.text;
}

const HOME_CHEST = { x: 1, y: 64, z: 1, blockName: "chest", slotCount: 27, usedSlots: 3 };
const HOME_STEP = `({"skill":"store_items","items":[{"item":"granite"}],"to":"home"})`;
const PLAIN_STEP = `({"skill":"store_items","items":[{"item":"granite"}]})`;

/** The detail of a refused drop of a member whose home chest has room, with a warehouse that is `ready` or not. */
async function refusedDrop(ready: boolean): Promise<string> {
  const { ayla } = warehouseMember({ ready });
  const { runtime, controller } = ayla;
  // A full bag: a refused drop with slots free only says how many are free.
  const bag = [...Array.from({ length: 35 }, () => ({ name: "cobblestone", count: 64 })), { name: "granite", count: 20 }];
  runtime.snapshot = { ...runtime.snapshot, dimension: DIM, position: { x: 0.5, y: 64, z: 0.5 }, chestItem: "chest", inventory: bag };
  runtime.containers = [HOME_CHEST];
  const needed = () => new Set(["cobblestone"]);
  const context = contextFor(runtime, { self: "Ayla", needed, home: () => homeAt(AYLA_DOOR), areas: ayla.memory.areas, villageMove: controller });
  const refused = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), context);
  return refused.status === "failed" ? refused.detail : "";
}

/** The detail of a mining step that found the bag full, at the same home, warehouse ready or not. */
async function fullBag(ready: boolean): Promise<string> {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { ayla } = warehouseMember({ ready });
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension: DIM, position: { x: 0.5, y: 64, z: 0.5 }, chestItem: "chest", inventory: [{ name: "granite", count: 64 }] };
  runtime.containers = [HOME_CHEST];
  runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
  const host = { village: { tellIfPlotsChanged: () => {}, told: () => {} }, villageMove: ayla.controller };
  const { runner, memory } = stepRunnerFor(runtime, {}, undefined, undefined, host);
  memory.areas.push(...ayla.memory.areas);
  memory.setHome(homeAt(AYLA_DOOR));
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const work = newWork({ text: "mine stone", requester: null, purpose: null });
  const chosen = { kind: "step", thought: "", step: { skill: "collect_block", block: "stone", count: 5 } } as const;
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  return work.steps.at(-1)?.detail ?? "";
}

test("a refused drop and a full bag name the home in their store_items step only while a warehouse is usable", async () => {
  for (const detail of [await refusedDrop(true), await fullBag(true)]) assert.ok(detail.includes(HOME_STEP), detail);
  for (const detail of [await refusedDrop(false), await fullBag(false)]) assert.ok(detail.includes(PLAIN_STEP), detail);
});

/** A walk home that fails, for a step that names its place or not. */
async function walkFails(to?: "home"): Promise<string> {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 64 }] };
  runtime.failNext.navigate = { error: "[NAVIGATION_STOPPED] no path" };
  runtime.containers = [HOME_CHEST];
  const step = stepSchema.parse({ skill: "store_items", items: ITEMS, ...(to && { to }) });
  const result = await runStep(step, contextFor(runtime, { self: "Ayla", home: () => homeAt(AYLA_DOOR) }));
  return result.status === "failed" ? result.detail : "";
}

test("a failed store that names its place says to send it again with that place, so a retry does not take the default", async () => {
  assert.match(await walkFails("home"), /; go_to it, then send store_items again with "to":"home"$/u);
  assert.match(await walkFails(), /; go_to it, then store again$/u, "no place named: as it was");
});

test("the chest need names the home for its store_items only while a warehouse is usable", async () => {
  const head = "you have no chest at home: what you cannot carry gets buried; a chest keeps it with store_items";
  const craft = "; craft_item makes one chest from what you carry, get_items fetches what is short";
  assert.equal(await chestNeed(true), `${head} ("to":"home")${craft}`);
  assert.equal(await chestNeed(false), `${head}${craft}`, "no usable warehouse: as it was");
});
