// The free signs a pending mover's move goal tells (collaboration S3 D5, plan 2026-12-23-collab-s3-warehouse Task 15a): read
// from its store before the goal is picked, for a pending mover only, and no more once a claim is offered or its house stands.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { prepareGoalInput } from "../agent/goal-input.ts";
import { Body } from "../body.ts";
import type { Position } from "../runtime-client.ts";
import { testPersona } from "../testing.ts";
import { agreed, AYLA_DOOR, DIM, friends, plotRow, type Villager } from "./village-fixtures.test.ts";

/** The free house beside Ayla's home (a home plot is 21 wide) and the sign at its corner. */
const DOOR: Position = { x: 0, y: 64, z: 21 };
const SIGN: Position = { x: 1, y: 65, z: 22 };
const WORDS = ["free house", "take it"];

/** Puts the door and the sign with `WORDS` on lines 2 and 3 (line 1 empty) where the bot reads them. */
function placeSign(bot: Villager): void {
  bot.runtime.freeSignRows = [[SIGN.x, SIGN.y, SIGN.z, JSON.stringify(["", ...WORDS, ""])]];
  for (const up of [0, 1]) bot.runtime.world.set(`${DOOR.x},${DOOR.y + up},${DOOR.z}`, "oak_door");
}

const signReads = (bot: Villager): number => bot.runtime.queries.filter((sql) => sql.includes("json_extract(front_json")).length;

const hinted = (bot: Villager) => bot.controller.opportunityFacts(bot.snapshot())?.pending;

/** Ayla and Dirk with Dirk agreed to move beside Ayla, a sign by the free house's door on Ayla's land in Dirk's store. */
async function moving() {
  const found = friends();
  await agreed(found.world, found.ayla, found.dirk, "them");
  await found.dirk.controller.atStatus(found.dirk.snapshot());
  placeSign(found.dirk);
  assert.ok(found.dirk.villageRows().length > 0, "the mover holds the host's rows");
  return found;
}

test("a pending mover's goal facts carry the free sign it read on the village land, with its words", async () => {
  const { dirk } = await moving();
  assert.deepEqual(hinted(dirk), { partner: "Ayla", role: "mover" }, "nothing read yet");
  await dirk.controller.readMoveSigns(dirk.snapshot());
  assert.deepEqual(hinted(dirk), { partner: "Ayla", role: "mover", signs: [{ door: DOOR, words: WORDS }] });
  dirk.runtime.freeSignRows = [];
  await dirk.controller.readMoveSigns(dirk.snapshot());
  assert.deepEqual(hinted(dirk), { partner: "Ayla", role: "mover" }, "a sign gone since is told no more");
});

test("the signs are read for a pending mover only: not for the host, a bot with no move or a mover whose partner is away", async () => {
  // Each holds village land and no house on it, so only the gate keeps the store unread: a bot with no land, or with a
  // real house there, reads no sign whatever it is.
  const onLandWithNoHouse = (bot: Villager): void => {
    const row = plotRow(60, "home", { x: AYLA_DOOR.x + 21, y: 64, z: 0 }, "Theo", { village: true });
    bot.memory.areas.push(row);
    bot.runtime.areas.push(row);
    bot.memory.home = null;
    placeSign(bot);
  };
  const lone = friends().ayla;
  onLandWithNoHouse(lone);
  await lone.controller.readMoveSigns(lone.snapshot());
  const { ayla, dirk } = await moving();
  onLandWithNoHouse(ayla);
  await ayla.controller.readMoveSigns(ayla.snapshot());
  await dirk.controller.readMoveSigns({ ...dirk.snapshot(), players: [] });
  assert.deepEqual([signReads(lone), signReads(ayla), signReads(dirk)], [0, 0, 0]);
});

test("with a claim already offered, or a house of the mover's standing on the land, no sign is read or told", async () => {
  const claimed = (await moving()).dirk;
  claimed.memory.villageFree = { houses: [{ builder: "Ayla", door: DOOR, facing: "south", ...plotBox("home", DOOR), materials: {}, dimension: DIM }], ended: [] };
  await claimed.controller.readMoveSigns(claimed.snapshot());
  assert.deepEqual(claimed.controller.opportunityFacts(claimed.snapshot()), { pending: { partner: "Ayla", role: "mover" }, claim: DOOR });
  const built = (await moving()).dirk;
  const door = { x: AYLA_DOOR.x + 21, y: 64, z: 0 };
  built.memory.places.push({ name: "house", detail: "", own: true, house: { size: "small", style: "medieval", door, facing: "south", materials: {}, dimension: DIM, forMove: true } });
  await built.controller.readMoveSigns(built.snapshot());
  assert.deepEqual(hinted(built), { partner: "Ayla", role: "mover", built: true });
  // A real house there that is not the move's: claim_house is not offered for any door.
  const housed = (await moving()).dirk;
  housed.memory.places.push({ name: "house", detail: "", own: true, house: { size: "small", style: "medieval", door, facing: "south", materials: {}, dimension: DIM } });
  await housed.controller.readMoveSigns(housed.snapshot());
  assert.deepEqual(hinted(housed), { partner: "Ayla", role: "mover" });
  assert.deepEqual([signReads(claimed), signReads(built), signReads(housed)], [0, 0, 0]);
});

test("the goal's own preparation reads the signs, so the pending mover's move hint quotes them", async () => {
  const { dirk } = await moving();
  const persona = testPersona();
  const memory = new AgentMemory({ runtime: dirk.runtime, log: () => undefined, persona }, new Body(dirk.runtime, () => undefined));
  await memory.recallAreas();
  const source = { memory, facts: new GameFacts(dirk.runtime, () => undefined), runtime: dirk.runtime, style: undefined, self: "Dirk", log: () => undefined, village: dirk.controller };
  const { opportunities } = await prepareGoalInput(source, dirk.snapshot(), persona, () => 0);
  const move = opportunities.find((hint) => hint.text.startsWith(`move beside "Ayla"`));
  assert.match(move?.text ?? "", /a sign at the door x=0 y=64 z=21 says "free house" "take it"; claim_house takes a house whose sign offers it$/u);
});
