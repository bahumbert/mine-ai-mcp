// What a gathering action tells the trades it brought, by its answer: a partner's goods in the same bag are none of it.
import assert from "node:assert/strict";
import test from "node:test";
import type { ActOutcome } from "../body.ts";
import type { ItemCount } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { bringing, type BringingTool } from "./action-yields.ts";

type Told = { readonly may: readonly string[]; readonly brought: readonly ItemCount[] };

/** What the trades hear of one action that ends with `outcome` (null: it throws). */
async function told(tool: BringingTool, input: Record<string, unknown>, outcome: Partial<ActOutcome> | null, makes?: string): Promise<Told> {
  const heard: Told[] = [];
  const context = {
    runtime: new FakeRuntime(),
    takingOut: (asked: readonly ItemCount[]) => (brought: readonly ItemCount[]) => { heard.push({ may: asked.map(({ item }) => item), brought }); },
  };
  const run = async (): Promise<ActOutcome> => {
    if (outcome === null) throw new Error("runtime down");
    return { status: "succeeded", error: null, result: undefined, ...outcome } as ActOutcome;
  };
  const ended = bringing(context, { tool, input, ...(makes !== undefined && { makes }) }, run);
  await (outcome === null ? assert.rejects(ended) : ended);
  assert.equal(heard.length, 1, "told once");
  return heard[0]!;
}

const collected = (gainedByItem: Record<string, number>, blocksBroken: number, lostDrops?: number) => ({ result: { status: "failed", collected: { requested: 8, gained: 0, gainedByItem, blocksBroken, brokenAt: [], ...(lostDrops !== undefined && { lostDrops }) } } });

test("a collect brought no more than the blocks it broke can drop, with the most one block gives from the loot tables", async () => {
  const log = { block_name: "oak_log", count: 8 };
  assert.deepEqual(await told("collect_block", log, collected({ oak_log: 13 }, 8)), { may: ["oak_log"], brought: [{ item: "oak_log", count: 8 }] });
  assert.deepEqual((await told("collect_block", log, collected({ oak_log: 3 }, 8))).brought, [{ item: "oak_log", count: 3 }]);
  assert.deepEqual((await told("collect_block", log, collected({ oak_log: 8 }, 5, 2))).brought, [{ item: "oak_log", count: 3 }], "2 of its 5 drops were lost");
  const ore = await told("collect_block", { block_name: "copper_ore", drop: "raw_copper", count: 8 }, collected({ raw_copper: 13 }, 2));
  assert.deepEqual(ore, { may: ["raw_copper", "copper_ore"], brought: [{ item: "raw_copper", count: 10 }] });
  assert.deepEqual((await told("collect_block", { block_name: "stone", count: 8 }, collected({ cobblestone: 9 }, 8))).may, ["stone", "cobblestone"]);
});

test("a craft and a smelt brought what they made, a hunt what it gained", async () => {
  const craft = { status: "succeeded", craft: { items: [{ item: "bread", gained: 4 }] } };
  assert.deepEqual(await told("craft_item", { items: [{ item_name: "bread", count: 4 }] }, { result: craft }), { may: ["bread"], brought: [{ item: "bread", count: 4 }] });
  const smelt = { status: "partial", smelt: { outputItem: "iron_ingot", produced: 3 } };
  assert.deepEqual(await told("smelt_item", { item_name: "raw_iron", count: 5 }, { result: smelt }, "iron_ingot"), { may: ["iron_ingot"], brought: [{ item: "iron_ingot", count: 3 }] });
  const hunt = { status: "succeeded", hunt: { drop: "beef", gained: 6 } };
  assert.deepEqual(await told("collect_mob_drop", { mob_name: "cow", drop_name: "beef", count: 5 }, { result: hunt }), { may: ["beef"], brought: [{ item: "beef", count: 6 }] });
});

test("an action that answers nothing brought what it was asked for when it succeeded, else nothing", async () => {
  for (const [tool, input, makes, brought] of [
    ["craft_item", { items: [{ item_name: "bread", count: 4 }] }, undefined, [{ item: "bread", count: 4 }]],
    ["smelt_item", { item_name: "raw_iron", count: 5 }, "iron_ingot", [{ item: "iron_ingot", count: 5 }]],
    ["use_bucket", { action: "fill", liquid: "water" }, "water_bucket", [{ item: "water_bucket", count: 1 }]],
  ] as const) {
    assert.deepEqual((await told(tool, input, {}, makes)).brought, brought, tool);
    assert.deepEqual((await told(tool, input, { status: "failed", error: "no" }, makes)).brought, [], tool);
    assert.deepEqual((await told(tool, input, null, makes)).brought, [], `${tool} throws`);
  }
});
