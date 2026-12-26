// What a gathering action tells the trades it brought, by its answer: a partner's goods in the same bag are none of it.
import assert from "node:assert/strict";
import test from "node:test";
import type { ActOutcome } from "../body.ts";
import type { ItemCount } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { bringing, type BringingTool } from "./action-yields.ts";

type Told = { readonly may: readonly string[]; readonly brought: readonly ItemCount[] };

/** What the trades hear of one action that ends with `outcome` (null: it throws), the bag having `gained` that by then. */
async function told(tool: BringingTool, input: Record<string, unknown>, outcome: Partial<ActOutcome> | null, { makes, gained = {} }: { readonly makes?: string; readonly gained?: Record<string, number> } = {}): Promise<Told> {
  const heard: Told[] = [];
  const runtime = new FakeRuntime();
  const carry = (items: Record<string, number>) => { runtime.snapshot = { ...runtime.snapshot, inventory: Object.entries(items).map(([name, count]) => ({ name, count })) }; };
  carry({ bread: 2 });
  const context = {
    runtime,
    takingOut: (asked: readonly ItemCount[]) => (brought: readonly ItemCount[]) => { heard.push({ may: asked.map(({ item }) => item), brought }); },
  };
  const run = async (): Promise<ActOutcome> => {
    carry({ ...gained, bread: 2 + (gained.bread ?? 0) });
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

test("where the loot tables do not say how much a block gives, all a collect gained is its own", async () => {
  const mined = async (block_name: string, gained: Record<string, number>, blocks: number, more: Record<string, unknown> = {}) => {
    const { result } = collected(gained, blocks);
    return (await told("collect_block", { block_name, count: 8 }, { result: { ...result, collected: { ...result.collected, ...more } } })).brought;
  };
  assert.deepEqual(await mined("coal_ore", { coal: 8 }, 3), [{ item: "coal", count: 3 }], "three ores give three without fortune");
  assert.deepEqual(await mined("coal_ore", { coal: 8 }, 3, { fortune: true }), [{ item: "coal", count: 8 }]);
  assert.deepEqual(await mined("tin_ore", { raw_tin: 8 }, 3), [{ item: "raw_tin", count: 8 }], "a mod's block is in no table");
  assert.deepEqual(await mined("oak_log", { oak_log: 2, birch_log: 6 }, 8), [{ item: "oak_log", count: 2 }, { item: "birch_log", count: 6 }], "a sibling mined in its place");
  assert.deepEqual(await mined("tin_ore", { raw_tin: 5 }, 0), [{ item: "raw_tin", count: 0 }], "it broke nothing");
  assert.deepEqual(await mined("coal_ore", { coal: 5 }, 0, { fortune: true }), [{ item: "coal", count: 0 }]);
});

test("a cut craft or smelt brought what it had made by then, as the progress in its answer says", async () => {
  const cut = { status: "cancelled", error: "stopped", result: { kind: "runtime_failure", status: "cancelled", error: "stopped" } } as const;
  const bread = { items: [{ item_name: "bread", count: 8 }] };
  const crafting = (gained: number, crafted: number) => ({ ...cut, checkpoint: { phase: "crafting", items: [{ item: "bread", initial: 2, current: 2 + gained, gained, requested: 8, crafted }] } });
  assert.deepEqual((await told("craft_item", bread, crafting(9, 4), { gained: { bread: 9 } })).brought, [{ item: "bread", count: 4 }], "5 of the 9 were handed over");
  assert.deepEqual((await told("craft_item", bread, crafting(-2, 4))).brought, [{ item: "bread", count: 0 }]);
  const ingots = { makes: "iron_ingot", gained: { iron_ingot: 8 } };
  const smelting = (produced: number, outputItem: string | null) => ({ ...cut, checkpoint: { phase: "loading_furnace", requested: 8, produced, outputItem } });
  assert.deepEqual((await told("smelt_item", { item_name: "raw_iron", count: 8 }, smelting(3, "iron_ingot"), ingots)).brought, [{ item: "iron_ingot", count: 3 }]);
  assert.deepEqual((await told("smelt_item", { item_name: "raw_iron", count: 8 }, smelting(0, null), ingots)).brought, []);
});

test("a cut action that tells nothing brought what the bag gained, up to what it was asked for; one never sent brought nothing", async () => {
  const bread = { items: [{ item_name: "bread", count: 8 }] };
  const cut = { status: "cancelled", error: "stopped" } as const;
  assert.deepEqual((await told("craft_item", bread, cut, { gained: { bread: 6 } })).brought, [{ item: "bread", count: 6 }]);
  assert.deepEqual((await told("craft_item", bread, cut, { gained: { bread: 11 } })).brought, [{ item: "bread", count: 8 }]);
  assert.deepEqual((await told("craft_item", bread, { ...cut, checkpoint: { phase: "executing" } }, { gained: { bread: 6 } })).brought, [{ item: "bread", count: 6 }]);
  assert.deepEqual((await told("craft_item", bread, { ...cut, unsent: true }, { gained: { bread: 5 } })).brought, []);
});

test("a craft and a smelt brought what they made, a hunt what it gained", async () => {
  const craft = { status: "succeeded", craft: { items: [{ item: "bread", gained: 4 }] } };
  assert.deepEqual(await told("craft_item", { items: [{ item_name: "bread", count: 4 }] }, { result: craft }), { may: ["bread"], brought: [{ item: "bread", count: 4 }] });
  const smelt = { status: "partial", smelt: { outputItem: "iron_ingot", produced: 3 } };
  assert.deepEqual(await told("smelt_item", { item_name: "raw_iron", count: 5 }, { result: smelt }, { makes: "iron_ingot" }), { may: ["iron_ingot"], brought: [{ item: "iron_ingot", count: 3 }] });
  const hunt = { status: "succeeded", hunt: { drop: "beef", gained: 6 } };
  assert.deepEqual(await told("collect_mob_drop", { mob_name: "cow", drop_name: "beef", count: 5 }, { result: hunt }), { may: ["beef"], brought: [{ item: "beef", count: 6 }] });
});

test("an action that answers nothing brought what it was asked for when it succeeded, else nothing", async () => {
  for (const [tool, input, makes, brought] of [
    ["craft_item", { items: [{ item_name: "bread", count: 4 }] }, undefined, [{ item: "bread", count: 4 }]],
    ["smelt_item", { item_name: "raw_iron", count: 5 }, "iron_ingot", [{ item: "iron_ingot", count: 5 }]],
    ["use_bucket", { action: "fill", liquid: "water" }, "water_bucket", [{ item: "water_bucket", count: 1 }]],
  ] as const) {
    const options = makes === undefined ? {} : { makes };
    assert.deepEqual((await told(tool, input, {}, options)).brought, brought, tool);
    assert.deepEqual((await told(tool, input, { status: "failed", error: "no" }, options)).brought, [], tool);
    assert.deepEqual((await told(tool, input, null, options)).brought, [], `${tool} throws`);
  }
});
