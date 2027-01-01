// The old home of the small-home scenes (plan 2027-01-01-small-home-door-roof Task 2): a small home built before the roof covered
// its door. The built and hung home gets the cell over its door set back to air; the bot, in its room and carrying one dirt,
// sends the same build step (the real Agent). F: the server's block over the door is the dirt and the door still stands. Then the
// bot walks out. Each witness says what it read.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { homeLayout } from "#brain/shelter/home-shelter.ts";
import { navigateInput } from "#brain/skills/positions.ts";
import { skillSteps, waitFor } from "../bedtime/scripted-scene.ts";
import { askBuild, cellText, sameCell, walkAway, type Bot, type Cell, type Home, type Scene } from "./home-scene.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** The server's answer to a command (`/setblock`, `/clear`, `/give`), in server ticks: a stall backstop of `waitFor`. */
const COMMAND_TICKS = 200;
/** The build step that closes the roof, in server ticks: the bound of the scene's second build. */
const CLOSE_TICKS = 560;
/** The server's correction of a block placed and not kept arrives within this many ticks (two time packets). */
const SETTLE_TICKS = 40;
/** The full blocks the home is built from: emptied from the bag, so the one dirt given is all it carries. */
const FULL_BLOCKS: readonly string[] = ["dirt", "cobblestone", "netherrack"];
/** The step's own words for the model. */
const CLOSE_TEXT = "close the roof over your door";

/** Asks the server to empty `over`, the cell above the door, and waits until the client reads the air it sends. */
export async function openRoofOverDoor(bot: Bot, over: Cell, signal: AbortSignal): Promise<void> {
  bot.chat(`/setblock ${cellText(over)} minecraft:air`);
  await waitFor(bot, "the cell over the door reads air", COMMAND_TICKS, () => bot.blockAt(new Vec3(over.x, over.y, over.z))?.name === "air", signal);
}

/** Empties the bag of the home's full blocks, then gives one dirt: the only block the step can place. */
export async function carryOneDirt(bot: Bot, signal: AbortSignal): Promise<void> {
  const count = (name: string) => bot.inventory.items().filter((item) => item.name === name).reduce((sum, item) => sum + item.count, 0);
  for (const name of FULL_BLOCKS) bot.chat(`/clear ${bot.username} minecraft:${name}`);
  await waitFor(bot, "the bag holds no full block", COMMAND_TICKS, () => FULL_BLOCKS.every((name) => count(name) === 0), signal);
  bot.chat(`/give ${bot.username} dirt 1`);
  await waitFor(bot, "the bot carries one dirt", COMMAND_TICKS, () => count("dirt") === 1, signal);
}

/** Sends the build step once and waits for it: it ends done and says it closed the roof over the door. */
export async function closeRoofByStep(scene: Scene, bot: Bot, home: Home, signal: AbortSignal): Promise<void> {
  const before = skillSteps(scene.events, "build").length;
  askBuild(scene, home.step, CLOSE_TEXT);
  await waitFor(bot, "the roof's build ends", CLOSE_TICKS, () => skillSteps(scene.events, "build").length > before, signal);
  const step = skillSteps(scene.events, "build")[before]!;
  assert.equal(step.outcome, "done", `the roof's build is done: ${step.detail}`);
  assert.ok(step.detail.includes("the roof over its door is closed now"), `the build says what it closed: ${step.detail}`);
}

/** Witness F, read once the server has had time to take the block back: dirt over the door, the birch door below it. */
export async function witnessClosedRoof(bot: Bot, runtime: Pick<Scene["runtime"], "cellsAt">, door: Cell, over: Cell, signal: AbortSignal): Promise<string> {
  assert.equal(await waitServerTicks(bot, SETTLE_TICKS, { signal }), "moved", "the server clock stopped before the roof was read");
  const [covered, doorCell] = await runtime.cellsAt([over, door]);
  assert.equal(covered?.name, "dirt", `witness F: the cell over the door ${cellText(over)} holds ${covered?.name}, not dirt`);
  assert.equal(doorCell?.name, "birch_door", `witness F: the door ${cellText(door)} holds ${doorCell?.name}, not birch_door`);
  return `F dirt over the door at ${cellText(over)}, birch_door at ${cellText(door)}`;
}

/** The old home's part of the scene, after the home is built and hung: the roof opened, closed again by the step, the walk out. */
export async function closeOldRoof(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  const layout = homeLayout({ template: home.template, house: { door: home.door, facing: home.facing, materials: {} } });
  assert.ok(layout !== null, "the template has a two-cell doorway and a room cell beside the door");
  const inside = await scene.agent["body"].act("navigate", navigateInput(layout.inner, 0), "Walk into my house.", { signal });
  assert.equal(inside.status, "succeeded", `walk into the house to ${cellText(layout.inner)}: ${inside.error ?? inside.status}`);
  const over = { x: home.door.x, y: home.door.y + 2, z: home.door.z };
  await openRoofOverDoor(bot, over, signal);
  await carryOneDirt(bot, signal);
  await closeRoofByStep(scene, bot, home, signal);
  found.push(await witnessClosedRoof(bot, scene.runtime, home.door, over, signal));
  await walkAway(scene, home.door, signal);
  const feet = bot.entity.position.floored();
  assert.ok(!layout.room.some((cell) => sameCell(cell, feet)) && feet.z < home.door.z, `the bot walked out, it stands at ${cellText(feet)}`);
  found.push(`the bot walked out to ${cellText(feet)}`);
}
