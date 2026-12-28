// A house part whose only wrong cells are hidden counts as done (plan 2026-12-27-collab-improve-house-door, Task 6).
import assert from "node:assert/strict";
import test from "node:test";
import { AgentMemory } from "../agent/agent-memory.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { caringFor } from "../agent/house-opportunities.ts";
import { memoryContext } from "../agent/memory-context.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { billOfMaterials } from "../building/blueprint.ts";
import { planTemplate } from "../building/plan.ts";
import { billFrom, finalCheckCells } from "../building/stage-progress.ts";
import { templateOfHouse } from "../building/templates.ts";
import { BodyDown } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { houseReserve } from "../walks.ts";
import { buildParts } from "./house-parts.ts";
import { billFinalCheck } from "./house-shortfall.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const DOOR = { x: 0, y: 64, z: 2 };
const SITE = { door: DOOR, facing: "north" as const };
const SWAP = { skill: "improve_house" as const };

/** The block under the door and the two beside it: the only foundation cells of a closed house that can be worked. */
const AT_THE_DOOR = ["-1,63,2", "0,63,2", "1,63,2"];

type Sent = { readonly x: number; readonly y: number; readonly z: number; readonly block_name: string };
const keyOf = ({ x, y, z }: { readonly x: number; readonly y: number; readonly z: number }) => `${x},${y},${z}`;

/**
 * A closed small medieval house standing at {@link DOOR}, built with `materials`, and its owner's memory of it as her home.
 * `foundation`: its foundation cells, the three at the door apart from the thirteen nobody sees.
 */
function closedHouse(materials: Readonly<Record<string, string>>, carried: readonly { readonly name: string; readonly count: number }[]) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...carried] };
  const house = { size: "small" as const, style: "medieval" as const, door: DOOR, facing: "north" as const, materials };
  const template = templateOfHouse(house)!;
  const plan = planTemplate(template, SITE, materials);
  for (const cell of plan.cells) runtime.world.set(keyOf(cell), cell.block);
  runtime.world.set("0,65,2", "oak_door");
  const foundation = plan.cells.filter((cell) => cell.role === "foundation").map(keyOf);
  const hidden = new Set(foundation.filter((key) => !AT_THE_DOOR.includes(key)));
  assert.equal(hidden.size, 13, foundation.join(" "));
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.setHome({ name: "your home", door: DOOR, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: 1 }, max: { x: 3, y: 70, z: 7 }, house });
  return { runtime, template, memory, hidden, context: contextFor(runtime, memoryContext(memory)) };
}

/** What the goal prompt's temporary-house hint is made of; null when there is no hint. */
async function hintFacts({ runtime, memory }: ReturnType<typeof closedHouse>) {
  const source = { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: testPersona().username };
  return (await caringFor(source, await runtime.status(), 1)).houseFacts.temporaryHouse;
}

/** `build_structure` as the runtime answers in this house: it places what it is sent, and leaves covered the hidden cells that hold another block. */
function buildsAsTheRuntime({ runtime, hidden }: Pick<ReturnType<typeof closedHouse>, "runtime" | "hidden">): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input) => {
    if (tool !== "build_structure") return submit(tool, input);
    let count = 0;
    for (const block of input.blocks as Sent[]) {
      if (hidden.has(keyOf(block)) && runtime.world.get(keyOf(block)) !== block.block_name) count += 1;
      else runtime.world.set(keyOf(block), block.block_name);
    }
    const left = [{ reason: "covered_on_every_side", count, named: [] }];
    if (count > 0) runtime.failNext.build_structure = { error: `[BUILD_INCOMPLETE] ${count} cells still wrong`, result: { structure: { placed: 0, dug: 0, missing: [], left } } };
    return submit(tool, input);
  };
}

const sent = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "build_structure").flatMap((call) => call.input.blocks as Sent[]);
const CLOSED_FOUNDATION = [{ name: "cobblestone", count: 3 }, { name: "oak_door", count: 1 }];
const DONE = "improved your small medieval house: foundation now cobblestone; 13 cells inside stay dirt because no side of them shows";

test("a swap that leaves only cells nobody sees is done and says so; no hint follows, and there is nothing more to swap", async () => {
  const scene = closedHouse({ foundation: "dirt" }, CLOSED_FOUNDATION);
  buildsAsTheRuntime(scene);
  assert.ok((await hintFacts(scene)) !== null, "the dirt foundation is hinted before the swap");
  const result = await runStep(SWAP, scene.context);
  assert.deepEqual(result, { status: "done", detail: DONE });
  assert.deepEqual(AT_THE_DOOR.map((key) => scene.runtime.world.get(key)), ["cobblestone", "cobblestone", "cobblestone"]);
  assert.deepEqual(scene.memory.home?.house?.materials, {});
  assert.equal(await hintFacts(scene), null);
  assert.deepEqual(await runStep(SWAP, scene.context), { status: "failed", detail: "you have no temporary house of your own to improve" });
});

// The houses tonight's runs left half-swapped: the record still says dirt, only cells nobody sees still hold it.
test("a record still naming dirt, with dirt only where nobody sees it, sends nothing and is done", async () => {
  const scene = closedHouse({ foundation: "dirt" }, []);
  for (const key of AT_THE_DOOR) scene.runtime.world.set(key, "cobblestone");
  assert.deepEqual(await runStep(SWAP, scene.context), { status: "done", detail: DONE });
  assert.deepEqual(sent(scene.runtime), []);
  assert.deepEqual(scene.memory.home?.house?.materials, {});
});

test("a later swap of another part is done over the dirt left inside, and never sends dirt for the foundation", async () => {
  const carried = [{ name: "spruce_stairs", count: 200 }, { name: "spruce_slab", count: 200 }];
  const scene = closedHouse({ roof: "dirt" }, carried);
  for (const key of scene.hidden) scene.runtime.world.set(key, "dirt");
  buildsAsTheRuntime(scene);
  const result = await runStep(SWAP, scene.context);
  assert.deepEqual(result, { status: "done", detail: "improved your small medieval house: roof now spruce_planks" });
});

test("a later swap of another part sends none of the cells nobody sees of a part still temporary", async () => {
  const carried = [{ name: "spruce_stairs", count: 200 }, { name: "spruce_slab", count: 200 }, { name: "spruce_planks", count: 200 }];
  const scene = closedHouse({ roof: "dirt", foundation: "dirt" }, carried);
  buildsAsTheRuntime(scene);
  const result = await runStep({ skill: "improve_house", roles: ["roof"] }, scene.context);
  assert.deepEqual(result, { status: "done", detail: "improved your small medieval house: roof now spruce_planks; still temporary: foundation dirt" });
  assert.deepEqual(sent(scene.runtime).filter((block) => scene.hidden.has(keyOf(block))), []);
});

// The read made only to say what stays unseen: the swap stands already.
test("a body that goes down at that last read leaves the swapped house recorded", async () => {
  const builds = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "build_structure").length;
  const whole = closedHouse({ foundation: "dirt" }, CLOSED_FOUNDATION);
  buildsAsTheRuntime(whole);
  await runStep(SWAP, whole.context);
  const scene = closedHouse({ foundation: "dirt" }, CLOSED_FOUNDATION);
  buildsAsTheRuntime(scene);
  const blocksIn = scene.runtime.blocksIn.bind(scene.runtime);
  scene.runtime.blocksIn = async (min, max) => {
    if (builds(scene.runtime) === builds(whole.runtime)) throw new BodyDown(null, new Error("died"));
    return blocksIn(min, max);
  };
  await assert.rejects(runStep(SWAP, scene.context), BodyDown);
  assert.deepEqual(scene.memory.home?.house?.materials, {});
});

test("a cancel during the read of a part's covered cells leaves the house after that part", async () => {
  const scene = closedHouse({}, []);
  for (const key of scene.hidden) scene.runtime.world.set(key, "dirt");
  buildsAsTheRuntime(scene);
  const controller = new AbortController();
  const blocksIn = scene.runtime.blocksIn.bind(scene.runtime);
  scene.runtime.blocksIn = async (min, max) => {
    if (sent(scene.runtime).length > 0) controller.abort();
    return blocksIn(min, max);
  };
  let left: number | undefined;
  const options = { reserved: [], leave: (part: number) => { left = part; }, again: "", remadeNotes: [] };
  const result = await buildParts({ ...scene.context, signal: controller.signal }, planTemplate(scene.template, SITE), "my house", options);
  assert.deepEqual([result, left], [{ status: "stopped" }, 1]);
});

test("the final check finds nothing to bill in the finished house, and finds a cell again once its side is dug", async () => {
  const scene = closedHouse({}, []);
  for (const key of scene.hidden) scene.runtime.world.set(key, "dirt");
  const plan = planTemplate(scene.template, SITE);
  assert.deepEqual(await finalCheckCells(plan, scene.runtime), []);
  assert.equal(await billFinalCheck(scene.context, { plan, namedDoor: undefined }, "a house", {}, null), null);
  // The corner shows through the dug ground, and the cell behind it through the corner once that is dug.
  scene.runtime.world.set("-3,63,2", "air");
  assert.deepEqual((await finalCheckCells(plan, scene.runtime)).map((cell) => [keyOf(cell), cell.block]).sort(), [["-2,63,2", "cobblestone"], ["-2,63,3", "cobblestone"]]);
});

// The slab is covered but wrong; the cell beside it shows past it and is swapped with the three at the door.
test("a hidden cell that holds a slab is wrong as before: the swap fails", async () => {
  const scene = closedHouse({ foundation: "dirt" }, [{ name: "cobblestone", count: 6 }, { name: "oak_door", count: 1 }]);
  scene.runtime.world.set("-2,63,2", "oak_slab");
  scene.hidden.delete("-2,63,3");
  buildsAsTheRuntime(scene);
  const result = await runStep(SWAP, scene.context);
  assert.match(result.status === "failed" ? result.detail : JSON.stringify(result), /12 cells are left as they are/u);
  assert.deepEqual(scene.memory.home?.house?.materials, { foundation: "dirt" });
});

// A site still to level holds natural ground that nobody sees either: it is not a house built.
test("the reserve of a house whose site is not yet leveled bills every block, buried or not", async () => {
  const runtime = new FakeRuntime();
  runtime.groundTop = 80;
  const template = templateOfHouse({ size: "small", style: "medieval" })!;
  const plan = planTemplate(template, SITE);
  const unfinished = { kind: template.kind, template: template.id, site: SITE, part: 0, prepared: false, materials: {} };
  const { bill } = await houseReserve({ runtime, building: { unfinished } });
  assert.deepEqual(bill, billOfMaterials(planTemplate(template, SITE).cells));
  assert.deepEqual(bill, billFrom(plan, 0));
});
