// Gathering records tool wear on every action, and replans the next work after a loss.
import assert from "node:assert/strict";
import test from "node:test";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { collectRefusal, contextFor, describeCall, HOUSE_RECIPES } from "../skills/skill-fixtures.test.ts";
import { act, lostToolDetail, lostTools, stalledRequest, wornOutTool } from "./gather-action.ts";
import { lostToolClass } from "../building/tool-loss.ts";
import { gatherMaterials } from "./gather-materials.ts";
import { HostileInterruptions } from "./hostile-interruptions.ts";
import { newKnowledge, type Knowledge } from "./how-to-get.ts";
import { walkToStation } from "./stations.ts";

const PICKAXE_LOST = { item: "wooden_pickaxe", class: "pickaxe", remaining: null, cause: "" };

/** Carried stock for replacing a pickaxe, with real-game recipe and harvest answers supplied by FakeRuntime. */
function gatheringRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = HOUSE_RECIPES;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_pickaxe", count: 1 }, { name: "crafting_table", count: 1 }, { name: "oak_log", count: 10 }] };
  return runtime;
}

// The runtime plans wheat from a seen hay bale (craft-plan.ts, spec D5); the brain's `get_items` is unchanged and gathers a missing leaf like any other.
function hayRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  // The brain adds a crafting table to every craft batch (the fake does not tell which recipes need none), so one is carried.
  runtime.recipes = { ...HOUSE_RECIPES, wheat: { makes: 9, needs: [{ item: "hay_block", count: 1 }] } };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }] };
  runtime.dropSources = { ...runtime.dropSources, hay_block: [{ block: "hay_block", chance: 1, planted: false }] };
  return runtime;
}

test("get_items wheat with a hay bale seen collects it and crafts", async () => {
  const runtime = hayRuntime();
  const result = await runStep({ skill: "get_items", items: [{ item: "wheat", count: 9 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /collected 1 hay_block/u);
  assert.match(result.status === "done" ? result.detail : "", /crafted 9 wheat/u);
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect hay_block", "craft wheat at table"]);
  assert.equal((await runtime.status()).inventory.find(({ name }) => name === "wheat")?.count, 9);
});

test("the bale gone fails like any block", async () => {
  const runtime = hayRuntime();
  runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] no hay_block found within range" };
  const result = await runStep({ skill: "get_items", items: [{ item: "wheat", count: 9 }] }, contextFor(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.ok(runtime.submitted.some((call) => describeCall(call) === "collect hay_block"), "the bale was tried");
  assert.match(JSON.stringify(result), /hay_block/u);
  assert.equal(runtime.submitted.filter(({ tool }) => tool === "craft_item").length, 0, "no craft was attempted");
  assert.equal((await runtime.status()).inventory.some(({ name }) => name === "wheat"), false);
});

for (const lossCount of [1, 3]) test(lossCount === 1 ? "a pickaxe tier lost on the walk home is made before the next stone" : "three losses on a successful walk home stop before another remake", async () => {
  const runtime = gatheringRuntime();
  const toolsLost = new Set<string>();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 50, z: 0 }, inventory: [...runtime.snapshot.inventory, { name: "cobblestone", count: 1 }] };
  if (lossCount === 3) {
    runtime.addItem("iron_pickaxe", 1);
    runtime.addItem("stone_pickaxe", 1);
  }
  runtime.succeedNext.navigate = {
    result: { status: "succeeded", navigation: { toolsLost: lossCount === 1 ? [PICKAXE_LOST] : [
      { item: "iron_pickaxe", class: "pickaxe", remaining: null, cause: "" },
      { item: "stone_pickaxe", class: "pickaxe", remaining: null, cause: "" },
      PICKAXE_LOST,
    ] } },
    effect: () => {
      runtime.addItem("wooden_pickaxe", -1);
      if (lossCount === 3) {
        runtime.addItem("iron_pickaxe", -1);
        runtime.addItem("stone_pickaxe", -1);
      }
      // A carried building block was spent on the route before crafting, so the bill needs stone again.
      runtime.addItem("cobblestone", -1);
      runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 } };
    },
  };
  // Only the first planks craft comes before the pickaxe is remade: the loss is cleared once it is (a later planks craft, for the bill the remade pickaxe's own crafts ate, sees none).
  let planksCrafts = 0;
  runtime.succeedEffects.craft_item = (input) => {
    if ((input.items as { item_name: string }[]).some(({ item_name }) => item_name === "oak_planks")) {
      planksCrafts += 1;
      if (planksCrafts === 1) assert.ok(toolsLost.has("pickaxe"), "the walk home recorded the pickaxe loss before the next round");
    }
  };
  const context = contextFor(runtime, { toolsLost });
  const result = await gatherMaterials({ ...context, hostileInterruptions: new HostileInterruptions(() => 0) }, [{ item: "cobblestone", count: 1 }, { item: "oak_planks", count: 4 }], "supplies", { x: 0, y: 64, z: 0 });
  if (lossCount === 3) {
    assert.match(result.status === "failed" ? result.detail : "", /pickaxe was lost 3 times/u);
    assert.deepEqual(runtime.submitted.map(describeCall), ["navigate"]);
    return;
  }
  assert.equal(result.status, "done", JSON.stringify(result));
  // The fake plans as the game does (carried intermediates first): the pickaxe's craft takes the 4 planks the bill asked for, so they are crafted again after the stone.
  assert.deepEqual(runtime.submitted.map(describeCall), ["navigate", "craft oak_planks at table", "craft wooden_pickaxe at table", "collect stone", "craft oak_planks at table"]);
  assert.equal((await runtime.status()).inventory.find(({ name }) => name === "cobblestone")?.count, 1);
  assert.equal((await runtime.status()).inventory.find(({ name }) => name === "oak_planks")?.count, 4);
});

for (const lossCount of [1, 3]) test(lossCount === 1 ? "a far walk that lost the tool, then a collect refused for it: the round replans" : "the third loss hits wornOutTool before another remake", async () => {
  const runtime = gatheringRuntime();
  if (lossCount === 3) {
    runtime.addItem("iron_pickaxe", 1);
    runtime.addItem("stone_pickaxe", 1);
  }
  runtime.seen = { stone: { dimension: "overworld", x: 160, z: 8 } };
  runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] none near" };
  runtime.succeedNext.navigate = {
    result: { status: "succeeded", navigation: { toolsLost: lossCount === 1 ? [PICKAXE_LOST] : [
      { item: "iron_pickaxe", class: "pickaxe", remaining: null, cause: "" },
      { item: "stone_pickaxe", class: "pickaxe", remaining: null, cause: "" },
      PICKAXE_LOST,
    ] } },
    effect: () => {
      runtime.addItem("wooden_pickaxe", -1);
      if (lossCount === 3) {
        runtime.addItem("iron_pickaxe", -1);
        runtime.addItem("stone_pickaxe", -1);
      }
      runtime.snapshot = { ...runtime.snapshot, position: { x: 160, y: 48, z: 8 } };
      runtime.failNext.collect_block = { error: "[TARGET_UNMINEABLE] no carried tool can harvest stone" };
    },
  };
  runtime.walkOnNavigate = true;
  const result = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 1 }] }, contextFor(runtime));
  if (lossCount === 3) {
    assert.match(result.status === "failed" ? result.detail : "", /pickaxe was lost 3 times/u);
    assert.match(result.status === "failed" ? result.detail : "", /remade 0 times/u);
    assert.equal(runtime.submitted.filter(({ tool }) => tool === "craft_item").length, 0);
    return;
  }
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.filter(({ tool }) => tool !== "navigate").map(describeCall), ["collect stone", "collect stone", "craft wooden_pickaxe at table", "collect stone"]);
  assert.equal((await runtime.status()).inventory.find(({ name }) => name === "cobblestone")?.count, 1);
});

test("collect_block toolLost is recorded on a zero-gain failure without a tool-loss error", async () => {
  const runtime = gatheringRuntime();
  runtime.failNext.collect_block = {
    error: "[TARGET_UNMINEABLE] the tool broke before the first block",
    result: { status: "failed", collected: { requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 0, brokenAt: [], toolLost: PICKAXE_LOST } },
    effect: () => runtime.addItem("wooden_pickaxe", -1),
  };
  const result = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "craft wooden_pickaxe at table", "collect stone"]);
});

for (const route of ["home", "station", "dry ground"] as const) test(`a third loss on the replacement's ${route} walk stops before crafting`, async () => {
  const runtime = gatheringRuntime();
  runtime.recipes = { ...runtime.recipes, stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] } };
  runtime.addItem("iron_pickaxe", 1);
  runtime.addItem("stone_pickaxe", 1);
  runtime.addItem("cobblestone", 3);
  const home = runtime.snapshot.position;
  const outside = { x: 30, y: 48, z: 0 };
  if (route === "station") runtime.world.set("36,48,0", "crafting_table");
  if (route === "dry ground") {
    runtime.failNext.craft_item = { error: "[WORKSTATION_PLACEMENT_FAILED] crafting_table: no_cell" };
    runtime.water = { "1,0": 0 };
  }
  const loss = (item: string, remaining: string) => ({ collected: { requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 0, brokenAt: [], toolLost: { item, class: "pickaxe", remaining, cause: "" } } });
  runtime.failNext.collect_block = {
    error: "[TOOL_TIER_LOST] iron lost", result: loss("iron_pickaxe", "stone_pickaxe"),
    effect: () => {
      runtime.addItem("iron_pickaxe", -1);
      runtime.failNext.collect_block = {
        error: "[TOOL_TIER_LOST] stone lost", result: loss("stone_pickaxe", "wooden_pickaxe"),
        effect: () => {
          runtime.addItem("stone_pickaxe", -1);
          runtime.snapshot = { ...runtime.snapshot, position: route === "dry ground" ? home : outside };
        },
      };
    },
  };
  runtime.succeedNext.navigate = {
    result: { status: "succeeded", navigation: { toolsLost: [PICKAXE_LOST] } },
    effect: () => {
      runtime.addItem("wooden_pickaxe", -1);
      runtime.snapshot = { ...runtime.snapshot, position: route === "station" ? { x: 36, y: 48, z: 0 } : route === "dry ground" ? { x: 24, y: 48, z: 8 } : home };
    },
  };
  const context = contextFor(runtime);
  const result = await gatherMaterials({ ...context, hostileInterruptions: new HostileInterruptions(() => 0) }, [{ item: "raw_iron", count: 1 }], "supplies", home);
  assert.match(result.status === "failed" ? result.detail : "", /pickaxe was lost 3 times/u);
  assert.equal(runtime.submitted.filter(({ tool }) => tool === "craft_item").length, route === "dry ground" ? 1 : 0, "no replacement after the cap, including after a failed placement");
  assert.equal((await runtime.status()).inventory.some(({ name }) => name === "stone_pickaxe"), false);
  assert.equal((await runStep({ skill: "equip", best: true }, context)).status, "done");
});

test("a walk to a placed station records all losses through the gathering context", async () => {
  const runtime = gatheringRuntime();
  runtime.world.set("6,64,0", "crafting_table");
  const wear = newKnowledge();
  runtime.succeedNext.navigate = {
    result: { status: "succeeded", navigation: { toolsLost: [PICKAXE_LOST, { item: "wooden_axe", class: "axe", remaining: null, cause: "" }] } },
    effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 6, y: 64, z: 0 } }; },
  };
  assert.deepEqual(await walkToStation({ ...contextFor(runtime), wear }, "crafting_table"), { x: 6, y: 64, z: 0 });
  assert.deepEqual([...wear.losses], [["pickaxe", 1], ["axe", 1]]);
});

/**
 * A collect_block receipt that broke `broken` matching blocks of `requested` = `broken + 1`, so it is partial with a gain and
 * failed with none (collect-block.ts `status`); `lost` names the tool that broke on the last of them.
 */
function collectError(lost?: { readonly item: string; readonly class: string }): string {
  return lost === undefined ? "[COLLECTION_STALLED] stopped short of the count" : `[TOOL_TIER_LOST] ${lost.item} was lost; family: ${lost.class};`;
}

function collectReceipt(broken: number, drop: string, lost?: { readonly item: string; readonly class: string }) {
  const brokenAt = Array.from({ length: broken }, (_, index) => ({ x: 0, y: 64, z: index, distanceFromStart: index + 1 }));
  const collected = { requested: broken + 1, gained: broken, gainedByItem: broken > 0 ? { [drop]: broken } : {}, blocksBroken: broken, lostDrops: 0, brokenAt, ...(lost !== undefined && { toolLost: { ...lost, remaining: null, cause: "" } }) };
  return collectBlockResultSchema.parse({ status: broken > 0 ? "partial" : "failed", error: collectError(lost), collected });
}

/** One collect_block of `block` through `act` in this gathering's `knowledge`: a gain of `broken` blocks, a tool lost when `lost` is set. */
async function collectOnce(runtime: FakeRuntime, knowledge: Knowledge, block: string, drop: string, broken: number, lost?: { readonly item: string; readonly class: string }) {
  const result = collectReceipt(broken, drop, lost);
  runtime.failNext.collect_block = { status: broken > 0 ? "partial" : "failed", error: collectError(lost), result };
  return act(contextFor(runtime), "collect_block", { block_name: block }, "Go on.", knowledge);
}

const STONE_PICKAXE_LOST = { item: "stone_pickaxe", class: "pickaxe" };

// The loss's own gain is counted before the loss, so the first loss here restarts the count and the two after it are dry.
test("three losses, the first with its block broken, stop the gathering at the third", async () => {
  const runtime = gatheringRuntime();
  const knowledge = newKnowledge();
  await collectOnce(runtime, knowledge, "stone", "cobblestone", 1, STONE_PICKAXE_LOST);
  await collectOnce(runtime, knowledge, "stone", "cobblestone", 0, STONE_PICKAXE_LOST);
  assert.equal(wornOutTool(knowledge), null, "two losses with nothing gained after the first: not yet");
  await collectOnce(runtime, knowledge, "stone", "cobblestone", 0, STONE_PICKAXE_LOST);
  assert.equal(wornOutTool(knowledge), "the pickaxe was lost 3 times in this step");
});

test("three losses with nothing broken between stop the gathering at the third", async () => {
  const runtime = gatheringRuntime();
  const knowledge = newKnowledge();
  for (let loss = 1; loss <= 2; loss += 1) await collectOnce(runtime, knowledge, "stone", "cobblestone", 0, STONE_PICKAXE_LOST);
  assert.equal(wornOutTool(knowledge), null, "two losses with nothing gained: not yet");
  await collectOnce(runtime, knowledge, "stone", "cobblestone", 0, STONE_PICKAXE_LOST);
  assert.equal(wornOutTool(knowledge), "the pickaxe was lost 3 times in this step");
});

test("losses on iron ore stop at three though logs are cut between them: the ore gives no gain yet", async () => {
  const runtime = gatheringRuntime();
  const knowledge = newKnowledge();
  const ironLost = { item: "iron_pickaxe", class: "pickaxe" };
  await collectOnce(runtime, knowledge, "iron_ore", "raw_iron", 0, ironLost);
  await collectOnce(runtime, knowledge, "oak_log", "oak_log", 1);
  await collectOnce(runtime, knowledge, "iron_ore", "raw_iron", 0, ironLost);
  await collectOnce(runtime, knowledge, "oak_log", "oak_log", 1);
  assert.equal(wornOutTool(knowledge), null, "two losses, logs cut between: the pickaxe is still remade");
  await collectOnce(runtime, knowledge, "iron_ore", "raw_iron", 0, ironLost);
  assert.equal(wornOutTool(knowledge), "the pickaxe was lost 3 times in this step");
});

test("losses on iron ore go on once ore is broken between them: the class's gain is the ore", async () => {
  const runtime = gatheringRuntime();
  const knowledge = newKnowledge();
  const ironLost = { item: "iron_pickaxe", class: "pickaxe" };
  await collectOnce(runtime, knowledge, "iron_ore", "raw_iron", 0, ironLost);
  await collectOnce(runtime, knowledge, "iron_ore", "raw_iron", 0, ironLost);
  await collectOnce(runtime, knowledge, "iron_ore", "raw_iron", 1);
  await collectOnce(runtime, knowledge, "iron_ore", "raw_iron", 0, ironLost);
  assert.equal(wornOutTool(knowledge), null, "the ore broke between the losses: the count restarted");
  assert.equal(knowledge.losses.get("pickaxe"), 3);
});

test("six losses in one step stop at six, whatever was gained between them, and not at five", async () => {
  const runtime = gatheringRuntime();
  const knowledge = newKnowledge();
  for (let loss = 1; loss <= 5; loss += 1) await collectOnce(runtime, knowledge, "stone", "cobblestone", 1, STONE_PICKAXE_LOST);
  assert.equal(wornOutTool(knowledge), null, "five losses, each with a gain: the step goes on");
  await collectOnce(runtime, knowledge, "stone", "cobblestone", 1, STONE_PICKAXE_LOST);
  assert.equal(wornOutTool(knowledge), "the pickaxe was lost 6 times in this step");
});

// The runtime layer maps each refusal shape to the flag (collect-block.test.ts); here one shape per answer is enough.
test("a failed action says it was refused for want of a tool only when a collect's receipt says so", async () => {
  const refused = collectRefusal("all sealed, tool");
  const cases: readonly (readonly [string, "collect_block" | "navigate", { readonly error: string; readonly result?: Record<string, unknown> }, true | undefined])[] = [
    ["a tool refusal", "collect_block", refused, true],
    ["a refusal with no tool", "collect_block", collectRefusal("all sealed, no tool"), undefined],
    ["no receipt, the words alone", "collect_block", { error: "[NO_REACHABLE_MATCHING_TARGETS] walled in by stone, which no carried tool can harvest (needs a pickaxe)" }, undefined],
    ["no seal in the receipt", "collect_block", { error: refused.error, result: { ...refused.result, sealed: null } }, undefined],
    ["a reflex interruption", "collect_block", { error: `[HOSTILE_CONTACT] ${refused.error}`, result: refused.result }, undefined],
    ["the same receipt on a navigate failure", "navigate", refused, undefined],
  ];
  for (const [name, tool, failure, expected] of cases) {
    const runtime = gatheringRuntime();
    runtime.failNext[tool] = failure;
    const failed = await act(contextFor(runtime), tool, tool === "navigate" ? { x: 1, z: 1 } : { block_name: "gravel" }, "Go on.");
    assert.equal(failed?.status, "failed", name);
    assert.equal(failed?.status === "failed" ? failed.toolRefused : undefined, expected, name);
    assert.deepEqual(failed?.status === "failed" ? failed.sealTools : undefined, expected && (refused.result.sealed as { tools: string[] }).tools, name);
  }
});

// A hide that ran out with the threat still near (`HELD_BY_THREAT_WORDS`): the fetch's failure carries these words.
const SPENT_HOLD = "[HOSTILE_CONTACT] hide response for pillager#121315 at 2722,72,-330 (25.6 blocks) (cover: no recovery source, closing in against a shooter). [HOSTILE_SETTLED] hide ended with hidden at health 7: Hidden, but health is still 7: the 90-second hold ran out; the threat still prevents leaving cover.";

test("stalledRequest is true for a spent hold with the threat still near, false for a hold nothing can restore, and for no text", () => {
  assert.equal(stalledRequest(SPENT_HOLD), true);
  assert.equal(stalledRequest("[HOSTILE_CONTACT] the hold ran out at health 4; required 18; the threat still prevents leaving cover"), true);
  assert.equal(stalledRequest("[HOSTILE_CONTACT] hide ended with hidden at health 3: Hidden, but health is still 3: nothing carried can restore it"), false);
  assert.equal(stalledRequest(undefined), false);
});

test("a lost tool's words say it was lost on the way, and why when the evidence names a cause", () => {
  assert.equal(lostToolDetail({ item: "stone_axe", class: "axe", remaining: null, cause: "" }), "stone_axe was lost on the way; no axe remains");
  assert.equal(lostToolDetail({ item: "stone_axe", class: "axe", remaining: null, cause: "you died" }), "stone_axe was lost on the way (you died); no axe remains");
  assert.equal(lostToolDetail({ item: "stone_axe", class: "axe", remaining: "wooden_axe", cause: "it had 1 of 131 uses left when last seen" }),
    "stone_axe was lost on the way (it had 1 of 131 uses left when last seen); wooden_axe remains");
});

test("the runtime's loss evidence carries its cause, and an older runtime's evidence reads as no cause", () => {
  const withCause = { navigation: { toolsLost: [{ item: "stone_pickaxe", class: "pickaxe", remaining: null, cause: "you died" }] } };
  assert.deepEqual(lostTools(withCause), [{ item: "stone_pickaxe", class: "pickaxe", remaining: null, cause: "you died" }]);
  const older = { navigation: { toolsLost: [{ item: "stone_pickaxe", class: "pickaxe", remaining: null }] } };
  assert.deepEqual(lostTools(older), [{ item: "stone_pickaxe", class: "pickaxe", remaining: null, cause: "" }]);
});

test("a loss reason with a cause still names its family for the brain's tool-loss class", () => {
  assert.equal(lostToolClass("[TOOL_TIER_LOST] stone_pickaxe was lost at 1,64,2; family: pickaxe; no pickaxe remains; it had 1 of 131 uses left when last seen."), "pickaxe");
  assert.equal(lostToolClass("[TOOL_TIER_LOST] stone_pickaxe was lost at 1,64,2; family: pickaxe; no pickaxe remains; you died."), "pickaxe");
});

