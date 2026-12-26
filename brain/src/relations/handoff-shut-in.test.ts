// A bot shut in its small home: the walks of a trade hand-off are no skill steps, so they open its doorway themselves.
import assert from "node:assert/strict";
import test from "node:test";
import { homeRig, HOUSE, LOWER_KEY, RECORD, UPPER_KEY, type HomeRig } from "../shelter/home-shelter-fixtures.test.ts";
import type { SkillContext } from "../skills.ts";
import { handoffOutcome, runHandoff, type PartnerWitness } from "./handoff.ts";

const shutIn = ({ context: { runtime, body, signal } }: HomeRig): SkillContext =>
  ({ runtime, body, signal, ownHouses: () => [{ name: RECORD.name, detail: "", own: true, house: { ...HOUSE, dimension: RECORD.dimension } }] });
const rigWithBread = () => homeRig({ closed: true, inventory: [{ name: "bread", count: 5 }] });
/** The calls sent, in order: a dig by its cell, anything else by its tool. */
const sent = (r: HomeRig) => r.runtime.submitted.map(({ tool, input }) =>
  (tool === "raw_action" ? `${Number(input.x)},${Number(input.y)},${Number(input.z)}` : tool));

test("shut in, my give digs my doorway open before its walk, which ends not there when the waiter is not seen", async () => {
  const r = rigWithBread();
  r.runtime.snapshot = { ...r.runtime.snapshot, players: [{ username: "Theo", position: null }] };
  const witness: PartnerWitness = {
    unclaimed: () => null, cannotReach: () => {}, clock: { now: () => 0, sleep: async () => {} },
    walk: { spot: () => ({ x: 300, y: 64, z: 0 }), onMyWay: () => {} },
  };
  const ended = await runHandoff(shutIn(r), { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 5 }] }, undefined, undefined, witness);
  assert.equal(handoffOutcome(ended).outcome, "not_there");
  assert.deepEqual(sent(r).slice(0, 3), [UPPER_KEY, LOWER_KEY, "navigate"]);
});

test("shut in, my collect digs my doorway open before it picks up", async () => {
  const r = rigWithBread();
  await runHandoff(shutIn(r), { kind: "collect", tradeId: "t", items: [{ item: "iron_ingot", count: 1 }] });
  assert.deepEqual(sent(r), [UPPER_KEY, LOWER_KEY, "pick_up_items"]);
});

test("shut in, my fetch of what a partner left in my chest digs my doorway open before its walk", async () => {
  const r = rigWithBread();
  await runHandoff(shutIn(r), { kind: "fetch", tradeId: "t", chest: { x: 30, y: 64, z: 0 }, items: [{ item: "iron_ingot", count: 1 }] });
  assert.deepEqual(sent(r).slice(0, 2), [UPPER_KEY, LOWER_KEY]);
});

test("shut in, a give short of its items digs my doorway open before the walk to my own chest", async () => {
  const r = homeRig({ closed: true, inventory: [] });
  r.runtime.containers = [{ x: 30, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "bread", count: 5 }] }];
  await runHandoff({ ...shutIn(r), self: "Ayla" }, { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 5 }] }, undefined, { getBackMs: 60_000, stillDue: () => true });
  assert.deepEqual(sent(r).slice(0, 3), [UPPER_KEY, LOWER_KEY, "use_container"]);
});

/** The shut-in bot's context, noting what it says its dug doorway gives back. */
const noting = (r: HomeRig, back: string[]): SkillContext =>
  ({ ...shutIn(r), dugBack: (items) => back.push(...items.map(({ item, count }) => `${count} ${item}`)) });
const collectPlanks = (context: SkillContext) => runHandoff(context, { kind: "collect", tradeId: "t", items: [{ item: "oak_planks", count: 2 }] });

test("shut in behind planks, my collect counts none of my own doorway as picked up, however the drops reach the bag", async () => {
  for (const drops of ["carried", "lying"] as const) {
    const r = homeRig({ closed: true, drops, inventory: [] });
    const back: string[] = [];
    assert.deepEqual(await collectPlanks(noting(r, back)), { status: "failed", detail: "picked up nothing: oak_planks: no more came in than my own doorway's blocks" }, drops);
    assert.deepEqual(back, ["1 oak_planks", "1 oak_planks"], drops);
  }
});

test("shut in behind planks, my collect counts the partner's planks beside my own doorway's", async () => {
  const r = homeRig({ closed: true, drops: "lying", inventory: [] });
  r.runtime.groundItems.push({ item: "oak_planks", count: 2 });
  assert.deepEqual(await collectPlanks(noting(r, [])), { status: "done", detail: "picked up 2 oak_planks around me" });
});

test("a dug doorway says it gives back only what its blocks drop with what is carried", async () => {
  const cases: [string, string[], string[]][] = [
    ["cobblestone", [], []],
    ["cobblestone", ["wooden_pickaxe"], ["1 cobblestone", "1 cobblestone"]],
    ["stone", ["wooden_pickaxe"], ["1 cobblestone", "1 cobblestone"]],
  ];
  for (const [block, tools, expected] of cases) {
    const r = homeRig({ inventory: tools.map((name) => ({ name, count: 1 })) });
    for (const key of [LOWER_KEY, UPPER_KEY]) r.runtime.world.set(key, block);
    const back: string[] = [];
    await collectPlanks(noting(r, back));
    assert.deepEqual(back, expected, `${block} with ${tools.join() || "bare hands"}`);
  }
});
