import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { viewStatusResultSchema } from "./contract.js";
import { observeLiveSituation } from "./view-status.js";
import { idleActivity, loaded } from "./view-status-fixtures.test.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { createFakeBot, type FakeBotOptions, type FakeEntitySpec } from "../../test-support/fake-bot/index.js";

// `inWater` on a view_status animal group: how many of its loaded animals have their feet in water (plan 2026-12-19-pf1-live-fixes Task 1).
const FEET = { x: 0.5, y: 64, z: 0.5 };

function waterBot(t: TestContext, options: { entities: Readonly<Record<number, FakeEntitySpec>>; cells?: FakeBotOptions["cells"]; loadedColumns?: FakeBotOptions["loadedColumns"] }) {
  const { bot } = createFakeBot({ position: FEET, entities: options.entities, cells: options.cells, loadedColumns: options.loadedColumns });
  return { bot, data: temporaryBotData({ botId: "TestBot", closeAfter: t }) };
}

async function groupsOf(bot: Bot, data: ReturnType<typeof temporaryBotData>, name: string) {
  const situation = await observeLiveSituation(bot, data, idleActivity);
  const parsed = viewStatusResultSchema.parse({ status: "succeeded", situation });
  return parsed.situation.nearby.mobs.filter((mob) => mob.name === name);
}

const sheep = (x: number, y: number, z: number, extra: Record<string, unknown> = {}) => loaded("sheep", new Vec3(x, y, z), extra);

test("inWater counts the sheep whose feet stand in water and leaves the dry one out of the count", async (t) => {
  const { bot, data } = waterBot(t, {
    entities: { 201: sheep(1.5, 62.6, 0.5), 202: sheep(3.5, 62.6, 0.5), 203: sheep(5.5, 64, 0.5) },
    cells: { "1,62,0": "water", "3,62,0": "water" },
  });
  const [group] = await groupsOf(bot, data, "sheep");
  assert.ok(group);
  assert.equal(group.count, 3);
  assert.equal(group.inWater, 2);
});

test("inWater is absent when no loaded sheep stands in water", async (t) => {
  const { bot, data } = waterBot(t, { entities: { 201: sheep(1.5, 64, 0.5), 202: sheep(3.5, 64, 0.5) } });
  const [group] = await groupsOf(bot, data, "sheep");
  assert.ok(group);
  assert.equal(Object.hasOwn(group, "inWater"), false);
});

test("inWater skips a sheep in a chunk the server has not loaded", async (t) => {
  const { bot, data } = waterBot(t, {
    entities: { 201: sheep(1.5, 62.6, 0.5), 202: sheep(20.5, 62.6, 0.5) },
    cells: { "1,62,0": "water", "20,62,0": "water" },
    loadedColumns: [[0, 0]],
  });
  const [group] = await groupsOf(bot, data, "sheep");
  assert.ok(group);
  assert.equal(group.inWater, 1);
});

test("inWater counts a waterlogged block and kelp as water", async (t) => {
  const { bot, data } = waterBot(t, {
    entities: { 201: sheep(1.5, 62.6, 0.5), 202: sheep(3.5, 62.6, 0.5) },
    cells: { "1,62,0": { name: "oak_stairs", properties: { waterlogged: true } }, "3,62,0": "kelp_plant" },
  });
  const [group] = await groupsOf(bot, data, "sheep");
  assert.ok(group);
  assert.equal(group.inWater, 2);
});

test("inWater is never given to a hostile species, even one standing in water", async (t) => {
  const { bot, data } = waterBot(t, {
    entities: { 201: loaded("zombie", new Vec3(1.5, 62.6, 0.5)), 202: loaded("hoglin", new Vec3(3.5, 62.6, 0.5)) },
    cells: { "1,62,0": "water", "3,62,0": "water" },
  });
  for (const name of ["zombie", "hoglin"]) {
    const [group] = await groupsOf(bot, data, name);
    assert.ok(group, name);
    assert.equal(Object.hasOwn(group, "inWater"), false, name);
  }
});

test("inWater counts each age group's own members in water", async (t) => {
  const { bot, data } = waterBot(t, {
    entities: { 201: sheep(1.5, 62.6, 0.5), 202: sheep(3.5, 62.6, 0.5, { baby: true }) },
    cells: { "1,62,0": "water", "3,62,0": "water" },
  });
  const groups = await groupsOf(bot, data, "sheep");
  assert.equal(groups.length, 2);
  for (const group of groups) {
    assert.equal(group.count, 1);
    assert.equal(group.inWater, 1);
  }
});
