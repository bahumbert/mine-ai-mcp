// The home scene: the brain builds a small home (`build` with the template and `own`, sent by a scripted model to the real Agent). The
// first call builds the walls and roof from the carried full blocks and ends with no door: B every wall and roof cell holds one of those
// blocks, C the home plot is 9 x 9 on the door. The second call, the same step with a carried birch door and oak sign, hangs both: D the
// door and the sign stand. Then the bot walks 5 or more blocks off and E the sign's claim is a structure claim over x and z door -4..+4,
// rows door -4..+10, read from the bot's own data (the claim check of `signs.ts` leaves the bot's own claims out). Each witness says
// what it read; the run also reports each phase's server ticks (read from the world age, which the client gets every 20 ticks) and
// whether the carried sign left the inventory before or after its block showed.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import type { ClientCompletion } from "mine-labs/client";
import type { Block } from "prismarine-block";
import { z } from "zod";
import { FACINGS, type WorldCell } from "#brain/building/blueprint.ts";
import { planTemplate, type HousePlan } from "#brain/building/plan.ts";
import { templateFor, type Template } from "#brain/building/templates.ts";
import { homeLayout, type HomeLayout } from "#brain/shelter/home-shelter.ts";
import { isAt } from "#brain/shelter/home-shut.ts";
import { navigateInput } from "#brain/skills/positions.ts";
import type { ScenarioContext } from "../scenario.ts";
import { reportBuildProgress } from "./build-progress.ts";
import { isAir } from "../../../src/world/block-classification.ts";
import { createBedtimeAgent } from "../bedtime/agent.ts";
import { answerSpentScript, skillSteps, waitFor } from "../bedtime/scripted-scene.ts";
import { waitServerTicks } from "./server-ticks.ts";
import { GIFT_TICKS, cellText, homeParams, phaseSpans, sameCell, startListening, walkAway, type Bot, type Cell, type Scene } from "./home-scene.ts";

/** Bounds in server ticks, each a stall backstop of `waitServerTicks`; the scene's comment gives the measured span behind each. */
const FIRST_BUILD_TICKS = 1440;
const SECOND_BUILD_TICKS = 560;
/** The sign watch's claim, read after the walk: at most this many server ticks, one `waitServerTicks` of CLAIM_POLL_TICKS between reads. */
const CLAIM_TICKS = 400;
const CLAIM_POLL_TICKS = 20;
/** The home plot is 9 x 9 on the door: 4 each way on x and z, rows 4 below to 10 above the door (spec D7, D7a). */
const PLOT_SIDE = 4;
const PLOT_BELOW = 4;
const PLOT_ABOVE = 10;
/** The full blocks the scene carries: the first call builds the walls and roof from these only. */
const CARRIED_BLOCKS: readonly string[] = ["dirt", "cobblestone", "netherrack"];
/** The step's own words for the model: the same step both times. */
const FIRST_TEXT = "build your small home here";
const SECOND_TEXT = "hang the door and the sign of your small home";
/** The sign the bot is given for the second call. */
const SIGN_ITEM = "oak_sign";

/** The box the home plot and the sign's claim both cover: min x y z, then max x y z. */
const plotBox = (door: Cell): number[] =>
  [door.x - PLOT_SIDE, door.y - PLOT_BELOW, door.z - PLOT_SIDE, door.x + PLOT_SIDE, door.y + PLOT_ABOVE, door.z + PLOT_SIDE];

/** Asks the scripted model for the build step once, then the order that makes the real Agent send it. */
function askBuild(scene: Scene, step: object, text: string): void {
  scene.action.reply({ step }, { done: "small home step ended" });
  scene.agent["take"]({ text, requester: "Player", purpose: null });
}

/** Witness B: every wall and roof cell of the plan holds one of the carried full blocks (no air, no other block). */
async function assertWallsAndRoof(scene: Scene, plan: HousePlan): Promise<string> {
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

/** The door and the sign the bot carries from now on, given as the bot's own items (a hand-opened door and a sign). */
async function giveDoorAndSign(bot: Bot, signal: AbortSignal): Promise<void> {
  bot.chat(`/give ${bot.username} birch_door 1`);
  bot.chat(`/give ${bot.username} ${SIGN_ITEM} 1`);
  const carries = (name: string) => bot.inventory.items().some((item) => item.name === name);
  await waitFor(bot, "the bot carries the given door and sign", GIFT_TICKS, () => carries("birch_door") && carries(SIGN_ITEM), signal);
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

/** The bot's own claim rows and their sign cells, the claim check of `signs.ts` leaves them out. */
const OWN_CLAIMS_SQL = "SELECT c.kind, c.pending, c.min_x, c.min_y, c.min_z, c.max_x, c.max_y, c.max_z, s.block_x, s.block_y, s.block_z " +
  "FROM observed_signs s LEFT JOIN observed_claims c USING (sign_key)";

/** The sign's claim as the bot's data holds it now: what is wrong with it (null: it is the house's structure claim, E) and what was read. */
async function readClaim(scene: Scene, door: Cell, sign: Cell): Promise<{ problem: string | null; read: string }> {
  const rows = await scene.runtime.queryBotData(OWN_CLAIMS_SQL);
  const row = rows.find((entry) => Number(entry[8]) === sign.x && Number(entry[9]) === sign.y && Number(entry[10]) === sign.z);
  if (row === undefined) return { problem: `the sign at ${cellText(sign)} is not remembered`, read: "" };
  if (row[0] === null) return { problem: `the sign at ${cellText(sign)} has no claim`, read: "" };
  const box = row.slice(2, 8).map(Number);
  const want = plotBox(door);
  const problems = [
    row[0] === "structure" ? null : `kind ${row[0]}, wants structure`,
    Number(row[1]) === 0 ? null : "pending",
    box.every((value, index) => value === want[index]) ? null : `box ${box.join(" ")}, wants ${want.join(" ")}`,
  ].filter((problem) => problem !== null);
  const problem = problems.length === 0 ? null : `the claim of the sign at ${cellText(sign)} is wrong: ${problems.join("; ")}`;
  return { problem, read: `E claim of the sign at ${cellText(sign)}: ${row[0]}, box ${box.join(" ")}` };
}

/** Witness E: the sign watch writes the house's structure claim, polled every CLAIM_POLL_TICKS for at most CLAIM_TICKS server ticks. */
async function assertClaim(scene: Scene, bot: Bot, door: Cell, sign: Cell, signal: AbortSignal): Promise<string> {
  const startedAge = bot.time.age;
  for (;;) {
    const { problem, read } = await readClaim(scene, door, sign);
    if (problem === null) return read;
    const waited = bot.time.age - startedAge;
    if (waited >= CLAIM_TICKS) throw new Error(`witness E: ${problem} after ${waited} server ticks`);
    const outcome = await waitServerTicks(bot, CLAIM_POLL_TICKS, { signal });
    if (outcome === "stalled") throw new Error(`witness E: ${problem}; the server clock stalled`);
  }
}

/** What the scene works on: the house's door, plan and sign spot, and the build step both calls send. */
interface Home {
  readonly door: Cell;
  readonly sign: Cell;
  readonly plan: HousePlan;
  readonly step: object;
  readonly template: Template;
  readonly facing: (typeof FACINGS)[number];
}

/** The plan of `templateId` at the door, its sign spot, and the build step both calls send. */
export function homeOf(templateId: string, door: Cell, facing: (typeof FACINGS)[number]): Home {
  const template = templateFor(templateId);
  assert.ok(template !== undefined, `no house template "${templateId}"`);
  const plan = planTemplate(template, { door, facing });
  assert.ok(plan.sign !== null, `the template ${templateId} has a sign spot`);
  return { door, sign: plan.sign.position, plan, template, facing, step: { skill: "build", template: templateId, own: true, x: door.x, y: door.y, z: door.z, facing } };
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

/** The second call, with a door and a sign given: both hang (D); reports when the sign left the inventory. */
export async function hangDoorAndSign(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  await giveDoorAndSign(bot, signal);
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

/** The whole scene: the first call, its witnesses, the second call, its witnesses, the walk and the claim; each pushes to `found`. */
async function runHome(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  const { spans, span } = phaseSpans(bot);
  await startListening(scene, bot, signal);
  span("listen");
  await buildShell(scene, bot, home, found, signal);
  span("first build");
  await hangDoorAndSign(scene, bot, home, found, signal);
  span("second build");
  await walkAway(scene, home.door, signal);
  span("walk");
  const claim = await assertClaim(scene, bot, home.door, home.sign, signal);
  span("claim");
  found.push(claim, `server ticks: ${spans.join(", ")}`);
}

/** The night modes (plan 2026-12-24-small-homes-w2 Task 10b, spec D2a): each is the built home, shut in for the night. */
const NIGHT_MODES = ["shut-in", "stopped", "stopped-closed", "outside", "zombie"] as const;
type NightMode = (typeof NIGHT_MODES)[number];
/** The server's clock at night (the game's night starts at 12542) and at morning; the day cycle is off in the template. */
const NIGHT_TIME = 13000;
const DAY_TIME = 1000;
/** The dirt the shut-in is closed with: the doorway takes two blocks, the rest is spare. */
const NIGHT_DIRT = 4;
const NIGHT_TEXT = "shut yourself in your small home for the night";
const GO_TEXT = "walk out ten blocks north";
/** The walk out of the stopped scene: this many blocks north of the door (outside the house, on the arena's grass). */
const GO_OUT_BLOCKS = 10;
/** The shut-in step: no minutes, so it waits for the night (the step needs the night, which the scene sets first). */
const SHUT_STEP = { skill: "dig_shelter", home: true };
/** The server-tick bounds of the night, each a stall backstop of `pollUntil` (measured spans in each scene's comment). */
const NIGHT_SETUP_TICKS = 200;
const NIGHT_SHUT_TICKS = 1200;
const NIGHT_DAY_TICKS = 600;
const NIGHT_CUT_TICKS = 400;
const NIGHT_ARRIVE_TICKS = 600;
const NIGHT_ZOMBIE_TICKS = 400;
/** How often a night wait reads the world, in server ticks: the world age moves 20 at a time, so 20 is one read per packet. */
const POLL_TICKS = 20;
/** A walk's arrival, within this many blocks of its target. */
const ARRIVE_RANGE = 1.5;
/** The shut-in's cells, as `homeLayout` reads them (`shelter/home-shelter.ts`): the doorway's two (lower first), the room, the room cell beside the door. */
export type Night = HomeLayout;

const flooredAt = (position: { x: number; y: number; z: number }): Cell => ({ x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) });

/** The shut-in's cells of the house at `door` (the plan with the door open, as the step reads it). */
function nightLayout(home: Home): Night {
  const layout = homeLayout({ template: home.template, house: { door: home.door, facing: home.facing, materials: {} } });
  assert.ok(layout !== null, "the template has a two-cell doorway and a room cell beside the door");
  return layout;
}

/** The bed of the room: a foot and a head at feet level, the furthest from the door that fits, neither the cell beside the door. */
function bedSpot(night: Night, door: Cell): { foot: Cell; head: Cell; facing: string } {
  const steps = [{ dx: 1, dz: 0, facing: "east" }, { dx: 0, dz: 1, facing: "south" }];
  const away = (cell: Cell) => Math.abs(cell.x - door.x) + Math.abs(cell.z - door.z);
  const inRoom = (cell: Cell) => night.room.some((room) => sameCell(room, cell));
  for (const foot of [...night.room].sort((a, b) => away(b) - away(a))) {
    if (foot.y !== door.y || sameCell(foot, night.inner)) continue;
    for (const step of steps) {
      const head = { x: foot.x + step.dx, y: foot.y, z: foot.z + step.dz };
      if (inRoom(head) && !sameCell(head, night.inner)) return { foot, head, facing: step.facing };
    }
  }
  throw new Error("the room has no two cells at feet level for a bed");
}

/**
 * Waits until `check` holds, reading the world every POLL_TICKS server ticks; a bound that runs out or a stopped server fails
 * with the label, so a missing state is a named failure, not a stall.
 */
async function pollUntil(bot: Bot, label: string, ticks: number, check: () => Promise<boolean>, signal: AbortSignal): Promise<void> {
  const startedAge = bot.time.age;
  for (;;) {
    if (await check()) return;
    const waited = bot.time.age - startedAge;
    if (waited >= ticks) throw new Error(`${label}: not reached within ${ticks} server ticks (waited ${waited})`);
    if (signal.aborted) throw new Error(`${label}: the scene was stopped`);
    const outcome = await waitServerTicks(bot, POLL_TICKS, { signal });
    if (outcome === "stalled") throw new Error(`${label}: the server clock stalled`);
  }
}

/** Whether every cell reads a loaded block that is not air. */
async function solidAt(scene: Scene, cells: readonly Cell[]): Promise<boolean> {
  const reads = await scene.runtime.cellsAt(cells);
  return reads.every((read) => read.loaded && !isAir({ name: read.name }));
}

/** Whether every cell reads air, the doorway as the morning leaves it. */
async function airAt(scene: Scene, cells: readonly Cell[]): Promise<boolean> {
  const reads = await scene.runtime.cellsAt(cells);
  return reads.every((read) => read.loaded && isAir({ name: read.name }));
}

/** Whether the bot stands in one of the cells (feet, rounded down). */
const inside = (bot: Bot, cells: readonly Cell[]): boolean => cells.some((cell) => isAt(bot.entity.position, cell));
/** The dirt the bot carries now: the shut-in's blocks, carried or dropped and picked up again. */
const carriedDirt = (bot: Bot): number => bot.inventory.items().filter((item) => item.name === "dirt").reduce((sum, item) => sum + item.count, 0);

/** Night from the server's clock; the morning from it too (the dig's own answer is read after it). */
async function setTime(bot: Bot, time: number, label: string, signal: AbortSignal): Promise<void> {
  bot.chat(`/time set ${time}`);
  const night = time === NIGHT_TIME;
  await pollUntil(bot, label, NIGHT_SETUP_TICKS, async () => night ? bot.time.timeOfDay >= 12542 && bot.time.timeOfDay < 23000 : bot.time.timeOfDay < 12542, signal);
}

/**
 * The bed (unless `withBed` is false: a night with no bed stays awake, so a cancel never meets a sleep) and the dirt the
 * scene's night needs: a bed of two blocks in the room, and dirt to shut the doorway with.
 */
async function fitRoom(scene: Scene, bot: Bot, night: Night, door: Cell, withBed: boolean, signal: AbortSignal): Promise<void> {
  if (withBed) {
    const bed = bedSpot(night, door);
    bot.chat(`/setblock ${cellText(bed.foot)} minecraft:red_bed[part=foot,facing=${bed.facing}]`);
    bot.chat(`/setblock ${cellText(bed.head)} minecraft:red_bed[part=head,facing=${bed.facing}]`);
    await pollUntil(bot, "the bed stands in the room", NIGHT_SETUP_TICKS, async () => {
      const reads = await scene.runtime.cellsAt([bed.foot, bed.head]);
      return reads.every((read) => read.name === "red_bed");
    }, signal);
  }
  bot.chat(`/give ${bot.username} dirt ${NIGHT_DIRT}`);
  await pollUntil(bot, "the bot carries the night's dirt", NIGHT_SETUP_TICKS, async () => carriedDirt(bot) >= NIGHT_DIRT, signal);
}

/** Records the cells the server reports as air: a step that opens its doorway shows it, even for a moment (the blockUpdate stream). */
function watchAir(bot: Bot, cells: readonly Cell[]): { seen: () => boolean; stop: () => void } {
  let seen = false;
  const onUpdate = (_oldBlock: Block | null, newBlock: Block | null) => {
    if (newBlock !== null && isAir({ name: newBlock.name }) && cells.some((cell) => isAt(newBlock.position, cell))) seen = true;
  };
  bot.on("blockUpdate", onUpdate);
  return { seen: () => seen, stop: () => { bot.off("blockUpdate", onUpdate); } };
}

/**
 * Counts the bot's health losses, each as its `health` packet shows it: a loss that heals before the end is still a loss, so an
 * end-of-wait compare of the health cannot stand in for this (Z2).
 */
export function watchHealthLoss(bot: Bot): { lost: () => number; stop: () => void } {
  let health = bot.health;
  let lost = 0;
  const onHealth = () => {
    if (bot.health < health) lost++;
    health = bot.health;
  };
  bot.on("health", onHealth);
  return { lost: () => lost, stop: () => { bot.off("health", onHealth); } };
}

/**
 * Calls `onPoint` in the server's block report that leaves `count` of the doorway's cells solid (a cell counts while its last
 * report is not air). `fired` says whether it has been called; `stop` ends the listener.
 */
function whenSolid(bot: Bot, cells: readonly Cell[], count: number, onPoint: () => void): { fired: () => boolean; stop: () => void } {
  const solid = new Set<string>();
  let fired = false;
  const onUpdate = (_oldBlock: Block | null, newBlock: Block | null) => {
    if (fired || newBlock === null) return;
    const cell = cells.find((candidate) => isAt(newBlock.position, candidate));
    if (cell === undefined) return;
    if (isAir({ name: newBlock.name })) solid.delete(cellText(cell));
    else solid.add(cellText(cell));
    if (solid.size < count) return;
    fired = true;
    bot.off("blockUpdate", onUpdate);
    onPoint();
  };
  bot.on("blockUpdate", onUpdate);
  return { fired: () => fired, stop: () => { bot.off("blockUpdate", onUpdate); } };
}

/** Walks the bot outside the house, two blocks north of the door: the shut-in starts outside, as the scene is meant. */
async function walkOutside(scene: Scene, door: Cell, signal: AbortSignal): Promise<void> {
  const target = { x: door.x, y: door.y, z: door.z - 2 };
  const walked = await scene.agent["body"].act("navigate", navigateInput(target, 0), "Walk outside my house.", { signal });
  assert.equal(walked.status, "succeeded", `walk outside the house to ${cellText(target)}: ${walked.error ?? walked.status}`);
}

/** The night's shut-in witnesses: the doorway closed and the bot asleep in the room (N1, N2). */
async function assertShutIn(scene: Scene, bot: Bot, night: Night, signal: AbortSignal): Promise<string> {
  await pollUntil(bot, "the doorway closes and the bot sleeps in the room", NIGHT_SHUT_TICKS, async () =>
    await solidAt(scene, night.doorway) && bot.isSleeping === true && inside(bot, night.room), signal);
  return `N1 doorway solid at ${night.doorway.map(cellText).join(" and ")}; N2 asleep in the room at ${cellText(flooredAt(bot.entity.position))}`;
}

/** The morning: the night step ends `done` and both doorway cells are empty again (N3). */
async function assertMorning(scene: Scene, bot: Bot, night: Night, signal: AbortSignal): Promise<string> {
  bot.chat(`/time set ${DAY_TIME}`);
  await pollUntil(bot, "the night step ends in the morning", NIGHT_DAY_TICKS, async () => skillSteps(scene.events, "dig_shelter").length >= 1, signal);
  const step = skillSteps(scene.events, "dig_shelter")[0]!;
  assert.equal(step.outcome, "done", `the night step ends done in the morning: ${step.detail}`);
  assert.ok(await airAt(scene, night.doorway), `N3 the doorway is empty in the morning at ${night.doorway.map(cellText).join(" and ")}`);
  return `N3 morning: the step is done, the doorway is empty`;
}

/** The night's first call: the step, sent by the scripted model as one order. */
function askShut(scene: Scene): void {
  scene.action.reply({ step: SHUT_STEP }, { done: "small home night step ended" });
  scene.agent["take"]({ text: NIGHT_TEXT, requester: "Player", purpose: null });
}

/** Runs the night scene of `mode` on the built home, in the order the spec gives: setup, the shut-in, its witnesses, the morning. */
export async function runNightMode(scene: Scene, bot: Bot, home: Home, mode: NightMode, found: string[], signal: AbortSignal, span: (name: string) => void): Promise<void> {
  const night = nightLayout(home);
  await fitRoom(scene, bot, night, home.door, mode !== "stopped-closed", signal);
  let opening: ReturnType<typeof watchAir> | null = null;
  // The listener is removed on every exit, a failed assert included (N2), as `hangDoorAndSign` does.
  try {
    if (mode === "outside") {
      // The doorway closed before the night, the bot outside: the step opens it, enters, and closes it again.
      bot.chat(`/setblock ${cellText(night.doorway[0])} minecraft:dirt`);
      bot.chat(`/setblock ${cellText(night.doorway[1])} minecraft:dirt`);
      await pollUntil(bot, "the doorway is closed before the night", NIGHT_SETUP_TICKS, async () => solidAt(scene, night.doorway), signal);
      const reads = await scene.runtime.cellsAt(night.doorway);
      assert.ok(reads.every((read) => read.name === "dirt"), `the doorway is closed with dirt before the night: ${reads.map((read) => read.name).join(" and ")}`);
      opening = watchAir(bot, night.doorway);
    }
    await setTime(bot, NIGHT_TIME, "the night comes", signal);
    await walkOutside(scene, home.door, signal);
    span("setup");
    if (mode === "stopped" || mode === "stopped-closed") {
      await runStopped(scene, bot, home, night, found, signal, mode === "stopped" ? "first block" : "closed");
      span(mode);
      return;
    }
    const dirtBefore = carriedDirt(bot);
    askShut(scene);
    found.push(await assertShutIn(scene, bot, night, signal));
    found.push(await assertWallsAndRoof(scene, home.plan));
    span("shut-in");
    if (opening !== null) {
      opening.stop();
      assert.ok(opening.seen(), "W1 the step opened the closed doorway: no air was reported at its cells");
      found.push("W1 the doorway was opened (air reported at its cells)");
    }
    if (mode === "zombie") {
      found.push(await zombieKeptOut(bot, night, signal));
      span("zombie");
    }
    found.push(await assertMorning(scene, bot, night, signal));
    // The dirt the doorway took is carried again (the morning dig's drops, picked up by the step).
    assert.ok(carriedDirt(bot) >= dirtBefore, `N4 the dirt the doorway took is carried again: ${dirtBefore} before, ${carriedDirt(bot)} after`);
    found.push(`N4 dirt carried ${dirtBefore} before the shut-in, ${carriedDirt(bot)} after the morning`);
    span("morning");
  } finally {
    opening?.stop();
  }
}

/** The text brain `runStep` adds to a step's detail when `openHomeDoorway` opened the small home's doorway first (`brain/src/skills.ts`). */
const OPENED_FIRST = "; I opened my small home's doorway first";

/**
 * The stopped nights: the shut-in is cancelled once its first doorway block is placed (`when` "first block"), or once both
 * cells are closed (`when` "closed", no bed: the bot stays awake). The bot is then sent 10 blocks north and must arrive.
 * Every wall and roof block stands (B again); the doorway's state at the arrival is reported: an escape that dug a wall is the
 * red. The walk opens the closed doorway before it steps (Task 2f): its step's detail carries OPENED_FIRST, and a walk without
 * that marker is the red, since the arrival alone reads the same with or without it.
 */
async function runStopped(scene: Scene, bot: Bot, home: Home, night: Night, found: string[], signal: AbortSignal, when: "first block" | "closed"): Promise<void> {
  const goal = { x: home.door.x, y: home.door.y, z: home.door.z - GO_OUT_BLOCKS };
  // The order of the replies is the order of the asks: the shut-in step first, then the night situation's own choice, answered
  // "carry on" as in askShut (a go_to there is taken as the bot's own choice, and the shut-in step never runs), then the walk
  // the cancel leads to.
  scene.action.reply({ step: SHUT_STEP }, { done: "carry on with the shut-in" }, { step: { skill: "go_to", x: goal.x, y: goal.y, z: goal.z } }, { done: "small home walk ended" });
  // The cancel is sent at the server's own block report of the cell that makes the point, not at the next poll: a poll
  // every 20 ticks may read both cells after the first one was placed.
  const point = whenSolid(bot, night.doorway, when === "first block" ? 1 : 2, () => { scene.agent["take"]({ text: GO_TEXT, requester: "Player", purpose: null }); });
  scene.agent["take"]({ text: NIGHT_TEXT, requester: "Player", purpose: null });
  await pollUntil(bot, `the cancel point: ${when}`, NIGHT_CUT_TICKS, async () => point.fired(), signal).finally(point.stop);
  // The closest approach and the last position go into a failure, so a missed arrival says where the bot stood.
  // The arrival is read as the navigation reads it: the feet block against the target block (`navigate`'s `endBlock`), not
  // the fractional position against the target's corner (which reads 1.5 to 1.7 blocks away from the block next to it).
  let nearest = Infinity;
  let last = flooredAt(bot.entity.position);
  await pollUntil(bot, `the bot arrives ${GO_OUT_BLOCKS} blocks out`, NIGHT_ARRIVE_TICKS, async () => {
    last = flooredAt(bot.entity.position);
    nearest = Math.min(nearest, Math.hypot(last.x - goal.x, last.z - goal.z));
    return nearest <= ARRIVE_RANGE;
  }, signal).catch((error: unknown) => {
    throw new Error(`${String(error)}; closest ${nearest.toFixed(1)} blocks, last at ${cellText(last)}`);
  });
  const cut = skillSteps(scene.events, "dig_shelter")[0];
  assert.ok(cut !== undefined && cut.outcome !== "done", `the shut-in was cut before the morning: ${cut?.outcome ?? "no step"}`);
  // The walk's step ends at the arrival or a little after: its detail says whether the doorway was opened before the walk (S4).
  await waitFor(bot, "the walk's step ends", NIGHT_ARRIVE_TICKS, () => skillSteps(scene.events, "go_to").length >= 1, signal);
  const walk = skillSteps(scene.events, "go_to")[0]!;
  assert.ok(walk.detail.includes(OPENED_FIRST), `S4 the walk opened the small home's doorway first (Task 2f): ${walk.outcome}: ${walk.detail}`);
  found.push(await assertWallsAndRoof(scene, home.plan));
  found.push(`doorway at the arrival: ${(await scene.runtime.cellsAt(night.doorway)).map((read) => read.name).join(" and ")}`);
}

/**
 * The zombie night: the bot is shut in and asleep, a zombie is summoned three blocks outside the door, and for NIGHT_ZOMBIE_TICKS
 * it never stands in the room or the doorway, and the bot never loses health (Z1, Z2).
 */
export async function zombieKeptOut(bot: Bot, night: Pick<Night, "doorway" | "room">, signal: AbortSignal): Promise<string> {
  const health = bot.health;
  const hurt = watchHealthLoss(bot);
  const summon = { x: night.doorway[0].x, y: night.doorway[0].y, z: night.doorway[0].z - 3 };
  let startedAge = bot.time.age;
  try {
    bot.chat(`/summon minecraft:zombie ${cellText(summon)} {PersistenceRequired:1b}`);
    const zombies = () => Object.values(bot.entities).filter((entity) => entity.name === "zombie");
    await pollUntil(bot, "a zombie is summoned outside", NIGHT_SETUP_TICKS, async () => zombies().length > 0, signal);
    startedAge = bot.time.age;
    const spot = [...night.room, ...night.doorway];
    while (bot.time.age - startedAge < NIGHT_ZOMBIE_TICKS) {
      for (const zombie of zombies()) {
        const at = flooredAt(zombie.position);
        assert.ok(!spot.some((cell) => sameCell(cell, at)), `Z1 a zombie got into the room or the doorway at ${cellText(at)}`);
      }
      const outcome = await waitServerTicks(bot, POLL_TICKS, { signal });
      if (outcome === "stalled") throw new Error("Z1: the server clock stalled while the zombie was outside");
    }
    // Without a zombie left at the end, the walk above checked nothing: the zombie must still be there to be kept out.
    assert.ok(zombies().length > 0, "Z1 the zombie is still outside at the end");
  } finally {
    hurt.stop();
  }
  assert.equal(hurt.lost(), 0, `Z2 the bot lost health ${hurt.lost()} time(s): ${health} before, ${bot.health} after`);
  return `Z1 the zombie stayed outside for ${bot.time.age - startedAge} server ticks; Z2 health ${bot.health} (before ${health}), no loss`;
}

/**
 * The night scene's start: the scene and the first call only (the walls, the roof, the plot), with no second call, so the house
 * is not hung (the shut-in needs `house.hung !== true`); then the night of `mode`.
 */
async function runNight(scene: Scene, bot: Bot, home: Home, mode: NightMode, found: string[], signal: AbortSignal): Promise<void> {
  const { spans, span } = phaseSpans(bot);
  await startListening(scene, bot, signal);
  span("listen");
  await buildShell(scene, bot, home, found, signal);
  span("first build");
  await runNightMode(scene, bot, home, mode, found, signal, span);
  found.push(`server ticks: ${spans.join(", ")}`);
}

/** Runs the scene on the bare bot with the real Agent, its runtime and a scripted model. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const params = homeParams(context.arena).extend({ night: z.enum(NIGHT_MODES).optional() }).parse(context.scenario.params);
  // The bot's data is in temporary storage: each run starts with no region, plot, sign or claim of an earlier one.
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  const spent = answerSpentScript(scene.action);
  const found: string[] = [];
  let stopProgress: (() => void) | undefined;
  try {
    const home = homeOf(params.template, params.door, params.facing);
    // The house is laid from one cell: without its blocks the trial's stall rule reads that as standing still.
    stopProgress = reportBuildProgress(bot, home.plan, (reason) => context.progress(reason));
    if (params.night === undefined) await runHome(scene, bot, home, found, signal);
    else await runNight(scene, bot, home, params.night, found, signal);
    const detail = `${found.join("; ")}; extra replies ${spent.extra()}`;
    context.log?.(detail);
    return { status: "succeeded", detail };
  } catch (error) {
    return { status: "failed", detail: `${String(error)}; read before it: ${found.join("; ") || "nothing"}; extra replies=${spent.extra()}; events=${JSON.stringify(scene.events)}; logs=${JSON.stringify(scene.logs)}` };
  } finally {
    stopProgress?.();
    await scene.close();
  }
}
