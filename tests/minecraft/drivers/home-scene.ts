// The parts the home scenes share: `small-home.ts`, `home-night.ts`, `small-home-swap.ts` and `house-open-claim.ts`. All read the same
// params (the template, the door, the facing), plan the house and start the scene the same way. The small home's two build calls
// and their witnesses (B, C, D) are here, as are the claim poll, the phase spans and the walk off the house. A driver imports
// them from here; this module imports no scene's driver.
import assert from "node:assert/strict";
import type { Block } from "prismarine-block";
import { z } from "zod";
import { FACINGS, type WorldCell } from "#brain/building/blueprint.ts";
import { planTemplate, type HousePlan } from "#brain/building/plan.ts";
import { templateFor, type Template } from "#brain/building/templates.ts";
import { navigateInput } from "#brain/skills/positions.ts";
import type { ScenarioContext } from "../scenario.ts";
import { arenaCell } from "../arena/params.ts";
import type { createBedtimeAgent } from "../bedtime/agent.ts";
import { skillSteps, waitFor } from "../bedtime/scripted-scene.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** The agent's start-up, in server ticks: a stall backstop of `waitFor`, the same bound in every home scene. */
const FIRST_ASK_TICKS = 200;
/** A give of items the bot carries from the next moment, in server ticks: the same bound as the door and the sign. */
export const GIFT_TICKS = 40;
/** The walk away from the door (x and z), past the plot and the house, so the sign watch has a move to scan after the build. */
const WALK_AWAY = { x: 8, z: -4 };
/** The small home's two build calls, in server ticks: stall backstops of `waitFor`; the scene's comment gives the measured span behind each. */
const FIRST_BUILD_TICKS = 1440;
const SECOND_BUILD_TICKS = 560;
/** A sign watch's claim, read after the walk: at most this many server ticks, one `waitServerTicks` of CLAIM_POLL_TICKS between reads. */
const CLAIM_TICKS = 400;
const CLAIM_POLL_TICKS = 20;
/** The home plot is 9 x 9 on the door: 4 each way on x and z, rows 4 below to 10 above the door (spec D7, D7a). */
const PLOT_SIDE = 4;
const PLOT_BELOW = 4;
const PLOT_ABOVE = 10;
/** The full blocks the small-home scenes carry: the first call builds the walls and roof from these only. */
const CARRIED_BLOCKS: readonly string[] = ["dirt", "cobblestone", "netherrack"];
/** The step's own words for the model: the same step both times. */
const FIRST_TEXT = "build your small home here";
const SECOND_TEXT = "hang the door and the sign of your small home";
const DOOR_TEXT = "hang the door of your small home";
/** A walk that stays by the home, from the door (x and z): under the 6 blocks its sign is looked at from. */
const SHORT_WALK = { x: 2, z: -3 };
/** The sign the bot is given for the second call. */
const SIGN_ITEM = "oak_sign";

export type Scene = Awaited<ReturnType<typeof createBedtimeAgent>>;
export type Bot = ScenarioContext["bot"];
export type Cell = { x: number; y: number; z: number };

/** A cell as the witnesses and failures name it. */
export const cellText = ({ x, y, z }: Cell): string => `${x} ${y} ${z}`;
export const sameCell = (a: Cell, b: Cell): boolean => a.x === b.x && a.y === b.y && a.z === b.z;

/** The params every home scene reads: the house's template, its door cell (arena-local) and the facing. A scene adds its own with `.extend`. */
export function homeParams(arena: Parameters<typeof arenaCell>[0]) {
  return z.strictObject({
    template: z.string().min(1),
    door: arenaCell(arena),
    facing: z.enum(FACINGS).default("north"),
  });
}

/** What a home scene works on: the house's door, plan and sign spot, and the build step its calls send. */
export interface Home {
  readonly door: Cell;
  readonly sign: Cell;
  readonly plan: HousePlan;
  readonly step: object;
  readonly template: Template;
  readonly facing: (typeof FACINGS)[number];
}

/** The plan of `templateId` at the door, its sign spot, and the build step the scripted model asks for. */
export function homeOf(templateId: string, door: Cell, facing: (typeof FACINGS)[number]): Home {
  const template = templateFor(templateId);
  assert.ok(template !== undefined, `no house template "${templateId}"`);
  const plan = planTemplate(template, { door, facing });
  assert.ok(plan.sign !== null, `the template ${templateId} has a sign spot`);
  return { door, sign: plan.sign.position, plan, template, facing, step: { skill: "build", template: templateId, own: true, x: door.x, y: door.y, z: door.z, facing } };
}

/** The server ticks of each named phase of a run, read from the world age: `span(name)` ends the phase that began at the last span. */
export function phaseSpans(bot: Bot) {
  const spans: string[] = [];
  let from = bot.time.age;
  const span = (name: string) => {
    spans.push(`${name} ${bot.time.age - from}`);
    from = bot.time.age;
  };
  return { spans, span };
}

/** Starts the scene and waits, at most FIRST_ASK_TICKS server ticks, until its real Agent listens. */
export async function startListening(scene: Scene, bot: Bot, signal: AbortSignal): Promise<void> {
  void scene.start();
  await waitFor(bot, "the agent listens", FIRST_ASK_TICKS, () => scene.logs.some((line) => line.startsWith("listening as")), signal);
}

/** Walks to WALK_AWAY from the door, so the sign watch has a move to scan after the build. */
export async function walkAway(scene: Scene, door: Cell, signal: AbortSignal): Promise<void> {
  const target = { x: door.x + WALK_AWAY.x, y: door.y, z: door.z + WALK_AWAY.z };
  const walked = await scene.agent["body"].act("navigate", navigateInput(target, 0), "Walk away from my house.", { signal });
  assert.equal(walked.status, "succeeded", `walk away from the house to ${cellText(target)}: ${walked.error ?? walked.status}`);
}

/** Asks the scripted model for `step` once, then the order `text` that makes the real Agent send it; `done` ends that order. */
function askStep(scene: Scene, step: object, text: string, done = "walk ended"): void {
  scene.action.reply({ step }, { done });
  scene.agent["take"]({ text, requester: "Player", purpose: null });
}

/** Asks the scripted model for the build step once, then the order that makes the real Agent send it. */
export function askBuild(scene: Scene, step: object, text: string): void {
  askStep(scene, step, text, "house step ended");
}

/** What one read of a claim found: what is wrong with it (null: it is as wanted) and what was read. */
export interface ClaimRead {
  readonly problem: string | null;
  readonly read: string;
}

/** A sign's claim, read every CLAIM_POLL_TICKS server ticks for at most CLAIM_TICKS; `witness` names it in a failure. */
export async function pollClaim(bot: Bot, witness: string, readClaim: () => Promise<ClaimRead>, signal: AbortSignal): Promise<string> {
  const startedAge = bot.time.age;
  for (;;) {
    const { problem, read } = await readClaim();
    if (problem === null) return read;
    const waited = bot.time.age - startedAge;
    if (waited >= CLAIM_TICKS) throw new Error(`witness ${witness}: ${problem} after ${waited} server ticks`);
    const outcome = await waitServerTicks(bot, CLAIM_POLL_TICKS, { signal });
    if (outcome === "stalled") throw new Error(`witness ${witness}: ${problem}; the server clock stalled`);
  }
}

/** The box a small home's plot and its sign's claim both cover: min x y z, then max x y z. */
export const plotBox = (door: Cell): number[] =>
  [door.x - PLOT_SIDE, door.y - PLOT_BELOW, door.z - PLOT_SIDE, door.x + PLOT_SIDE, door.y + PLOT_ABOVE, door.z + PLOT_SIDE];

/** Witness B: every wall and roof cell of the plan holds one of the carried full blocks (no air, no other block). */
export async function assertWallsAndRoof(scene: Scene, plan: HousePlan): Promise<string> {
  const parts: WorldCell[] = plan.cells.filter((cell) => cell.role === "wall" || cell.role === "roof");
  const cells = await scene.runtime.cellsAt(parts);
  const counts = new Map<string, number>();
  parts.forEach((cell, index) => {
    const read = cells[index];
    assert.ok(read?.loaded, `witness B: the ${cell.role} cell ${cellText(cell)} is loaded`);
    assert.ok(CARRIED_BLOCKS.includes(read.name), `witness B: the ${cell.role} cell ${cellText(cell)} holds ${read.name}, not a carried full block`);
    counts.set(read.name, (counts.get(read.name) ?? 0) + 1);
  });
  return `B ${parts.length} wall and roof cells read ${[...counts].map(([name, count]) => `${name} ${count}`).join(", ")}`;
}

/** Witness C: the home plot the first call kept is 9 x 9 on the door (x and z 4 each way; rows 4 below and 10 above). */
async function assertHomePlot(scene: Scene, door: Cell): Promise<string> {
  const areas = await scene.runtime.protectedRegions();
  const home = areas.find((area) => area.plot?.kind === "home" && area.holder === undefined);
  assert.ok(home, "witness C: the home plot is kept");
  const box = [home.min.x, home.min.y, home.min.z, home.max.x, home.max.y, home.max.z];
  assert.deepEqual(box, plotBox(door), "witness C: the home plot is 9 x 9 on the door");
  return `C home plot ${box.join(" ")} on door ${cellText(door)}`;
}

/** One of each of `items` the bot carries from now on, given as its own (a hand-opened door, a sign). */
async function give(bot: Bot, items: readonly string[], signal: AbortSignal): Promise<void> {
  for (const item of items) bot.chat(`/give ${bot.username} ${item} 1`);
  const carries = (name: string) => bot.inventory.items().some((item) => item.name === name);
  await waitFor(bot, `the bot carries the given ${items.join(" and ")}`, GIFT_TICKS, () => items.every(carries), signal);
}

/**
 * Which the client sees first, the sign's block at `sign` or the carried sign gone from the inventory and the cursor. Both
 * come from server packets (Mineflayer's `lib/plugins/generic_place.js` changes no block and no slot), so the order seen is the
 * order sent; a slot swap while the sign is equipped could only read as the sign leaving first.
 */
function watchSignTaken(bot: Bot, sign: Cell): { read: () => string; stop: () => void } {
  const seen = new Map<string, number>();
  const note = (what: string) => { if (!seen.has(what)) seen.set(what, bot.time.age); };
  const onBlock = (_old: Block | null, block: Block) => {
    const { x, y, z } = block.position;
    if (x === sign.x && y === sign.y && z === sign.z && block.name.endsWith("_sign")) note("its block showed");
  };
  const onSlot = () => {
    const held = bot.inventory.selectedItem?.name === SIGN_ITEM || bot.inventory.items().some((item) => item.name === SIGN_ITEM);
    if (!held) note("the carried sign left the inventory");
  };
  bot.on("blockUpdate", onBlock);
  bot.inventory.on("updateSlot", onSlot);
  return {
    read: () => `sign: ${[...seen].map(([what, age]) => `${what} (age ${age})`).join(", then ") || "neither seen"}`,
    stop: () => {
      bot.removeListener("blockUpdate", onBlock);
      bot.inventory.removeListener("updateSlot", onSlot);
    },
  };
}

/** Witness D: the door's lower cell reads birch_door and the sign's cell reads a sign, both as the second call left them. */
export async function assertDoorAndSign(scene: Scene, door: Cell, sign: Cell): Promise<string> {
  const [doorCell, signCell] = await scene.runtime.cellsAt([door, sign]);
  assert.equal(doorCell?.name, "birch_door", `witness D: the door cell ${cellText(door)} holds birch_door, not ${doorCell?.name}`);
  assert.match(signCell?.name ?? "", /_sign$/, `witness D: the sign cell ${cellText(sign)} holds a sign, not ${signCell?.name}`);
  return `D door birch_door at ${cellText(door)}, sign ${signCell?.name} at ${cellText(sign)}`;
}

/** The first call: the walls and roof go up from the carried blocks, with no door (B), on a kept 9 x 9 home plot (C). */
export async function buildShell(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  askBuild(scene, home.step, FIRST_TEXT);
  await waitFor(bot, "the first build ends", FIRST_BUILD_TICKS, () => skillSteps(scene.events, "build").length >= 1, signal);
  const first = skillSteps(scene.events, "build")[0]!;
  assert.equal(first.outcome, "done", `the first build is done: ${first.detail}`);
  assert.ok(first.detail.includes("it has no door yet"), `the first build ends with no door: ${first.detail}`);
  found.push(await assertWallsAndRoof(scene, home.plan));
  found.push(await assertHomePlot(scene, home.door));
}

/**
 * The second call with a door only, then a sign got beside the home: the door hangs and the build asks for a sign, and one
 * short walk within SHORT_WALK of the door ends with the sign hung (D). No build is asked for the sign.
 */
export async function hangDoorThenSign(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  await give(bot, ["birch_door"], signal);
  askBuild(scene, home.step, DOOR_TEXT);
  await waitFor(bot, "the door's build ends", SECOND_BUILD_TICKS, () => skillSteps(scene.events, "build").length >= 2, signal);
  const second = skillSteps(scene.events, "build")[1]!;
  assert.equal(second.outcome, "done", `the door's build is done: ${second.detail}`);
  assert.ok(second.detail.includes("it has no sign yet"), `the door's build asks for a sign: ${second.detail}`);
  await give(bot, [SIGN_ITEM], signal);
  const beside = { x: home.door.x + SHORT_WALK.x, y: home.door.y, z: home.door.z + SHORT_WALK.z };
  askStep(scene, { skill: "go_to", ...beside }, "take a few steps in front of your home");
  await waitFor(bot, "the short walk ends", SECOND_BUILD_TICKS, () => skillSteps(scene.events, "go_to").length >= 1, signal);
  const walk = skillSteps(scene.events, "go_to")[0]!;
  assert.equal(walk.outcome, "done", `the short walk is done: ${walk.detail}`);
  found.push(await assertDoorAndSign(scene, home.door, home.sign));
  assert.equal(skillSteps(scene.events, "build").length, 2, "no build was asked for the sign");
}

/** The second call, with a door and a sign given: both hang (D); reports when the sign left the inventory. */
export async function hangDoorAndSign(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  await give(bot, ["birch_door", SIGN_ITEM], signal);
  const taken = watchSignTaken(bot, home.sign);
  try {
    askBuild(scene, home.step, SECOND_TEXT);
    await waitFor(bot, "the second build ends", SECOND_BUILD_TICKS, () => skillSteps(scene.events, "build").length >= 2, signal);
    const second = skillSteps(scene.events, "build")[1]!;
    assert.equal(second.outcome, "done", `the second build is done: ${second.detail}`);
    assert.ok(second.detail.startsWith("your small home at"), `the second build reads as a repeat of the home: ${second.detail}`);
    found.push(taken.read());
    found.push(await assertDoorAndSign(scene, home.door, home.sign));
  } finally {
    taken.stop();
  }
}
