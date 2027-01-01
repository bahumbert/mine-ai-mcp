import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { idleActivity } from "./view-status-fixtures.test.js";
import { parseViewStatusRequest, viewStatusResultSchema } from "./contract.js";
import { createViewStatusAction, formatViewStatusResult } from "./view-status.js";

test("view_status answers exit and bed only when asked, and rejects a partial position", async (t) => {
  const { bot } = createFakeBot({ entities: { 2: { name: "zombie", position: new Vec3(8.5, 64, 0.5) } } });
  const data = temporaryBotData({ botId: bot.username, closeAfter: t });
  const cell = { x: 0.5, y: 64, z: 0.5 };
  const action = createViewStatusAction(bot, data, idleActivity);
  const asked = viewStatusResultSchema.parse(await action.execute(parseViewStatusRequest({ exit: cell, bed: cell }), {})).situation;
  assert.deepEqual(asked.nearby.exitThreats, [{ name: "zombie", distance: 8 }]);
  assert.deepEqual(asked.nearby.bedBlockers, [{ name: "zombie", distance: 8 }]);
  assert.match(formatViewStatusResult({ status: "succeeded", situation: asked }), /- Threats at the exit: zombie 8 blocks away/);
  assert.match(formatViewStatusResult({ status: "succeeded", situation: asked }), /- Hostiles blocking the bed: zombie 8 blocks away/);

  const plain = viewStatusResultSchema.parse(await action.execute({}, {})).situation;
  assert.equal("exitThreats" in plain.nearby, false);
  assert.equal("bedBlockers" in plain.nearby, false);
  assert.doesNotMatch(formatViewStatusResult({ status: "succeeded", situation: plain }), /Threats at the exit|Hostiles blocking the bed/);

  assert.throws(() => parseViewStatusRequest({ exit: { x: 1, y: 64 } }));
});
