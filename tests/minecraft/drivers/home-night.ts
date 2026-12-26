// The night modes of the built small home (plan 2026-12-24-small-homes-w2 Task 10b, spec D2a): each is the home `small-home.ts`
// built by its first call, shut in for the night by the real Agent's `dig_shelter home` step. `shut-in` sleeps behind a closed
// doorway until the morning; `outside` finds the doorway closed and opens it; `stopped` and `stopped-closed` cancel the step and
// walk the bot out; `zombie` keeps a summoned zombie outside. Each witness says what it read.
import assert from "node:assert/strict";
import type { Block } from "prismarine-block";
import { homeLayout, type HomeLayout } from "#brain/shelter/home-shelter.ts";
import { isAt } from "#brain/shelter/home-shut.ts";
import { navigateInput } from "#brain/skills/positions.ts";
import { isAir } from "../../../src/world/block-classification.ts";
import { skillSteps, waitFor } from "../bedtime/scripted-scene.ts";
import { assertWallsAndRoof, cellText, sameCell, type Bot, type Cell, type Home, type Scene } from "./home-scene.ts";
import { waitServerTicks } from "./server-ticks.ts";

export const NIGHT_MODES = ["shut-in", "stopped", "stopped-closed", "outside", "zombie"] as const;
export type NightMode = (typeof NIGHT_MODES)[number];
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
