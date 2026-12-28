// Another member's warehouse in the place of this bot's unfinished one (`replaced-warehouse.ts`): a builder added back
// after it was gone, and one whose own note is kept behind a later house. What it is refused, and what it is told.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { caringFor, opportunitiesFor, type OpportunitySource } from "../agent/house-opportunities.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { runStep, type UnfinishedHouse } from "../skills.ts";
import { testPersona } from "../testing.ts";
import { AS_WAREHOUSE, BUILDER_TASTES, buildCalls, builder, dayPasses, detail, holdsHome, pair, recalledAfter, THEO_DOOR, warehouseBehindAHome, warehousePlotsOf } from "./build-as-fixtures.test.ts";
import { AYLA_DOOR, plotRow, villager, type Villager } from "./village-fixtures.test.ts";

/** Ayla's warehouse cut mid-build, Ayla removed until it is dropped, then Theo's `begun` (cut too) or built, then Ayla added back. */
async function addedBackAfterAnother(begun: boolean) {
  const { world, ayla, theo } = pair();
  await theo.controller.startRun(theo.snapshot());
  const made = builder(ayla);
  ayla.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep(AS_WAREHOUSE, made.context);
  await theo.controller.atStatus(theo.snapshot());
  assert.equal(theo.controller.warehouse.known()?.builder, "Ayla");
  world.remove("Ayla");
  await dayPasses(world, [theo]);
  if (begun) theo.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep(AS_WAREHOUSE, builder(theo).context);
  assert.equal(theo.controller.warehouse.known()?.builder, "Theo");
  // Theo's store never held Ayla's own row: the same site again, the harder case.
  assert.deepEqual(theo.controller.warehouse.known()?.door, warehousePlotsOf(ayla)[0]!.plot!.centre);

  world.removed.delete("Ayla");
  const back = villager(world, "Ayla", { door: AYLA_DOOR, tastes: BUILDER_TASTES });
  holdsHome(back, 50, "Theo", THEO_DOOR);
  const [plot] = warehousePlotsOf(ayla);
  back.memory.areas.push(plot!);
  back.runtime.areas.push(plot!);
  const recalled = recalledAfter(ayla, made.building.unfinished!);
  back.memory.villagePlaces = recalled.villagePlaces;
  await back.controller.startRun(back.snapshot());
  await theo.controller.atStatus(theo.snapshot()); // reads what Ayla told on coming back
  const again = builder(back);
  again.building.unfinished = recalled.unfinished;
  return { world, back, theo, again, plot: plot! };
}

for (const begun of [true, false]) {
  test(`a builder added back after another warehouse was ${begun ? "begun" : "built"} goes on with no second one, and gives its own plot up`, async () => {
    const { back, theo, again, plot } = await addedBackAfterAnother(begun);
    const refused = await runStep(AS_WAREHOUSE, again.context);
    assert.equal(refused.status, "failed", detail(refused));
    assert.match(detail(refused), /^you know "Theo"'s village warehouse at x=-?\d+ y=64 z=-?\d+: one is enough, so yours is not to be finished; \{"skill":"abandon_house"\} gives it up with its plot \(what stands stays\)$/u);
    assert.equal(buildCalls(back), 0, "nothing placed");
    const released = await runStep(stepSchema.parse({ skill: "release_area", area: plot.regionId }), again.context);
    assert.match(detail(released), /holds your unfinished .*its warehouse plot stays with it; \{"skill":"abandon_house"\} gives the house up$/u);
    // The next action from there.
    const given = await runStep(stepSchema.parse({ skill: "abandon_house" }), again.context);
    assert.equal(given.status, "done", detail(given));
    assert.deepEqual(warehousePlotsOf(back), [], "its own plot is released");
    assert.equal(back.controller.warehouse.known()?.builder, "Theo");
    assert.equal(theo.controller.warehouse.known()?.builder, "Theo");
    const after = await runStep(AS_WAREHOUSE, again.context);
    assert.match(detail(after), /^you know "Theo"'s village warehouse at /u);
  });
}

/** Theo's warehouse known to Ayla only by its village row: its builder's card is not told. */
function holdsAnotherWarehouse(ayla: Villager): void {
  const row = plotRow(60, "warehouse", { x: 60, y: 64, z: 0 }, "Theo", { village: true });
  ayla.memory.areas.push(row);
  ayla.runtime.areas.push(row);
}

test("a warehouse kept behind a later house is not gone on with either while another's row stands, and says how it goes", async () => {
  const { ayla, context } = await warehouseBehindAHome();
  holdsAnotherWarehouse(ayla);
  const result = await runStep(AS_WAREHOUSE, context);
  assert.equal(detail(result), `you know "Theo"'s village warehouse at x=60 y=64 z=0: one is enough, so yours is not to be finished; it is kept behind the small medieval house you began after it: once that house is finished or given up, {"skill":"abandon_house"} gives yours up with its plot (what stands stays)`);
  const [plot] = warehousePlotsOf(ayla);
  const released = await runStep(stepSchema.parse({ skill: "release_area", area: plot!.regionId }), context);
  assert.match(detail(released), /finish that one or \{"skill":"abandon_house"\} gives it up, then \{"skill":"abandon_house"\} gives this one up$/u);
});

/** What the models are told of the unfinished build: its line among the known places, and its hints. */
async function toldOfUnfinished(bot: Villager, unfinished: UnfinishedHouse) {
  const persona = { ...testPersona(), username: "Ayla" };
  const memory = new AgentMemory({ runtime: bot.runtime, log: () => undefined, persona }, new Body(bot.runtime, () => undefined, INSTANT_TYPING));
  memory.areas.push(...bot.memory.areas);
  memory.villagePlaces = bot.memory.villagePlaces;
  memory.building.unfinished = unfinished;
  const source: OpportunitySource = { memory, facts: new GameFacts(bot.runtime, () => undefined), runtime: bot.runtime, style: undefined, log: () => undefined, self: "Ayla" };
  const snapshot = { ...bot.runtime.snapshot, players: [], inventory: [], mobs: [] };
  const hints = opportunitiesFor(source, snapshot, [], await caringFor(source, snapshot, 1)).map((hint) => hint.text).filter((text) => text.startsWith("your unfinished"));
  return { place: memory.knownPlaces().at(-1)!.detail, hints };
}

for (const begun of [true, false]) {
  test(`a builder added back after another warehouse was ${begun ? "begun" : "built"} is told no step that goes on with its own`, async () => {
    const { back, again } = await addedBackAfterAnother(begun);
    const unfinished = again.building.unfinished!;
    const { x, y, z } = unfinished.site.door;
    const told = await toldOfUnfinished(back, unfinished);
    assert.equal(told.place, `door ${x} ${y} ${z}; {"skill":"abandon_house"} gives it up`);
    assert.deepEqual(told.hints, [`your unfinished ${unfinished.kind} (stage 1 of 4, floor), door at ${x} ${y} ${z}: {"skill":"abandon_house"} gives it up`]);
    // A new house, on its site and away from it.
    for (const at of [{ x, y, z }, { x: 300, y: 64, z: 300 }]) {
      const result = await runStep(stepSchema.parse({ skill: "build", template: "rustic-small", ...at }), again.context);
      assert.doesNotMatch(detail(result), /goes on with it/u);
      again.building.unfinished = unfinished;
    }
    // A free house kept behind it.
    again.building.unfinished = { ...unfinished, previous: { kind: "small medieval house", template: "medieval-small", as: "free", site: { door: { x: 0, y: 64, z: 40 }, facing: "south" }, part: 1, owner: "Ayla", dimension: "minecraft:overworld" } };
    const free = await runStep(stepSchema.parse({ skill: "build", template: "rustic-small", as: "free" }), again.context);
    assert.match(detail(free), /^your free house is unfinished, kept behind the small medieval house you began after it: abandon_house gives that one up; then /u);
  });
}

test("release_area of a home's plot keeps the home buildable beside a replaced warehouse", async () => {
  const { ayla, context, building } = await warehouseBehindAHome();
  holdsAnotherWarehouse(ayla);
  const mine = plotRow(70, "home", { x: 300, y: 64, z: 0 }, "Ayla");
  ayla.memory.areas.push(mine);
  ayla.runtime.areas.push(mine);
  const release = async () => detail(await runStep(stepSchema.parse({ skill: "release_area", area: 70 }), context));
  assert.match(await release(), /build it there with those coordinates to finish it$/u);
  // The warehouse in the slot, the home kept behind it.
  const { previous, ...home } = building.unfinished!;
  building.unfinished = { ...previous!, previous: home };
  assert.match(await release(), /its home plot stays with it; \{"skill":"abandon_house"\} gives it up, then go on with this one$/u);
});
