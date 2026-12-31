// A place beside the village or the partner that holds a house is passed over: the search reads walls, not only rows and claims.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { DIG_ROLE } from "../building/blueprint.ts";
import { siteBox } from "../building/house-site.ts";
import { planTemplate, siteAt, type Site } from "../building/plan.ts";
import { TEMPLATES, templateFor, type Template } from "../building/templates.ts";
import { overlapsBox } from "../protected-areas.ts";
import type { Position } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { builder, detail, pair } from "./build-as-fixtures.test.ts";
import { columnsOf } from "./site-spots.ts";

const FREE = templateFor("medieval-small")!;
const STARTER = templateFor("small-home-europe")!;
const freeStep = { skill: "build", structure: "house", template: FREE.id, as: "free" };
const moveStep = { skill: "build", structure: "house", template: STARTER.id, own: true };

/** Ayla's builder, with the move to Theo still to make when `moving`. */
function setup(moving: boolean) {
  const { ayla } = pair();
  const villageMove = moving
    ? Object.assign(Object.create(ayla.controller), { pendingMove: () => ({ partner: "Theo", door: null, partnerOnline: true }), moveDone: () => undefined }) as SkillContext["villageMove"]
    : ayla.controller;
  const extra = { templates: TEMPLATES, signLines: async () => ["Free house", "take it"], villageMove, ...(moving && { home: () => null }) };
  return { ayla, ...builder(ayla, extra) };
}

/** The door a build of `raw` takes on clear ground. */
async function clearSite(moving: boolean, raw: object): Promise<Site> {
  const { context, places } = setup(moving);
  const result = await runStep(stepSchema.parse(raw), context);
  assert.equal(result.status, "done", detail(result));
  return { door: places[0]!.house!.door, facing: places[0]!.house!.facing! };
}

/** Every block of a house of `template` at `site`, roof and all. */
function standHouse(world: Map<string, string>, template: Template, site: Site): void {
  for (const cell of planTemplate(template, site).batches.flat()) {
    if (cell.role !== DIG_ROLE) world.set(`${cell.x},${cell.y},${cell.z}`, "cobblestone");
  }
}

const columns = (template: Template, door: Position, facing: Site["facing"]) => columnsOf(siteBox(planTemplate(template, siteAt(door, null, facing))));

for (const [name, moving, template, raw] of [
  ["a free house with no place named", false, FREE, freeStep],
  ["a free house beside the other member", false, FREE, { ...freeStep, beside: "Theo's home" }],
  ["a move with no place named", true, STARTER, moveStep],
  ["a move beside the partner's home", true, STARTER, { ...moveStep, beside: "Theo's home" }],
] as const) {
  test(`${name}, whose first place holds a house, is built clear of that house`, async () => {
    const taken = await clearSite(moving, raw);
    const { ayla, context, places } = setup(moving);
    standHouse(ayla.runtime.world, template, taken);
    const result = await runStep(stepSchema.parse(raw), context);
    assert.equal(result.status, "done", detail(result));
    const built = places.at(-1)!.house!;
    assert.equal(overlapsBox(columns(template, taken.door, taken.facing), columns(template, built.door, built.facing!)), false, JSON.stringify(built.door));
  });
}

for (const [name, moving, raw, refusal] of [
  ["a free house", false, freeStep, /every place for the free house beside your village land is taken or claimed: try another "beside" or "side"/u],
  ["a move", true, moveStep, /no site for your house beside Theo's land: every place there is taken or claimed/u],
] as const) {
  test(`${name} with a house on every place is refused as taken, not as ground not loaded`, async () => {
    const { ayla, context } = setup(moving);
    for (let x = -60; x <= 80; x++) for (let z = -60; z <= 60; z++) ayla.runtime.world.set(`${x},64,${z}`, "oak_door");
    const result = await runStep(stepSchema.parse(raw), context);
    assert.equal(result.status, "failed");
    assert.match(detail(result), refusal);
  });
}
