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
import { templateFor } from "#brain/building/templates.ts";
import { navigateInput } from "#brain/skills/positions.ts";
import type { ScenarioContext } from "../scenario.ts";
import { arenaCell } from "../arena/params.ts";
import { createBedtimeAgent } from "../bedtime/agent.ts";
import { answerSpentScript, skillSteps, waitFor } from "../bedtime/scripted-scene.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Bounds in server ticks, each a stall backstop of `waitServerTicks`; the scene's comment gives the measured span behind each. */
const FIRST_ASK_TICKS = 200;
const FIRST_BUILD_TICKS = 1440;
const SECOND_BUILD_TICKS = 560;
const GIFT_TICKS = 40;
/** The sign watch's claim, read after the walk: at most this many server ticks, one `waitServerTicks` of CLAIM_POLL_TICKS between reads. */
const CLAIM_TICKS = 400;
const CLAIM_POLL_TICKS = 20;
/** The home plot is 9 x 9 on the door: 4 each way on x and z, rows 4 below to 10 above the door (spec D7, D7a). */
const PLOT_SIDE = 4;
const PLOT_BELOW = 4;
const PLOT_ABOVE = 10;
/** The walk away from the door (x and z), past the plot and the house. */
const WALK_AWAY = { x: 8, z: -4 };
/** The full blocks the scene carries: the first call builds the walls and roof from these only. */
const CARRIED_BLOCKS: readonly string[] = ["dirt", "cobblestone", "netherrack"];
/** The step's own words for the model: the same step both times. */
const FIRST_TEXT = "build your small home here";
const SECOND_TEXT = "hang the door and the sign of your small home";
/** The sign the bot is given for the second call. */
const SIGN_ITEM = "oak_sign";

type Scene = Awaited<ReturnType<typeof createBedtimeAgent>>;
type Bot = ScenarioContext["bot"];
type Cell = { x: number; y: number; z: number };

/** A cell as the witnesses and failures name it. */
const cellText = ({ x, y, z }: Cell): string => `${x} ${y} ${z}`;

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
async function assertDoorAndSign(scene: Scene, door: Cell, sign: Cell): Promise<string> {
  const [doorCell, signCell] = await scene.runtime.cellsAt([door, sign]);
  assert.equal(doorCell?.name, "birch_door", `witness D: the door cell ${cellText(door)} holds birch_door, not ${doorCell?.name}`);
  assert.match(signCell?.name ?? "", /_sign$/, `witness D: the sign cell ${cellText(sign)} holds a sign, not ${signCell?.name}`);
  return `D door birch_door at ${cellText(door)}, sign ${signCell?.name} at ${cellText(sign)}`;
}

/** Walks 5 or more blocks off the house, so the sign watch has a move to scan after. */
async function walkAway(scene: Scene, door: Cell, signal: AbortSignal): Promise<void> {
  const target = { x: door.x + WALK_AWAY.x, y: door.y, z: door.z + WALK_AWAY.z };
  const walked = await scene.agent["body"].act("navigate", navigateInput(target, 0), "Walk away from my house.", { signal });
  assert.equal(walked.status, "succeeded", `walk away from the house to ${cellText(target)}: ${walked.error ?? walked.status}`);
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
}

/** The plan of `templateId` at the door, its sign spot, and the build step both calls send. */
function homeOf(templateId: string, door: Cell, facing: (typeof FACINGS)[number]): Home {
  const template = templateFor(templateId);
  assert.ok(template !== undefined, `no house template "${templateId}"`);
  const plan = planTemplate(template, { door, facing });
  assert.ok(plan.sign !== null, `the template ${templateId} has a sign spot`);
  return { door, sign: plan.sign.position, plan, step: { skill: "build", template: templateId, own: true, x: door.x, y: door.y, z: door.z, facing } };
}

/** The first call: the walls and roof go up from the carried blocks, with no door (B), on a kept 9 x 9 home plot (C). */
async function buildShell(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  askBuild(scene, home.step, FIRST_TEXT);
  await waitFor(bot, "the first build ends", FIRST_BUILD_TICKS, () => skillSteps(scene.events, "build").length >= 1, signal);
  const first = skillSteps(scene.events, "build")[0]!;
  assert.equal(first.outcome, "done", `the first build is done: ${first.detail}`);
  assert.ok(first.detail.includes("it has no door yet"), `the first build ends with no door: ${first.detail}`);
  found.push(await assertWallsAndRoof(scene, home.plan));
  found.push(await assertHomePlot(scene, home.door));
}

/** The second call, with a door and a sign given: both hang (D); reports when the sign left the inventory. */
async function hangDoorAndSign(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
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
  const spans: string[] = [];
  let from = bot.time.age;
  const span = (name: string) => {
    spans.push(`${name} ${bot.time.age - from}`);
    from = bot.time.age;
  };
  void scene.start();
  await waitFor(bot, "the agent listens", FIRST_ASK_TICKS, () => scene.logs.some((line) => line.startsWith("listening as")), signal);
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

/** Runs the scene on the bare bot with the real Agent, its runtime and a scripted model. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const params = z.strictObject({
    template: z.string().min(1),
    door: arenaCell(context.arena),
    facing: z.enum(FACINGS).default("north"),
  }).parse(context.scenario.params);
  // The bot's data is in temporary storage: each run starts with no region, plot, sign or claim of an earlier one.
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  const spent = answerSpentScript(scene.action);
  const found: string[] = [];
  try {
    await runHome(scene, bot, homeOf(params.template, params.door, params.facing), found, signal);
    const detail = `${found.join("; ")}; extra replies ${spent.extra()}`;
    context.log?.(detail);
    return { status: "succeeded", detail };
  } catch (error) {
    return { status: "failed", detail: `${String(error)}; read before it: ${found.join("; ") || "nothing"}; extra replies=${spent.extra()}; events=${JSON.stringify(scene.events)}; logs=${JSON.stringify(scene.logs)}` };
  } finally {
    await scene.close();
  }
}
